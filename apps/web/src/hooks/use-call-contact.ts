'use client';

import type { Contact } from '@repo/dto';
import { useEffect, useState } from 'react';
import { listContacts } from '@/lib/api/user';
import { contactWithNumber } from '@/lib/telephony/call-party';

/**
 * The contact the agent can see with this number, to name the other party of
 * a call. Asked once each time the number changes, so once per call.
 */
export function useCallContact(number: string | null): Contact | null {
  const [found, setFound] = useState<{
    number: string;
    contact: Contact | null;
  } | null>(null);

  useEffect(() => {
    if (!number) {
      return;
    }
    let isCurrent = true;
    listContacts({ search: number }).then(
      ({ contacts }) => {
        if (isCurrent) {
          setFound({ number, contact: contactWithNumber(contacts, number) });
        }
      },
      () => {
        // Not asked again: the name only dresses the call, the number is
        // shown without it, and a call is no time to add load to an API that
        // just failed. The next call asks afresh.
      },
    );
    return () => {
      isCurrent = false;
    };
  }, [number]);

  return found !== null && found.number === number ? found.contact : null;
}
