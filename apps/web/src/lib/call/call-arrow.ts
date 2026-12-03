import { callCounterparty, callLine } from '@repo/dto';
import { formatPhoneNumber } from '../phone-number';

/**
 * Which way a call went, as its card says under the title: the number that
 * dialed, then the number it dialed. A call that came in reads from the
 * other party to our line; a call an agent placed reads from our line to
 * the number they dialed.
 */
export function callArrow(call: {
  direction: string;
  from: string;
  to: string;
}): string {
  const theirs = formatPhoneNumber(callCounterparty(call));
  const ours = formatPhoneNumber(callLine(call));

  return call.direction === 'inbound'
    ? `${theirs} → ${ours}`
    : `${ours} → ${theirs}`;
}
