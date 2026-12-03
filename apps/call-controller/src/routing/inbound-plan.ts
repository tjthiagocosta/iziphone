import type { OpenHoursRoutingType } from '@repo/dto';
import type { CachedRouting } from '@repo/events';
import {
  type BusinessHoursStatus,
  checkBusinessHours,
} from './business-hours.js';
import { ringsOneAtATime } from './ring-order.js';

/*
 * Why a caller ended up in voicemail. The call controller passes the reason
 * back to itself in webhook URLs and picks the greeting from it.
 */
export type VoicemailReason =
  | 'missing-routing'
  | 'closed-hours'
  | 'closed-hours-external'
  | 'user-unavailable'
  | 'fixed-order-unavailable'
  | 'no-agents'
  | 'routing-timeout'
  /**
   * The agent on the call sent the other party to a teammate's voicemail.
   * The message is the teammate's, so no line's greeting is played.
   */
  | 'teammate-voicemail';

const GREETINGS: Record<VoicemailReason, string> = {
  'missing-routing':
    'This number is not configured. Please leave a message after the tone.',
  'closed-hours':
    'We are currently closed. Please leave a message after the tone.',
  'closed-hours-external':
    'Nobody is available right now. Please leave a message after the tone.',
  'user-unavailable':
    'The person you are calling is unavailable. Please leave a message after the tone.',
  'fixed-order-unavailable':
    'Nobody is available right now. Please leave a message after the tone.',
  'no-agents':
    'Nobody is available right now. Please leave a message after the tone.',
  'routing-timeout':
    'Nobody is available right now. Please leave a message after the tone.',
  'teammate-voicemail': 'Please leave a message after the tone.',
};

export function voicemailGreeting(reason: VoicemailReason): string {
  return GREETINGS[reason];
}

/**
 * Every reason there is. The voicemail TwiML carries the reason in its
 * callbacks, so its size can only be bounded by looking at all of them.
 */
export const VOICEMAIL_REASONS: readonly VoicemailReason[] = Object.keys(
  GREETINGS,
) as VoicemailReason[];

/** What a caller hears before the beep. */
export type VoicemailGreeting =
  | { kind: 'recording'; url: string }
  | { kind: 'spoken'; text: string };

/**
 * What a `HEAD` probe of a configured greeting URL found, right before the
 * voicemail TwiML is rendered. Twilio's `<Play>` aborts the whole document on
 * a failed or non-audio fetch and the `<Record>` after it never runs (see
 * `.claude/research/2026-09-18/twilio-play-failure.md`), so the controller
 * must only ever emit `<Play>` for a URL it has just confirmed itself.
 */
export type GreetingProbeOutcome =
  | 'reachable'
  | 'unreachable'
  | 'not-audio'
  | 'timed-out';

/**
 * The greeting URL of a routing entry, if it is one Twilio can be pointed at.
 * The cache types it as any string, so anything but an absolute http(s) URL
 * counts as no greeting rather than reaching the caller as broken audio. The
 * normalized form is ASCII, which keeps odd characters out of the TwiML.
 */
export function usableGreetingUrl(
  cached: string | null | undefined,
): string | undefined {
  const url = cached ? URL.parse(cached) : null;

  return url?.protocol === 'http:' || url?.protocol === 'https:'
    ? url.href
    : undefined;
}

/**
 * A department's own recording replaces the built-in greeting whatever sent
 * the caller to voicemail, but only once a probe has just confirmed Twilio
 * can fetch and play it. Without a confirmed recording, or with none
 * configured, the reason picks the words.
 */
export function chooseVoicemailGreeting(
  reason: VoicemailReason,
  customGreetingUrl: string | undefined,
  probeOutcome: GreetingProbeOutcome | undefined,
): VoicemailGreeting {
  return customGreetingUrl && probeOutcome === 'reachable'
    ? { kind: 'recording', url: customGreetingUrl }
    : { kind: 'spoken', text: voicemailGreeting(reason) };
}

export type InboundCallPlan =
  | { action: 'voicemail'; reason: 'closed-hours' }
  | { action: 'forward'; phoneNumber: string; ringDuration: number }
  | RingPlan;

/** Ring the members of the called number's routing. */
export type RingPlan = {
  action: 'ring';
  /**
   * The members the call may ring, in member order: everybody at once, or
   * in turn. Round robin and longest idle ring them in an order of their
   * own (`ring-order.ts`).
   */
  userIds: string[];
  ringDuration: number | undefined;
  whenNobodyIsAvailable: Extract<
    VoicemailReason,
    'user-unavailable' | 'fixed-order-unavailable' | 'no-agents'
  >;
} & (
  | { strategy: Exclude<OpenHoursRoutingType, 'ROUND_ROBIN'> }
  | {
      strategy: 'ROUND_ROBIN';
      /**
       * The department whose rotation the call takes a turn of, and the
       * whole member order the rotation runs over, inactive members too, so
       * that switching one inactive does not move it.
       */
      rotation: { departmentId: string; memberOrder: string[] };
    }
);

/**
 * Decide what to do with a call to a routed number. Pure: the same routing
 * and instant always give the same plan.
 */
export function planInboundCall(
  routing: CachedRouting,
  now: Date = new Date(),
): InboundCallPlan {
  if (routing.type === 'USER') {
    return {
      action: 'ring',
      strategy: 'SIMULTANEOUS',
      userIds: routing.userIds,
      ringDuration: routing.settings?.ringDuration,
      whenNobodyIsAvailable: 'user-unavailable',
    };
  }

  const settings = routing.settings;
  const status: BusinessHoursStatus = settings
    ? checkBusinessHours(settings, now)
    : { isOpen: true };

  if (settings && !status.isOpen) {
    const closed =
      status.closedReason === 'HOLIDAY'
        ? status.holiday
        : {
            routingType: settings.closedHoursRoutingType,
            routingValue: settings.closedHoursExternalNumber,
          };

    if (closed.routingType === 'EXTERNAL_NUMBER' && closed.routingValue) {
      return {
        action: 'forward',
        phoneNumber: closed.routingValue,
        ringDuration: settings.ringDuration,
      };
    }

    return { action: 'voicemail', reason: 'closed-hours' };
  }

  // An inactive member is still a member, and may still call out from the
  // number, but the department's calls do not ring them.
  const rung = routing.ringUserIds ? new Set(routing.ringUserIds) : null;
  const ringable = (userIds: readonly string[]): string[] =>
    rung ? userIds.filter((userId) => rung.has(userId)) : [...userIds];

  const strategy = settings?.openHoursRoutingType;
  if (settings && ringsOneAtATime(strategy)) {
    const ordered = routing.orderedUsers
      ? [...routing.orderedUsers]
          .sort((left, right) => left.order - right.order)
          .map((user) => user.userId)
      : routing.userIds;
    const inTurn = {
      action: 'ring',
      userIds: ringable(ordered),
      ringDuration: settings.ringDuration,
      whenNobodyIsAvailable: 'fixed-order-unavailable',
    } as const;

    if (strategy === 'ROUND_ROBIN') {
      // Without its department there is no rotation to take a turn of, so
      // the call starts with the first member, as a fixed order does.
      return routing.departmentId
        ? {
            ...inTurn,
            strategy,
            rotation: {
              departmentId: routing.departmentId,
              memberOrder: ordered,
            },
          }
        : { ...inTurn, strategy: 'FIXED_ORDER' };
    }
    return { ...inTurn, strategy };
  }

  return {
    action: 'ring',
    strategy: 'SIMULTANEOUS',
    userIds: ringable(routing.userIds),
    ringDuration: settings?.ringDuration,
    whenNobodyIsAvailable: 'no-agents',
  };
}

/**
 * Whether a call to this number that finds nobody free may ring the people
 * it rings who are on a call, as a second call. A user's own number follows
 * their own setting; a department's only when it rings everyone at once, so
 * a one-at-a-time order never rings anybody who is busy. Absent reads as off.
 */
export function allowsCallWaiting(routing: CachedRouting): boolean {
  if (routing.type === 'USER') {
    return routing.userCallWaiting === true;
  }
  return (
    routing.settings?.openHoursRoutingType === 'SIMULTANEOUS' &&
    routing.settings.callWaiting === true
  );
}
