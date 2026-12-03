import { type IncomingCall, RING_PHONES_MAX_USERS } from '@repo/dto';
import { AVAILABILITY } from '@repo/events';
import { describe, expect, test, vi } from 'vitest';
import { createFakeAvailabilityRedis } from '../test/fake-availability-redis.js';
import { createFakeLogger } from '../test/fake-logger.js';
import { AvailabilityService, CLAIM_ATTEMPTS } from './availability.service.js';
import {
  AvailabilityStore,
  READ_AVAILABILITY_SCRIPT,
} from './availability-store.js';
import type { PhoneRinger } from './phone-ringer.js';
import type { PresenceService } from './presence.service.js';
import type { RingablePhones } from './ringable-phones.js';
import type { TypedSocketServer } from './socket-server.js';

const HOUR = 60 * 60_000;

/** Let the notices an offer sends without waiting go out. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

function callFor(conversationUuid: string): IncomingCall {
  return { conversationUuid, from: '+15555550123', to: '+15555550100' };
}

/**
 * user-1 has two tabs open, user-2 one, user-3 none; nobody has a phone
 * unless the test names them in `withPhone`, which it may change later.
 */
function buildService(
  sockets: Record<string, string[]> = {
    'user-1': ['socket-1a', 'socket-1b'],
    'user-2': ['socket-2'],
  },
  withPhone: Set<string> = new Set(),
) {
  const fake = createFakeAvailabilityRedis();
  const store = new AvailabilityStore(fake.redis);
  const emitted: Array<{ to: string[]; event: string; payload: unknown }> = [];
  const to = vi.fn((socketIds: string[]) => ({
    emit: (event: string, payload: unknown) => {
      emitted.push({ to: socketIds, event, payload });
      return true;
    },
  }));
  const presence = {
    socketIdsOf: vi.fn<PresenceService['socketIdsOf']>(
      async (userIds) =>
        new Map(
          userIds.flatMap((userId) => {
            const ids = sockets[userId] ?? [];
            return ids.length > 0 ? [[userId, ids] as const] : [];
          }),
        ),
    ),
    addCallParticipants: vi.fn<PresenceService['addCallParticipants']>(
      async () => undefined,
    ),
  };
  const phones = {
    usersWithPhone: vi.fn<RingablePhones['usersWithPhone']>(
      async (userIds) =>
        new Set(userIds.filter((userId) => withPhone.has(userId))),
    ),
  };
  const phoneRinger = {
    ringPhones: vi.fn<PhoneRinger['ringPhones']>(async ({ userIds }) => ({
      devices: userIds.length,
      sent: userIds.length,
    })),
  };
  const log = createFakeLogger();
  const service = new AvailabilityService({
    store,
    presence,
    phones,
    phoneRinger,
    io: { to } as unknown as Pick<TypedSocketServer, 'to'>,
    log,
  });

  const availabilityEvents = () =>
    emitted.filter((entry) => entry.event === 'user_availability');
  const offers = () =>
    emitted.filter((entry) => entry.event === 'incoming_call');

  return {
    service,
    store,
    presence,
    phones,
    phoneRinger,
    withPhone,
    to,
    log,
    availabilityEvents,
    offers,
    ...fake,
  };
}

describe('AvailabilityService', () => {
  describe('offering a call', () => {
    test('offers it to every softphone of those who can take it and says why the rest cannot', async () => {
      const { service, offers, presence } = buildService({
        'user-1': ['socket-1a', 'socket-1b'],
        'user-2': ['socket-2'],
        'user-4': ['socket-4'],
      });
      await service.setDoNotDisturb('user-2', { doNotDisturb: true });
      await service.occupy('CAother', ['user-4']);

      const offer = await service.offerCall(
        ['user-1', 'user-2', 'user-3', 'user-4'],
        callFor('CAcall1'),
      );

      expect(offer).toEqual({
        offered: ['user-1'],
        refused: [
          { userId: 'user-2', reason: 'dnd' },
          { userId: 'user-3', reason: 'offline' },
          { userId: 'user-4', reason: 'busy' },
        ],
      });
      expect(offers()).toEqual([
        {
          to: ['socket-1a', 'socket-1b'],
          event: 'incoming_call',
          payload: callFor('CAcall1'),
        },
      ]);
      expect(presence.addCallParticipants).toHaveBeenCalledWith('CAcall1', [
        'user-1',
      ]);
    });

    test('claims whoever it offers the call to, so no other call reaches them', async () => {
      const { service } = buildService();

      await service.offerCall(['user-1'], callFor('CAcall1'));
      const second = await service.offerCall(['user-1'], callFor('CAcall2'));

      expect(second).toEqual({
        offered: [],
        refused: [{ userId: 'user-1', reason: 'busy' }],
      });
    });

    test('offers a call again to somebody it already claims', async () => {
      const { service } = buildService();
      await service.offerCall(['user-1'], callFor('CAcall1'));

      await expect(
        service.offerCall(['user-1'], callFor('CAcall1')),
      ).resolves.toEqual({ offered: ['user-1'], refused: [] });
    });

    test('offers a second call to a user on the one call it may wait behind', async () => {
      const { service, offers } = buildService();
      await service.occupy('CAcall1', ['user-1']);

      const offer = await service.offerCall(['user-1'], callFor('CAcall2'), {
        waitingBehind: new Map([['user-1', 'CAcall1']]),
      });

      expect(offer).toEqual({ offered: ['user-1'], refused: [] });
      expect(offers()).toEqual([
        expect.objectContaining({ payload: callFor('CAcall2') }),
      ]);
    });

    test('a call to wait behind counts only for the user it is named for', async () => {
      const { service } = buildService();
      await service.occupy('CAcall1', ['user-1', 'user-2']);

      await expect(
        service.offerCall(['user-1', 'user-2'], callFor('CAcall2'), {
          waitingBehind: new Map([['user-1', 'CAcall1']]),
        }),
      ).resolves.toEqual({
        offered: ['user-1'],
        refused: [{ userId: 'user-2', reason: 'busy' }],
      });
    });

    test('a user claimed by another call between the read and the claim is not offered a third', async () => {
      const { service, store, beforeNextClaim } = buildService();
      await service.occupy('CAcall1', ['user-1']);
      beforeNextClaim(async () => {
        await store.claim('user-1', 'CAcall3', null);
      });

      await expect(
        service.offerCall(['user-1'], callFor('CAcall2'), {
          waitingBehind: new Map([['user-1', 'CAcall1']]),
        }),
      ).resolves.toEqual({
        offered: [],
        refused: [{ userId: 'user-1', reason: 'busy' }],
      });
    });

    test('of two calls reaching for one free user at once, only one gets them', async () => {
      const { service } = buildService();

      const [first, second] = await Promise.all([
        service.offerCall(['user-1'], callFor('CAcall1')),
        service.offerCall(['user-1'], callFor('CAcall2')),
      ]);

      expect(
        [first, second].map((offer) => offer.offered.length).sort(),
      ).toEqual([0, 1]);
      expect([first, second].flatMap((offer) => offer.refused)).toEqual([
        { userId: 'user-1', reason: 'busy' },
      ]);
    });

    test('decides again when the user changed between the read and the claim', async () => {
      const { service, beforeNextClaim } = buildService();
      beforeNextClaim(async () => {
        await service.setDoNotDisturb('user-1', { doNotDisturb: true });
      });

      await expect(
        service.offerCall(['user-1'], callFor('CAcall1')),
      ).resolves.toEqual({
        offered: [],
        refused: [{ userId: 'user-1', reason: 'dnd' }],
      });
    });

    test('takes a user whose availability keeps changing under it for busy', async () => {
      const { service, store, beforeNextClaim, log, offers } = buildService();
      const interfere = async () => {
        await store.claim('user-1', 'CAother', null);
        await store.release('user-1', 'CAother');
        beforeNextClaim(interfere);
      };
      beforeNextClaim(interfere);

      await expect(
        service.offerCall(['user-1'], callFor('CAcall1')),
      ).resolves.toEqual({
        offered: [],
        refused: [{ userId: 'user-1', reason: 'busy' }],
      });
      expect(offers()).toEqual([]);
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1', attempts: CLAIM_ATTEMPTS }),
        expect.any(String),
      );
    });

    test('reads everybody it offers the call to in one trip', async () => {
      const { service, redis } = buildService({
        'user-1': ['socket-1a'],
        'user-2': ['socket-2'],
        'user-3': ['socket-3'],
      });

      await service.offerCall(
        ['user-1', 'user-2', 'user-3'],
        callFor('CAcall1'),
      );
      await settle();

      const reads = vi
        .mocked(redis.eval)
        .mock.calls.filter(([script]) => script === READ_AVAILABILITY_SCRIPT);
      // One for the offer, one to tell the three they are busy now.
      expect(reads).toHaveLength(2);
    });

    test('sends nothing to anybody when nobody can take it', async () => {
      const { service, to, presence } = buildService();

      await service.offerCall(['user-3'], callFor('CAcall1'));

      // `to([])` would address every socket there is.
      expect(to).not.toHaveBeenCalled();
      expect(presence.addCallParticipants).not.toHaveBeenCalled();
    });

    test('tells those it claimed, and only them, that they are busy now', async () => {
      const { service, availabilityEvents } = buildService();

      await service.offerCall(['user-1'], callFor('CAcall1'));
      await settle();

      expect(availabilityEvents()).toEqual([
        {
          to: ['socket-1a', 'socket-1b'],
          event: 'user_availability',
          payload: {
            userId: 'user-1',
            state: 'busy',
            revision: 1,
            doNotDisturbUntil: null,
          },
        },
      ]);
    });

    test('offers the call without waiting to tell the claimed users they are busy', async () => {
      const { service, store, offers } = buildService();
      // The notice gets stuck; the call must ring all the same.
      vi.spyOn(store, 'recordEligibility').mockReturnValue(
        new Promise(() => undefined),
      );

      const offer = await Promise.race([
        service.offerCall(['user-1'], callFor('CAcall1')),
        new Promise((resolve) => setTimeout(() => resolve('stuck'), 50)),
      ]);

      expect(offer).toEqual({ offered: ['user-1'], refused: [] });
      expect(offers()).toHaveLength(1);
    });
  });

  describe('a phone that can be rung', () => {
    test('a user with only a phone is offered the call, claimed for it, and rung through the API', async () => {
      const { service, offers, phoneRinger } = buildService(
        {},
        new Set(['user-3']),
      );

      const offer = await service.offerCall(
        ['user-3', 'user-4'],
        callFor('CAcall1'),
      );

      expect(offer).toEqual({
        offered: ['user-3'],
        refused: [{ userId: 'user-4', reason: 'offline' }],
      });
      expect(offers()).toEqual([]);
      expect(phoneRinger.ringPhones).toHaveBeenCalledExactlyOnceWith({
        userIds: ['user-3'],
        offeredAt: expect.any(String),
        call: callFor('CAcall1'),
      });
      const offeredAt = phoneRinger.ringPhones.mock.calls[0]?.[0].offeredAt;
      expect(new Date(offeredAt ?? '').toISOString()).toBe(offeredAt);
      await expect(
        service.offerCall(['user-3'], callFor('CAcall2')),
      ).resolves.toEqual({
        offered: [],
        refused: [{ userId: 'user-3', reason: 'busy' }],
      });
    });

    test('a user with a softphone and a phone gets the offer on both', async () => {
      const { service, offers, phoneRinger } = buildService(
        undefined,
        new Set(['user-1']),
      );

      await service.offerCall(['user-1', 'user-2'], callFor('CAcall1'));

      expect(offers()).toEqual([
        {
          to: ['socket-1a', 'socket-1b', 'socket-2'],
          event: 'incoming_call',
          payload: callFor('CAcall1'),
        },
      ]);
      expect(phoneRinger.ringPhones).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ userIds: ['user-1'] }),
      );
    });

    test('do not disturb and another call refuse a user with only a phone as they refuse anybody', async () => {
      const { service, phoneRinger } = buildService(
        {},
        new Set(['user-3', 'user-4']),
      );
      await service.setDoNotDisturb('user-3', { doNotDisturb: true });
      await service.occupy('CAother', ['user-4']);

      await expect(
        service.offerCall(['user-3', 'user-4'], callFor('CAcall1')),
      ).resolves.toEqual({
        offered: [],
        refused: [
          { userId: 'user-3', reason: 'dnd' },
          { userId: 'user-4', reason: 'busy' },
        ],
      });
      expect(phoneRinger.ringPhones).not.toHaveBeenCalled();
    });

    test('a second call reaches a user with only a phone by the rule it reaches a softphone by', async () => {
      const { service, phoneRinger } = buildService({}, new Set(['user-3']));
      await service.occupy('CAcall1', ['user-3']);

      await expect(
        service.offerCall(['user-3'], callFor('CAcall2'), {
          waitingBehind: new Map([['user-3', 'CAcall1']]),
        }),
      ).resolves.toEqual({ offered: ['user-3'], refused: [] });
      expect(phoneRinger.ringPhones).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ call: callFor('CAcall2') }),
      );

      await service.occupy('CAcall3', ['user-3']);
      await expect(
        service.offerCall(['user-3'], callFor('CAcall4'), {
          waitingBehind: new Map([['user-3', 'CAcall1']]),
        }),
      ).resolves.toEqual({
        offered: [],
        refused: [{ userId: 'user-3', reason: 'busy' }],
      });
    });

    test('asks the API once per offer, for every user offered it who has a phone', async () => {
      const { service, phoneRinger } = buildService(
        { 'user-1': ['socket-1a'], 'user-2': ['socket-2'] },
        new Set(['user-1', 'user-3', 'user-4', 'user-5']),
      );
      await service.setDoNotDisturb('user-5', { doNotDisturb: true });

      await service.offerCall(
        ['user-1', 'user-2', 'user-3', 'user-4', 'user-5'],
        callFor('CAcall1'),
      );

      expect(phoneRinger.ringPhones).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ userIds: ['user-1', 'user-3', 'user-4'] }),
      );
    });

    test('does not ask the API when nobody offered the call has a phone', async () => {
      const { service, phoneRinger, offers } = buildService();

      await service.offerCall(['user-1', 'user-2'], callFor('CAcall1'));

      expect(offers()).toHaveLength(1);
      expect(phoneRinger.ringPhones).not.toHaveBeenCalled();
    });

    test('asks in several requests when more users have a phone than one may name', async () => {
      const userIds = Array.from(
        { length: 2 * RING_PHONES_MAX_USERS + 1 },
        (_, index) => `user-p${index}`,
      );
      const { service, phoneRinger } = buildService({}, new Set(userIds));

      const offer = await service.offerCall(userIds, callFor('CAcall1'));

      expect(offer.offered).toEqual(userIds);
      const batches = phoneRinger.ringPhones.mock.calls.map(
        ([request]) => request,
      );
      expect(batches.map((batch) => batch.userIds)).toEqual([
        userIds.slice(0, RING_PHONES_MAX_USERS),
        userIds.slice(RING_PHONES_MAX_USERS, 2 * RING_PHONES_MAX_USERS),
        userIds.slice(2 * RING_PHONES_MAX_USERS),
      ]);
      expect(new Set(batches.map((batch) => batch.offeredAt)).size).toBe(1);
    });

    test('an API that fails changes nothing about the offer, and is only logged', async () => {
      const { service, phoneRinger, offers, log } = buildService(
        undefined,
        new Set(['user-1', 'user-3']),
      );
      phoneRinger.ringPhones.mockRejectedValue(new Error('API answered 503'));
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);

      try {
        await expect(
          service.offerCall(['user-1', 'user-3'], callFor('CAcall1')),
        ).resolves.toEqual({ offered: ['user-1', 'user-3'], refused: [] });
        await settle();
        await settle();

        expect(offers()).toHaveLength(1);
        expect(log.warn).toHaveBeenCalledWith(
          expect.objectContaining({
            conversationUuid: 'CAcall1',
            userIds: ['user-1', 'user-3'],
          }),
          'Failed to ask the API to ring phones for an offered call',
        );
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });

    test('a logger that throws while reporting the failure still leaves no unhandled rejection', async () => {
      const { service, phoneRinger, log } = buildService(
        undefined,
        new Set(['user-3']),
      );
      phoneRinger.ringPhones.mockRejectedValue(new Error('API answered 503'));
      vi.mocked(log.warn).mockImplementation(() => {
        throw new Error('The log is gone');
      });
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);

      try {
        await expect(
          service.offerCall(['user-3'], callFor('CAcall1')),
        ).resolves.toEqual({ offered: ['user-3'], refused: [] });
        await settle();
        await settle();

        expect(log.warn).toHaveBeenCalledWith(
          expect.objectContaining({ conversationUuid: 'CAcall1' }),
          'Failed to ask the API to ring phones for an offered call',
        );
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });

    test('an API that never answers does not hold the offer up', async () => {
      const { service, phoneRinger, offers } = buildService(
        undefined,
        new Set(['user-1', 'user-3']),
      );
      phoneRinger.ringPhones.mockReturnValue(new Promise(() => undefined));

      const offer = await Promise.race([
        service.offerCall(['user-1', 'user-3'], callFor('CAcall1')),
        new Promise((resolve) => setTimeout(() => resolve('stuck'), 50)),
      ]);

      expect(offer).toEqual({ offered: ['user-1', 'user-3'], refused: [] });
      expect(offers()).toHaveLength(1);
    });

    test('remembers a user offered the call on a phone alone, to tell them when it ends', async () => {
      const { service, presence, to } = buildService({}, new Set(['user-3']));

      await service.offerCall(['user-3'], callFor('CAcall1'));

      expect(presence.addCallParticipants).toHaveBeenCalledExactlyOnceWith(
        'CAcall1',
        ['user-3'],
      );
      // Still nothing for the sockets: `to([])` would address all of them.
      expect(to).not.toHaveBeenCalled();
    });

    test('the transfer picker and the user themselves read a user with only a phone as the offer does', async () => {
      const { service, withPhone } = buildService({}, new Set(['user-3']));

      await expect(
        service.availabilityOf(['user-3', 'user-4']),
      ).resolves.toEqual([
        { userId: 'user-3', state: 'available', revision: 0 },
        { userId: 'user-4', state: 'offline', revision: 0 },
      ]);
      await expect(service.ownAvailability('user-3')).resolves.toEqual({
        availability: { userId: 'user-3', state: 'available', revision: 0 },
        doNotDisturb: false,
        doNotDisturbUntil: null,
      });

      withPhone.delete('user-3');
      await expect(service.availabilityOf(['user-3'])).resolves.toEqual([
        { userId: 'user-3', state: 'offline', revision: 0 },
      ]);
    });

    test('a user with a phone stays free when their last softphone goes away, and keeps their time as free', async () => {
      const sockets: Record<string, string[]> = { 'user-1': ['socket-1a'] };
      const { service, store, clock } = buildService(
        sockets,
        new Set(['user-1']),
      );
      await service.connectionChanged('user-1');
      const freeSince = clock.now;

      clock.now += 60_000;
      sockets['user-1'] = [];
      await service.connectionChanged('user-1');

      await expect(store.read('user-1')).resolves.toMatchObject({
        revision: 2,
        availableSince: freeSince,
      });
      await expect(service.ownAvailability('user-1')).resolves.toMatchObject({
        availability: { state: 'available' },
      });
    });

    test('a user with only a phone is counted free from the end of their call', async () => {
      const { service, store, clock } = buildService({}, new Set(['user-3']));
      await service.offerCall(['user-3'], callFor('CAcall1'));
      await settle();
      await expect(store.read('user-3')).resolves.toMatchObject({
        availableSince: null,
      });

      clock.now += 60_000;
      await service.release('CAcall1', ['user-3']);

      await expect(store.read('user-3')).resolves.toMatchObject({
        availableSince: clock.now,
      });
    });

    test('reads who has a phone with the sockets, once for a whole offer', async () => {
      const { service, phones } = buildService();

      await service.offerCall(['user-1', 'user-2'], callFor('CAcall1'));
      await settle();

      // One for the offer, one to tell the two they are busy now.
      expect(phones.usersWithPhone.mock.calls).toEqual([
        [['user-1', 'user-2']],
        [['user-1', 'user-2']],
      ]);
    });
  });

  describe('claims', () => {
    test('a release frees the user for the next call and tells them', async () => {
      const { service, availabilityEvents } = buildService();
      await service.offerCall(['user-1', 'user-2'], callFor('CAcall1'));

      await service.release('CAcall1', ['user-2']);

      await expect(
        service.offerCall(['user-2'], callFor('CAcall2')),
      ).resolves.toMatchObject({ offered: ['user-2'] });
      expect(availabilityEvents()).toContainEqual({
        to: ['socket-2'],
        event: 'user_availability',
        payload: {
          userId: 'user-2',
          state: 'available',
          revision: 2,
          doNotDisturbUntil: null,
        },
      });
    });

    test('releasing a user the call does not hold tells nobody anything', async () => {
      const { service, availabilityEvents } = buildService();

      await service.release('CAcall1', ['user-1']);

      expect(availabilityEvents()).toEqual([]);
    });

    test('a user who dials out is claimed even with do not disturb on', async () => {
      const { service } = buildService();
      await service.setDoNotDisturb('user-1', { doNotDisturb: true });

      await service.occupy('CAout1', ['user-1']);
      await service.setDoNotDisturb('user-1', { doNotDisturb: false });

      await expect(service.availabilityOf(['user-1'])).resolves.toEqual([
        { userId: 'user-1', state: 'busy', revision: 3 },
      ]);
    });

    test('a claim whose release was lost frees the user within its lifetime', async () => {
      const { service, clock } = buildService();
      await service.offerCall(['user-1'], callFor('CAcall1'));

      clock.now += AVAILABILITY.CLAIM_LIFETIME_MS;

      await expect(
        service.offerCall(['user-1'], callFor('CAcall2')),
      ).resolves.toMatchObject({ offered: ['user-1'] });
    });

    test('a renewed claim keeps the user busy for as long as the call goes on', async () => {
      const { service, clock } = buildService();
      await service.offerCall(['user-1'], callFor('CAcall1'));

      for (let round = 0; round < 4; round += 1) {
        clock.now += AVAILABILITY.CLAIM_RENEW_INTERVAL_MS;
        await service.renew('CAcall1', ['user-1']);
      }

      await expect(
        service.offerCall(['user-1'], callFor('CAcall2')),
      ).resolves.toMatchObject({ offered: [] });
    });

    test('a renewal claims again a user still on the call whose claim ran out, and tells them', async () => {
      const { service, clock, availabilityEvents } = buildService();
      await service.offerCall(['user-1'], callFor('CAcall1'));
      // The controller was down for longer than a claim lasts.
      clock.now += 2 * AVAILABILITY.CLAIM_LIFETIME_MS;

      await service.renew('CAcall1', ['user-1']);

      await expect(
        service.offerCall(['user-1'], callFor('CAcall2')),
      ).resolves.toMatchObject({ offered: [] });
      expect(availabilityEvents().at(-1)).toEqual({
        to: ['socket-1a', 'socket-1b'],
        event: 'user_availability',
        payload: {
          userId: 'user-1',
          state: 'busy',
          revision: 2,
          doNotDisturbUntil: null,
        },
      });
    });

    test('a renewal of claims that still count tells nobody anything', async () => {
      const { service, clock, availabilityEvents } = buildService();
      await service.offerCall(['user-1'], callFor('CAcall1'));
      await settle();
      const told = availabilityEvents().length;

      clock.now += AVAILABILITY.CLAIM_RENEW_INTERVAL_MS;
      await service.renew('CAcall1', ['user-1']);

      expect(availabilityEvents()).toHaveLength(told);
    });

    test('claiming a user for a call they placed tells them once', async () => {
      const { service, availabilityEvents } = buildService();

      await service.occupy('CAout1', ['user-1']);
      await service.occupy('CAout1', ['user-1']);

      expect(availabilityEvents()).toEqual([
        {
          to: ['socket-1a', 'socket-1b'],
          event: 'user_availability',
          payload: {
            userId: 'user-1',
            state: 'busy',
            revision: 1,
            doNotDisturbUntil: null,
          },
        },
      ]);
    });
  });

  describe('connections', () => {
    test('a softphone connecting moves the revision on, tells the user, and starts their time as free', async () => {
      const sockets: Record<string, string[]> = {};
      const { service, store, clock, availabilityEvents } =
        buildService(sockets);

      sockets['user-1'] = ['socket-1a'];
      await service.connectionChanged('user-1');

      expect(availabilityEvents()).toEqual([
        {
          to: ['socket-1a'],
          event: 'user_availability',
          payload: {
            userId: 'user-1',
            state: 'available',
            revision: 1,
            doNotDisturbUntil: null,
          },
        },
      ]);
      await expect(store.read('user-1')).resolves.toMatchObject({
        availableSince: clock.now,
      });
    });

    test('the last softphone going away ends their time as free', async () => {
      const sockets: Record<string, string[]> = { 'user-1': ['socket-1a'] };
      const { service, store } = buildService(sockets);
      await service.connectionChanged('user-1');

      sockets['user-1'] = [];
      await service.connectionChanged('user-1');

      await expect(store.read('user-1')).resolves.toMatchObject({
        revision: 2,
        availableSince: null,
      });
    });

    test('an offer decided before the softphone went away takes nothing', async () => {
      const sockets: Record<string, string[]> = { 'user-1': ['socket-1a'] };
      const { service, beforeNextClaim, offers } = buildService(sockets);
      beforeNextClaim(async () => {
        sockets['user-1'] = [];
        await service.connectionChanged('user-1');
      });

      await expect(
        service.offerCall(['user-1'], callFor('CAcall1')),
      ).resolves.toEqual({
        offered: [],
        refused: [{ userId: 'user-1', reason: 'offline' }],
      });
      expect(offers()).toEqual([]);
    });
  });

  describe('do not disturb', () => {
    test('turning it on tells every softphone of the user and answers with where they stand', async () => {
      const { service, availabilityEvents } = buildService();

      await expect(
        service.setDoNotDisturb('user-1', { doNotDisturb: true }),
      ).resolves.toEqual({
        availability: { userId: 'user-1', state: 'dnd', revision: 1 },
        doNotDisturb: true,
        doNotDisturbUntil: null,
      });
      expect(availabilityEvents()).toEqual([
        {
          to: ['socket-1a', 'socket-1b'],
          event: 'user_availability',
          payload: {
            userId: 'user-1',
            state: 'dnd',
            revision: 1,
            doNotDisturbUntil: null,
          },
        },
      ]);
    });

    test('asking for what is already so tells nobody anything', async () => {
      const { service, availabilityEvents } = buildService();

      await service.setDoNotDisturb('user-1', { doNotDisturb: false });

      expect(availabilityEvents()).toEqual([]);
    });

    test('outlasts a call: once it ends, the user is still not disturbed', async () => {
      const { service } = buildService();
      await service.occupy('CAout1', ['user-1']);
      await service.setDoNotDisturb('user-1', { doNotDisturb: true });

      await service.release('CAout1', ['user-1']);

      await expect(service.ownAvailability('user-1')).resolves.toEqual({
        availability: { userId: 'user-1', state: 'dnd', revision: 3 },
        doNotDisturb: true,
        doNotDisturbUntil: null,
      });
    });

    test('is reported to a user whose softphone has not connected yet', async () => {
      const { service } = buildService({});
      await service.setDoNotDisturb('user-1', { doNotDisturb: true });

      await expect(service.ownAvailability('user-1')).resolves.toEqual({
        availability: { userId: 'user-1', state: 'offline', revision: 1 },
        doNotDisturb: true,
        doNotDisturbUntil: null,
      });
    });
  });

  describe('do not disturb for a while', () => {
    test('turned on for an hour, it tells the user and answers when it ends', async () => {
      const { service, availabilityEvents, clock } = buildService();
      const endsAt = new Date(clock.now + HOUR).toISOString();

      await expect(
        service.setDoNotDisturb('user-1', {
          doNotDisturb: true,
          duration: '1h',
        }),
      ).resolves.toEqual({
        availability: { userId: 'user-1', state: 'dnd', revision: 1 },
        doNotDisturb: true,
        doNotDisturbUntil: endsAt,
      });
      expect(availabilityEvents()).toEqual([
        {
          to: ['socket-1a', 'socket-1b'],
          event: 'user_availability',
          payload: {
            userId: 'user-1',
            state: 'dnd',
            revision: 1,
            doNotDisturbUntil: endsAt,
          },
        },
      ]);
    });

    test('choosing another duration while it is on tells the user the new end', async () => {
      const { service, availabilityEvents, clock } = buildService();
      await service.setDoNotDisturb('user-1', {
        doNotDisturb: true,
        duration: '1h',
      });
      clock.now += 5 * 60_000;

      await service.setDoNotDisturb('user-1', {
        doNotDisturb: true,
        duration: '30m',
      });

      expect(availabilityEvents().at(-1)?.payload).toEqual({
        userId: 'user-1',
        state: 'dnd',
        revision: 2,
        doNotDisturbUntil: new Date(clock.now + 30 * 60_000).toISOString(),
      });
    });

    test('an ended do not disturb holds no call back, though nothing turned it off yet', async () => {
      const { service, offers, clock } = buildService();
      await service.setDoNotDisturb('user-1', {
        doNotDisturb: true,
        duration: '30m',
      });
      clock.now += 30 * 60_000;

      await expect(
        service.offerCall(['user-1'], callFor('CAcall1')),
      ).resolves.toEqual({ offered: ['user-1'], refused: [] });
      expect(offers()).toHaveLength(1);
    });

    test('an ended do not disturb reads as off to the user and to the pickers', async () => {
      const { service, clock } = buildService();
      await service.setDoNotDisturb('user-1', {
        doNotDisturb: true,
        duration: '30m',
      });
      clock.now += 30 * 60_000;

      await expect(service.ownAvailability('user-1')).resolves.toEqual({
        availability: { userId: 'user-1', state: 'available', revision: 1 },
        doNotDisturb: false,
        doNotDisturbUntil: null,
      });
      await expect(service.availabilityOf(['user-1'])).resolves.toEqual([
        { userId: 'user-1', state: 'available', revision: 1 },
      ]);
    });

    test("when the end comes, the sweep turns it off and tells the user's softphones", async () => {
      const { service, availabilityEvents, clock } = buildService();
      await service.setDoNotDisturb('user-1', {
        doNotDisturb: true,
        duration: '1h',
      });
      await expect(service.endDoNotDisturbDue(10)).resolves.toBe(0);

      clock.now += HOUR;
      await expect(service.endDoNotDisturbDue(10)).resolves.toBe(1);

      expect(availabilityEvents().at(-1)).toEqual({
        to: ['socket-1a', 'socket-1b'],
        event: 'user_availability',
        payload: {
          userId: 'user-1',
          state: 'available',
          revision: 2,
          doNotDisturbUntil: null,
        },
      });
    });

    test('two sweeps at once tell the user once', async () => {
      const {
        service,
        availabilityEvents,
        clock,
        redis,
        presence,
        phones,
        phoneRinger,
        to,
        log,
      } = buildService();
      const otherInstance = new AvailabilityService({
        store: new AvailabilityStore(redis),
        presence,
        phones,
        phoneRinger,
        io: { to } as unknown as Pick<TypedSocketServer, 'to'>,
        log,
      });
      await service.setDoNotDisturb('user-1', {
        doNotDisturb: true,
        duration: '1h',
      });
      const before = availabilityEvents().length;
      clock.now += HOUR;

      const ended = await Promise.all([
        service.endDoNotDisturbDue(10),
        otherInstance.endDoNotDisturbDue(10),
      ]);

      expect(ended.sort()).toEqual([0, 1]);
      expect(availabilityEvents().slice(before)).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({ state: 'available', revision: 2 }),
        }),
      ]);
    });

    test("a user whose end was applied is told, even when another user's failed", async () => {
      const { service, store, availabilityEvents, clock } = buildService();
      await service.setDoNotDisturb('user-1', {
        doNotDisturb: true,
        duration: '30m',
      });
      await service.setDoNotDisturb('user-2', {
        doNotDisturb: true,
        duration: '1h',
      });
      clock.now += HOUR;
      const endDoNotDisturb = store.endDoNotDisturb.bind(store);
      vi.spyOn(store, 'endDoNotDisturb').mockImplementation(
        async (userId, endsAt) => {
          if (userId === 'user-1') throw new Error('Redis is away');
          return endDoNotDisturb(userId, endsAt);
        },
      );

      await expect(service.endDoNotDisturbDue(10)).rejects.toThrow(
        'Redis is away',
      );

      expect(availabilityEvents().at(-1)).toMatchObject({
        to: ['socket-2'],
        payload: { userId: 'user-2', state: 'available' },
      });
    });

    test('a do not disturb with no end is never swept', async () => {
      const { service, availabilityEvents, clock } = buildService();
      await service.setDoNotDisturb('user-1', { doNotDisturb: true });
      const before = availabilityEvents().length;

      clock.now += 8 * 24 * HOUR;

      await expect(service.endDoNotDisturbDue(10)).resolves.toBe(0);
      expect(availabilityEvents()).toHaveLength(before);
      await expect(service.ownAvailability('user-1')).resolves.toMatchObject({
        doNotDisturb: true,
      });
    });

    test('one turned off before its end tells nobody anything when the end comes', async () => {
      const { service, availabilityEvents, clock } = buildService();
      await service.setDoNotDisturb('user-1', {
        doNotDisturb: true,
        duration: '1h',
      });
      await service.setDoNotDisturb('user-1', { doNotDisturb: false });
      const before = availabilityEvents().length;

      clock.now += HOUR;

      await expect(service.endDoNotDisturbDue(10)).resolves.toBe(0);
      expect(availabilityEvents()).toHaveLength(before);
    });
  });

  test('reports where each user stands with the revision it was read at', async () => {
    const { service } = buildService();
    await service.occupy('CAcall1', ['user-2']);

    await expect(
      service.availabilityOf(['user-1', 'user-2', 'user-3', 'user-1']),
    ).resolves.toEqual([
      { userId: 'user-1', state: 'available', revision: 0 },
      { userId: 'user-2', state: 'busy', revision: 1 },
      { userId: 'user-3', state: 'offline', revision: 0 },
    ]);
  });

  test('remembers since when a user is free, until they no longer are', async () => {
    const { service, store, clock } = buildService();
    await service.occupy('CAcall1', ['user-1']);
    await service.release('CAcall1', ['user-1']);
    const freedAt = clock.now;

    clock.now += 60_000;
    await service.offerCall(['user-2'], callFor('CAcall2'));
    await expect(store.read('user-1')).resolves.toMatchObject({
      availableSince: freedAt,
    });

    await service.setDoNotDisturb('user-1', { doNotDisturb: true });
    await expect(store.read('user-1')).resolves.toMatchObject({
      availableSince: null,
    });

    clock.now += 60_000;
    await service.setDoNotDisturb('user-1', { doNotDisturb: false });
    await expect(store.read('user-1')).resolves.toMatchObject({
      availableSince: clock.now,
    });
  });
});
