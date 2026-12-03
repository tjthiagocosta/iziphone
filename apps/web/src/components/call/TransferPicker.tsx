'use client';

import { ArrowLeft, PhoneForwarded } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useAuth } from '@/components/providers/AuthProvider';
import { useCall } from '@/components/providers/CallProvider';
import { Button } from '@/components/ui/button';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { useTeammateAvailability } from '@/hooks/use-teammate-availability';
import type { TransferTarget } from '@/hooks/use-telephony-client';
import {
  type TransferWay,
  teammateChoiceOf,
  transferWaysOf,
} from '@/lib/telephony/availability';
import { CallControlButton } from './CallControlButton';

/** A teammate picked in the list, and the ways the call can go to them. */
interface PickedTeammate {
  target: TransferTarget;
  ways: readonly TransferWay[];
}

/**
 * The call bar's transfer button: pick a teammate, then hand the call over
 * at once, ask them first, or send the other party to their voicemail.
 * While the list is open it shows who is on a call, in do not disturb or
 * offline. Such a teammate can still be picked, but only to be sent the
 * call to their voicemail, which rings nobody; the ways that ring them are
 * not offered. That is only a courtesy: the controller refuses to ring
 * them whatever the list said.
 */
export function TransferPicker({ disabled }: { disabled: boolean }) {
  const {
    teammates,
    teammatesError,
    refreshTeammates,
    transferTo,
    sendToVoicemail,
  } = useCall();
  const { getRealtimeToken } = useAuth();
  const [isOpen, setIsOpen] = useState(false);
  const [picked, setPicked] = useState<PickedTeammate | null>(null);
  const firstWay = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const wentBack = useRef(false);
  const availability = useTeammateAvailability({
    userIds: teammates.map((teammate) => teammate.id),
    enabled: isOpen,
    getRealtimeToken,
  });

  // A list that was open when the call stopped being transferable is closed
  // for good, or it would open by itself on the next call that can be.
  if (disabled && isOpen) {
    setIsOpen(false);
  }

  // A blind transfer stays one Enter away from the list it was picked in, or
  // the voicemail of a teammate who cannot be rung, and Back takes the
  // keyboard back to the search it left, not to the page under the button
  // it removed.
  useEffect(() => {
    if (picked) {
      firstWay.current?.focus();
    } else if (wentBack.current) {
      wentBack.current = false;
      search.current?.focus();
    }
  }, [picked]);

  const backToList = () => {
    wentBack.current = true;
    setPicked(null);
  };

  const handleOpenChange = (open: boolean) => {
    setIsOpen(open);
    setPicked(null);
    if (open) {
      // People join and leave while a tab stays open.
      void refreshTeammates();
    }
  };

  const transfer = (target: TransferTarget, way: TransferWay) => {
    setIsOpen(false);
    setPicked(null);
    if (way === 'voicemail') {
      sendToVoicemail(target);
    } else {
      transferTo(target, { askFirst: way === 'ask-first' });
    }
  };

  return (
    <Popover open={isOpen} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <CallControlButton
          icon={PhoneForwarded}
          word="Transfer"
          isOn={isOpen}
          disabled={disabled}
        />
      </PopoverTrigger>
      <PopoverContent className="w-80 p-0" side="top" align="center">
        {picked ? (
          <div className="flex flex-col gap-3 p-3">
            <p className="text-sm">
              Transfer to{' '}
              <span className="font-medium">{picked.target.name}</span>
            </p>
            <div className="flex flex-col gap-2">
              {picked.ways.map((way, index) => (
                <Button
                  key={way}
                  ref={index === 0 ? firstWay : undefined}
                  type="button"
                  size="sm"
                  variant={index === 0 ? 'default' : 'outline'}
                  onClick={() => transfer(picked.target, way)}
                >
                  {WAY_WORDS[way]}
                </Button>
              ))}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={backToList}
              >
                <ArrowLeft />
                Back
              </Button>
            </div>
          </div>
        ) : (
          <Command>
            <CommandInput ref={search} placeholder="Transfer to..." />
            <CommandList>
              <CommandEmpty>
                {teammatesError
                  ? 'The team could not be loaded.'
                  : 'No teammates found.'}
              </CommandEmpty>
              <CommandGroup>
                {teammates.map((teammate) => {
                  const state = availability.get(teammate.id)?.state;
                  const choice = teammateChoiceOf(state);
                  return (
                    <CommandItem
                      key={teammate.id}
                      // Names repeat; the id keeps each entry its own.
                      value={`${teammate.name} ${teammate.id}`}
                      keywords={teammate.departments}
                      onSelect={() =>
                        setPicked({
                          target: { id: teammate.id, name: teammate.name },
                          ways: transferWaysOf(state),
                        })
                      }
                    >
                      <div className="flex w-full items-start justify-between gap-2">
                        <div>
                          <p className="font-medium">{teammate.name}</p>
                          {teammate.departments.length > 0 && (
                            <p className="text-sm text-muted-foreground">
                              {teammate.departments.join(', ')}
                            </p>
                          )}
                        </div>
                        {choice.reason && (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {choice.reason}
                          </span>
                        )}
                      </div>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            </CommandList>
          </Command>
        )}
      </PopoverContent>
    </Popover>
  );
}

const WAY_WORDS: Record<TransferWay, string> = {
  'transfer-now': 'Transfer now',
  'ask-first': 'Ask first',
  voicemail: 'Send to voicemail',
};
