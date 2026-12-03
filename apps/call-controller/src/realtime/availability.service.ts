import {
  DO_NOT_DISTURB_DURATION_MS,
  type DoNotDisturb,
  type IncomingCall,
  type OwnAvailabilityResponse,
  RING_PHONES_MAX_USERS,
  type UnavailableReason,
  type UserAvailability,
} from '@repo/dto';
import type { FastifyBaseLogger } from 'fastify';
import type { CallOffer, CallOfferOptions } from '../calls/index.js';
import {
  type AvailabilityFacts,
  decideAvailability,
} from './availability-rule.js';
import type {
  AvailabilityStore,
  StoredAvailability,
} from './availability-store.js';
import type { PhoneRinger } from './phone-ringer.js';
import type { PresenceService } from './presence.service.js';
import type { RingablePhones } from './ringable-phones.js';
import type { TypedSocketServer } from './socket-server.js';

/*
 * Who can be offered a call, and offering it: the rule applied to what can
 * ring the user (their sockets and a phone), do not disturb and claims, then
 * the claim taken at the revision the rule was applied to, so that two calls
 * deciding at once cannot both take one free user. A user whose availability
 * changed hears of it on their own softphones, and on nobody else's.
 *
 * The store is always read before the sockets. A softphone connecting or
 * going away moves the revision on once presence has changed, so a decision
 * read the other way round could pair an old connection with the revision
 * that already counts its change, and a claim taken at it would stand.
 *
 * Whether a user has a phone is read from a set the API rewrites every few
 * seconds (`RINGABLE_PHONES`), and it does not move the revision. A decision
 * can therefore act on a phone fact up to a refresh old: a phone signed out
 * seconds ago is still offered a call, which rings nothing and runs out its
 * ring, and one registered seconds ago is not offered it yet. That is
 * accepted rather than tying the API's writes to the revision.
 */

/**
 * How many times an offer reads a user again when their revision moved
 * between the read and the claim. Past it the user is taken for busy: their
 * availability is changing faster than the offer can settle, which only
 * other calls reaching for them at the same moment can explain.
 */
export const CLAIM_ATTEMPTS = 5;

export interface AvailabilityServiceDependencies {
  store: AvailabilityStore;
  presence: Pick<PresenceService, 'socketIdsOf' | 'addCallParticipants'>;
  phones: RingablePhones;
  /** Asks the API to ring the phones of users an offer reached. */
  phoneRinger: PhoneRinger;
  io: Pick<TypedSocketServer, 'to'>;
  log: FastifyBaseLogger;
}

type ClaimOutcome =
  | { state: 'available'; socketIds: string[]; phone: boolean; added: boolean }
  | { state: UnavailableReason };

export class AvailabilityService {
  constructor(private readonly deps: AvailabilityServiceDependencies) {}

  /**
   * Offer the call to those users who can take it, claiming each one first:
   * on every connected softphone of theirs, and by a push to their phones.
   * A user the call already claims is offered it again. A user named in
   * `waitingBehind` may be on that one call too.
   */
  async offerCall(
    userIds: string[],
    call: IncomingCall,
    options?: CallOfferOptions,
  ): Promise<CallOffer> {
    const { store, presence, io } = this.deps;
    const { conversationUuid } = call;

    const unique = [...new Set(userIds)];
    const stored = await store.readMany(unique);
    const reach = await this.reachOf(unique);
    const outcomes = await Promise.all(
      stored.map(async (user) => ({
        userId: user.userId,
        outcome: await this.claimIfAvailable(
          user,
          reach(user.userId),
          conversationUuid,
          options?.waitingBehind?.get(user.userId),
        ),
      })),
    );

    const offer: CallOffer = { offered: [], refused: [] };
    const socketIds: string[] = [];
    const withPhone: string[] = [];
    const claimed: string[] = [];
    for (const { userId, outcome } of outcomes) {
      if (outcome.state !== 'available') {
        offer.refused.push({ userId, reason: outcome.state });
        continue;
      }
      offer.offered.push(userId);
      socketIds.push(...outcome.socketIds);
      if (outcome.phone) {
        withPhone.push(userId);
      }
      if (outcome.added) {
        claimed.push(userId);
      }
    }

    // For everybody offered, socket or not: a phone that connects after the
    // push woke it must still hear that the call ended.
    if (offer.offered.length > 0) {
      await presence.addCallParticipants(conversationUuid, offer.offered);
    }
    // Checked on the sockets, not the users: `to([])` addresses every socket
    // there is, so an empty list must never get as far as the emit.
    if (socketIds.length > 0) {
      io.to(socketIds).emit('incoming_call', call);
    }

    // Neither is waited for: the offer stands as soon as the claims do.
    // Telling the claimed users they are busy now is a notice, which reads
    // their state when it goes out and deals with its own failure; a slow or
    // failing API must never hold up or fail the ring on a softphone.
    // `ringPhones` logs its own failures; only the logger throwing can get
    // past it, and then there is nowhere left to report it. Swallowed so a
    // ring nobody waits for can never become an unhandled rejection.
    void this.ringPhones(withPhone, call).catch(() => undefined);
    void this.announceAll(claimed);
    return offer;
  }

  /** Claim users for a call they placed, whatever their availability. */
  async occupy(conversationUuid: string, userIds: string[]): Promise<void> {
    const claims = await Promise.all(
      [...new Set(userIds)].map(async (userId) => ({
        userId,
        claim: await this.deps.store.claim(userId, conversationUuid, null),
      })),
    );
    await this.announceAll(
      claims.filter(({ claim }) => claim?.added).map(({ userId }) => userId),
    );
  }

  async release(conversationUuid: string, userIds: string[]): Promise<void> {
    const releases = await Promise.all(
      [...new Set(userIds)].map(async (userId) => ({
        userId,
        revision: await this.deps.store.release(userId, conversationUuid),
      })),
    );
    await this.announceAll(
      releases
        .filter(({ revision }) => revision !== null)
        .map(({ userId }) => userId),
    );
  }

  /**
   * Keep the call's claims on these users from running out, and claim again
   * those whose claim already ran out, telling them they are busy again.
   */
  async renew(conversationUuid: string, userIds: string[]): Promise<void> {
    const restored = await this.deps.store.renew(conversationUuid, [
      ...new Set(userIds),
    ]);
    await this.announceAll(restored);
  }

  /**
   * One of the user's softphones connected or went away. Their revision moves
   * on, so an offer decided on the connection before it takes nothing, and
   * they hear where they stand now.
   */
  async connectionChanged(userId: string): Promise<void> {
    await this.deps.store.markChanged(userId);
    await this.announceAll([userId]);
  }

  /** Where each of these users stands now, for the transfer picker. */
  async availabilityOf(userIds: string[]): Promise<UserAvailability[]> {
    const unique = [...new Set(userIds)];
    const stored = await this.deps.store.readMany(unique);
    const reach = await this.reachOf(unique);

    return stored.map((user) => availabilityFrom(user, reach(user.userId)));
  }

  async ownAvailability(userId: string): Promise<OwnAvailabilityResponse> {
    const stored = await this.deps.store.read(userId);
    const reach = await this.reachOf([userId]);

    return {
      availability: availabilityFrom(stored, reach(userId)),
      doNotDisturb: stored.doNotDisturb !== null,
      doNotDisturbUntil: doNotDisturbUntil(stored),
    };
  }

  /**
   * Turn do not disturb on or off for every softphone of the user. Turned on
   * for one of the offered durations it ends that long from now, replacing
   * any end it had; without one it stays on until they turn it off, whatever
   * calls come and go.
   */
  async setDoNotDisturb(
    userId: string,
    request: DoNotDisturb,
  ): Promise<OwnAvailabilityResponse> {
    const { changed } = await this.deps.store.setDoNotDisturb(
      userId,
      request.doNotDisturb
        ? {
            on: true,
            lastsMs: request.duration
              ? DO_NOT_DISTURB_DURATION_MS[request.duration]
              : null,
          }
        : { on: false },
    );
    if (changed) {
      await this.announceAll([userId]);
    }
    return this.ownAvailability(userId);
  }

  /**
   * Turn off every do not disturb whose end has come and tell each user's
   * softphones, at most `limit` of them. One that another sweep, or the
   * user, turned off first is told nothing. Resolves to how many it ended.
   */
  async endDoNotDisturbDue(limit: number): Promise<number> {
    const { store } = this.deps;
    const ended = await store.endedDoNotDisturbs(limit);
    // Settled one by one: a user whose end was applied must be told even if
    // another user's failed, since no later sweep finds theirs again.
    const outcomes = await Promise.allSettled(
      ended.map(async ({ userId, endsAt }) => ({
        userId,
        revision: await store.endDoNotDisturb(userId, endsAt),
      })),
    );
    const turnedOff = outcomes.flatMap((outcome) =>
      outcome.status === 'fulfilled' && outcome.value.revision !== null
        ? [outcome.value.userId]
        : [],
    );
    await this.announceAll(turnedOff);

    const failure = outcomes.find((outcome) => outcome.status === 'rejected');
    if (failure) {
      // The next sweep finds the ends that were not applied and tries again.
      throw failure.reason;
    }
    return turnedOff.length;
  }

  /**
   * Claim the user for the call if the rule says they can take it, from a
   * first read made for the whole offer; each attempt after it reads the
   * user again.
   */
  private async claimIfAvailable(
    firstRead: StoredAvailability,
    firstReach: UserReach,
    conversationUuid: string,
    waitingBehind?: string,
  ): Promise<ClaimOutcome> {
    const { store, log } = this.deps;
    const { userId } = firstRead;
    let stored = firstRead;
    let reach = firstReach;

    for (let attempt = 1; attempt <= CLAIM_ATTEMPTS; attempt += 1) {
      if (attempt > 1) {
        stored = await store.read(userId);
        reach = (await this.reachOf([userId]))(userId);
      }

      const state = decideAvailability(
        factsOf(stored, reach),
        conversationUuid,
        waitingBehind,
      );
      if (state !== 'available') {
        return { state };
      }

      const claim = await store.claim(
        userId,
        conversationUuid,
        stored.revision,
      );
      if (claim) {
        return {
          state,
          socketIds: reach.socketIds,
          phone: reach.phone,
          added: claim.added,
        };
      }
    }

    log.warn(
      { conversationUuid, userId, attempts: CLAIM_ATTEMPTS },
      'Gave up claiming a user whose availability kept changing; taken for busy',
    );
    return { state: 'busy' };
  }

  /**
   * What can ring each of these users now, read after the store (see the
   * comment at the top): their connected sockets and whether they have a
   * phone, together in one trip each.
   */
  private async reachOf(
    userIds: string[],
  ): Promise<(userId: string) => UserReach> {
    const { presence, phones } = this.deps;
    const [sockets, withPhone] = await Promise.all([
      presence.socketIdsOf(userIds),
      phones.usersWithPhone(userIds),
    ]);
    return (userId) => ({
      socketIds: sockets.get(userId) ?? [],
      phone: withPhone.has(userId),
    });
  }

  /**
   * Ask the API to ring the phones of these users, who were just offered
   * the call, as many at a time as one request may name. Nothing waits for
   * it: a failure is logged and the offer stands on the softphones, and the
   * phone's ring simply does not come.
   */
  private async ringPhones(userIds: string[], call: IncomingCall) {
    const offeredAt = new Date().toISOString();
    const batches: string[][] = [];
    for (
      let start = 0;
      start < userIds.length;
      start += RING_PHONES_MAX_USERS
    ) {
      batches.push(userIds.slice(start, start + RING_PHONES_MAX_USERS));
    }

    await Promise.all(
      batches.map(async (batch) => {
        try {
          const rung = await this.deps.phoneRinger.ringPhones({
            userIds: batch,
            offeredAt,
            call,
          });
          this.deps.log.info(
            {
              conversationUuid: call.conversationUuid,
              userIds: batch,
              ...rung,
            },
            'Asked the API to ring phones for an offered call',
          );
        } catch (error) {
          this.deps.log.warn(
            {
              err: error,
              conversationUuid: call.conversationUuid,
              userIds: batch,
            },
            'Failed to ask the API to ring phones for an offered call',
          );
        }
      }),
    );
  }

  /**
   * Tell each user's own softphones where they stand now, and keep
   * `availableSince` in step. A failure costs only the notice: the softphone
   * reads a snapshot when it reconnects, and the next change is sent anyway.
   */
  private async announceAll(userIds: string[]): Promise<void> {
    if (userIds.length === 0) {
      return;
    }

    const { store, io, log } = this.deps;
    try {
      const stored = await store.readMany(userIds);
      const reach = await this.reachOf(userIds);
      await Promise.all(
        stored.map(async (user) => {
          const userReach = reach(user.userId);
          const availability = availabilityFrom(user, userReach);
          await store.recordEligibility(
            user.userId,
            user.revision,
            availability.state === 'available',
          );
          const { socketIds } = userReach;
          if (socketIds.length > 0) {
            io.to(socketIds).emit('user_availability', {
              ...availability,
              doNotDisturbUntil: doNotDisturbUntil(user),
            });
          }
        }),
      );
    } catch (error) {
      log.warn(
        { err: error, userIds },
        'Failed to announce a change of availability',
      );
    }
  }
}

/** What can ring one user: the ids of their connected sockets, and a phone. */
interface UserReach {
  socketIds: string[];
  phone: boolean;
}

function factsOf(
  stored: StoredAvailability,
  reach: UserReach,
): AvailabilityFacts {
  return {
    reach: { sockets: reach.socketIds.length, phone: reach.phone },
    doNotDisturb: stored.doNotDisturb !== null,
    calls: stored.calls,
  };
}

function availabilityFrom(
  stored: StoredAvailability,
  reach: UserReach,
): UserAvailability {
  return {
    userId: stored.userId,
    state: decideAvailability(factsOf(stored, reach)),
    revision: stored.revision,
  };
}

/** When the user's do not disturb ends, for them alone to be told. */
function doNotDisturbUntil(stored: StoredAvailability): string | null {
  const endsAt = stored.doNotDisturb?.endsAt ?? null;
  return endsAt === null ? null : new Date(endsAt).toISOString();
}
