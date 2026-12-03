import { formatDuration } from '../duration';
import type { TelephonyState } from './telephony-session';

/** What the line colours itself by; the call bar maps each to a colour. */
export type CallStatusTone =
  | 'ringing'
  | 'connecting'
  | 'connected'
  | 'held'
  | 'transferring'
  | 'adding'
  | 'ending'
  | 'over';

export interface CallStatusLine {
  text: string;
  tone: CallStatusTone;
}

type CallSnapshot = Pick<
  TelephonyState,
  'callStatus' | 'isOnHold' | 'transfer' | 'endReason'
> & {
  /** The name of the person being added and still ringing, if anybody is. */
  adding?: string | null;
  /**
   * Whom the user talks to while the customer waits on hold for an ask
   * (`talkingToOnHold`), if anybody.
   */
  talkingTo?: string | null;
};

/**
 * The one line under the number in the call bar. A transfer outranks the
 * hold it implies, and a hold outranks the timer, so the agent always reads
 * the thing that explains why the other party cannot hear them. While an
 * ask has two agents talking, that is the hold, and both are told whom
 * they talk to. Somebody being added holds nobody and cannot ring during a
 * hold, so saying so comes before both.
 */
export function callStatusLine(
  call: CallSnapshot,
  durationSeconds: number,
): CallStatusLine {
  switch (call.callStatus) {
    case 'idle':
      return { text: '', tone: 'over' };
    case 'connecting':
      return { text: 'Connecting...', tone: 'connecting' };
    case 'ringing-out':
      return { text: 'Ringing...', tone: 'ringing' };
    case 'disconnecting':
      return { text: 'Ending...', tone: 'ending' };
    case 'disconnected':
      return {
        text:
          call.endReason === 'transferred' ? 'Call transferred' : 'Call ended',
        tone: 'over',
      };
    case 'connected':
      break;
  }

  const { transfer } = call;
  const talkingOnHold = call.talkingTo
    ? ({
        text: `On hold · talking to ${call.talkingTo}`,
        tone: 'held',
      } as const)
    : null;
  if (transfer) {
    // Nobody answers a voicemail, so it reads the same until the leg goes.
    if (transfer.toVoicemail) {
      return {
        text: `Sending to ${transfer.targetName}'s voicemail...`,
        tone: 'transferring',
      };
    }
    if (transfer.status === 'cancelling') {
      return { text: 'Cancelling transfer...', tone: 'transferring' };
    }
    // The teammate of an ask answered long before it was completed, so
    // being handed over reads as the transfer it is.
    if (transfer.status === 'answered' && !transfer.askFirst) {
      return { text: `${transfer.targetName} answered`, tone: 'transferring' };
    }
    if (
      transfer.askFirst &&
      (transfer.status === 'requesting' || transfer.status === 'ringing')
    ) {
      return (
        talkingOnHold ?? {
          text: `Asking ${transfer.targetName}...`,
          tone: 'transferring',
        }
      );
    }
    return {
      text: `Transferring to ${transfer.targetName}...`,
      tone: 'transferring',
    };
  }

  if (talkingOnHold) {
    return talkingOnHold;
  }

  if (call.adding) {
    return { text: `Adding ${call.adding}...`, tone: 'adding' };
  }

  if (call.isOnHold) {
    return {
      text: `On hold · ${formatDuration(durationSeconds)}`,
      tone: 'held',
    };
  }
  return { text: formatDuration(durationSeconds), tone: 'connected' };
}
