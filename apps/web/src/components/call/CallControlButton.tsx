'use client';

import type { LucideIcon } from 'lucide-react';
import { forwardRef } from 'react';
import { Button, type ButtonProps } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface CallControlButtonProps
  extends Omit<ButtonProps, 'children' | 'size' | 'asChild'> {
  icon: LucideIcon;
  /** What pressing it does, which is also its accessible name. */
  word: string;
  /** Filled while what it controls is on. */
  isOn?: boolean;
}

/** One control of the call bar: an icon over the word for what it does. */
export const CallControlButton = forwardRef<
  HTMLButtonElement,
  CallControlButtonProps
>(function CallControlButton(
  { icon: Icon, word, isOn = false, variant, className, ...props },
  ref,
) {
  return (
    <Button
      ref={ref}
      type="button"
      variant={variant ?? (isOn ? 'default' : 'ghost')}
      className={cn(
        'h-12 w-14 flex-col gap-1 px-0 text-xs font-normal sm:w-16 [&_svg]:size-5',
        className,
      )}
      {...props}
    >
      <Icon />
      <span className="leading-none">{word}</span>
    </Button>
  );
});
