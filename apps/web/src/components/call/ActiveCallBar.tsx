'use client';

import type { Contact } from '@repo/dto';
import { Mic, MicOff, Pause, PhoneOff, Play, User } from 'lucide-react';
import { useRef } from 'react';
import { useCall } from '@/components/providers/CallProvider';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { useCallContact } from '@/hooks/use-call-contact';
import { avatarColorFor } from '@/lib/avatar-color';
import { initialsOf } from '@/lib/initials';
import { formatPhoneNumber } from '@/lib/phone-number';
import {
  type CallStatusTone,
  callStatusLine,
} from '@/lib/telephony/call-status-line';
import { cn } from '@/lib/utils';
import { CallControlButton } from './CallControlButton';
import { KeypadPopover } from './KeypadPopover';
import { TransferPicker } from './TransferPicker';

const TONE_CLASS: Record<CallStatusTone, string> = {
  ringing: 'text-yellow-500',
  connecting: 'text-blue-500',
  connected: 'text-green-500',
  held: 'text-yellow-500',
  transferring: 'text-blue-500',
  ending: 'text-orange-500',
  over: 'text-muted-foreground',
};

/**
 * The call on screen, docked along the bottom of the app: who it is with and
 * how it stands on the left, the controls in the middle, End on the right.
 */
export function ActiveCallBar() {
  const {
    callStatus,
    otherParty,
    callDuration,
    isMuted,
    isOnHold,
    isHoldPending,
    transfer,
    notice,
    endReason,
    callError,
    isEndingCall,
    hangUp,
    toggleMute,
    toggleHold,
    cancelTransfer,
  } = useCall();
  const contact = useCallContact(otherParty);
  const bar = useRef<HTMLElement>(null);

  const number = otherParty ? formatPhoneNumber(otherParty) : null;
  const name = contact?.name ?? null;
  const statusLine = callStatusLine(
    { callStatus, isOnHold, transfer, endReason },
    callDuration,
  );
  const isConnected = callStatus === 'connected';
  // While a transfer holds the call, hold and a second transfer are refused.
  const canControlCall = isConnected && !transfer;
  // Not before the controller confirms the ring: until then it may not have
  // a transfer to cancel yet.
  const canCancelTransfer = transfer?.status === 'ringing';
  const message = callError ?? notice;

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
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2 sm:flex-nowrap sm:gap-4">
        <div className="flex min-w-0 basis-full items-center gap-3 sm:flex-1 sm:basis-0">
          <CallPartyAvatar number={otherParty} contact={contact} />
          <div className="min-w-0">
            {name ? (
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
              {transfer && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-6 shrink-0 px-2 text-xs"
                  onClick={cancelTransfer}
                  disabled={!canCancelTransfer}
                >
                  Cancel
                </Button>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center sm:gap-1">
          <CallControlButton
            icon={isMuted ? MicOff : Mic}
            word={isMuted ? 'Unmute' : 'Mute'}
            isOn={isMuted}
            onClick={toggleMute}
            disabled={!isConnected}
          />
          <CallControlButton
            icon={isOnHold ? Play : Pause}
            word={isOnHold ? 'Resume' : 'Hold'}
            isOn={isOnHold}
            onClick={toggleHold}
            disabled={!canControlCall || isHoldPending}
          />
          <TransferPicker disabled={!canControlCall || isHoldPending} />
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
