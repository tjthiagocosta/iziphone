'use client';

import { PhoneOff, Play } from 'lucide-react';
import { useCall } from '@/components/providers/CallProvider';
import { useCallContact } from '@/hooks/use-call-contact';
import { formatPhoneNumber } from '@/lib/phone-number';
import { CallControlButton } from './CallControlButton';

/**
 * The call set aside to answer another, docked above the call on the phone,
 * or alone once that one ended: who it is with, Resume, which puts the call
 * on the phone on hold in its place, and End.
 */
export function HeldCallBar() {
  const { heldCall, resumeHeldCall, endHeldCall } = useCall();
  const contact = useCallContact(heldCall?.otherParty ?? null);

  if (!heldCall) {
    return null;
  }

  const name =
    contact?.name ??
    (heldCall.otherParty ? formatPhoneNumber(heldCall.otherParty) : null) ??
    'Unknown caller';

  return (
    <section
      aria-label="Call on hold"
      className="shrink-0 border-t border-border bg-muted/40"
    >
      {heldCall.error && (
        <p
          role="status"
          className="border-b border-border px-4 py-1.5 text-xs text-muted-foreground"
        >
          {heldCall.error}
        </p>
      )}
      <div className="flex items-center gap-2 px-2 py-1 sm:gap-4 sm:px-4">
        <p className="min-w-0 flex-1 truncate text-sm">
          <span className="font-medium">{name}</span>
          <span className="text-yellow-600 dark:text-yellow-500">
            {' '}
            · On hold
          </span>
        </p>
        <CallControlButton
          icon={Play}
          word="Resume"
          onClick={resumeHeldCall}
          disabled={!heldCall.canResume}
        />
        <CallControlButton
          icon={PhoneOff}
          word="End"
          variant="destructive"
          onClick={endHeldCall}
          disabled={!heldCall.canEnd}
        />
      </div>
    </section>
  );
}
