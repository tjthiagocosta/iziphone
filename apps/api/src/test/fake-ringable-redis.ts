import type { Redis } from 'ioredis';
import { vi } from 'vitest';
import { partialFake } from './partial-fake.js';

type Command = [name: 'del' | 'sadd' | 'pexpire', ...args: (string | number)[]];

/**
 * Enough of Redis's `MULTI` for the ringable phones set: `DEL`, `SADD` and
 * `PEXPIRE` queued on a transaction and applied together at `EXEC`, so a test
 * can read the set as a reader would after each rewrite, and see each
 * rewrite's commands. `failNext` makes the next `EXEC` reject.
 */
export function fakeRingableRedis() {
  const sets = new Map<string, Set<string>>();
  const lifetimes = new Map<string, number>();
  const transactions: Command[][] = [];
  let failure: Error | null = null;

  const apply = ([name, key, ...args]: Command) => {
    const at = String(key);
    if (name === 'del') {
      sets.delete(at);
      lifetimes.delete(at);
    } else if (name === 'sadd') {
      const members = sets.get(at) ?? new Set<string>();
      for (const member of args) members.add(String(member));
      sets.set(at, members);
    } else {
      lifetimes.set(at, Number(args[0]));
    }
  };

  const multi = vi.fn(() => {
    const queued: Command[] = [];
    const transaction = {
      del(key: string) {
        queued.push(['del', key]);
        return transaction;
      },
      sadd(key: string, ...members: string[]) {
        queued.push(['sadd', key, ...members]);
        return transaction;
      },
      pexpire(key: string, milliseconds: number) {
        queued.push(['pexpire', key, milliseconds]);
        return transaction;
      },
      async exec() {
        if (failure) {
          const error = failure;
          failure = null;
          throw error;
        }
        transactions.push(queued);
        for (const command of queued) apply(command);
        return queued.map(() => [null, 1] as const);
      },
    };
    return transaction;
  });

  return {
    redis: partialFake<Redis>({ multi }),
    multi,
    transactions,
    /** The set's members, sorted; null when the key is absent. */
    members(key: string): string[] | null {
      const members = sets.get(key);
      return members ? [...members].sort() : null;
    },
    lifetimeMs(key: string): number | null {
      return lifetimes.get(key) ?? null;
    },
    failNext(error: Error) {
      failure = error;
    },
  };
}
