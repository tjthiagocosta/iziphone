import type { IncomingCall, Teammate } from '@repo/dto';
import { describe, expect, test } from 'vitest';
import { offerIntroduction } from './transfer-offer';

describe('offerIntroduction', () => {
  const teammates: Teammate[] = [
    { id: 'user-8', name: 'Avery Stone', departments: ['Support'] },
    { id: 'user-9', name: 'Morgan Reyes', departments: [] },
  ];
  const offer: IncomingCall = {
    conversationUuid: 'CAcall1',
    from: '+15555550123',
    to: '+15555550100',
  };

  test('an ordinary inbound call has none', () => {
    expect(offerIntroduction(offer, teammates)).toBeNull();
  });

  test('a transferred call names the teammate handing it over', () => {
    expect(
      offerIntroduction(
        { ...offer, transferredBy: { userId: 'user-9' } },
        teammates,
      ),
    ).toBe('Transferred by Morgan Reyes');
  });

  test('a transfer from someone the list does not have still reads as one', () => {
    expect(
      offerIntroduction(
        { ...offer, transferredBy: { userId: 'user-404' } },
        [],
      ),
    ).toBe('Transferred by a teammate');
  });

  test('a call the user is being added to names who is adding them', () => {
    expect(
      offerIntroduction({ ...offer, addedBy: { userId: 'user-8' } }, teammates),
    ).toBe('Avery Stone is adding you to a call');
  });

  test('an add by someone the list does not have still reads as one', () => {
    expect(
      offerIntroduction({ ...offer, addedBy: { userId: 'user-404' } }, []),
    ).toBe('A teammate is adding you to a call');
  });
});
