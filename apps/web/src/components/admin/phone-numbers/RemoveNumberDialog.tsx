'use client';

import type { PhoneNumberResponse } from '@repo/dto';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { formatPhoneNumber } from '@/lib/phone-number';
import { removeTerms } from '@/lib/phone-numbers/number-terms';
import { TermsList } from './TermsList';

interface RemoveNumberDialogProps {
  /** The number to remove; the dialog is open while it is set. */
  phoneNumber: PhoneNumberResponse | null;
  onClose: () => void;
  /** Reports its own failure through `error`. */
  onConfirm: () => void;
  isLoading: boolean;
  error: string | null;
}

/** Confirms taking a number in the reserve off iziphone while the Twilio account keeps it. */
export function RemoveNumberDialog({
  phoneNumber,
  onClose,
  onConfirm,
  isLoading,
  error,
}: RemoveNumberDialogProps) {
  return (
    <Dialog
      open={phoneNumber !== null}
      // Closing mid-request would hide a refusal only this dialog shows.
      onOpenChange={(open) => !open && !isLoading && onClose()}
    >
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>
            Remove{' '}
            {phoneNumber ? formatPhoneNumber(phoneNumber.phoneNumber) : ''} from
            iziphone?
          </DialogTitle>
          <DialogDescription>
            Only numbers in the reserve can be removed.
          </DialogDescription>
        </DialogHeader>

        <TermsList terms={removeTerms()} />

        {error && (
          <div className="p-3 text-sm text-red-600 bg-red-50 rounded-md dark:bg-red-900/20 dark:text-red-400">
            {error}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={isLoading}>
            Keep the number
          </Button>
          <Button
            variant="destructive"
            onClick={onConfirm}
            disabled={isLoading}
          >
            {isLoading ? 'Removing...' : 'Remove from iziphone'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
