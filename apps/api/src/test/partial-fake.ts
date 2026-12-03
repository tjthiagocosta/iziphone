/**
 * The part of a dependency a test stands in for: any member may be left
 * out, a nested object is either the real thing or a partial fake of its
 * own, and a method may be any function. Methods are not held to their real
 * signatures because a Prisma query is generic over its arguments and
 * returns a `PrismaPromise`, which a `vi.fn()` resolving to a plain row can
 * never be. A member the dependency lacks is caught only in an object
 * literal written where the `PartialFake` is expected; a fake built in a
 * variable first can carry a misspelled member beside a correct one.
 */
export type PartialFake<T> = {
  [K in keyof T]?: T[K] extends (...args: never[]) => unknown
    ? (...args: never[]) => unknown
    : T[K] | PartialFake<T[K]>;
};

/**
 * Hands a partial fake to code typed against the whole dependency. The one
 * place a test double is cast: what the fake leaves out throws when called,
 * which is how a test learns it reached further than it meant to.
 */
export function partialFake<T>(fake: PartialFake<T>): T {
  return fake as unknown as T;
}
