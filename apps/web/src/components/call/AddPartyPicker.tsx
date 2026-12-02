'use client';

import { toE164PhoneNumber } from '@repo/dto';
import { Phone, UserPlus } from 'lucide-react';
import { useState } from 'react';
import { useAuth } from '@/components/providers/AuthProvider';
import { useCall } from '@/components/providers/CallProvider';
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
import { formatPhoneNumber } from '@/lib/phone-number';
import { teammateChoiceOf } from '@/lib/telephony/availability';
import { CallControlButton } from './CallControlButton';

/**
 * The call bar's add button: pick a teammate, or type a number, and they are
 * rung to join the call while it goes on. The teammates are listed as the
 * transfer list lists them, with the same rule about who can be picked; a
 * number is offered only once what is typed reads as one, the way the
 * controller reads it, so it is never asked to dial something it cannot.
 */
export function AddPartyPicker({ disabled }: { disabled: boolean }) {
  const { teammates, teammatesError, refreshTeammates, addParty } = useCall();
  const { getRealtimeToken } = useAuth();
  const [isOpen, setIsOpen] = useState(false);
  const [search, setSearch] = useState('');
  const availability = useTeammateAvailability({
    userIds: teammates.map((teammate) => teammate.id),
    enabled: isOpen,
    getRealtimeToken,
  });
  const typedNumber = toE164PhoneNumber(search);

  // A list that was open when the call stopped taking an add is closed for
  // good, or it would open by itself on the next call that can.
  if (disabled && isOpen) {
    setIsOpen(false);
  }

  const handleOpenChange = (open: boolean) => {
    setIsOpen(open);
    setSearch('');
    if (open) {
      // People join and leave while a tab stays open.
      void refreshTeammates();
    }
  };

  return (
    <Popover open={isOpen} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <CallControlButton
          icon={UserPlus}
          word="Add"
          isOn={isOpen}
          disabled={disabled}
        />
      </PopoverTrigger>
      <PopoverContent className="w-80 p-0" side="top" align="center">
        <Command>
          <CommandInput
            placeholder="Add a teammate or a number..."
            value={search}
            onValueChange={setSearch}
          />
          <CommandList>
            {typedNumber === null && (
              <CommandEmpty>
                {teammatesError
                  ? 'The team could not be loaded.'
                  : 'No teammates found. Type a number to call it.'}
              </CommandEmpty>
            )}
            {typedNumber !== null && (
              // Shown whatever the filter makes of the digits; a group whose
              // items all fail the filter hides itself, the forced one too.
              <CommandGroup forceMount>
                <CommandItem
                  forceMount
                  value={`number ${typedNumber}`}
                  onSelect={() => {
                    setIsOpen(false);
                    addParty({
                      kind: 'number',
                      phoneNumber: typedNumber,
                      name: formatPhoneNumber(typedNumber),
                    });
                  }}
                >
                  <Phone />
                  <span>Call {formatPhoneNumber(typedNumber)}</span>
                </CommandItem>
              </CommandGroup>
            )}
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
                    onSelect={() => {
                      setIsOpen(false);
                      addParty({
                        kind: 'teammate',
                        userId: teammate.id,
                        name: teammate.name,
                      });
                    }}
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
      </PopoverContent>
    </Popover>
  );
}
