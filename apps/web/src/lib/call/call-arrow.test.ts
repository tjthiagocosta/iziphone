import { describe, expect, test } from 'vitest';
import { callArrow } from './call-arrow';

const OUR_LINE = '+15555550100';
const THEIR_NUMBER = '+15555550123';

describe('callArrow', () => {
  test('points from the other party to our line for a call that came in', () => {
    expect(
      callArrow({ direction: 'inbound', from: THEIR_NUMBER, to: OUR_LINE }),
    ).toBe('(555) 555-0123 → (555) 555-0100');
  });

  test('points from our line to the number dialed for a call an agent placed', () => {
    expect(
      callArrow({ direction: 'outbound', from: OUR_LINE, to: THEIR_NUMBER }),
    ).toBe('(555) 555-0100 → (555) 555-0123');
  });
});
