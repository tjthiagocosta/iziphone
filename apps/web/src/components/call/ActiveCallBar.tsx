'use client';

import type { Contact } from '@repo/dto';
import {
  Check,
  Mic,
  MicOff,
  Pause,
  PhoneOff,
  Play,
  User,
  Users,
  Voicemail,
} from 'lucide-react';
import { useRef } from 'react';
import { useAuth } from '@/components/providers/AuthProvider';
import { useCall } from '@/components/providers/CallProvider';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { useCallContact } from '@/hooks/use-call-contact';
import { avatarColorFor } from '@/lib/avatar-color';
import { initialsOf } from '@/lib/initials';
import { formatPhoneNumber } from '@/lib/phone-number';
import {
  addedNumberOf,
  callWith,
  type PartyNames,
  partyBeingAdded,
  partyName,
  partyNumber,
  rosterNoticeText,
  showsPeople,
} from '@/lib/telephony/call-roster';
import {
  type CallStatusTone,
  callStatusLine,
} from '@/lib/telephony/call-status-line';
import { cn } from '@/lib/utils';
import { AddPartyPicker } from './AddPartyPicker';
import { CallControlButton } from './CallControlButton';
import { CallPeoplePopover } from './CallPeoplePopover';
import { KeypadPopover } from './KeypadPopover';
import { TransferPicker } from './TransferPicker';

const TONE_CLASS: Record<CallStatusTone, string> = {
  ringing: 'text-yellow-500',
  connecting: 'text-blue-500',
  connected: 'text-green-500',
  held: 'text-yellow-500',
  transferring: 'text-blue-500',
  adding: 'text-blue-500',
  ending: 'text-orange-500',
  over: 'text-muted-foreground',
};

/**
 * The call on screen, docked along the bottom of the app: who it is with and
 * how it stands on the left, the controls in the middle, End on the right.
 * With a third person on the call, the left side names everybody the user
 * is talking to and opens the list of the people on it.
 */
export function ActiveCallBar() {
  const { user } = useAuth();
  const {
    callStatus,
    otherParty,
    callDuration,
    isMuted,
    isOnHold,
    transfer,
    notice,
    roster,
    addition,
    rosterNotice,
    callRole,
    talkingToOnHold,
    controls,
    peopleOnCall: people,
    teammates,
    endReason,
    callError,
    isEndingCall,
    hangUp,
    toggleMute,
    toggleHold,
    cancelTransfer,
    completeTransfer,
    sendAskToVoicemail,
    removeParty,
  } = useCall();
  const contact = useCallContact(otherParty);
  const beingAdded = partyBeingAdded(roster, addition);
  const addedContact = useCallContact(
    addedNumberOf(people, beingAdded, rosterNotice),
  );
  const bar = useRef<HTMLElement>(null);

  const names: PartyNames = {
    userId: user?.id,
    teammates,
    customerName: contact?.name ?? null,
    addedNumberName: addedContact?.name ?? null,
  };
  const number = otherParty ? formatPhoneNumber(otherParty) : null;
  const name = contact?.name ?? null;
  const statusLine = callStatusLine(
    {
      callStatus,
      isOnHold,
      transfer,
      endReason,
      adding: beingAdded ? partyName(beingAdded, names) : null,
      talkingTo: talkingToOnHold,
    },
    callDuration,
  );
  const isConnected = callStatus === 'connected';
  const isHost = callRole === 'host';
  const message =
    callError ??
    notice ??
    (rosterNotice ? rosterNoticeText(rosterNotice, names) : null);

  const listed = people !== null && showsPeople(people) ? people : null;
  const talkingTo = listed ? callWith(listed, user?.id) : [];
  // The customer alone is shown as on any call, with their contact's name.
  const namesEveryone =
    talkingTo.length > 1 ||
    (talkingTo.length === 1 && talkingTo[0]?.role !== 'customer');
  const onlyOther = talkingTo.length === 1 ? talkingTo[0] : undefined;
  const otherNumber = onlyOther ? partyNumber(onlyOther) : null;

  return (
    <section
      ref={bar}
      aria-label="Current call"
      className="shrink-0 border-t border-border bg-card"
    >
      {message && (
        <p
          role="status"
          className="border-b border-border px-4 py-1.5 text-xs text-muted-foreground"
        >
          {message}
        </p>
      )}
      {/* On a phone the call's party takes a row of its own, above the controls. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-2 sm:flex-nowrap sm:gap-4 sm:px-4">
        <div className="flex min-w-0 basis-full items-center gap-3 sm:flex-1 sm:basis-0">
          {namesEveryone ? (
            <Avatar className="hidden h-10 w-10 sm:flex">
              <AvatarFallback className="bg-muted text-muted-foreground">
                <Users className="h-5 w-5" />
              </AvatarFallback>
            </Avatar>
          ) : (
            <CallPartyAvatar number={otherParty} contact={contact} />
          )}
          <div className="min-w-0">
            {namesEveryone ? (
              <>
                <p className="truncate text-sm font-semibold">
                  {talkingTo
                    .map((party) => partyName(party, names))
                    .join(' and ')}
                </p>
                {onlyOther && otherNumber !== partyName(onlyOther, names) && (
                  <p className="truncate text-xs text-muted-foreground">
                    {otherNumber}
                  </p>
                )}
              </>
            ) : name ? (
              <>
                <p className="truncate text-sm font-semibold">{name}</p>
                <p className="truncate text-xs text-muted-foreground">
                  {number}
                </p>
              </>
            ) : (
              <p className="truncate text-sm font-medium">
                {number ?? 'Unknown caller'}
              </p>
            )}
            <div className="flex items-center gap-2">
              <span
                className={cn('truncate text-xs', TONE_CLASS[statusLine.tone])}
              >
                {statusLine.text}
              </span>
              {/* A call on its way to voicemail cannot be called back. */}
              {transfer && !transfer.toVoicemail && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-6 shrink-0 px-2 text-xs"
                  onClick={cancelTransfer}
                  disabled={!controls.canCancelTransfer}
                >
                  Cancel
                </Button>
              )}
              {isHost && beingAdded && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-6 shrink-0 px-2 text-xs"
                  onClick={removeParty}
                  disabled={!controls.canRemoveParty}
                >
                  Cancel
                </Button>
              )}
              {listed && (
                <CallPeoplePopover
                  people={listed}
                  names={names}
                  canRemove={{
                    shown: isHost,
                    enabled: controls.canRemoveParty,
                  }}
                  onRemove={removeParty}
                />
              )}
            </div>
          </div>
        </div>

        {/* On a phone the controls wrap onto a further row only when they do not fit, as during an answered ask. */}
        <div className="flex min-w-0 flex-wrap items-center gap-y-1 sm:shrink-0 sm:flex-nowrap sm:gap-1">
          <CallControlButton
            icon={isMuted ? MicOff : Mic}
            word={isMuted ? 'Unmute' : 'Mute'}
            isOn={isMuted}
            onClick={toggleMute}
            disabled={!isConnected}
          />
          {/* Somebody added to the call controls none of it but themselves. */}
          {isHost && (
            <>
              <CallControlButton
                icon={isOnHold ? Play : Pause}
                word={isOnHold ? 'Resume' : 'Hold'}
                isOn={isOnHold}
                onClick={toggleHold}
                disabled={!controls.canHold}
              />
              {/* Once an ask has the teammate on the line, it is handed over from here. */}
              {controls.offersComplete ? (
                <>
                  <CallControlButton
                    icon={Check}
                    word="Complete"
                    onClick={completeTransfer}
                    disabled={!controls.canCompleteTransfer}
                  />
                  {/* Or the teammate takes a message instead of the call. */}
                  <CallControlButton
                    icon={Voicemail}
                    word="Send to voicemail"
                    // The control's width fits its word, which is longer than the others'.
                    className="w-auto px-2 sm:w-auto"
                    onClick={sendAskToVoicemail}
                    disabled={!controls.canCompleteTransfer}
                  />
                </>
              ) : (
                <TransferPicker disabled={!controls.canTransfer} />
              )}
              <AddPartyPicker disabled={!controls.canAdd} />
            </>
          )}
          <KeypadPopover disabled={!isConnected} bar={bar} />
        </div>

        <div className="ml-auto flex shrink-0 justify-end sm:ml-0 sm:flex-1">
          <CallControlButton
            icon={PhoneOff}
            word="End"
            variant="destructive"
            onClick={hangUp}
            disabled={isEndingCall}
          />
        </div>
      </div>
    </section>
  );
}

/**
 * The contact's initials in their colour, as everywhere else in the app; a
 * number nobody named gets the colour of the number and its last two digits,
 * as in the inbox. A caller nobody knows gets a plain figure.
 */
function CallPartyAvatar({
  number,
  contact,
}: {
  number: string | null;
  contact: Contact | null;
}) {
  return (
    <Avatar className="hidden h-10 w-10 sm:flex">
      {contact ? (
        <AvatarFallback
          className={cn(avatarColorFor(contact.id), 'text-white')}
        >
          {initialsOf(contact.name, contact.phoneNumber.slice(-2))}
        </AvatarFallback>
      ) : number ? (
        <AvatarFallback className={cn(avatarColorFor(number), 'text-white')}>
          {initialsOf(null, number.slice(-2))}
        </AvatarFallback>
      ) : (
        <AvatarFallback className="bg-muted text-muted-foreground">
          <User className="h-5 w-5" />
        </AvatarFallback>
      )}
    </Avatar>
  );
}
