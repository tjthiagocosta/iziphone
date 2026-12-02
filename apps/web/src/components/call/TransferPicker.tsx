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
import { teammateChoiceOf } from '@/lib/telephony/availability';
import { CallControlButton } from './CallControlButton';

/**
 * The call bar's transfer button: pick a teammate, then hand the call over
 * at once or ask them first. While the list is open it shows who is on a
 * call, in do not disturb or offline, and does not let them be picked. That
 * is only a courtesy: the controller refuses such a transfer whatever the
 * list said.
 */
export function TransferPicker({ disabled }: { disabled: boolean }) {
  const { teammates, teammatesError, refreshTeammates, transferTo } = useCall();
  const { getRealtimeToken } = useAuth();
  const [isOpen, setIsOpen] = useState(false);
  const [picked, setPicked] = useState<TransferTarget | null>(null);
  const transferNow = useRef<HTMLButtonElement>(null);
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

  // A blind transfer stays one Enter away from the list it was picked in,
  // and Back takes the keyboard back to the search it left, not to the page
  // under the button it removed.
  useEffect(() => {
    if (picked) {
      transferNow.current?.focus();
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

  const transfer = (target: TransferTarget, askFirst: boolean) => {
    setIsOpen(false);
    setPicked(null);
    transferTo(target, { askFirst });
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
              Transfer to <span className="font-medium">{picked.name}</span>
            </p>
            <div className="flex flex-col gap-2">
              <Button
                ref={transferNow}
                type="button"
                size="sm"
                onClick={() => transfer(picked, false)}
              >
                Transfer now
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => transfer(picked, true)}
              >
                Ask first
              </Button>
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
                  const choice = teammateChoiceOf(
                    availability.get(teammate.id)?.state,
                  );
                  return (
                    <CommandItem
                      key={teammate.id}
                      // Names repeat; the id keeps each entry its own.
                      value={`${teammate.name} ${teammate.id}`}
                      keywords={teammate.departments}
                      disabled={!choice.selectable}
                      onSelect={() =>
                        setPicked({ id: teammate.id, name: teammate.name })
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
