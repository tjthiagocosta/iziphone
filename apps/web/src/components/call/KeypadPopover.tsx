'use client';

import { Grid3X3 } from 'lucide-react';
import { type RefObject, useRef, useState } from 'react';
import { useCall } from '@/components/providers/CallProvider';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { CallControlButton } from './CallControlButton';

const KEYPAD_KEYS = [
  { digit: '1', letters: '' },
  { digit: '2', letters: 'ABC' },
  { digit: '3', letters: 'DEF' },
  { digit: '4', letters: 'GHI' },
  { digit: '5', letters: 'JKL' },
  { digit: '6', letters: 'MNO' },
  { digit: '7', letters: 'PQRS' },
  { digit: '8', letters: 'TUV' },
  { digit: '9', letters: 'WXYZ' },
  { digit: '*', letters: '' },
  { digit: '0', letters: '+' },
  { digit: '#', letters: '' },
];

const KEYPAD_GAP = 4;

/** How far the top of `outer` lies above the top of `inner`, in pixels. */
function distanceToTopOf(
  outer: HTMLElement | null,
  inner: HTMLElement | null,
): number {
  if (!outer || !inner) {
    return 0;
  }
  return Math.max(
    0,
    inner.getBoundingClientRect().top - outer.getBoundingClientRect().top,
  );
}

/**
 * The call bar's keypad button and the keypad it opens, which sends touch
 * tones for phone menus. It is anchored above its button rather than a
 * dialog, so the rest of the bar stays in reach while it is open; it opens
 * clear of `bar`, which on a phone has a row above the button.
 */
export function KeypadPopover({
  disabled,
  bar,
}: {
  disabled: boolean;
  bar: RefObject<HTMLElement | null>;
}) {
  const { sendDigits } = useCall();
  const [isOpen, setIsOpen] = useState(false);
  const [offset, setOffset] = useState(KEYPAD_GAP);
  const trigger = useRef<HTMLButtonElement>(null);

  function openOrClose(open: boolean) {
    if (open) {
      setOffset(distanceToTopOf(bar.current, trigger.current) + KEYPAD_GAP);
    }
    setIsOpen(open);
  }

  // Closed for good once the call can take no tones, or it would open by
  // itself on the next call.
  if (disabled && isOpen) {
    setIsOpen(false);
  }

  return (
    <Popover open={isOpen} onOpenChange={openOrClose}>
      <PopoverTrigger asChild>
        <CallControlButton
          ref={trigger}
          icon={Grid3X3}
          word="Keypad"
          isOn={isOpen}
          disabled={disabled}
        />
      </PopoverTrigger>
      <PopoverContent
        className="w-60 p-3"
        side="top"
        sideOffset={offset}
        align="center"
        aria-label="Keypad"
      >
        <div className="grid grid-cols-3 gap-2">
          {KEYPAD_KEYS.map((key) => (
            <button
              type="button"
              key={key.digit}
              onClick={() => sendDigits(key.digit)}
              className="flex flex-col items-center justify-center h-12 rounded-full hover:bg-secondary transition-colors"
            >
              <span className="text-xl font-light">{key.digit}</span>
              {key.letters && (
                <span className="text-[9px] text-muted-foreground tracking-widest">
                  {key.letters}
                </span>
              )}
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
