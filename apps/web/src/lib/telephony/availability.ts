import type {
  AvailabilityState,
  DoNotDisturbDuration,
  OwnAvailabilityEvent,
  OwnAvailabilityResponse,
  UnavailableReason,
  UserAvailability,
} from '@repo/dto';
import type { ConnectionStatus } from './connection-status';

/*
 * What the softphone shows of availability: the user's own do not disturb
 * and whether each teammate can be handed a call. The controller decides
 * both; this only keeps what it said in order. Every word from it carries a
 * revision that only grows, so whatever arrives late (an event overtaken by
 * a snapshot, a slow poll overtaken by a fast one) is recognised and dropped.
 */

/**
 * The user's own do not disturb, as this softphone last heard it. Their
 * state is not kept: the softphone knows its own connection better than the
 * controller can tell it, and shows nothing of being busy.
 */
export interface OwnAvailability {
  doNotDisturb: boolean;
  /** When do not disturb ends; null while it is off or lasts until turned off. */
  doNotDisturbUntil: string | null;
  revision: number;
}

/**
 * A snapshot from the controller, read on (re)connect. It is kept unless
 * something newer is known.
 */
export function applyOwnSnapshot(
  current: OwnAvailability | null,
  snapshot: OwnAvailabilityResponse,
): OwnAvailability | null {
  if (current && snapshot.availability.revision < current.revision) {
    return current;
  }
  return ownAvailabilityOf(snapshot);
}

/**
 * The controller's answer to the user switching do not disturb here. It is
 * kept whatever was known before: nothing heard earlier can be newer than
 * the answer to what the user just did, and a revision that looks older only
 * means the controller's Redis was emptied and its revisions began again.
 */
export function applyOwnAnswer(
  answer: OwnAvailabilityResponse,
): OwnAvailability {
  return ownAvailabilityOf(answer);
}

/**
 * An event on the socket. One that is not newer than what is known changes
 * nothing. Do not disturb follows from the state, except while the user
 * reads as offline, which does not say whether it is on.
 */
export function applyOwnEvent(
  current: OwnAvailability | null,
  event: OwnAvailabilityEvent,
): OwnAvailability | null {
  if (current && event.revision <= current.revision) {
    return current;
  }
  if (event.state === 'offline') {
    return current && { ...current, revision: event.revision };
  }
  const doNotDisturb = event.state === 'dnd';
  return {
    doNotDisturb,
    doNotDisturbUntil: doNotDisturb ? event.doNotDisturbUntil : null,
    revision: event.revision,
  };
}

function ownAvailabilityOf({
  availability,
  doNotDisturb,
  doNotDisturbUntil,
}: OwnAvailabilityResponse): OwnAvailability {
  return {
    doNotDisturb,
    doNotDisturbUntil: doNotDisturb ? doNotDisturbUntil : null,
    revision: availability.revision,
  };
}

/** What the status menu calls each duration do not disturb can be turned on for. */
export const DO_NOT_DISTURB_DURATION_LABEL: Record<
  DoNotDisturbDuration,
  string
> = {
  '30m': '30 minutes',
  '1h': '1 hour',
  '2h': '2 hours',
  '4h': '4 hours',
  '24h': '24 hours',
  '1w': '1 week',
};

/** Days ahead within which an end is named by its weekday alone. */
const WEEKDAY_IS_ENOUGH_DAYS = 6;

/**
 * Until when the user's do not disturb lasts, in their local time: the time
 * alone for an end later today, the weekday as well for one within the
 * week, and the date too for one further off (a week from now falls on
 * today's weekday). `now` is a parameter so this stays testable.
 */
export function doNotDisturbEndWording(
  until: string | null,
  now: Date = new Date(),
): string {
  if (until === null) {
    return 'until you turn it off';
  }
  const end = new Date(until);
  const time = end.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
  const days = calendarDaysBetween(now, end);
  if (days <= 0) {
    return `until ${time}`;
  }
  const weekday = end.toLocaleDateString('en-US', { weekday: 'short' });
  if (days <= WEEKDAY_IS_ENOUGH_DAYS) {
    return `until ${weekday} ${time}`;
  }
  const date = end.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  });
  return `until ${weekday}, ${date}, ${time}`;
}

function calendarDaysBetween(from: Date, to: Date): number {
  const startOf = (date: Date) =>
    new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  return Math.round((startOf(to) - startOf(from)) / (24 * 60 * 60 * 1000));
}

/**
 * Teammates' availability, merged per teammate by revision, so that a poll
 * answered late cannot put back what a later one already replaced.
 */
export function mergeTeammateAvailability(
  current: ReadonlyMap<string, UserAvailability>,
  snapshot: readonly UserAvailability[],
): Map<string, UserAvailability> {
  const merged = new Map(current);
  for (const entry of snapshot) {
    const known = merged.get(entry.userId);
    if (!known || entry.revision >= known.revision) {
      merged.set(entry.userId, entry);
    }
  }
  return merged;
}

const UNAVAILABLE_REASON: Record<UnavailableReason, string> = {
  busy: 'On a call',
  dnd: 'Do not disturb',
  offline: 'Offline',
};

/**
 * Whether a teammate can be picked to be rung for a call, by a transfer or
 * an add, and if not, why. A teammate whose availability is not known yet
 * can be picked: the controller refuses to ring somebody who cannot take
 * the call, so this only saves a click.
 */
export function teammateChoiceOf(state: AvailabilityState | undefined): {
  selectable: boolean;
  reason: string | null;
} {
  if (!state || state === 'available') {
    return { selectable: true, reason: null };
  }
  return { selectable: false, reason: UNAVAILABLE_REASON[state] };
}

/** A way the transfer picker can hand a call to a teammate. */
export type TransferWay = 'transfer-now' | 'ask-first' | 'voicemail';

/**
 * The ways a call can be handed to a teammate, in the order the picker
 * offers them. Their voicemail rings nobody, so it is there whatever their
 * availability; the two that ring them only when they can be rung
 * (`teammateChoiceOf`).
 */
export function transferWaysOf(
  state: AvailabilityState | undefined,
): readonly TransferWay[] {
  return teammateChoiceOf(state).selectable
    ? ['transfer-now', 'ask-first', 'voicemail']
    : ['voicemail'];
}

export type IndicatorStatus = ConnectionStatus | 'dnd';

/**
 * What the navbar dot shows: do not disturb matters only while connected.
 * `doNotDisturb` is null while it is not known.
 */
export function indicatorStatus(
  connection: ConnectionStatus,
  doNotDisturb: boolean | null,
): IndicatorStatus {
  return connection === 'online' && doNotDisturb ? 'dnd' : connection;
}
