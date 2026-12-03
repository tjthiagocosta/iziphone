import type { Page } from '@playwright/test';
import {
  CallListResponseSchema,
  type CallParticipantSummary,
  type CallRecord,
  MessageConversationSchema,
  MessageListResponseSchema,
} from '@repo/dto';
import { department, expect, ok, test } from './app';

/*
 * What a call's card in the thread and its row in the inbox say of it: who
 * handled it (the agent who answered or placed it, then each teammate it was
 * transferred to and whoever was added to it, in order), which way it went,
 * and how long the voicemail left on it is.
 */

const CONVERSATION = '/api/user/message-conversations/conversation-1';
const CONTACT = { id: 'contact-1', name: 'Morgan Pike', phone: '+15550100123' };
const RANG_AT = '2026-01-05T15:04:00.000Z';

type Agent = Extract<CallParticipantSummary, { kind: 'agent' }>;

const alex: Agent = {
  kind: 'agent',
  userId: 'user-alex',
  name: 'Alex Rivera',
  joinedAs: 'ANSWERED',
  joinedAt: '2026-01-05T15:04:06.000Z',
};
const jordan: Agent = {
  kind: 'agent',
  userId: 'user-jordan',
  name: 'Jordan Hale',
  joinedAs: 'TRANSFERRED',
  joinedAt: '2026-01-05T15:05:10.000Z',
};
const sam: Agent = {
  kind: 'agent',
  userId: 'user-sam',
  name: 'Sam Okafor',
  joinedAs: 'TRANSFERRED',
  joinedAt: '2026-01-05T15:06:02.000Z',
};

/** An answered call from the contact to the department's line, 2:31 long. */
function call(overrides: Partial<CallRecord>): CallRecord {
  return {
    id: 'call-1',
    conversationUuid: 'CA-call-1',
    callerLegUuid: 'CA-caller-1',
    agentLegUuid: 'CA-agent-1',
    externalLegUuid: null,
    from: CONTACT.phone,
    to: department.line,
    status: 'completed',
    duration: 151,
    transcript: null,
    direction: 'inbound',
    provider: 'TWILIO',
    userId: null,
    departmentId: department.id,
    user: null,
    department: { id: department.id, name: department.name },
    contact: {
      id: CONTACT.id,
      name: CONTACT.name,
      phoneNumber: CONTACT.phone,
    },
    line: {
      id: 'line-support',
      phoneNumber: department.line,
      label: 'Main line',
    },
    hasVoicemail: false,
    recordings: [],
    participants: [],
    createdAt: RANG_AT,
    updatedAt: RANG_AT,
    ...overrides,
  };
}

function callsLoaded(...calls: CallRecord[]) {
  return ok(CallListResponseSchema, {
    calls,
    total: calls.length,
    limit: 20,
    offset: 0,
  });
}

interface Desk {
  page: Page;
  api: { answer(route: string, answer: ReturnType<typeof ok>): void };
}

/** Opens the thread with the contact, holding no texts and this one call. */
async function openThreadWith({ page, api }: Desk, theCall: CallRecord) {
  api.answer(
    `GET ${CONVERSATION}`,
    ok(MessageConversationSchema, {
      id: 'conversation-1',
      contact: {
        id: CONTACT.id,
        name: CONTACT.name,
        phoneNumber: CONTACT.phone,
      },
      sourcePhoneNumber: {
        id: 'line-support',
        phoneNumber: department.line,
        label: 'Main line',
      },
      owner: null,
      unreadCount: 0,
      lastReadAt: null,
      lastMessageAt: null,
      lastMessagePreview: null,
      lastMessageDirection: null,
      lastMessageStatus: null,
      lastMessageFailureCode: null,
      isSuppressed: false,
      createdAt: RANG_AT,
      updatedAt: RANG_AT,
    }),
  );
  api.answer(
    `GET ${CONVERSATION}/messages`,
    ok(MessageListResponseSchema, { messages: [], hasMore: false }),
  );
  api.answer(`POST ${CONVERSATION}/read`, { status: 204 });
  api.answer('GET /api/calls', callsLoaded(theCall));
  await page.goto('/app/conversations/conversation-1');
  // The card is there before anything on it is checked.
  await expect(page.getByText('Lasted 2:31')).toBeVisible();
}

/** Any line on a card that names who handled the call. */
const AGENT_LINE = /^(Answered by|Placed by|Transferred to|Joined by|Sent to) /;

test('a call one agent answered says who answered it', async ({
  page,
  api,
}) => {
  await openThreadWith({ page, api }, call({ participants: [alex] }));

  await expect(
    page.getByText('Answered by Alex Rivera', { exact: true }),
  ).toBeVisible();
});

test('a call transferred once names both agents, in order', async ({
  page,
  api,
}) => {
  await openThreadWith({ page, api }, call({ participants: [alex, jordan] }));

  await expect(
    page.getByText('Answered by Alex Rivera, transferred to Jordan Hale', {
      exact: true,
    }),
  ).toBeVisible();
});

test('a call transferred twice names all three agents, in order', async ({
  page,
  api,
}) => {
  await openThreadWith(
    { page, api },
    call({ participants: [alex, jordan, sam] }),
  );

  await expect(
    page.getByText(
      'Answered by Alex Rivera, transferred to Jordan Hale, then to Sam Okafor',
      { exact: true },
    ),
  ).toBeVisible();
});

test('an outbound call that was transferred says who placed it and who took it', async ({
  page,
  api,
}) => {
  await openThreadWith(
    { page, api },
    call({
      direction: 'outbound',
      from: department.line,
      to: CONTACT.phone,
      participants: [{ ...alex, joinedAs: 'PLACED' }, jordan],
    }),
  );

  await expect(page.getByText('Main line called Morgan Pike')).toBeVisible();
  await expect(
    page.getByText('Placed by Alex Rivera, transferred to Jordan Hale', {
      exact: true,
    }),
  ).toBeVisible();
});

test('a call that came in points from the caller to our line', async ({
  page,
  api,
}) => {
  await openThreadWith({ page, api }, call({ participants: [alex] }));

  await expect(page.getByText('Morgan Pike called Main line')).toBeVisible();
  await expect(
    page.getByText('(555) 010-0123 → (555) 010-0111', { exact: true }),
  ).toBeVisible();
});

test('a call an agent placed points from our line to the number dialed', async ({
  page,
  api,
}) => {
  await openThreadWith(
    { page, api },
    call({
      direction: 'outbound',
      from: department.line,
      to: CONTACT.phone,
      participants: [{ ...alex, joinedAs: 'PLACED' }],
    }),
  );

  await expect(page.getByText('Main line called Morgan Pike')).toBeVisible();
  await expect(
    page.getByText('(555) 010-0111 → (555) 010-0123', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('(555) 010-0123 → (555) 010-0111', { exact: true }),
  ).toHaveCount(0);
});

test('a call an outside number was added to names the number as joining it, and its inbox row names agents only', async ({
  page,
  api,
}) => {
  const added: CallParticipantSummary = {
    kind: 'number',
    phoneNumber: '+15550100142',
    joinedAs: 'ADDED',
    joinedAt: '2026-01-05T15:04:40.000Z',
  };
  await openThreadWith({ page, api }, call({ participants: [alex, added] }));

  await expect(
    page.getByText('Answered by Alex Rivera, joined by (555) 010-0142', {
      exact: true,
    }),
  ).toBeVisible();

  await page.goto('/app/inbox');
  await expect(page.getByText('Inbound · 2:31', { exact: true })).toBeVisible();
});

test('an outside number added beside a teammate is named with them, in the order they joined', async ({
  page,
  api,
}) => {
  await openThreadWith(
    { page, api },
    call({
      participants: [
        alex,
        { ...jordan, joinedAs: 'ADDED' },
        {
          kind: 'number',
          phoneNumber: '+15550100142',
          joinedAs: 'ADDED',
          joinedAt: '2026-01-05T15:05:40.000Z',
        },
      ],
    }),
  );

  await expect(
    page.getByText(
      'Answered by Alex Rivera, joined by Jordan Hale, joined by (555) 010-0142',
      { exact: true },
    ),
  ).toBeVisible();
});

test('the inbox row of a voicemail shows how long the voicemail is', async ({
  page,
  api,
}) => {
  // Nobody answered, so the call itself has no length: the 13 seconds are
  // the recording's.
  api.answer(
    'GET /api/calls',
    callsLoaded(
      call({
        status: 'missed',
        duration: 0,
        agentLegUuid: null,
        hasVoicemail: true,
        recordings: [
          {
            id: 'recording-1',
            context: 'VOICEMAIL',
            duration: 13,
            deletion: null,
            createdAt: '2026-01-05T15:04:40.000Z',
          },
        ],
      }),
      call({
        id: 'call-2',
        conversationUuid: 'CA-call-2',
        contact: {
          id: 'contact-2',
          name: 'Riley Moss',
          phoneNumber: '+15550100124',
        },
        from: '+15550100124',
        status: 'missed',
        duration: 0,
        agentLegUuid: null,
        hasVoicemail: true,
        // Twilio has not said how long this one is yet.
        recordings: [
          {
            id: 'recording-2',
            context: 'VOICEMAIL',
            duration: null,
            deletion: null,
            createdAt: '2026-01-05T14:00:30.000Z',
          },
        ],
        createdAt: '2026-01-05T14:00:00.000Z',
        updatedAt: '2026-01-05T14:00:00.000Z',
      }),
    ),
  );
  await page.goto('/app/inbox');

  await expect(
    page.getByText('Voicemail · 0:13', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Voicemail', { exact: true })).toBeVisible();
});

test('a call a teammate was added to names them as joining it, and its inbox row leaves them out', async ({
  page,
  api,
}) => {
  const jordanAdded: Agent = { ...jordan, joinedAs: 'ADDED' };
  await openThreadWith(
    { page, api },
    call({ participants: [alex, jordanAdded, sam] }),
  );

  await expect(
    page.getByText(
      'Answered by Alex Rivera, joined by Jordan Hale, transferred to Sam Okafor',
      { exact: true },
    ),
  ).toBeVisible();

  await page.goto('/app/inbox');
  await expect(
    page.getByText('Inbound · 2:31 · Alex Rivera → Sam Okafor', {
      exact: true,
    }),
  ).toBeVisible();
});

test("a call sent to a teammate's voicemail names the voicemail on its card and in its inbox row", async ({
  page,
  api,
}) => {
  const samsVoicemail: Agent = {
    ...sam,
    joinedAs: 'VOICEMAIL',
    joinedAt: '2026-01-05T15:06:30.000Z',
  };
  await openThreadWith(
    { page, api },
    call({ participants: [alex, samsVoicemail] }),
  );

  await expect(
    page.getByText("Answered by Alex Rivera, sent to Sam Okafor's voicemail", {
      exact: true,
    }),
  ).toBeVisible();

  await page.goto('/app/inbox');
  await expect(
    page.getByText("Inbound · 2:31 · Alex Rivera → Sam Okafor's voicemail", {
      exact: true,
    }),
  ).toBeVisible();
});

test("a transferred call sent on to a teammate's voicemail names everyone, the voicemail last", async ({
  page,
  api,
}) => {
  const samsVoicemail: Agent = {
    ...sam,
    joinedAs: 'VOICEMAIL',
    joinedAt: '2026-01-05T15:06:30.000Z',
  };
  await openThreadWith(
    { page, api },
    call({
      direction: 'outbound',
      from: department.line,
      to: CONTACT.phone,
      participants: [{ ...alex, joinedAs: 'PLACED' }, jordan, samsVoicemail],
    }),
  );

  await expect(
    page.getByText(
      "Placed by Alex Rivera, transferred to Jordan Hale, sent to Sam Okafor's voicemail",
      { exact: true },
    ),
  ).toBeVisible();

  await page.goto('/app/inbox');
  await expect(
    page.getByText(
      "Outbound · 2:31 · Alex Rivera → Jordan Hale → Sam Okafor's voicemail",
      { exact: true },
    ),
  ).toBeVisible();
});

test('a call no agent is named on shows no agent line', async ({
  page,
  api,
}) => {
  await openThreadWith({ page, api }, call({ participants: [] }));

  await expect(page.getByText(AGENT_LINE)).toHaveCount(0);
});

test('the inbox row of a transferred call names every agent, in order', async ({
  page,
  api,
}) => {
  api.answer(
    'GET /api/calls',
    callsLoaded(
      call({ participants: [alex, jordan, sam] }),
      call({
        id: 'call-2',
        conversationUuid: 'CA-call-2',
        contact: {
          id: 'contact-2',
          name: 'Riley Moss',
          phoneNumber: '+15550100124',
        },
        from: '+15550100124',
        duration: 64,
        participants: [alex],
        createdAt: '2026-01-05T14:00:00.000Z',
        updatedAt: '2026-01-05T14:00:00.000Z',
      }),
    ),
  );
  await page.goto('/app/inbox');

  await expect(
    page.getByText('Inbound · 2:31 · Alex Rivera → Jordan Hale → Sam Okafor', {
      exact: true,
    }),
  ).toBeVisible();
  // A call that was not transferred reads as it always did.
  await expect(page.getByText('Inbound · 1:04', { exact: true })).toBeVisible();
});
