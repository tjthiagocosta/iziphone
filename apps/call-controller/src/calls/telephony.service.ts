import { randomBytes } from 'node:crypto';
import { normalizePhoneNumber } from '@repo/dto';
import {
  ANSWER_GRANT,
  CALL_EVENT_STREAM,
  type EncodedCallEvent,
  OUTBOUND_GRANT,
  type StreamedCallEvent,
  TELEPHONY,
} from '@repo/events';
import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import twilio from 'twilio';
import type { TwilioVoiceConfig } from '../config.js';
import {
  chooseVoicemailGreeting,
  maskPhoneNumber,
  probeGreetingUrl,
  VOICEMAIL_REASONS,
  type VoicemailGreeting,
  type VoicemailReason,
} from '../routing/index.js';
import {
  holdableLegsOf,
  type LegHoldAnswer,
  settleHold,
} from './call-control.js';
import { type CallEvent, encodeForWrite } from './call-events.js';
import {
  type CallParticipant,
  type CallState,
  type LegMetadata,
  legUuidsOf,
} from './call-state.js';
import {
  type OutboundCallGrant,
  type OutboundCallRefusal,
  outboundCallRefusalMessage,
  parseStoredGrant,
} from './outbound-grant.js';
import {
  type AnswerGrant,
  type AnswerRefusal,
  answerRefusalMessage,
  DEFAULT_RING_SECONDS,
  parseStoredAnswerGrant,
  type WaitingSound,
} from './ring.js';
import { RINGBACK_AUDIO_PATH } from './ringback.js';

/*
 * Twilio and Redis for one call. Twilio is the phone network: legs are
 * created, joined into a conference, put on hold and hung up here. Redis
 * holds the call state and leg metadata while the call lasts, and the grants
 * an outbound call is placed on and an offered call is answered on until the
 * softphone's call arrives, under the `TELEPHONY`, `OUTBOUND_GRANT` and
 * `ANSWER_GRANT` keys of `@repo/events`.
 */

const STATE_TTL_SECONDS = 4 * 60 * 60;
const INTERNAL_API_TIMEOUT_MS = 3000;
/**
 * How long a reconciliation waits for Twilio to say how one leg is doing.
 * Twilio's own client waits 30 seconds, which across every leg of every live
 * call is how a reconciliation came to last for minutes.
 */
export const LEG_STATUS_TIMEOUT_MS = 5000;
/** Twilio refuses longer TwiML passed inline on a call update (error 32018). */
const INLINE_TWIML_MAX_LENGTH = 4000;

const CONFERENCE_STATUS_EVENTS = [
  'start',
  'end',
  'join',
  'leave',
  'mute',
  'hold',
  'modify',
] as const;
const PARTICIPANT_STATUS_EVENTS = [
  'initiated',
  'ringing',
  'answered',
  'completed',
] as const;
const RECORDING_STATUS_EVENTS = ['completed', 'absent'] as const;

export type TwilioClient = Pick<
  ReturnType<typeof twilio>,
  'api' | 'calls' | 'conferences'
>;

export type TelephonyRedis = Pick<
  Redis,
  | 'get'
  | 'set'
  | 'del'
  | 'getdel'
  | 'eval'
  | 'sadd'
  | 'srem'
  | 'smembers'
  | 'scan'
>;

/**
 * How many times a change to a call is decided before it gives up. Each
 * attempt that loses was beaten by a write that did land, so running out
 * takes ten writes to one call landing during one change. The most that
 * arrive together come from a department ring: when one member answers,
 * everybody else's leg is hung up at once and each reports its end. The
 * pause between attempts spreads those out, so that each settles in a few.
 */
export const CALL_STATE_WRITE_ATTEMPTS = 10;

/**
 * The pause before a change that lost is decided again, in ms, grown by the
 * attempt: writers that collided would otherwise read and collide again in
 * step. A random part of it sets them apart.
 */
const CALL_STATE_RETRY_PAUSE_MS = 5;

/**
 * Writes a call's state and appends the events that report the change, in
 * one step, so that neither lands without the other. Except for `create`, it
 * writes only if the state is still at the version the change was decided
 * on: it answers 1 when it wrote, 0 when another write got there first, and
 * -1 when the call is gone, and appends nothing unless it answers 1. A state
 * stored before versions existed counts as version 0.
 *
 * KEYS: the call's state, the set of live calls, the call event stream.
 * ARGV: what to do (`create` a new call's state, `write` the next version,
 * `keep` the state as it is and only append, `forget` the call), the version
 * read, the new state (empty unless creating or writing), its expiry in
 * seconds, the conversation id, then one argument per event: the JSON array
 * of what `XADD` takes after the stream's key, every item a string, as
 * `encodeCallEvent` in @repo/events lays it out.
 *
 * A script is not a transaction: a command that fails leaves what the ones
 * before it wrote. So everything that can fail comes first. The arguments
 * are decoded before any write. The appends come next: one refused (the
 * stream's key holding something else, Redis out of memory) fails the script
 * with nothing written, and Redis refuses a script for lack of memory only at
 * its first write. Setting or deleting the state cannot fail after that. The
 * live set goes last: if its key held something else, the state and the
 * events would stand without it, which the live set's repair at startup
 * (`restoreLiveCalls`) and the claim renewal already put right.
 */
export const WRITE_CALL_STATE_SCRIPT = `
local action = ARGV[1]
if action ~= 'create' then
  local stored = redis.call('GET', KEYS[1])
  if not stored then return -1 end
  if (cjson.decode(stored).version or 0) ~= tonumber(ARGV[2]) then return 0 end
end
local entries = {}
for i = 6, #ARGV do
  entries[#entries + 1] = cjson.decode(ARGV[i])
end
for _, entry in ipairs(entries) do
  redis.call('XADD', KEYS[3], unpack(entry))
end
if action == 'forget' then
  redis.call('DEL', KEYS[1])
  redis.call('SREM', KEYS[2], ARGV[5])
elseif action == 'create' or action == 'write' then
  redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[4])
  if action == 'create' then
    redis.call('SADD', KEYS[2], ARGV[5])
  end
end
return 1
`;

/** What one run of `WRITE_CALL_STATE_SCRIPT` does with the call's state. */
type CallStateWrite =
  | { action: 'create' | 'write'; state: CallState }
  | { action: 'keep' | 'forget'; state?: undefined };

/**
 * Gives the reconcile lock up only when it is still the given holder's: one
 * that lapsed may already be another instance's.
 *
 * KEYS: the lock. ARGV: the holder.
 */
export const RELEASE_RECONCILE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/**
 * A call kept changing under a write that tried `CALL_STATE_WRITE_ATTEMPTS`
 * times, and nothing of the change was written. A webhook that meets it
 * answers 500, and Twilio does not send a status callback again, so what it
 * reported is lost until the controller next asks Twilio about the call's
 * legs (`CallFlow.reconcileWithTwilio`). A softphone request that meets it
 * fails and can be made again.
 */
export class CallStateConflictError extends Error {
  constructor(readonly conversationUuid: string) {
    super(
      `Call ${conversationUuid} changed under every one of ${CALL_STATE_WRITE_ATTEMPTS} attempts to update it`,
    );
    this.name = 'CallStateConflictError';
  }
}

/** What a change to a call decided, handed back by its decision function. */
export interface CallStateChange<R> {
  /** What the caller acts on once the change has been written. */
  result: R;
  /** Forget the call instead of saving the draft. */
  remove?: boolean;
  /**
   * The events that report the change, in order. They are appended by the
   * write that makes it, and only if it is made; a decision that leaves the
   * state as it was still has them appended, from the state it was decided
   * on, if that is still the call's state.
   */
  events?: CallEvent[];
}

export interface CallStateUpdate<R> {
  result: R;
  /** The state the change was decided on. */
  before: CallState;
  /** The state stored now: `before` when nothing changed, null once removed. */
  after: CallState | null;
  /** The events the write appended, stamped and in order, as appended. */
  appended: StreamedCallEvent[];
}

export interface TelephonyDependencies {
  redis: TelephonyRedis;
  /** Null when the deployment has no Twilio credentials yet. */
  voice: { config: TwilioVoiceConfig; client: TwilioClient } | null;
  internalApi: { url: string; token: string };
  log: FastifyBaseLogger;
}

export interface RingOptions {
  /**
   * Caller id of the new leg: the line of ours the call is on. There is no
   * default, because Twilio accepts only a number of the account here and a
   * call must not leave from a line nobody chose.
   */
  fromNumber: string;
  /** Seconds to ring before Twilio gives up on the leg. */
  ringingTimer?: number;
}

export function createTelephonyService(deps: {
  redis: TelephonyRedis;
  twilio: TwilioVoiceConfig | null;
  internalApi: { url: string; token: string };
  log: FastifyBaseLogger;
}): TelephonyService {
  return new TelephonyService({
    redis: deps.redis,
    voice: deps.twilio
      ? {
          config: deps.twilio,
          client: twilio(deps.twilio.accountSid, deps.twilio.authToken),
        }
      : null,
    internalApi: deps.internalApi,
    log: deps.log,
  });
}

/**
 * Whether a 404 is the API's own answer that the user does not exist, as
 * `/internal/users/:id/telephony` words it. A 404 from anything else on the
 * way (a wrong URL, a proxy, a moved prefix) says nothing about the user.
 */
async function saysUserNotFound(response: Response): Promise<boolean> {
  try {
    const body: unknown = await response.json();
    return (
      typeof body === 'object' &&
      body !== null &&
      'error' in body &&
      body.error === 'User not found'
    );
  } catch {
    // Not JSON, so not the API's answer about the user.
    return false;
  }
}

/** What became of telling the API a user's telephony identity. */
export type TelephonyIdentitySync = 'recorded' | 'user-unknown' | 'failed';

export class TelephonyService {
  constructor(private readonly deps: TelephonyDependencies) {}

  isConfigured(): boolean {
    return this.deps.voice !== null;
  }

  /** Rejects when Twilio is unconfigured or the credentials do not work. */
  async testConnection(): Promise<void> {
    const { config, client } = this.requireVoice();
    await client.api.accounts(config.accountSid).fetch();
  }

  /**
   * Access token for the browser softphone. It may place calls, which is how
   * it dials out and how it answers an offer, and may not receive any: a call
   * offered to a user rings by its offer, so a call placed to `client:` must
   * ring nobody.
   */
  generateClientJwt(identity: string): string {
    const { config } = this.requireVoice();
    const { AccessToken } = twilio.jwt;

    const token = new AccessToken(
      config.accountSid,
      config.apiKeySid,
      config.apiKeySecret,
      { identity, ttl: 60 * 60 },
    );
    token.addGrant(
      new AccessToken.VoiceGrant({
        outgoingApplicationSid: config.twimlAppSid,
        incomingAllow: false,
      }),
    );

    return token.toJwt();
  }

  /**
   * Tell the API which Twilio client identity a user answers to. The identity
   * is the user id, so this is idempotent. Answers `user-unknown` when the API
   * says there is no such user, and `failed` when it could not be told (the
   * API down, slow or failing), which costs it only a stale column.
   */
  async ensureUser(userId: string): Promise<TelephonyIdentitySync> {
    try {
      const response = await fetch(
        `${this.deps.internalApi.url}/internal/users/${encodeURIComponent(userId)}/telephony`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.deps.internalApi.token}`,
          },
          body: JSON.stringify({ telephonyUserId: userId }),
          signal: AbortSignal.timeout(INTERNAL_API_TIMEOUT_MS),
        },
      );
      if (response.status === 404 && (await saysUserNotFound(response))) {
        this.deps.log.warn(
          { userId },
          'The API knows no user by this telephony identity',
        );
        return 'user-unknown';
      }
      if (!response.ok) {
        throw new Error(`API answered ${response.status}`);
      }
      return 'recorded';
    } catch (error) {
      this.deps.log.warn(
        { err: error, userId },
        'Failed to record the telephony identity with the API',
      );
      return 'failed';
    }
  }

  // Call state ---------------------------------------------------------------

  async getCallState(conversationUuid: string): Promise<CallState | null> {
    const payload = await this.deps.redis.get(
      `${TELEPHONY.CALL_KEY_PREFIX}${conversationUuid}`,
    );
    if (!payload) {
      return null;
    }
    // This service is the only writer, so the shape is trusted. A call that
    // was already going when versions were introduced has none yet.
    const state = JSON.parse(payload) as CallState;
    return { ...state, version: state.version ?? 0 };
  }

  /**
   * Store the first state of a new call, and append the events that report
   * it in the same write. Resolves to it, at version 1. Throws before
   * anything is written when an event does not match its schema.
   */
  async createCallState(
    state: Omit<CallState, 'version'>,
    events: CallEvent[] = [],
  ): Promise<CallState> {
    const created: CallState = { ...state, version: 1 };
    await this.writeCallState(
      created.conversationUuid,
      0,
      { action: 'create', state: created },
      events.map(encodeForWrite),
    );
    return created;
  }

  /**
   * Change a call's state from what it is now. `decide` gets a copy of the
   * current state to change in place and says what it decided, and which
   * events report it; the draft is written only if it differs, and only if
   * no other write landed since it was read, and the events are appended by
   * that same write. When another write landed first, nothing is written or
   * appended, the state is read again and `decide` runs again on it, so it
   * must do nothing but decide: effects belong after this resolves, on its
   * result. Resolves to null, appending nothing, when there is no such call.
   * Throws `CallStateConflictError` once the attempts run out, and a
   * `ZodError`, before anything is written, when an event does not match its
   * schema.
   */
  async updateCallState<R>(
    conversationUuid: string,
    decide: (draft: CallState) => CallStateChange<R>,
  ): Promise<CallStateUpdate<R> | null> {
    for (let attempt = 1; attempt <= CALL_STATE_WRITE_ATTEMPTS; attempt += 1) {
      const before = await this.getCallState(conversationUuid);
      if (!before) {
        return null;
      }

      const draft = structuredClone(before);
      const { result, remove = false, events = [] } = decide(draft);
      const unchanged =
        !remove &&
        JSON.stringify({ ...draft, version: before.version }) ===
          JSON.stringify(before);
      if (unchanged && events.length === 0) {
        return { result, before, after: before, appended: [] };
      }

      // Stamped and checked on every attempt: an attempt that lost appended
      // nothing, and the one that is made now is stamped now.
      const entries = events.map(encodeForWrite);
      const after: CallState | null = remove
        ? null
        : unchanged
          ? before
          : { ...draft, version: before.version + 1 };
      const write: CallStateWrite =
        after === null
          ? { action: 'forget' }
          : after === before
            ? { action: 'keep' }
            : { action: 'write', state: after };
      const written = await this.writeCallState(
        conversationUuid,
        before.version,
        write,
        entries,
      );
      if (written === 1) {
        return { result, before, after, appended: entries };
      }
      if (written === -1) {
        return null;
      }
      if (attempt < CALL_STATE_WRITE_ATTEMPTS) {
        const pause =
          CALL_STATE_RETRY_PAUSE_MS * attempt * (0.5 + Math.random());
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
    }

    throw new CallStateConflictError(conversationUuid);
  }

  /** One run of `WRITE_CALL_STATE_SCRIPT`; resolves to its answer. */
  private async writeCallState(
    conversationUuid: string,
    versionRead: number,
    write: CallStateWrite,
    entries: EncodedCallEvent[],
  ): Promise<unknown> {
    return this.deps.redis.eval(
      WRITE_CALL_STATE_SCRIPT,
      3,
      `${TELEPHONY.CALL_KEY_PREFIX}${conversationUuid}`,
      TELEPHONY.LIVE_CALLS_KEY,
      CALL_EVENT_STREAM.KEY,
      write.action,
      versionRead,
      write.state ? JSON.stringify(write.state) : '',
      STATE_TTL_SECONDS,
      conversationUuid,
      // As strings: a number Lua hands to Redis may be sent in exponent form.
      ...entries.map(({ xaddArgs }) => JSON.stringify(xaddArgs.map(String))),
    );
  }

  /** Every call that has a state, for the claim renewal. */
  async liveCallIds(): Promise<string[]> {
    return this.deps.redis.smembers(TELEPHONY.LIVE_CALLS_KEY);
  }

  /** Take a call whose state has expired out of the live set. */
  async forgetLiveCall(conversationUuid: string): Promise<void> {
    await this.deps.redis.srem(TELEPHONY.LIVE_CALLS_KEY, conversationUuid);
  }

  /**
   * Put every call that has a state into the live set, for the calls it is
   * missing: those that began before the set existed, and any whose state
   * was written but not added. Resolves to how many were added. A call that
   * ends between the scan and the add is put back, and taken out again by
   * the next renewal, which finds its state gone.
   */
  async restoreLiveCalls(): Promise<number> {
    const { redis } = this.deps;
    const conversationUuids: string[] = [];
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(
        cursor,
        'MATCH',
        `${TELEPHONY.CALL_KEY_PREFIX}*`,
        'COUNT',
        100,
      );
      cursor = next;
      conversationUuids.push(
        ...keys.map((key) => key.slice(TELEPHONY.CALL_KEY_PREFIX.length)),
      );
    } while (cursor !== '0');

    return conversationUuids.length > 0
      ? redis.sadd(TELEPHONY.LIVE_CALLS_KEY, ...conversationUuids)
      : 0;
  }

  /**
   * Take the lock that lets one controller instance ask Twilio about every
   * live call, for `ttlMs`, unless another holder has it. Resolves to
   * whether `holder` has it now. It is not given up when the reconciliation
   * ends: while it lasts, it says the calls were reconciled a moment ago.
   */
  async takeReconcileLock(holder: string, ttlMs: number): Promise<boolean> {
    const taken = await this.deps.redis.set(
      TELEPHONY.RECONCILE_LOCK_KEY,
      holder,
      'PX',
      ttlMs,
      'NX',
    );
    return taken === 'OK';
  }

  /** Give the reconcile lock up, if `holder` still has it. */
  async releaseReconcileLock(holder: string): Promise<void> {
    await this.deps.redis.eval(
      RELEASE_RECONCILE_LOCK_SCRIPT,
      1,
      TELEPHONY.RECONCILE_LOCK_KEY,
      holder,
    );
  }

  async setLegMetadata(legUuid: string, metadata: LegMetadata): Promise<void> {
    await this.deps.redis.set(
      `${TELEPHONY.LEG_KEY_PREFIX}${legUuid}`,
      JSON.stringify(metadata),
      'EX',
      STATE_TTL_SECONDS,
    );
  }

  async getLegMetadata(legUuid: string): Promise<LegMetadata | null> {
    const payload = await this.deps.redis.get(
      `${TELEPHONY.LEG_KEY_PREFIX}${legUuid}`,
    );
    return payload ? (JSON.parse(payload) as LegMetadata) : null;
  }

  async deleteLegMetadata(legUuids: string[]): Promise<void> {
    if (legUuids.length > 0) {
      await this.deps.redis.del(
        ...legUuids.map((legUuid) => `${TELEPHONY.LEG_KEY_PREFIX}${legUuid}`),
      );
    }
  }

  /**
   * Keeps a grant for the seconds it is good for, under a token that cannot
   * be guessed. Resolves to the token, which is all the softphone gets.
   */
  async issueOutboundGrant(grant: OutboundCallGrant): Promise<string> {
    const token = randomBytes(16).toString('base64url');
    await this.deps.redis.set(
      `${OUTBOUND_GRANT.KEY_PREFIX}${token}`,
      JSON.stringify(grant),
      'EX',
      OUTBOUND_GRANT.TTL_SECONDS,
    );
    return token;
  }

  /**
   * The grant behind a token, taken from the store in the same step so that
   * it serves one call. Null once used, expired, or never issued.
   */
  async takeOutboundGrant(token: string): Promise<OutboundCallGrant | null> {
    const payload = await this.deps.redis.getdel(
      `${OUTBOUND_GRANT.KEY_PREFIX}${token}`,
    );
    if (payload === null) {
      return null;
    }
    const grant = parseStoredGrant(JSON.parse(payload));
    if (!grant) {
      // Only this service writes the key, so this is a bug, not an attack;
      // the call is refused as if it had no grant.
      this.deps.log.error('An outbound grant in the store was not readable');
    }
    return grant;
  }

  /**
   * Keeps the grant an offered call is answered on, as `issueOutboundGrant`
   * keeps an outbound call's. Resolves to the token.
   */
  async issueAnswerGrant(grant: AnswerGrant): Promise<string> {
    const token = randomBytes(16).toString('base64url');
    await this.deps.redis.set(
      `${ANSWER_GRANT.KEY_PREFIX}${token}`,
      JSON.stringify(grant),
      'EX',
      ANSWER_GRANT.TTL_SECONDS,
    );
    return token;
  }

  /**
   * The answer grant behind a token, taken from the store in the same step
   * so that it serves one call. Null once used, expired, or never issued.
   */
  async takeAnswerGrant(token: string): Promise<AnswerGrant | null> {
    const payload = await this.deps.redis.getdel(
      `${ANSWER_GRANT.KEY_PREFIX}${token}`,
    );
    if (payload === null) {
      return null;
    }
    const grant = parseStoredAnswerGrant(JSON.parse(payload));
    if (!grant) {
      // As for an outbound grant: a bug, and the call is refused.
      this.deps.log.error('An answer grant in the store was not readable');
    }
    return grant;
  }

  async ensureConferenceReference(
    conversationUuid: string,
    conferenceSid: string,
  ): Promise<void> {
    await this.updateCallState(conversationUuid, (draft) => {
      draft.conferenceSid = conferenceSid;
      return { result: undefined };
    });
  }

  // Legs ---------------------------------------------------------------------

  /** Dial an outside number into the conference. Resolves to the new leg id. */
  async createExternalLeg(
    conversationUuid: string,
    phoneNumber: string,
    options: RingOptions,
  ): Promise<string> {
    const state = await this.requireCallState(conversationUuid);
    if (state.ending) {
      throw new Error(
        `Cannot create an external leg while call ${conversationUuid} is ending`,
      );
    }

    const legUuid = await this.dialNumber(state, phoneNumber, options);

    const update = await this.updateCallState(conversationUuid, (draft) => {
      if (draft.ending) {
        return { result: false };
      }
      draft.externalLegUuid = legUuid;
      return { result: true };
    });
    if (!update?.result) {
      await this.safeHangup(legUuid);
    }

    return legUuid;
  }

  /**
   * Dial the outside number the agent on a call is adding to it, from the
   * line the call is on. Resolves to the new leg id once Twilio has it. The
   * call state is not written: the flow took the add before asking for the
   * leg and records the ring itself, or hangs the leg up when the add is gone
   * by then. A teammate is never dialed: their ring is the offer.
   */
  async dialAddedNumber(
    conversationUuid: string,
    phoneNumber: string,
    options: RingOptions,
  ): Promise<string> {
    const state = await this.requireCallState(conversationUuid);
    if (state.ending) {
      throw new Error(
        `Cannot add a party while call ${conversationUuid} is ending`,
      );
    }

    return this.dialNumber(state, phoneNumber, options);
  }

  private async dialNumber(
    state: CallState,
    phoneNumber: string,
    options: RingOptions,
  ): Promise<string> {
    const to = normalizePhoneNumber(phoneNumber);
    if (!to) {
      throw new Error(
        `Cannot dial a number that is not E.164 (ends in ${maskPhoneNumber(phoneNumber)})`,
      );
    }

    const participant: CallParticipant = {
      participantType: 'external',
      participantId: to,
    };
    const legUuid = await this.createConferenceParticipant(state, {
      fromNumber: options.fromNumber,
      participant,
      to,
      timeout:
        options.ringingTimer ?? state.ringDuration ?? DEFAULT_RING_SECONDS,
    });

    await this.setLegMetadata(legUuid, {
      conversationUuid: state.conversationUuid,
      ...participant,
    });
    return legUuid;
  }

  /** Hang up every leg. Twilio's webhooks then finalize the call. */
  async hangupConversation(conversationUuid: string): Promise<void> {
    const state = await this.getCallState(conversationUuid);
    if (!state) {
      return;
    }

    await Promise.all(
      legUuidsOf(state).map((legUuid) => this.safeHangup(legUuid)),
    );
  }

  /**
   * Hold or resume everybody the agent is talking to: the remote party (the
   * caller, or the number we dialed) and a party the agent added who is on
   * the call. Resolves to whether they are on hold now, as Twilio answered
   * and `settleHold` reads it when it answered differently for each, or to
   * null when nobody is there to be held any more. Rejects when Twilio
   * refused, with anybody this hold reached taken off hold again.
   */
  async holdConversation(
    conversationUuid: string,
    hold: boolean,
  ): Promise<boolean | null> {
    const state = await this.getCallState(conversationUuid);
    const legUuids = state ? holdableLegsOf(state) : [];

    if (!state || legUuids.length === 0) {
      return null;
    }

    const conferenceSid = await this.findConferenceSid(state);
    if (!conferenceSid) {
      return null;
    }

    const answers = await Promise.all(
      legUuids.map((legUuid) => this.holdLeg(conferenceSid, legUuid, hold)),
    );
    const settlement = settleHold(hold, answers);
    if (settlement.kind !== 'gone' && settlement.undoLegUuids.length > 0) {
      const undone = await Promise.all(
        settlement.undoLegUuids.map((legUuid) =>
          this.holdLeg(conferenceSid, legUuid, false),
        ),
      );
      for (const leg of undone) {
        if (leg.answer === 'failed' || leg.answer === 'held') {
          this.deps.log.error(
            {
              err: leg.answer === 'failed' ? leg.error : undefined,
              conversationUuid,
              legUuid: leg.legUuid,
            },
            'Failed to take a leg off a hold that did not reach everybody',
          );
        }
      }
    }

    switch (settlement.kind) {
      case 'gone':
        return null;
      case 'failed':
        throw settlement.error;
      case 'settled':
        return settlement.held;
    }
  }

  /**
   * Mute or unmute the agent's own leg on the call, for while they talk on
   * another: muted, they only listen, so the other call is neither heard nor
   * recorded here. Resolves to whether the leg is muted now, as Twilio
   * answered, or to null when the agent's leg or the conference is gone.
   * Rejects when Twilio refused.
   */
  async muteHost(
    conversationUuid: string,
    muted: boolean,
  ): Promise<boolean | null> {
    const state = await this.getCallState(conversationUuid);
    const legUuid = state?.agentLegUuid;
    if (!state || !legUuid) {
      return null;
    }

    const conferenceSid = await this.findConferenceSid(state);
    if (!conferenceSid) {
      return null;
    }

    const { client } = this.requireVoice();
    try {
      const participant = await client
        .conferences(conferenceSid)
        .participants(legUuid)
        .update({ muted });
      return typeof participant.muted === 'boolean' ? participant.muted : muted;
    } catch (error) {
      // Twilio only manages participants who are still in the conference.
      if (responseStatus(error) === 404) {
        return null;
      }
      throw error;
    }
  }

  private async holdLeg(
    conferenceSid: string,
    legUuid: string,
    hold: boolean,
  ): Promise<LegHoldAnswer> {
    const { config, client } = this.requireVoice();

    try {
      const participant = await client
        .conferences(conferenceSid)
        .participants(legUuid)
        .update({
          hold,
          holdUrl: hold ? config.holdAudioUrl : undefined,
          holdMethod: hold ? 'GET' : undefined,
        });

      const held =
        typeof participant.hold === 'boolean' ? participant.hold : hold;
      return { legUuid, answer: held ? 'held' : 'resumed' };
    } catch (error) {
      // Twilio only manages participants who are still in the conference.
      if (responseStatus(error) === 404) {
        return { legUuid, answer: 'gone' };
      }
      return { legUuid, answer: 'failed', error };
    }
  }

  /**
   * What Twilio says a leg is doing now, for a call whose status callbacks
   * may have been lost: its `CallStatus`, and how long it lasted and when it
   * ended once it is over. A leg Twilio does not know cannot still be on the call, and is
   * reported `completed`. Rejects when Twilio has not answered within
   * `LEG_STATUS_TIMEOUT_MS`; the request itself is left to end on its own.
   */
  async fetchLegStatus(
    legUuid: string,
  ): Promise<{ status: string; duration?: number; endedAt?: Date }> {
    const { client } = this.requireVoice();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `Twilio did not say within ${LEG_STATUS_TIMEOUT_MS} ms how leg ${legUuid} is doing`,
            ),
          ),
        LEG_STATUS_TIMEOUT_MS,
      );
    });

    try {
      const leg = await Promise.race([client.calls(legUuid).fetch(), timedOut]);
      const duration = Number.parseInt(leg.duration ?? '', 10);
      // The SDK hands back the raw text of a time it could not parse.
      const endedAt: unknown = leg.endTime;
      return {
        status: leg.status,
        ...(Number.isNaN(duration) ? {} : { duration }),
        ...(endedAt instanceof Date && Number.isFinite(endedAt.getTime())
          ? { endedAt }
          : {}),
      };
    } catch (error) {
      if (responseStatus(error) === 404) {
        return { status: 'completed' };
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Hang up one leg. Tolerates legs that are already gone; retries throttling. */
  async safeHangup(legUuid: string): Promise<void> {
    const { client } = this.requireVoice();

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await client.calls(legUuid).update({ status: 'completed' });
        return;
      } catch (error) {
        const status = responseStatus(error);
        if (status === 404) {
          return;
        }

        const retryable =
          status === 429 || (typeof status === 'number' && status >= 500);
        if (retryable && attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, attempt * 150));
          continue;
        }

        this.deps.log.warn(
          { err: error, legUuid, attempt, status },
          'Failed to hang up call leg',
        );
        return;
      }
    }
  }

  /**
   * Replace what a leg is doing with the voicemail prompt. Tolerates a leg
   * that has already ended: building the TwiML can wait up to two seconds
   * on the greeting probe, and the caller can hang up during that wait.
   */
  async redirectLegToVoicemail(
    legUuid: string,
    state: Pick<CallState, 'conversationUuid' | 'voicemailGreetingUrl'>,
    reason: VoicemailReason,
  ): Promise<void> {
    const { client } = this.requireVoice();
    const twiml = await this.buildVoicemailTwiml(state, reason);

    try {
      await client.calls(legUuid).update({ twiml });
    } catch (error) {
      if (responseStatus(error) === 404) {
        this.deps.log.info(
          { conversationUuid: state.conversationUuid, legUuid },
          'Leg ended before the voicemail redirect could be applied',
        );
        return;
      }
      throw error;
    }
  }

  // TwiML --------------------------------------------------------------------

  /**
   * Put the leg answering this TwiML into the call's conference. A caller
   * who waits there for an agent to answer waits on the wait route, which
   * chooses what they hear as the call goes on (`buildWaitTwiml`); anybody
   * else waits to the hold music.
   */
  buildConferenceTwiml(
    state: Pick<CallState, 'conversationUuid' | 'conversationName'>,
    participant: CallParticipant,
    options: { waitsForAnAgent?: boolean } = {},
  ): string {
    const { config } = this.requireVoice();
    const response = new twilio.twiml.VoiceResponse();

    response.dial().conference(
      {
        participantLabel: participantLabel(participant),
        startConferenceOnEnter: true,
        endConferenceOnExit: false,
        beep: 'false',
        ...(options.waitsForAnAgent
          ? {
              waitUrl: this.waitWebhookUrl(state.conversationUuid),
              waitMethod: 'POST',
            }
          : { waitUrl: config.holdAudioUrl, waitMethod: 'GET' }),
        statusCallback: this.statusWebhookUrl(state.conversationUuid, {
          source: 'conference',
        }),
        statusCallbackMethod: 'POST',
        statusCallbackEvent: [...CONFERENCE_STATUS_EVENTS],
        record: 'record-from-start',
        recordingStatusCallback: this.statusWebhookUrl(state.conversationUuid, {
          source: 'conference-recording',
          context: 'conference',
        }),
        recordingStatusCallbackMethod: 'POST',
        recordingStatusCallbackEvent: [...RECORDING_STATUS_EVENTS],
      },
      state.conversationName,
    );

    return response.toString();
  }

  /**
   * What the caller waiting in the conference hears next: one ring cadence
   * or one play of the hold music, then back to the wait route to be asked
   * again. Twilio plays a wait document once and then leaves the caller in
   * silence, never fetching it again, so every one ends with the redirect
   * that makes it a loop; it stops when the conference starts.
   */
  buildWaitTwiml(conversationUuid: string, sound: WaitingSound): string {
    const { config } = this.requireVoice();
    const response = new twilio.twiml.VoiceResponse();

    response.play(
      sound === 'ringing'
        ? `${config.webhookBaseUrl}${RINGBACK_AUDIO_PATH}`
        : config.holdAudioUrl,
    );
    response.redirect(
      { method: 'POST' },
      this.waitWebhookUrl(conversationUuid),
    );

    return response.toString();
  }

  /**
   * Greet the caller and record their message. Takes the call state rather
   * than its id so that no voicemail can be built without the greeting the
   * called number asked for. A configured greeting is probed with a HEAD
   * request right here, because Twilio's <Play> aborts the whole document
   * (and never runs the <Record> after it) on a fetch it cannot complete or
   * parse as audio; only a confirmed greeting is ever played, everything else
   * gives way to the built-in words. The length guard runs first and skips
   * the probe entirely for a URL that could not be played anyway, since it
   * would not fit even a reachable recording into the TwiML.
   */
  async buildVoicemailTwiml(
    state: Pick<CallState, 'conversationUuid' | 'voicemailGreetingUrl'>,
    reason: VoicemailReason,
  ): Promise<string> {
    const { conversationUuid, voicemailGreetingUrl } = state;

    if (
      voicemailGreetingUrl &&
      !this.fitsInlineForEveryReason(conversationUuid, {
        kind: 'recording',
        url: voicemailGreetingUrl,
      })
    ) {
      // The URL stays out of the log; the length is what the warning is about.
      this.deps.log.warn(
        { conversationUuid, greetingUrlLength: voicemailGreetingUrl.length },
        'Voicemail greeting URL is too long for the TwiML; speaking the built-in greeting',
      );
      return this.renderVoicemailTwiml(
        conversationUuid,
        reason,
        chooseVoicemailGreeting(reason, undefined, undefined),
      );
    }

    const probeOutcome = voicemailGreetingUrl
      ? await probeGreetingUrl(voicemailGreetingUrl, { fetch })
      : undefined;

    if (voicemailGreetingUrl && probeOutcome !== 'reachable') {
      // The URL may carry a signed token; only its path is safe to log.
      this.deps.log.warn(
        {
          conversationUuid,
          greetingPath: new URL(voicemailGreetingUrl).pathname,
          outcome: probeOutcome,
        },
        'Voicemail greeting is not playable; speaking the built-in greeting instead',
      );
    }

    return this.renderVoicemailTwiml(
      conversationUuid,
      reason,
      chooseVoicemailGreeting(reason, voicemailGreetingUrl, probeOutcome),
    );
  }

  /*
   * A caller pulled out of the conference gets the voicemail as TwiML inside
   * an API request. Twilio refuses one that is too long, and the caller would
   * stay on hold. The size depends on the greeting URL as it is written into
   * the XML and on the reason in the callbacks, so the real document is
   * measured, for every reason: a number then plays its greeting to all of
   * its callers or to none, however they reached voicemail.
   */
  private fitsInlineForEveryReason(
    conversationUuid: string,
    greeting: VoicemailGreeting,
  ): boolean {
    return VOICEMAIL_REASONS.every(
      (reason) =>
        this.renderVoicemailTwiml(conversationUuid, reason, greeting).length <=
        INLINE_TWIML_MAX_LENGTH,
    );
  }

  private renderVoicemailTwiml(
    conversationUuid: string,
    reason: VoicemailReason,
    greeting: VoicemailGreeting,
  ): string {
    const response = new twilio.twiml.VoiceResponse();

    if (greeting.kind === 'recording') {
      response.play(greeting.url);
    } else {
      response.say({ voice: 'alice' }, greeting.text);
    }

    response.record({
      action: this.webhookUrl('/webhooks/twilio/voice/voicemail/completed', {
        conversationUuid,
        context: reason,
      }),
      method: 'POST',
      timeout: 5,
      maxLength: 120,
      playBeep: true,
      trim: 'trim-silence',
      transcribe: true,
      transcribeCallback: this.statusWebhookUrl(conversationUuid, {
        source: 'voicemail-transcription',
        context: reason,
      }),
      recordingStatusCallback: this.statusWebhookUrl(conversationUuid, {
        source: 'voicemail-recording',
        context: reason,
      }),
      recordingStatusCallbackMethod: 'POST',
      recordingStatusCallbackEvent: [...RECORDING_STATUS_EVENTS],
    });

    return response.toString();
  }

  buildVoicemailCompletionTwiml(): string {
    const response = new twilio.twiml.VoiceResponse();
    response.say({ voice: 'alice' }, 'Thank you for your message. Goodbye.');
    response.hangup();
    return response.toString();
  }

  /** Tells the agent why their outbound call was not placed, then ends it. */
  buildOutboundRefusalTwiml(reason: OutboundCallRefusal): string {
    const response = new twilio.twiml.VoiceResponse();
    response.say({ voice: 'alice' }, outboundCallRefusalMessage(reason));
    response.hangup();
    return response.toString();
  }

  /** Tells the agent why the call they answered did not reach them, then ends theirs. */
  buildAnswerRefusalTwiml(reason: AnswerRefusal): string {
    const response = new twilio.twiml.VoiceResponse();
    response.say({ voice: 'alice' }, answerRefusalMessage(reason));
    response.hangup();
    return response.toString();
  }

  /** The inverse of the label given to every conference participant. */
  parseParticipantLabel(label: string | undefined): CallParticipant | null {
    if (!label) {
      return null;
    }

    const [type, encodedId] = label.split('|', 3);
    if (
      !encodedId ||
      (type !== 'caller' && type !== 'agent' && type !== 'external')
    ) {
      return null;
    }

    return {
      participantType: type,
      participantId: decodeURIComponent(encodedId),
    };
  }

  // Internals ----------------------------------------------------------------

  private requireVoice(): NonNullable<TelephonyDependencies['voice']> {
    if (!this.deps.voice) {
      throw new Error('Twilio telephony is not configured');
    }
    return this.deps.voice;
  }

  private async requireCallState(conversationUuid: string): Promise<CallState> {
    const state = await this.getCallState(conversationUuid);
    if (!state) {
      throw new Error(`Call state not found for ${conversationUuid}`);
    }
    return state;
  }

  private async createConferenceParticipant(
    state: CallState,
    options: {
      fromNumber: string;
      participant: CallParticipant;
      to: string;
      timeout: number;
    },
  ): Promise<string> {
    const { config, client } = this.requireVoice();
    const from = normalizePhoneNumber(options.fromNumber);
    if (!from) {
      throw new Error(
        `Cannot add a leg to call ${state.conversationUuid} without the line it is on as caller id`,
      );
    }

    const participant = await client
      .conferences(state.conferenceSid ?? state.conversationName)
      .participants.create({
        from,
        to: options.to,
        label: participantLabel(options.participant),
        timeout: options.timeout,
        statusCallback: this.statusWebhookUrl(state.conversationUuid, {
          source: 'participant',
        }),
        statusCallbackMethod: 'POST',
        statusCallbackEvent: [...PARTICIPANT_STATUS_EVENTS],
        startConferenceOnEnter: true,
        endConferenceOnExit: false,
        beep: 'false',
        waitUrl: config.holdAudioUrl,
        waitMethod: 'GET',
        earlyMedia: true,
        conferenceRecord: 'record-from-start',
        conferenceTrim: 'trim-silence',
        conferenceStatusCallback: this.statusWebhookUrl(
          state.conversationUuid,
          { source: 'conference' },
        ),
        conferenceStatusCallbackMethod: 'POST',
        conferenceStatusCallbackEvent: [...CONFERENCE_STATUS_EVENTS],
        conferenceRecordingStatusCallback: this.statusWebhookUrl(
          state.conversationUuid,
          { source: 'conference-recording', context: 'conference' },
        ),
        conferenceRecordingStatusCallbackMethod: 'POST',
        conferenceRecordingStatusCallbackEvent: [...RECORDING_STATUS_EVENTS],
      });

    if (typeof participant.callSid !== 'string' || !participant.callSid) {
      throw new Error(
        `Twilio created a participant without a call SID for ${state.conversationUuid}`,
      );
    }

    // Over the account's call rate Twilio queues the call instead of
    // refusing it, and says so only here. Ringing late is otherwise silent.
    const queueTimeMs = queueTimeOf(participant);
    if (queueTimeMs > 0) {
      this.deps.log.warn(
        { conversationUuid: state.conversationUuid, queueTimeMs },
        'Twilio queued a call the controller placed; the account call rate held it back',
      );
    }

    return participant.callSid;
  }

  /** The call's conference, or null when Twilio has none in progress for it. */
  private async findConferenceSid(state: CallState): Promise<string | null> {
    if (state.conferenceSid) {
      return state.conferenceSid;
    }

    const { client } = this.requireVoice();
    const conferences = await client.conferences.list({
      friendlyName: state.conversationName,
      status: 'in-progress',
      limit: 1,
    });
    const conferenceSid = conferences[0]?.sid;
    if (!conferenceSid) {
      return null;
    }

    await this.ensureConferenceReference(state.conversationUuid, conferenceSid);

    return conferenceSid;
  }

  private statusWebhookUrl(
    conversationUuid: string,
    params: { source: string; context?: string },
  ): string {
    return this.webhookUrl('/webhooks/twilio/voice/status', {
      conversationUuid,
      ...params,
    });
  }

  private waitWebhookUrl(conversationUuid: string): string {
    return this.webhookUrl('/webhooks/twilio/voice/wait', { conversationUuid });
  }

  private webhookUrl(path: string, params: Record<string, string>): string {
    const { config } = this.requireVoice();
    const url = new URL(path, `${config.webhookBaseUrl}/`);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    return url.toString();
  }
}

/**
 * Twilio echoes the label back in conference webhooks, which is how a leg
 * is matched to a participant. The nonce keeps labels unique per conference.
 */
function participantLabel(participant: CallParticipant): string {
  const nonce = Math.random().toString(36).slice(2, 10);
  return `${participant.participantType}|${encodeURIComponent(participant.participantId)}|${nonce}`;
}

/**
 * How long Twilio held a call it was asked to place before placing it, in
 * ms: the `queue_time` of a participant it created. The SDK types it as a
 * string, and it is only in the answer to the create; 0 when absent or not a
 * number.
 */
function queueTimeOf(participant: { queueTime?: unknown }): number {
  const queueTimeMs = Number(participant.queueTime);
  return Number.isFinite(queueTimeMs) ? queueTimeMs : 0;
}

function responseStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }

  if ('status' in error && typeof error.status === 'number') {
    return error.status;
  }

  return undefined;
}
