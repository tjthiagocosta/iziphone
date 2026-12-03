import * as repoEvents from '@repo/events';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AuthUser } from '../auth/index.js';
import {
  createApiRouteApp,
  defaultAuthUser,
} from '../test/route-test-helpers.js';
import { callRoutes } from './call.routes.js';

const agent: AuthUser = {
  id: 'user-7',
  email: 'agent@example.com',
  name: 'Agent Seven',
  role: 'AGENT',
  emailVerified: true,
};

const supervisor: AuthUser = { ...agent, id: 'user-8', role: 'SUPERVISOR' };

/** Both recordings of a call: the voicemail anyone on the line may hear, and
 * the recording of the conversation, which `recordings:listen` reserves. */
const storedRecordings = [
  {
    id: 'recording-1',
    context: 'VOICEMAIL' as const,
    duration: 12,
    deletedAt: null,
    deletionReason: null,
    createdAt: new Date('2026-03-20T00:05:00.000Z'),
  },
  {
    id: 'recording-2',
    context: 'CONFERENCE' as const,
    duration: 42,
    deletedAt: null,
    deletionReason: null,
    createdAt: new Date('2026-03-20T00:04:00.000Z'),
  },
];

const include = {
  user: { select: { id: true, email: true } },
  department: { select: { id: true, name: true } },
  events: {
    where: { eventType: 'VOICEMAIL_COMPLETED' },
    select: { id: true },
    take: 1,
  },
  recordings: {
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      context: true,
      duration: true,
      deletedAt: true,
      deletionReason: true,
      createdAt: true,
    },
  },
  participants: {
    orderBy: [{ joinedAt: 'asc' }, { id: 'asc' }],
    select: {
      joinedAs: true,
      joinedAt: true,
      phoneNumber: true,
      user: { select: { id: true, name: true, email: true } },
    },
  },
};

const agentScope = {
  OR: [
    { userId: 'user-7' },
    { participants: { some: { userId: 'user-7' } } },
    { departmentId: { in: ['dept-1'] } },
  ],
};

/** The columns of a call, as stored and as published. */
const callFields = {
  id: 'call-1',
  conversationUuid: 'conversation-1',
  callerLegUuid: 'leg-caller',
  agentLegUuid: 'leg-agent',
  externalLegUuid: null,
  from: '+15155550104',
  to: '+15155550101',
  status: 'completed',
  duration: 42,
  transcript: null,
  direction: 'inbound',
  provider: 'TWILIO' as const,
  userId: 'user-7',
  departmentId: 'dept-1',
  user: { id: 'user-7', email: 'agent@example.com' },
  department: { id: 'dept-1', name: 'Support' },
};

/** A row as Prisma hands it back: timestamps as dates, timeline included. */
const storedCall = {
  ...callFields,
  // Twilio's URL for the recording stays in the database.
  recordingUrl:
    'https://api.twilio.com/2010-04-01/Accounts/ACaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/Recordings/REaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  events: [],
  recordings: [],
  participants: [],
  createdAt: new Date('2026-03-20T00:00:00.000Z'),
  updatedAt: new Date('2026-03-20T00:04:12.000Z'),
};

/** The same call as the API publishes it. */
const callDto = {
  ...callFields,
  contact: null,
  line: null,
  hasVoicemail: false,
  recordings: [],
  participants: [],
  createdAt: '2026-03-20T00:00:00.000Z',
  updatedAt: '2026-03-20T00:04:12.000Z',
};

describe('callRoutes', () => {
  let app: FastifyInstance;

  const hangup = vi.fn(async () => 1);
  const findMany = vi.fn(async (): Promise<unknown[]> => []);
  const count = vi.fn(async () => 0);
  const findFirst = vi.fn(async (): Promise<unknown> => null);
  const findContacts = vi.fn(async (): Promise<unknown[]> => []);
  const findLines = vi.fn(async (): Promise<unknown[]> => []);
  const findMemberships = vi.fn(async () => [{ departmentId: 'dept-1' }]);

  async function buildApp(user: AuthUser = defaultAuthUser) {
    vi.spyOn(repoEvents, 'createCommandPublisher').mockReturnValue({
      hangup,
    });

    return createApiRouteApp(callRoutes, {
      user,
      db: {
        call: { findMany, count, findFirst },
        contact: { findMany: findContacts },
        phoneNumber: { findMany: findLines },
        userDepartment: { findMany: findMemberships },
      },
      redis: {},
    });
  }

  beforeEach(async () => {
    findMany.mockResolvedValue([]);
    count.mockResolvedValue(0);
    findFirst.mockResolvedValue(storedCall);
    findContacts.mockResolvedValue([]);
    findLines.mockResolvedValue([]);
    findMemberships.mockResolvedValue([{ departmentId: 'dept-1' }]);
    app = await buildApp(agent);
  });

  afterEach(async () => {
    await app.close();
  });

  test('publishes a hangup command for a call the agent can see', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/calls/conversation-1/hangup',
    });

    expect(response.statusCode).toBe(200);
    expect(findFirst).toHaveBeenCalledWith({
      where: { conversationUuid: 'conversation-1', ...agentScope },
      include,
    });
    expect(hangup).toHaveBeenCalledWith({
      conversationUuid: 'conversation-1',
      initiatedBy: 'user-7',
    });
    expect(response.json()).toEqual({
      success: true,
      message: 'Hangup command sent',
    });
  });

  // Seeing a call in the history is not being on it. The softphone asks the
  // call controller, which checks the request against the live call.
  test.each([
    { action: 'hold', payload: { hold: true } },
    { action: 'transfer', payload: { targetUserId: 'user-2' } },
  ])('has no $action command any more', async ({ action, payload }) => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/calls/conversation-1/${action}`,
      payload,
    });

    expect(response.statusCode).toBe(404);
    expect(findFirst).not.toHaveBeenCalled();
    expect(hangup).not.toHaveBeenCalled();
  });

  test('answers 404 to a command on a call outside the agent scope', async () => {
    findFirst.mockResolvedValue(null);

    const response = await app.inject({
      method: 'POST',
      url: '/api/calls/conversation-9/hangup',
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'Call not found' });
    expect(hangup).not.toHaveBeenCalled();
  });

  test('lists only the calls in the agent scope with default pagination', async () => {
    findMany.mockResolvedValue([storedCall]);
    count.mockResolvedValue(1);

    const response = await app.inject({ method: 'GET', url: '/api/calls' });

    expect(response.statusCode).toBe(200);
    expect(findMemberships).toHaveBeenCalledWith({
      where: { userId: 'user-7' },
      select: { departmentId: true },
    });
    expect(findMany).toHaveBeenCalledWith({
      where: agentScope,
      take: 50,
      skip: 0,
      orderBy: { createdAt: 'desc' },
      include,
    });
    expect(count).toHaveBeenCalledWith({ where: agentScope });
    expect(response.json()).toEqual({
      calls: [callDto],
      total: 1,
      limit: 50,
      offset: 0,
    });
  });

  test('names every agent who was on a call, in the order they joined', async () => {
    // A transfer leaves the call's own agent as the one who answered; the
    // teammate who took it over is a participant.
    findMany.mockResolvedValue([
      {
        ...storedCall,
        participants: [
          {
            joinedAs: 'ANSWERED',
            joinedAt: new Date('2026-03-20T00:00:05.000Z'),
            user: {
              id: 'user-7',
              name: 'Agent Seven',
              email: 'agent@example.com',
            },
            phoneNumber: null,
          },
          {
            joinedAs: 'TRANSFERRED',
            joinedAt: new Date('2026-03-20T00:01:40.000Z'),
            user: { id: 'user-2', name: null, email: 'jordan@example.com' },
            phoneNumber: null,
          },
        ],
      },
    ]);
    count.mockResolvedValue(1);

    const response = await app.inject({ method: 'GET', url: '/api/calls' });

    expect(response.statusCode).toBe(200);
    expect(response.json().calls[0].participants).toEqual([
      {
        kind: 'agent',
        userId: 'user-7',
        name: 'Agent Seven',
        joinedAs: 'ANSWERED',
        joinedAt: '2026-03-20T00:00:05.000Z',
      },
      {
        kind: 'agent',
        userId: 'user-2',
        name: 'jordan@example.com',
        joinedAs: 'TRANSFERRED',
        joinedAt: '2026-03-20T00:01:40.000Z',
      },
    ]);
  });

  test('names a teammate added to a call as added', async () => {
    findMany.mockResolvedValue([
      {
        ...storedCall,
        participants: [
          {
            joinedAs: 'ANSWERED',
            joinedAt: new Date('2026-03-20T00:00:05.000Z'),
            user: {
              id: 'user-7',
              name: 'Agent Seven',
              email: 'agent@example.com',
            },
            phoneNumber: null,
          },
          {
            joinedAs: 'ADDED',
            joinedAt: new Date('2026-03-20T00:01:10.000Z'),
            user: {
              id: 'user-2',
              name: 'Jordan Example',
              email: 'jordan@example.com',
            },
            phoneNumber: null,
          },
        ],
      },
    ]);
    count.mockResolvedValue(1);

    const response = await app.inject({ method: 'GET', url: '/api/calls' });

    expect(response.statusCode).toBe(200);
    expect(response.json().calls[0].participants).toContainEqual({
      kind: 'agent',
      userId: 'user-2',
      name: 'Jordan Example',
      joinedAs: 'ADDED',
      joinedAt: '2026-03-20T00:01:10.000Z',
    });
  });

  test('names an outside number added to a call by its number, after the agent who added it', async () => {
    findMany.mockResolvedValue([
      {
        ...storedCall,
        participants: [
          {
            joinedAs: 'ANSWERED',
            joinedAt: new Date('2026-03-20T00:00:05.000Z'),
            user: {
              id: 'user-7',
              name: 'Agent Seven',
              email: 'agent@example.com',
            },
            phoneNumber: null,
          },
          {
            joinedAs: 'ADDED',
            joinedAt: new Date('2026-03-20T00:01:10.000Z'),
            user: null,
            phoneNumber: '+15555550142',
          },
        ],
      },
    ]);
    count.mockResolvedValue(1);

    const response = await app.inject({ method: 'GET', url: '/api/calls' });

    expect(response.statusCode).toBe(200);
    expect(response.json().calls[0].participants).toEqual([
      {
        kind: 'agent',
        userId: 'user-7',
        name: 'Agent Seven',
        joinedAs: 'ANSWERED',
        joinedAt: '2026-03-20T00:00:05.000Z',
      },
      {
        kind: 'number',
        phoneNumber: '+15555550142',
        joinedAs: 'ADDED',
        joinedAt: '2026-03-20T00:01:10.000Z',
      },
    ]);
  });

  test('rejects a page size above the maximum', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/calls?limit=500',
    });

    expect(response.statusCode).toBe(400);
    expect(findMany).not.toHaveBeenCalled();
  });

  test('lets a supervisor list and read every call', async () => {
    await app.close();
    app = await buildApp(supervisor);
    findMany.mockResolvedValue([storedCall]);
    count.mockResolvedValue(1);

    const list = await app.inject({
      method: 'GET',
      url: '/api/calls?limit=10&offset=20',
    });

    expect(list.statusCode).toBe(200);
    expect(findMemberships).not.toHaveBeenCalled();
    expect(findMany).toHaveBeenCalledWith({
      where: {},
      take: 10,
      skip: 20,
      orderBy: { createdAt: 'desc' },
      include,
    });

    const single = await app.inject({
      method: 'GET',
      url: '/api/calls/conversation-1',
    });

    expect(single.statusCode).toBe(200);
    expect(findFirst).toHaveBeenCalledWith({
      where: { conversationUuid: 'conversation-1' },
      include,
    });
    expect(single.json()).toEqual(callDto);
  });

  test('does not tell an agent the conversation was recorded', async () => {
    findMany.mockResolvedValue([
      { ...storedCall, recordings: storedRecordings },
    ]);
    count.mockResolvedValue(1);
    findFirst.mockResolvedValue({
      ...storedCall,
      recordings: storedRecordings,
    });

    const list = await app.inject({ method: 'GET', url: '/api/calls' });
    const single = await app.inject({
      method: 'GET',
      url: '/api/calls/conversation-1',
    });

    // The conference recording is missing from both replies, not just hidden
    // by the client: without `recordings:listen` its audio is refused too.
    for (const recordings of [
      list.json().calls[0].recordings,
      single.json().recordings,
    ]) {
      expect(recordings).toEqual([
        {
          id: 'recording-1',
          context: 'VOICEMAIL',
          duration: 12,
          deletion: null,
          createdAt: '2026-03-20T00:05:00.000Z',
        },
      ]);
    }
  });

  test.each([
    { role: 'supervisor', user: supervisor },
    { role: 'admin', user: { ...agent, id: 'user-9', role: 'ADMIN' as const } },
  ])('tells a $role about both recordings', async ({ user }) => {
    await app.close();
    app = await buildApp(user);
    findMany.mockResolvedValue([
      { ...storedCall, recordings: storedRecordings },
    ]);
    count.mockResolvedValue(1);
    findFirst.mockResolvedValue({
      ...storedCall,
      recordings: storedRecordings,
    });

    const list = await app.inject({ method: 'GET', url: '/api/calls' });
    const single = await app.inject({
      method: 'GET',
      url: '/api/calls/conversation-1',
    });

    for (const recordings of [
      list.json().calls[0].recordings,
      single.json().recordings,
    ]) {
      expect(
        recordings.map((recording: { id: string }) => recording.id),
      ).toEqual(['recording-1', 'recording-2']);
    }
  });

  test('answers 404 when a call record is outside the agent scope', async () => {
    findFirst.mockResolvedValue(null);

    const response = await app.inject({
      method: 'GET',
      url: '/api/calls/missing-conversation',
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'Call not found' });
  });

  test('narrows the list to the calls of one conversation', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/calls?linePhone=(515)%20555-0101&contactPhone=5155550104',
    });

    expect(response.statusCode).toBe(200);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        AND: [
          agentScope,
          { OR: [{ from: '+15155550101' }, { to: '+15155550101' }] },
          { OR: [{ from: '+15155550104' }, { to: '+15155550104' }] },
        ],
      },
      take: 50,
      skip: 0,
      orderBy: { createdAt: 'desc' },
      include,
    });
  });

  test('filters on a repeated status and a direction', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/calls?status=missed&status=no-answer&direction=inbound',
    });

    expect(response.statusCode).toBe(200);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: [
            agentScope,
            { status: { in: ['missed', 'no-answer'] } },
            { direction: 'inbound' },
          ],
        },
      }),
    );
    expect(count).toHaveBeenCalledWith({
      where: {
        AND: [
          agentScope,
          { status: { in: ['missed', 'no-answer'] } },
          { direction: 'inbound' },
        ],
      },
    });
  });

  test.each([
    { name: 'a phone number that is not dialable', query: 'contactPhone=nope' },
    { name: 'a status the API never writes', query: 'status=on-hold' },
    { name: 'a direction outside the enum', query: 'direction=sideways' },
  ])('rejects $name', async ({ query }) => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/calls?${query}`,
    });

    expect(response.statusCode).toBe(400);
    expect(findMany).not.toHaveBeenCalled();
  });

  test('names the other party from the directory, on the far leg', async () => {
    findMany.mockResolvedValue([
      storedCall,
      { ...storedCall, id: 'call-2', direction: 'outbound' },
    ]);
    count.mockResolvedValue(2);
    findContacts.mockResolvedValue([
      {
        id: 'contact-1',
        name: 'Riverside Supply Co',
        phoneNumber: '+15155550104',
      },
    ]);

    const response = await app.inject({ method: 'GET', url: '/api/calls' });

    expect(response.statusCode).toBe(200);
    // The inbound call was dialled from the contact, the outbound one to our
    // own line, so only the first resolves to a contact.
    expect(findContacts).toHaveBeenCalledWith({
      where: { phoneNumber: { in: ['+15155550104', '+15155550101'] } },
      select: { id: true, name: true, phoneNumber: true },
    });
    expect(
      response.json().calls.map((call: { contact: unknown }) => call.contact),
    ).toEqual([
      {
        id: 'contact-1',
        name: 'Riverside Supply Co',
        phoneNumber: '+15155550104',
      },
      null,
    ]);
  });

  test('names the line from our own leg, whichever leg that is', async () => {
    findMany.mockResolvedValue([
      storedCall,
      { ...storedCall, id: 'call-2', direction: 'outbound' },
    ]);
    count.mockResolvedValue(2);
    findLines.mockResolvedValue([
      { id: 'number-1', phoneNumber: '+15155550101', label: 'Support' },
    ]);

    const response = await app.inject({ method: 'GET', url: '/api/calls' });

    expect(response.statusCode).toBe(200);
    // Which leg is ours flips with the direction, so the same pair of numbers
    // read as different lines: the second row's near leg is not one of ours.
    expect(findLines).toHaveBeenCalledWith({
      where: { phoneNumber: { in: ['+15155550101', '+15155550104'] } },
      select: { id: true, phoneNumber: true, label: true },
    });
    expect(
      response.json().calls.map((call: { line: unknown }) => call.line),
    ).toEqual([
      { id: 'number-1', phoneNumber: '+15155550101', label: 'Support' },
      null,
    ]);
  });

  test('names the line and the contact of an outbound call placed from a department line', async () => {
    // The shape the call controller publishes: `from` is the line, `to` the
    // number that was dialed, and the agent is the user of the record.
    findMany.mockResolvedValue([
      {
        ...storedCall,
        direction: 'outbound',
        from: '+15155550101',
        to: '+15155550104',
      },
    ]);
    count.mockResolvedValue(1);
    findLines.mockResolvedValue([
      { id: 'number-1', phoneNumber: '+15155550101', label: 'Support' },
    ]);
    findContacts.mockResolvedValue([
      {
        id: 'contact-1',
        name: 'Riverside Supply Co',
        phoneNumber: '+15155550104',
      },
    ]);

    const response = await app.inject({
      method: 'GET',
      url: '/api/calls?linePhone=%2B15155550101&contactPhone=%2B15155550104',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().calls).toEqual([
      expect.objectContaining({
        direction: 'outbound',
        userId: 'user-7',
        departmentId: 'dept-1',
        line: { id: 'number-1', phoneNumber: '+15155550101', label: 'Support' },
        contact: {
          id: 'contact-1',
          name: 'Riverside Supply Co',
          phoneNumber: '+15155550104',
        },
      }),
    ]);
  });

  test('still lists an outbound row from before calls had a line, whose from is a user id', async () => {
    findMany.mockResolvedValue([
      { ...storedCall, direction: 'outbound', from: 'user-7' },
    ]);
    count.mockResolvedValue(1);

    const response = await app.inject({ method: 'GET', url: '/api/calls' });

    expect(response.statusCode).toBe(200);
    expect(response.json().calls).toEqual([
      { ...callDto, direction: 'outbound', from: 'user-7', line: null },
    ]);
  });

  test('still lists a row whose stored direction is not one the API writes', async () => {
    findMany.mockResolvedValue([{ ...storedCall, direction: 'internal' }]);
    count.mockResolvedValue(1);

    const response = await app.inject({ method: 'GET', url: '/api/calls' });

    expect(response.statusCode).toBe(200);
    expect(response.json().calls).toEqual([
      { ...callDto, direction: 'outbound' },
    ]);
  });
});
