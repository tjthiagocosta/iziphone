'use client';

import type { Message } from '@repo/dto';
import { useEffect, useState } from 'react';
import { nextStatusChangeAt } from '@/lib/conversation/message-status';

/**
 * The time the texts on a page are read at. It moves only when one of them
 * would read differently, such as a text still sending turning "status
 * unknown", so a thread left open changes when it should and is not
 * re-rendered on a timer while nothing would.
 */
export function useStatusClock(
  messages: readonly Pick<
    Message,
    'direction' | 'status' | 'sentAt' | 'createdAt'
  >[],
): number {
  const [now, setNow] = useState(() => Date.now());
  const changesAt = nextStatusChangeAt(messages, now);

  useEffect(() => {
    if (changesAt === null) {
      return;
    }

    // A timer may fire a little early. Moving to the change at the least
    // keeps `changesAt` moving on, so the next timer is set.
    const timer = window.setTimeout(
      () => setNow(Math.max(Date.now(), changesAt)),
      Math.max(0, changesAt - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [changesAt]);

  return now;
}
