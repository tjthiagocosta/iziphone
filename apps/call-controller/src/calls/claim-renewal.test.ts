import { AVAILABILITY } from '@repo/events';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createFakeLogger } from '../test/fake-logger.js';
import {
  RECONCILE_EVERY_ROUNDS,
  STOP_DEADLINE_MS,
  startClaimRenewal,
} from './claim-renewal.js';

const INTERVAL = AVAILABILITY.CLAIM_RENEW_INTERVAL_MS;

function buildFlow() {
  return {
    renewClaims: vi.fn(async () => undefined),
    reconcileWithTwilio: vi.fn(async (_signal?: AbortSignal) => undefined),
    endRingsDue: vi.fn(async () => undefined),
  };
}

/** A reconciliation that ends only once it is told to stop, and records how. */
function stuckUntilStopped() {
  const stops: string[] = [];
  const reconcile = (signal?: AbortSignal) =>
    new Promise<undefined>((resolve) => {
      signal?.addEventListener('abort', () => {
        stops.push('reconciliation stopped');
        resolve(undefined);
      });
    });
  return { reconcile, stops };
}

/**
 * The calls' Redis as the renewal sees it, shared by every controller
 * instance a test starts. The lock lapses on the faked clock.
 */
function buildTelephony() {
  let lock: { holder: string; until: number } | undefined;
  return {
    /** Who holds the reconcile lock now, if anybody. */
    lockHolder: () =>
      lock && lock.until > Date.now() ? lock.holder : undefined,
    restoreLiveCalls: vi.fn(async () => 0),
    takeReconcileLock: vi.fn(async (holder: string, ttlMs: number) => {
      if (lock && lock.until > Date.now()) {
        return false;
      }
      lock = { holder, until: Date.now() + ttlMs };
      return true;
    }),
    releaseReconcileLock: vi.fn(async (holder: string) => {
      if (lock?.holder === holder) {
        lock = undefined;
      }
    }),
  };
}

describe('startClaimRenewal', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('runs a round at start, then one per interval until stopped', async () => {
    const flow = buildFlow();
    const renewal = startClaimRenewal({
      flow,
      telephony: buildTelephony(),
      log: createFakeLogger(),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(flow.renewClaims).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(INTERVAL);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(flow.renewClaims).toHaveBeenCalledTimes(3);

    await renewal.stop();
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(flow.renewClaims).toHaveBeenCalledTimes(3);
  });

  test('asks Twilio about the calls in the round at start, and every tenth round after', async () => {
    const flow = buildFlow();
    const rounds: number[] = [];
    flow.reconcileWithTwilio.mockImplementation(async () => {
      rounds.push(flow.renewClaims.mock.calls.length - 1);
    });
    const renewal = startClaimRenewal({
      flow,
      telephony: buildTelephony(),
      log: createFakeLogger(),
    });

    await vi.advanceTimersByTimeAsync(2 * RECONCILE_EVERY_ROUNDS * INTERVAL);
    await renewal.stop();

    expect(rounds).toEqual([
      0,
      RECONCILE_EVERY_ROUNDS,
      2 * RECONCILE_EVERY_ROUNDS,
    ]);
  });

  test('renews the calls before asking Twilio about them', async () => {
    const flow = buildFlow();
    const renewal = startClaimRenewal({
      flow,
      telephony: buildTelephony(),
      log: createFakeLogger(),
    });
    await vi.advanceTimersByTimeAsync(0);
    await renewal.stop();

    const [renewed] = flow.renewClaims.mock.invocationCallOrder;
    const [reconciled] = flow.reconcileWithTwilio.mock.invocationCallOrder;
    expect(renewed).toBeLessThan(reconciled ?? 0);
  });

  test('keeps renewing, well within a claim lifetime, while Twilio never answers', async () => {
    const flow = buildFlow();
    flow.reconcileWithTwilio.mockImplementation(stuckUntilStopped().reconcile);
    const renewals: number[] = [];
    flow.renewClaims.mockImplementation(async () => {
      renewals.push(Date.now());
    });
    const renewal = startClaimRenewal({
      flow,
      telephony: buildTelephony(),
      log: createFakeLogger(),
    });

    await vi.advanceTimersByTimeAsync(2 * RECONCILE_EVERY_ROUNDS * INTERVAL);
    await renewal.stop();

    expect(renewals).toHaveLength(2 * RECONCILE_EVERY_ROUNDS + 1);
    const gaps = renewals
      .slice(1)
      .map((at, index) => at - (renewals[index] ?? 0));
    expect(Math.max(...gaps)).toBeLessThan(AVAILABILITY.CLAIM_LIFETIME_MS);
    // Nor is a second reconciliation piled on the one that is stuck.
    expect(flow.reconcileWithTwilio).toHaveBeenCalledOnce();
  });

  test('does not start a round while the previous one is still going', async () => {
    let finish: () => void = () => undefined;
    const flow = buildFlow();
    flow.renewClaims.mockImplementation(
      () =>
        new Promise<undefined>((resolve) => {
          finish = () => resolve(undefined);
        }),
    );
    const renewal = startClaimRenewal({
      flow,
      telephony: buildTelephony(),
      log: createFakeLogger(),
      intervalMs: 1000,
    });

    await vi.advanceTimersByTimeAsync(3000);
    expect(flow.renewClaims).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(1000);
    expect(flow.renewClaims).toHaveBeenCalledTimes(2);
    await renewal.stop();
  });

  test('keeps going after a round that failed', async () => {
    const log = createFakeLogger();
    const flow = buildFlow();
    flow.renewClaims.mockRejectedValueOnce(new Error('Redis is away'));
    const renewal = startClaimRenewal({
      flow,
      telephony: buildTelephony(),
      log,
      intervalMs: 1000,
    });

    await vi.advanceTimersByTimeAsync(1000);

    expect(flow.renewClaims).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledOnce();
    await renewal.stop();
  });

  test('ends the rings that ran out every round, after the claims are renewed', async () => {
    const flow = buildFlow();
    const order: string[] = [];
    flow.renewClaims.mockImplementation(async () => {
      order.push('renew');
    });
    flow.endRingsDue.mockImplementation(async () => {
      order.push('rings');
    });
    const renewal = startClaimRenewal({
      flow,
      telephony: buildTelephony(),
      log: createFakeLogger(),
      intervalMs: 1000,
    });

    await vi.advanceTimersByTimeAsync(1000);
    await renewal.stop();

    expect(order).toEqual(['renew', 'rings', 'renew', 'rings']);
  });

  test('a round whose renewal failed still ends the rings that ran out', async () => {
    const flow = buildFlow();
    flow.renewClaims.mockRejectedValueOnce(new Error('Redis is away'));
    const renewal = startClaimRenewal({
      flow,
      telephony: buildTelephony(),
      log: createFakeLogger(),
      intervalMs: 1000,
    });

    await vi.advanceTimersByTimeAsync(0);
    await renewal.stop();

    expect(flow.endRingsDue).toHaveBeenCalledOnce();
  });

  test('a round that could not end the rings says so and the next one goes on', async () => {
    const log = createFakeLogger();
    const flow = buildFlow();
    flow.endRingsDue.mockRejectedValueOnce(new Error('Redis is away'));
    const renewal = startClaimRenewal({
      flow,
      telephony: buildTelephony(),
      log,
      intervalMs: 1000,
    });

    await vi.advanceTimersByTimeAsync(1000);
    await renewal.stop();

    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      { err: expect.any(Error) },
      'Failed to end the rings that ran out',
    );
    expect(flow.renewClaims).toHaveBeenCalledTimes(2);
    expect(flow.endRingsDue).toHaveBeenCalledTimes(2);
  });

  test('asks Twilio again at the next due round after a reconciliation that failed', async () => {
    const log = createFakeLogger();
    const flow = buildFlow();
    flow.reconcileWithTwilio.mockRejectedValueOnce(new Error('Twilio is away'));
    const renewal = startClaimRenewal({
      flow,
      telephony: buildTelephony(),
      log,
    });

    await vi.advanceTimersByTimeAsync(RECONCILE_EVERY_ROUNDS * INTERVAL);
    await renewal.stop();

    expect(log.warn).toHaveBeenCalledOnce();
    expect(flow.reconcileWithTwilio).toHaveBeenCalledTimes(2);
    expect(flow.renewClaims).toHaveBeenCalledTimes(RECONCILE_EVERY_ROUNDS + 1);
  });

  describe('stopping', () => {
    test('tells the reconciliation under way to stop, and gives the lock up after it', async () => {
      const flow = buildFlow();
      const telephony = buildTelephony();
      const stuck = stuckUntilStopped();
      flow.reconcileWithTwilio.mockImplementation(stuck.reconcile);
      telephony.releaseReconcileLock.mockImplementation(async () => {
        stuck.stops.push('lock given up');
      });
      const renewal = startClaimRenewal({
        flow,
        telephony,
        log: createFakeLogger(),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(flow.reconcileWithTwilio).toHaveBeenCalledOnce();

      await renewal.stop();

      expect(stuck.stops).toEqual(['reconciliation stopped', 'lock given up']);
    });

    test('does not return while a call the reconciliation started is still being handled', async () => {
      const flow = buildFlow();
      let finishCall: () => void = () => undefined;
      flow.reconcileWithTwilio.mockImplementation(
        () =>
          new Promise<undefined>((resolve) => {
            finishCall = () => resolve(undefined);
          }),
      );
      const telephony = buildTelephony();
      const renewal = startClaimRenewal({
        flow,
        telephony,
        log: createFakeLogger(),
      });
      await vi.advanceTimersByTimeAsync(0);

      let stopped = false;
      const stopping = renewal.stop().then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped).toBe(false);
      expect(telephony.lockHolder()).toBeDefined();

      finishCall();
      await stopping;
      expect(telephony.lockHolder()).toBeUndefined();
    });

    test('gives the lock up at the deadline when a call the reconciliation started is never done', async () => {
      const flow = buildFlow();
      flow.reconcileWithTwilio.mockImplementation(
        () => new Promise<undefined>(() => undefined),
      );
      const telephony = buildTelephony();
      const log = createFakeLogger();
      const renewal = startClaimRenewal({ flow, telephony, log });
      await vi.advanceTimersByTimeAsync(0);

      let stopped = false;
      const stopping = renewal.stop().then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(STOP_DEADLINE_MS - 1);
      expect(stopped).toBe(false);
      expect(telephony.lockHolder()).toBeDefined();

      await vi.advanceTimersByTimeAsync(1);
      await stopping;
      expect(telephony.lockHolder()).toBeUndefined();
      expect(vi.mocked(log.warn)).toHaveBeenCalledWith(
        { deadlineMs: STOP_DEADLINE_MS },
        expect.stringContaining('the next one covers what it can'),
      );
    });

    test('a stop while the lock is being taken starts no call and still gives the lock up', async () => {
      const flow = buildFlow();
      const telephony = buildTelephony();
      const take = telephony.takeReconcileLock.getMockImplementation();
      if (!take) {
        throw new Error('The fake telephony must take the lock');
      }
      let grant: () => void = () => undefined;
      telephony.takeReconcileLock.mockImplementationOnce(
        (holder, ttlMs) =>
          new Promise<boolean>((resolve) => {
            grant = () => resolve(take(holder, ttlMs));
          }),
      );
      const renewal = startClaimRenewal({
        flow,
        telephony,
        log: createFakeLogger(),
      });
      await vi.advanceTimersByTimeAsync(0);

      const stopping = renewal.stop();
      grant();
      await stopping;

      expect(flow.reconcileWithTwilio).toHaveBeenCalledOnce();
      expect(flow.reconcileWithTwilio.mock.calls[0]?.[0]?.aborted).toBe(true);
      expect(telephony.lockHolder()).toBeUndefined();
    });
  });

  describe('with several controller instances', () => {
    test('only the one holding the lock asks Twilio, and another asks once it lapses', async () => {
      const telephony = buildTelephony();
      const first = buildFlow();
      const second = buildFlow();
      const renewals = [
        startClaimRenewal({ flow: first, telephony, log: createFakeLogger() }),
        startClaimRenewal({ flow: second, telephony, log: createFakeLogger() }),
      ];

      await vi.advanceTimersByTimeAsync(0);
      expect(first.reconcileWithTwilio).toHaveBeenCalledOnce();
      expect(second.reconcileWithTwilio).not.toHaveBeenCalled();

      // The second stays due, and tries every round until the lock lapses.
      await vi.advanceTimersByTimeAsync(RECONCILE_EVERY_ROUNDS * INTERVAL);
      expect(second.reconcileWithTwilio).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(RECONCILE_EVERY_ROUNDS * INTERVAL);
      await Promise.all(renewals.map((renewal) => renewal.stop()));

      // Once per period between them, not once per period each.
      expect(
        first.reconcileWithTwilio.mock.calls.length +
          second.reconcileWithTwilio.mock.calls.length,
      ).toBe(3);
      // Every instance renews every round, whoever holds the lock.
      expect(first.renewClaims).toHaveBeenCalledTimes(
        2 * RECONCILE_EVERY_ROUNDS + 1,
      );
      expect(second.renewClaims).toHaveBeenCalledTimes(
        2 * RECONCILE_EVERY_ROUNDS + 1,
      );
    });

    test('an instance that stops gives the lock up, so the next one asks Twilio at once', async () => {
      const telephony = buildTelephony();
      const leaving = startClaimRenewal({
        flow: buildFlow(),
        telephony,
        log: createFakeLogger(),
      });
      await vi.advanceTimersByTimeAsync(0);
      await leaving.stop();

      const flow = buildFlow();
      const arriving = startClaimRenewal({
        flow,
        telephony,
        log: createFakeLogger(),
      });
      await vi.advanceTimersByTimeAsync(0);
      await arriving.stop();

      expect(flow.reconcileWithTwilio).toHaveBeenCalledOnce();
    });
  });

  describe('calls missing from the live set', () => {
    test('are looked for once, before the first renewal', async () => {
      const flow = buildFlow();
      const telephony = buildTelephony();
      const renewal = startClaimRenewal({
        flow,
        telephony,
        log: createFakeLogger(),
      });

      await vi.advanceTimersByTimeAsync(2 * INTERVAL);
      await renewal.stop();

      expect(telephony.restoreLiveCalls).toHaveBeenCalledOnce();
      const [looked] = telephony.restoreLiveCalls.mock.invocationCallOrder;
      const [renewed] = flow.renewClaims.mock.invocationCallOrder;
      expect(looked).toBeLessThan(renewed ?? 0);
    });

    test('are looked for again next round when the look failed, and the renewal goes on', async () => {
      const flow = buildFlow();
      const telephony = buildTelephony();
      telephony.restoreLiveCalls.mockRejectedValueOnce(
        new Error('Redis is away'),
      );
      const renewal = startClaimRenewal({
        flow,
        telephony,
        log: createFakeLogger(),
      });

      await vi.advanceTimersByTimeAsync(2 * INTERVAL);
      await renewal.stop();

      expect(telephony.restoreLiveCalls).toHaveBeenCalledTimes(2);
      expect(flow.renewClaims).toHaveBeenCalledTimes(3);
    });
  });
});
