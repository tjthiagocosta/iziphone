'use client';

import type { UserAvailability } from '@repo/dto';
import { useEffect, useState } from 'react';
import { fetchAvailability } from '@/lib/api/call-controller';
import { mergeTeammateAvailability } from '@/lib/telephony/availability';

/** How often an open transfer list asks again who can take a call. */
const POLL_MS = 10_000;

export interface TeammateAvailabilityOptions {
  userIds: readonly string[];
  /** Asked about only while something shows it, such as an open list. */
  enabled: boolean;
  getRealtimeToken: () => Promise<string>;
}

/**
 * Where each teammate stands, read when `enabled` turns on and every ten
 * seconds after. It starts empty every time, so that nothing from an earlier
 * look (or from before the controller's Redis restarted and its revisions
 * began again) outranks what the controller says now. A teammate missing
 * from the map is not known, which a failed read also leaves them as.
 */
export function useTeammateAvailability({
  userIds,
  enabled,
  getRealtimeToken,
}: TeammateAvailabilityOptions): ReadonlyMap<string, UserAvailability> {
  const [availability, setAvailability] = useState<
    ReadonlyMap<string, UserAvailability>
  >(() => new Map());
  // The ids as one value, so that a new array holding the same teammates
  // does not restart the polling.
  const idList = userIds.join(',');

  useEffect(() => {
    setAvailability(new Map());
    if (!enabled || idList === '') {
      return;
    }

    let isCurrent = true;
    const ids = idList.split(',');
    // A fresh token for every read: a list can stay open for longer than a
    // token lasts.
    const read = () => {
      getRealtimeToken()
        .then((realtimeToken) => fetchAvailability(realtimeToken, ids))
        .then(
          (users) => {
            if (isCurrent) {
              setAvailability((current) =>
                mergeTeammateAvailability(current, users),
              );
            }
          },
          (error: unknown) => {
            // The controller refuses a transfer to someone who cannot take
            // it, so an unknown teammate stays pickable rather than wrongly
            // shown as away.
            console.error('Failed to read teammates availability', error);
            if (isCurrent) {
              setAvailability(new Map());
            }
          },
        );
    };

    read();
    const timer = window.setInterval(read, POLL_MS);
    return () => {
      isCurrent = false;
      window.clearInterval(timer);
    };
  }, [enabled, idList, getRealtimeToken]);

  return availability;
}
