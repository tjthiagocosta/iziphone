import type { CallParties } from '@repo/dto';
import { describe, expect, test, vi } from 'vitest';
import { createCallNotices } from './call-notices.js';
import type { TypedSocketServer } from './socket-server.js';

function buildFakes(online: Map<string, string[]>) {
  const emits: Array<{ socketIds: string[]; event: string; data: unknown }> =
    [];
  const io = {
    to: vi.fn((socketIds: string[]) => ({
      emit: (event: string, data: unknown) => {
        emits.push({ socketIds, event, data });
      },
    })),
  };
  const presence = { socketIdsOf: vi.fn(async () => online) };
  const notices = createCallNotices({
    io: io as unknown as Pick<TypedSocketServer, 'to'>,
    presence,
  });
  return { notices, io, presence, emits };
}

const roster: CallParties = {
  conversationUuid: 'CAcall1',
  revision: 4,
  parties: [
    { role: 'customer', phoneNumber: '+15555550101', status: 'on-call' },
    { role: 'host', userId: 'user-1', status: 'on-call' },
    { role: 'added-teammate', userId: 'user-2', status: 'on-call' },
  ],
};

describe('createCallNotices', () => {
  test('tells every softphone of the host and the added teammate who is on the call, and nobody else', async () => {
    const fakes = buildFakes(
      new Map([
        ['user-1', ['socket-tab-a', 'socket-tab-b']],
        ['user-2', ['socket-2']],
      ]),
    );

    await fakes.notices.notifyCallParties(['user-1', 'user-2'], roster);

    expect(fakes.presence.socketIdsOf).toHaveBeenCalledWith([
      'user-1',
      'user-2',
    ]);
    expect(fakes.emits).toEqual([
      {
        socketIds: ['socket-tab-a', 'socket-tab-b'],
        event: 'call_parties',
        data: roster,
      },
      { socketIds: ['socket-2'], event: 'call_parties', data: roster },
    ]);
  });

  test('sends nothing when none of them has a softphone connected, rather than to every socket', async () => {
    const fakes = buildFakes(new Map());

    await fakes.notices.notifyCallParties(['user-1'], roster);

    expect(fakes.io.to).not.toHaveBeenCalled();
  });

  test('tells how a transfer ended the same way, under its own event', async () => {
    const fakes = buildFakes(new Map([['user-1', ['socket-1']]]));
    const outcome = {
      conversationUuid: 'CAcall1',
      targetUserId: 'user-2',
      status: 'failed' as const,
      reason: 'declined' as const,
    };

    await fakes.notices.notifyTransferOutcome(['user-1', 'user-2'], outcome);

    expect(fakes.emits).toEqual([
      {
        socketIds: ['socket-1'],
        event: 'call_transfer_outcome',
        data: outcome,
      },
    ]);
  });

  test('tells every softphone of the users a call stopped ringing, naming only the call', async () => {
    const fakes = buildFakes(
      new Map([
        ['user-1', ['socket-tab-a', 'socket-tab-b']],
        ['user-2', ['socket-2']],
      ]),
    );

    await fakes.notices.withdrawOffer(['user-1', 'user-2'], 'CAcall1');

    expect(fakes.presence.socketIdsOf).toHaveBeenCalledWith([
      'user-1',
      'user-2',
    ]);
    expect(fakes.emits).toEqual([
      {
        socketIds: ['socket-tab-a', 'socket-tab-b'],
        event: 'call_offer_withdrawn',
        data: { conversationUuid: 'CAcall1' },
      },
      {
        socketIds: ['socket-2'],
        event: 'call_offer_withdrawn',
        data: { conversationUuid: 'CAcall1' },
      },
    ]);
  });

  test('withdraws nothing from anybody when none of them has a softphone connected', async () => {
    const fakes = buildFakes(new Map());

    await fakes.notices.withdrawOffer(['user-1'], 'CAcall1');

    expect(fakes.io.to).not.toHaveBeenCalled();
  });
});
