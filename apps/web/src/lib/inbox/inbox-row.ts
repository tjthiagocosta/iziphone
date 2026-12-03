import {
  type CallParticipantSummary,
  type CallRecordingSummary,
  callCounterparty,
  callLine,
} from '@repo/dto';
import { callAgentsChain } from '../call/call-agents';
import {
  type MessageFailure,
  messageFailure,
} from '../conversation/message-status';
import { formatDuration } from '../duration';
import { lineName } from '../line';
import { formatPhoneNumber } from '../phone-number';
import { type InboxItem, isMissedCall } from './inbox-item';

/** Everything a row shows, decided away from the component that renders it. */
export interface InboxRow {
  key: string;
  /** Who the row is about: the contact's name, or their number. */
  title: string;
  /** The name alone, for initials; null when the directory has none. */
  name: string | null;
  /** Stable across a rename, so an avatar colour does not move with a name. */
  identity: string;
  /** The initials to show for an unnamed contact: the end of their number. */
  fallback: string;
  /**
   * Which of our numbers the row is on. One contact has a separate row per
   * line, so without this two rows read as the same conversation twice.
   */
  line: string;
  preview: string;
  /** What the row is, for the icon beside its preview. */
  icon: 'message' | 'call' | 'missed' | 'voicemail';
  isMissed: boolean;
  /** The conversation's last message is one of ours that failed. */
  isFailed: boolean;
  unreadCount: number;
  sortKey: number;
  /**
   * The thread to open. A call has none: a contact has one conversation per
   * line, and matching on the number alone would open somebody else's.
   */
  href: string | null;
  /**
   * For a row with no thread to open: the number to dial and our number the
   * call was on, which the call back prefers so the other party sees the
   * number they know. `line` is not a number on the record of a call placed
   * before calls had a line.
   */
  callBack: { number: string; line: string } | null;
}

export function inboxRow(item: InboxItem): InboxRow {
  if (item.kind === 'call') {
    const { call } = item;
    const counterparty = callCounterparty(call);

    return {
      key: item.key,
      title: call.contact?.name ?? formatPhoneNumber(counterparty),
      name: call.contact?.name ?? null,
      identity: call.contact?.id ?? counterparty,
      fallback: counterparty.slice(-2),
      line: lineName({
        phoneNumber: callLine(call),
        // A number we have since released is not in the directory at all, and
        // one that is may have been left unlabelled; the department that
        // answered on it names the line either way.
        label: call.line?.label ?? null,
        ownerName: call.department?.name ?? null,
      }),
      preview: callPreview(call),
      icon: call.hasVoicemail
        ? 'voicemail'
        : isMissedCall(call)
          ? 'missed'
          : 'call',
      isMissed: isMissedCall(call),
      isFailed: false,
      unreadCount: 0,
      sortKey: item.sortKey,
      href: null,
      callBack: { number: counterparty, line: callLine(call) },
    };
  }

  const { conversation } = item;
  const { contact, sourcePhoneNumber } = conversation;
  const failure =
    conversation.lastMessageDirection && conversation.lastMessageStatus
      ? messageFailure({
          direction: conversation.lastMessageDirection,
          status: conversation.lastMessageStatus,
          failureCode: conversation.lastMessageFailureCode,
        })
      : null;

  return {
    key: item.key,
    title: contact.name ?? formatPhoneNumber(contact.phoneNumber),
    name: contact.name,
    identity: contact.id,
    fallback: contact.phoneNumber.slice(-2),
    line: lineName(sourcePhoneNumber),
    preview: conversationPreview(
      conversation.lastMessageDirection,
      conversation.lastMessagePreview ?? '',
      failure,
    ),
    icon: 'message',
    isMissed: false,
    isFailed: failure !== null,
    unreadCount: conversation.unreadCount,
    sortKey: item.sortKey,
    href: `/app/conversations/${conversation.id}`,
    callBack: null,
  };
}

const FAILURE_PREFIX = {
  failed: 'Message failed',
  undelivered: 'Undelivered',
} as const;

/**
 * A text of ours that failed says so before anything else: the reader may
 * be the only one who sees it before the contact is left waiting.
 */
function conversationPreview(
  direction: 'INBOUND' | 'OUTBOUND' | null,
  preview: string,
  failure: MessageFailure | null,
): string {
  if (failure) {
    return `${FAILURE_PREFIX[failure]}: ${preview}`;
  }
  return direction === 'OUTBOUND' ? `You: ${preview}` : preview;
}

/**
 * How long a voicemail is: its recording's own length, not the call's. A
 * call nobody answered has no talk time, so the call's length says nothing
 * of the message left on it. Null while the recording has no known length,
 * and for a voicemail no recording was kept of.
 */
function voicemailLength(
  recordings: readonly Pick<CallRecordingSummary, 'context' | 'duration'>[],
): number | null {
  const voicemail = recordings.find(
    (recording) => recording.context === 'VOICEMAIL',
  );
  return voicemail?.duration || null;
}

function callPreview(call: {
  direction: string;
  status: string;
  duration: number | null;
  hasVoicemail: boolean;
  recordings: readonly CallRecordingSummary[];
  participants: readonly CallParticipantSummary[];
}): string {
  if (call.hasVoicemail) {
    const length = voicemailLength(call.recordings);
    return length ? `Voicemail · ${formatDuration(length)}` : 'Voicemail';
  }

  if (isMissedCall(call)) {
    return 'Missed call';
  }

  const heading = call.direction === 'inbound' ? 'Inbound' : 'Outbound';
  // Only a transferred call names its agents: on any other, the one agent
  // is who the reader expects, and the row reads as it always did.
  const agents = callAgentsChain(call.participants);
  return [heading, call.duration ? formatDuration(call.duration) : null, agents]
    .filter((part) => part !== null)
    .join(' · ');
}
