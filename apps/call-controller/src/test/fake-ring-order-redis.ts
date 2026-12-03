import type { Redis } from 'ioredis';
import { vi } from 'vitest';
import {
  READ_CALL_ENDS_SCRIPT,
  READ_ROTATION_SCRIPT,
  RECORD_CALL_ENDS_SCRIPT,
  WRITE_ROTATION_SCRIPT,
} from '../routing/ring-order-store.js';

/*
 * The ring order scripts as Redis runs them, each all at once, on strings
 * held in memory, with a clock of its own that the test moves: TIME reports
 * it. Every call is answered after the caller has let go, as a real round
 * trip is, so two calls that run together interleave.
 */

export function createFakeRingOrderRedis() {
  const clock = { now: Date.parse('2026-09-23T12:00:00.000Z') };
  const strings = new Map<string, string>();

  const scripts = new Map<string, (keys: string[], args: string[]) => unknown>([
    [READ_ROTATION_SCRIPT, ([key = '']) => strings.get(key) ?? null],
    [
      WRITE_ROTATION_SCRIPT,
      ([key = ''], [expected = '', rotation = '']) => {
        if ((strings.get(key) ?? '') !== expected) {
          return 0;
        }
        strings.set(key, rotation);
        return 1;
      },
    ],
    [
      RECORD_CALL_ENDS_SCRIPT,
      (keys) => {
        for (const key of keys) strings.set(key, String(clock.now));
        return String(clock.now);
      },
    ],
    [
      READ_CALL_ENDS_SCRIPT,
      (keys) => keys.map((key) => strings.get(key) ?? ''),
    ],
  ]);

  const redis = {
    eval: vi.fn(
      async (
        script: string,
        numberOfKeys: number,
        ...rest: Array<string | number>
      ) => {
        const run = scripts.get(script);
        if (!run) {
          throw new Error('The fake Redis does not know this script');
        }
        // A round trip's worth of waiting, without a timer a test may fake.
        await Promise.resolve();
        const values = rest.map(String);
        return run(values.slice(0, numberOfKeys), values.slice(numberOfKeys));
      },
    ),
  };

  return { redis: redis as unknown as Redis, clock, strings };
}
