import { AVAILABILITY } from '@repo/events';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createFakeLogger } from '../test/fake-logger.js';
import { SWEEP_BATCH, startDoNotDisturbSweep } from './do-not-disturb-sweep.js';

const INTERVAL = AVAILABILITY.DO_NOT_DISTURB_SWEEP_INTERVAL_MS;

describe('startDoNotDisturbSweep', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('sweeps at start, then once per interval until stopped', async () => {
    const availability = { endDoNotDisturbDue: vi.fn(async () => 0) };
    const sweep = startDoNotDisturbSweep({
      availability,
      log: createFakeLogger(),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(availability.endDoNotDisturbDue).toHaveBeenCalledExactlyOnceWith(
      SWEEP_BATCH,
    );

    await vi.advanceTimersByTimeAsync(2 * INTERVAL);
    expect(availability.endDoNotDisturbDue).toHaveBeenCalledTimes(3);

    sweep.stop();
    await vi.advanceTimersByTimeAsync(3 * INTERVAL);
    expect(availability.endDoNotDisturbDue).toHaveBeenCalledTimes(3);
  });

  test('an end is noticed well within 30 seconds of it', () => {
    expect(2 * INTERVAL).toBeLessThan(30_000);
  });

  test('a sweep that fails is logged and the next one tries again', async () => {
    const availability = {
      endDoNotDisturbDue: vi
        .fn<(limit: number) => Promise<number>>()
        .mockRejectedValueOnce(new Error('Redis is away'))
        .mockResolvedValue(1),
    };
    const log = createFakeLogger();
    const sweep = startDoNotDisturbSweep({ availability, log });
    await vi.advanceTimersByTimeAsync(0);
    expect(log.warn).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(availability.endDoNotDisturbDue).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledOnce();
    sweep.stop();
  });

  test('a sweep slower than the interval is not joined by another', async () => {
    let finish: (ended: number) => void = () => undefined;
    const availability = {
      endDoNotDisturbDue: vi.fn(
        () =>
          new Promise<number>((resolve) => {
            finish = resolve;
          }),
      ),
    };
    const sweep = startDoNotDisturbSweep({
      availability,
      log: createFakeLogger(),
    });

    await vi.advanceTimersByTimeAsync(2 * INTERVAL);
    expect(availability.endDoNotDisturbDue).toHaveBeenCalledOnce();

    finish(0);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(availability.endDoNotDisturbDue).toHaveBeenCalledTimes(2);
    sweep.stop();
  });
});
