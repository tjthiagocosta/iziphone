'use client';

import type { MessageConversation } from '@repo/dto';
import { callCounterparty } from '@repo/dto';
import {
  AlertCircle,
  Check,
  CircleCheck,
  CircleHelp,
  Clock,
  PhoneIncoming,
  PhoneMissed,
  PhoneOutgoing,
  Voicemail,
} from 'lucide-react';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { avatarColorFor } from '@/lib/avatar-color';
import { callAgentsSentence } from '@/lib/call/call-agents';
import {
  type MessageStatusReading,
  messageStatusReading,
} from '@/lib/conversation/message-status';
import type { TimelineEntry } from '@/lib/conversation/timeline';
import { formatDuration } from '@/lib/duration';
import { isMissedCall } from '@/lib/inbox/inbox-item';
import { initialsOf } from '@/lib/initials';
import { lineName } from '@/lib/line';
import { formatPhoneNumber } from '@/lib/phone-number';
import { missingVoicemailNotice } from '@/lib/recording/playback';
import { cn } from '@/lib/utils';
import { MessageAttachment } from './MessageAttachment';
import { RecordingPlayer } from './RecordingPlayer';

interface InteractionCardProps {
  entry: TimelineEntry;
  conversation: MessageConversation;
  /** The time the card reads a text's status at. */
  now: number;
}

function timeOf(at: number): string {
  return new Date(at).toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

export function InteractionCard({
  entry,
  conversation,
  now,
}: InteractionCardProps) {
  const { contact, sourcePhoneNumber } = conversation;
  const contactName = contact.name ?? formatPhoneNumber(contact.phoneNumber);

  /*
   * An outbound entry is attributed to the line, not to a person: `Message`
   * records no sender, and on a shared department line the colleague who
   * replied is not necessarily the one reading it now.
   */
  const line = lineName({
    ...sourcePhoneNumber,
    ownerName: conversation.owner?.name,
  });

  if (entry.kind === 'message') {
    const { message } = entry;
    const outbound = message.direction === 'OUTBOUND';
    const reading = messageStatusReading(message, now);
    const failed = reading !== null && 'reason' in reading;

    return (
      <Party
        name={outbound ? line : contactName}
        identity={outbound ? sourcePhoneNumber.id : contact.id}
        fallback={
          outbound
            ? sourcePhoneNumber.phoneNumber.slice(-2)
            : contact.phoneNumber.slice(-2)
        }
        at={entry.at}
      >
        <div
          className={cn(
            'mt-1 rounded-lg p-3 max-w-md',
            failed
              ? 'bg-destructive/10 border border-destructive/30'
              : 'bg-card',
          )}
        >
          {message.body && <p className="text-sm">{message.body}</p>}

          {message.attachments.map((attachment) => (
            <MessageAttachment key={attachment.id} attachment={attachment} />
          ))}

          {reading && <MessageStatusLine reading={reading} />}
        </div>
      </Party>
    );
  }

  const { call } = entry;
  const missed = isMissedCall(call);
  const inbound = call.direction === 'inbound';
  const voicemailNotice = missingVoicemailNotice(
    call.hasVoicemail,
    call.recordings,
  );
  const agents = callAgentsSentence(call.participants);
  const CallIcon = call.hasVoicemail
    ? Voicemail
    : missed
      ? PhoneMissed
      : inbound
        ? PhoneIncoming
        : PhoneOutgoing;

  const title = call.hasVoicemail
    ? `${contactName} left a voicemail`
    : missed
      ? `Missed call from ${contactName}`
      : inbound
        ? `${contactName} called ${line}`
        : `${line} called ${contactName}`;

  return (
    <Party
      name={inbound ? contactName : line}
      identity={inbound ? contact.id : sourcePhoneNumber.id}
      fallback={
        inbound
          ? contact.phoneNumber.slice(-2)
          : sourcePhoneNumber.phoneNumber.slice(-2)
      }
      at={entry.at}
    >
      <div className="mt-1 bg-card rounded-lg p-3 max-w-lg">
        <div className="flex items-start gap-2">
          <CallIcon
            className={cn(
              'h-4 w-4 mt-0.5 shrink-0',
              missed ? 'text-destructive' : 'text-muted-foreground',
            )}
          />
          <div className="flex-1">
            <p
              className={cn(
                'font-medium text-sm',
                missed && 'text-destructive',
              )}
            >
              {title}
            </p>
            <p className="text-xs text-muted-foreground">
              {formatPhoneNumber(callCounterparty(call))} →{' '}
              {formatPhoneNumber(inbound ? call.to : call.from)}
            </p>
            {call.duration !== null && !missed && (
              <p className="text-xs text-muted-foreground mt-1">
                Lasted {formatDuration(call.duration)}
              </p>
            )}
            {agents && (
              <p className="text-xs text-muted-foreground mt-1">{agents}</p>
            )}
          </div>
        </div>

        {/*
         * Every recording the call produced: the voicemail the caller left,
         * and the recording of the call itself, which only supervisors and
         * admins may hear.
         */}
        {call.recordings.map((recording) => (
          <RecordingPlayer
            key={recording.id}
            conversationUuid={call.conversationUuid}
            recording={recording}
          />
        ))}

        {/*
         * A voicemail the timeline knows about and no recording to play: the
         * card says so rather than leaving the heading above nothing.
         */}
        {voicemailNotice && (
          <p className="mt-2 text-xs text-muted-foreground">
            {voicemailNotice}
          </p>
        )}

        {call.transcript && (
          <div className="mt-3 pt-3 border-t border-border">
            <p className="text-xs font-medium text-muted-foreground mb-1">
              Transcript
            </p>
            <p className="text-sm text-muted-foreground">{call.transcript}</p>
          </div>
        )}
      </div>
    </Party>
  );
}

const PROGRESS_ICONS = {
  sending: Clock,
  sent: Check,
  // A single mark, not a pair: delivered is the carrier's word, not a read.
  delivered: CircleCheck,
  unknown: CircleHelp,
} as const;

/** Where an outgoing text is, under its body. */
function MessageStatusLine({ reading }: { reading: MessageStatusReading }) {
  if ('reason' in reading) {
    return (
      <p className="mt-2 flex items-start gap-1.5 text-xs text-destructive">
        <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-px" />
        <span>
          <span className="font-medium">{reading.label}</span>
          {reading.reason && (
            <>
              {' · '}
              <span>
                {reading.reason.type}. {reading.reason.sentence}
              </span>
            </>
          )}
        </span>
      </p>
    );
  }

  const Icon = PROGRESS_ICONS[reading.kind];

  return (
    <p
      className="mt-2 flex items-center gap-1 text-xs text-muted-foreground"
      title={reading.hint ?? undefined}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" />
      {reading.label}
    </p>
  );
}

interface PartyProps {
  name: string;
  identity: string;
  fallback: string;
  at: number;
  children: React.ReactNode;
}

/** The avatar, name and time every entry carries, whoever it came from. */
function Party({ name, identity, fallback, at, children }: PartyProps) {
  return (
    <div className="flex gap-3">
      <Avatar className="h-8 w-8 mt-1">
        <AvatarFallback
          className={cn(avatarColorFor(identity), 'text-white text-sm')}
        >
          {initialsOf(name, fallback)}
        </AvatarFallback>
      </Avatar>

      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <span className="font-medium text-sm">{name}</span>
          <span className="text-xs text-muted-foreground">{timeOf(at)}</span>
        </div>
        {children}
      </div>
    </div>
  );
}
