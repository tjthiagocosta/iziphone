import { createHash } from 'node:crypto';
import type { OpenHoursRoutingType } from '@repo/dto';

/*
 * The order a department call rings its members in, when it rings them one
 * at a time. Fixed order always starts with the first member. Round robin
 * starts each call one member further on than the call before it, in a
 * rotation over the department's whole member order. Longest idle starts
 * with whoever has been off a call the longest. Every order rings each
 * member at most once per call and leaves out the members an admin made
 * inactive; who cannot be rung right now (offline, do not disturb, busy) is
 * skipped when their turn comes, not here.
 *
 * Everything here is a decision. The rotation and the end of each member's
 * last call are kept in Redis by `RingOrderStore`.
 */

/** The ring orders that ring one member at a time. */
export type OneAtATime = Exclude<OpenHoursRoutingType, 'SIMULTANEOUS'>;

/** Whether a ring order rings one member at a time. */
export function ringsOneAtATime(
  strategy: OpenHoursRoutingType | undefined,
): strategy is OneAtATime {
  return (
    strategy === 'FIXED_ORDER' ||
    strategy === 'ROUND_ROBIN' ||
    strategy === 'LONGEST_IDLE'
  );
}

/**
 * Where a department's round robin stands: the members it rotates over, as a
 * fingerprint of their ids in member order, and the rank (from 0) the next
 * call starts with.
 */
export interface Rotation {
  members: string;
  next: number;
}

/**
 * The fingerprint of a member order. It changes when a member is added,
 * removed or moved, and only then: who is active is not part of it.
 */
export function memberOrderFingerprint(memberOrder: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify(memberOrder))
    .digest('base64url');
}

/**
 * A call reached a round-robin department's ring: the rank (from 0) in the
 * member order it starts with, and the rotation to keep for the call after
 * it. A rotation over another member order than this one, or none, starts
 * again from the first member.
 */
export function takeRoundRobinTurn(
  stored: Rotation | null,
  memberOrder: readonly string[],
): { start: number; rotation: Rotation } {
  const members = memberOrderFingerprint(memberOrder);
  const count = memberOrder.length;
  const start =
    stored && stored.members === members && count > 0 ? stored.next % count : 0;
  return {
    start,
    rotation: { members, next: count > 0 ? (start + 1) % count : 0 },
  };
}

/**
 * The members a round-robin call rings, in turn: the member order from
 * `start` on, wrapping round, keeping only those the call may ring.
 */
export function roundRobinQueue(
  memberOrder: readonly string[],
  ringable: readonly string[],
  start: number,
): string[] {
  const rung = new Set(ringable);
  const from = memberOrder.length > 0 ? start % memberOrder.length : 0;
  return unique(
    [...memberOrder.slice(from), ...memberOrder.slice(0, from)].filter(
      (userId) => rung.has(userId),
    ),
  );
}

/**
 * The members a longest-idle call rings, in turn: whoever's last call ended
 * the earliest first, and before them everybody with no call on record.
 * Members who tie keep the order they were given in, the member order;
 * otherwise it plays no part. `lastCallEnds` maps a member to when their last
 * call ended, in ms on Redis's clock.
 */
export function longestIdleQueue(
  ringable: readonly string[],
  lastCallEnds: ReadonlyMap<string, number>,
): string[] {
  const idleSince = (userId: string) =>
    lastCallEnds.get(userId) ?? Number.NEGATIVE_INFINITY;
  // `sort` is stable, which is what keeps the member order between ties.
  return unique(ringable).sort((left, right) => {
    const [since, otherSince] = [idleSince(left), idleSince(right)];
    return since === otherSince ? 0 : since < otherSince ? -1 : 1;
  });
}

function unique(userIds: readonly string[]): string[] {
  return [...new Set(userIds)];
}
