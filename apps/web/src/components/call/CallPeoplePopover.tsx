'use client';

import type { CallParty } from '@repo/dto';
import { Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import {
  type PartyNames,
  partyName,
  partyNumber,
} from '@/lib/telephony/call-roster';

/**
 * The list of the people on the call, opened from the left of the call bar:
 * one row each, the user's own marked "You". The added party's row has the
 * one control there is over a single person, Remove, and only for the host.
 */
export function CallPeoplePopover({
  people,
  names,
  canRemove,
  onRemove,
}: {
  people: readonly CallParty[];
  names: PartyNames;
  /** Whether Remove is offered on the added party's row, and can be pressed now. */
  canRemove: { shown: boolean; enabled: boolean };
  onRemove: () => void;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 shrink-0 gap-1 px-1.5 text-xs"
          aria-label="People on this call"
        >
          <Users className="h-4 w-4" />
          {people.length}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="w-72 p-2"
        side="top"
        align="start"
        aria-label="People on this call"
      >
        <ul className="space-y-1">
          {people.map((party) => {
            const name = partyName(party, names);
            const number = partyNumber(party);
            const isAdded =
              party.role === 'added-teammate' || party.role === 'added-number';
            return (
              <li
                key={`${party.role}-${'userId' in party ? party.userId : party.phoneNumber}`}
                className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{name}</p>
                  {number && number !== name && (
                    <p className="truncate text-xs text-muted-foreground">
                      {number}
                    </p>
                  )}
                  {party.status === 'ringing' && (
                    <p className="text-xs text-blue-500">Ringing...</p>
                  )}
                </div>
                {isAdded && canRemove.shown && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 shrink-0 px-2 text-xs"
                    aria-label={`Remove ${name}`}
                    disabled={!canRemove.enabled}
                    onClick={onRemove}
                  >
                    Remove
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
