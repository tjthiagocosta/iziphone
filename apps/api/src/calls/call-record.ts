import type { Prisma } from '@repo/db';
import type {
  CallContact,
  CallDirection,
  CallJoinedAs,
  CallLine,
  CallParticipantSummary,
  CallRecord,
  CallRecordingContext,
  CallRecordingDeletion,
  CallRecordingDeletionReason,
  CallRecordingSummary,
  Role,
} from '@repo/dto';
import { canListenToRecording } from './call-scope.js';

/**
 * Relations every call read needs so it can be mapped to the API shape. The
 * voicemail entry is fetched as one row rather than counted: the reply only
 * says whether there is one.
 */
export const callRecordInclude = {
  user: { select: { id: true, email: true } },
  department: { select: { id: true, name: true } },
  events: {
    where: { eventType: 'VOICEMAIL_COMPLETED' },
    select: { id: true },
    take: 1,
  },
  recordings: {
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      context: true,
      duration: true,
      deletedAt: true,
      deletionReason: true,
      createdAt: true,
    },
  },
  participants: {
    orderBy: [{ joinedAt: 'asc' }, { id: 'asc' }],
    select: {
      joinedAs: true,
      joinedAt: true,
      phoneNumber: true,
      user: { select: { id: true, name: true, email: true } },
    },
  },
} satisfies Prisma.CallInclude;

export interface PersistedCall {
  id: string;
  conversationUuid: string;
  callerLegUuid: string | null;
  agentLegUuid: string | null;
  externalLegUuid: string | null;
  from: string;
  to: string;
  status: string;
  duration: number | null;
  transcript: string | null;
  direction: string;
  provider: CallRecord['provider'];
  userId: string | null;
  departmentId: string | null;
  user: { id: string; email: string } | null;
  department: { id: string; name: string } | null;
  events: ReadonlyArray<{ id: string }>;
  recordings: readonly PersistedRecording[];
  participants: readonly PersistedParticipant[];
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Somebody who was on the call, read in the order they joined it: an agent,
 * who has a user, or an outside number added to it, which has none.
 */
export interface PersistedParticipant {
  joinedAs: CallJoinedAs;
  joinedAt: Date;
  user: { id: string; name: string | null; email: string } | null;
  phoneNumber: string | null;
}

export interface PersistedRecording {
  id: string;
  context: CallRecordingContext;
  duration: number | null;
  deletedAt: Date | null;
  deletionReason: CallRecordingDeletionReason | null;
  createdAt: Date;
}

/**
 * A recording's deletion as the API publishes it, and null while the audio is
 * still there. A row marked deleted without a reason was deleted by hand:
 * that is the only kind of deletion there was before the policy existed.
 */
export function toRecordingDeletion(
  deletedAt: Date | null,
  reason: CallRecordingDeletionReason | null,
): CallRecordingDeletion | null {
  if (deletedAt === null) {
    return null;
  }

  return { reason: reason ?? 'MANUAL', at: deletedAt.toISOString() };
}

/**
 * A recording as a call's card shows it: what it is, how long, and whether its
 * audio is still there. Nothing that names where the audio lives.
 */
function toRecordingSummary(
  recording: PersistedRecording,
): CallRecordingSummary {
  return {
    id: recording.id,
    context: recording.context,
    duration: recording.duration,
    deletion: toRecordingDeletion(
      recording.deletedAt,
      recording.deletionReason,
    ),
    createdAt: recording.createdAt.toISOString(),
  };
}

/**
 * An agent as their colleagues know them: by name, or by email when they have
 * none. A deleted user keeps their row, so the calls they took still say who
 * took them. An outside number is named by the number alone, and only ever
 * joined by being added.
 *
 * Null for a row that names neither, which the one writer cannot produce:
 * the call is published without it rather than failing the whole list.
 */
function toParticipantSummary(
  participant: PersistedParticipant,
): CallParticipantSummary | null {
  const joinedAt = participant.joinedAt.toISOString();

  if (participant.user) {
    return {
      kind: 'agent',
      userId: participant.user.id,
      name: participant.user.name?.trim() || participant.user.email,
      joinedAs: participant.joinedAs,
      joinedAt,
    };
  }

  if (participant.phoneNumber) {
    return {
      kind: 'number',
      phoneNumber: participant.phoneNumber,
      joinedAs: 'ADDED',
      joinedAt,
    };
  }

  return null;
}

/**
 * `Call.direction` is a plain string column, so a row an import or an older
 * provider wrote can hold a value the API's enum does not cover. Anything not
 * recorded as inbound reads as outbound, which is how every caller already
 * interprets it: one odd row shows the wrong arrow instead of failing the
 * whole list, which is what a stricter reading would do.
 */
function toCallDirection(direction: string): CallDirection {
  return direction === 'inbound' ? 'inbound' : 'outbound';
}

/**
 * The API shape of a call. Prisma hands back `Date`s and every column of the
 * row; listing each field keeps the reply to what `CallRecordSchema`
 * describes, so a column added later is not published by accident.
 */
export function toCallRecordDto(
  call: PersistedCall,
  contact: CallContact | null,
  line: CallLine | null,
  role: Role,
): CallRecord {
  return {
    id: call.id,
    conversationUuid: call.conversationUuid,
    callerLegUuid: call.callerLegUuid,
    agentLegUuid: call.agentLegUuid,
    externalLegUuid: call.externalLegUuid,
    from: call.from,
    to: call.to,
    status: call.status,
    duration: call.duration,
    transcript: call.transcript,
    direction: toCallDirection(call.direction),
    provider: call.provider,
    userId: call.userId,
    departmentId: call.departmentId,
    user: call.user,
    department: call.department,
    contact,
    line,
    hasVoicemail: call.events.length > 0,
    /*
     * A recording the reader may not hear is not mentioned at all: telling an
     * agent that the conversation was recorded, and when it was deleted, is
     * what `recordings:listen` reserves for supervisors and admins, and a
     * summary the audio route would refuse is of no use to the client either.
     */
    recordings: call.recordings
      .filter((recording) => canListenToRecording(role, recording.context))
      .map(toRecordingSummary),
    participants: call.participants.flatMap(
      (participant) => toParticipantSummary(participant) ?? [],
    ),
    createdAt: call.createdAt.toISOString(),
    updatedAt: call.updatedAt.toISOString(),
  };
}
