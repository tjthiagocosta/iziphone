'use client';

import { PhoneOff } from 'lucide-react';
import { useCall } from '@/components/providers/CallProvider';
import { Button } from '@/components/ui/button';
import { formatPhoneNumber } from '@/lib/phone-number';

/**
 * Where the call bar would be, after an attempt to place a call failed
 * before it became one: which number, and why. It stays until dismissed, or
 * until the next call starts or rings.
 */
export function FailedCallAlert() {
  const { otherParty, callError, dismissCallError } = useCall();

  return (
    <section
      aria-label="Call not placed"
      className="flex shrink-0 items-center gap-3 border-t border-border bg-card px-4 py-3"
    >
      <PhoneOff className="h-5 w-5 shrink-0 text-destructive" />
      <div role="alert" className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">
          {otherParty
            ? `The call to ${formatPhoneNumber(otherParty)} was not placed`
            : 'The call was not placed'}
        </p>
        <p className="text-xs text-muted-foreground">{callError}</p>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="shrink-0"
        onClick={dismissCallError}
      >
        Dismiss
      </Button>
    </section>
  );
}
