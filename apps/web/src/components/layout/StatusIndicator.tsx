'use client';

import { DoNotDisturbDurationSchema } from '@repo/dto';
import { useId } from 'react';
import { useCall } from '@/components/providers/CallProvider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  DO_NOT_DISTURB_DURATION_LABEL,
  doNotDisturbEndWording,
  type IndicatorStatus,
  indicatorStatus,
} from '@/lib/telephony/availability';
import { connectionStatus } from '@/lib/telephony/connection-status';
import { cn } from '@/lib/utils';

const DOT_CLASS: Record<IndicatorStatus, string> = {
  online: 'bg-green-500',
  dnd: 'bg-red-500',
  connecting: 'bg-yellow-500 animate-pulse',
  offline: 'bg-gray-400',
};

const LABEL: Record<IndicatorStatus, string> = {
  online: 'Online - Ready to receive calls',
  dnd: 'Do not disturb - Calls will not ring here',
  connecting: 'Connecting...',
  offline: 'Offline - Cannot receive calls',
};

/**
 * A colored dot in the navbar: green online, red in do not disturb, pulsing
 * yellow connecting, gray offline. It opens the do not disturb choices: for
 * one of the offered durations, until turned off, or off.
 */
export function StatusIndicator() {
  const {
    deviceStatus,
    isSocketConnected,
    phoneError,
    doNotDisturb,
    doNotDisturbUntil,
    isChangingDoNotDisturb,
    doNotDisturbError,
    setDoNotDisturb,
    reloadDoNotDisturb,
  } = useCall();
  const choicesLabelId = useId();
  const status = indicatorStatus(
    connectionStatus(deviceStatus, isSocketConnected),
    doNotDisturb,
  );
  const label =
    status === 'offline' && phoneError
      ? `${LABEL[status]}: ${phoneError}`
      : status === 'dnd'
        ? `${LABEL[status]} ${doNotDisturbEndWording(doNotDisturbUntil)}`
        : LABEL[status];
  const choicesDisabled = doNotDisturb === null || isChangingDoNotDisturb;

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        // Choices that could not be read would otherwise stay disabled
        // until the socket reconnects.
        if (open && doNotDisturb === null) {
          reloadDoNotDisturb();
        }
      }}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="relative flex items-center justify-center p-1 rounded-full hover:bg-secondary/50 transition-colors"
              aria-label={label}
            >
              <div
                className={cn(
                  'w-2.5 h-2.5 rounded-full transition-colors',
                  DOT_CLASS[status],
                )}
              />
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="text-xs">
          {label}
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-64">
        <p className="px-2 py-1.5 text-xs text-muted-foreground">{label}</p>
        <DropdownMenuSeparator />
        <DropdownMenuGroup aria-labelledby={choicesLabelId}>
          <DropdownMenuLabel id={choicesLabelId}>
            Do not disturb for
          </DropdownMenuLabel>
          {DoNotDisturbDurationSchema.options.map((duration) => (
            <DropdownMenuItem
              key={duration}
              disabled={choicesDisabled}
              // The menu stays open, so the change is seen to take.
              onSelect={(event) => {
                event.preventDefault();
                setDoNotDisturb({ doNotDisturb: true, duration });
              }}
            >
              {DO_NOT_DISTURB_DURATION_LABEL[duration]}
            </DropdownMenuItem>
          ))}
          <DropdownMenuItem
            disabled={choicesDisabled}
            onSelect={(event) => {
              event.preventDefault();
              setDoNotDisturb({ doNotDisturb: true });
            }}
          >
            Until you turn it off
          </DropdownMenuItem>
        </DropdownMenuGroup>
        {doNotDisturb && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={isChangingDoNotDisturb}
              onSelect={(event) => {
                event.preventDefault();
                setDoNotDisturb({ doNotDisturb: false });
              }}
            >
              Turn off do not disturb
            </DropdownMenuItem>
          </>
        )}
        <p className="px-2 pb-1.5 text-xs text-muted-foreground">
          {doNotDisturbError ??
            'Holds back every call offered to you, on all your devices. You can still place calls.'}
        </p>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
