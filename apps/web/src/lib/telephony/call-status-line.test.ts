import { describe, expect, test } from 'vitest';
import { callStatusLine } from './call-status-line';
import type { TelephonyState, TransferProgress } from './telephony-session';

type CallSnapshot = Pick<
  TelephonyState,
  'callStatus' | 'isOnHold' | 'transfer' | 'endReason'
>;

const connected: CallSnapshot = {
  callStatus: 'connected',
  isOnHold: false,
  transfer: null,
  endReason: 'ended',
};

const toMorgan: TransferProgress = {
  targetUserId: 'user-9',
  targetName: 'Morgan Reyes',
  askFirst: false,
  status: 'ringing',
};
const askingMorgan: TransferProgress = { ...toMorgan, askFirst: true };

describe('callStatusLine', () => {
  test('a connected call shows how long it has run', () => {
    expect(callStatusLine(connected, 75)).toEqual({
      text: '1:15',
      tone: 'connected',
    });
  });

  test('a held call says so, and keeps the timer', () => {
    expect(callStatusLine({ ...connected, isOnHold: true }, 75)).toEqual({
      text: 'On hold · 1:15',
      tone: 'held',
    });
  });

  test.each<TransferProgress['status']>(['requesting', 'ringing'])(
    'a transfer that is %s names the teammate instead of the hold it implies',
    (status) => {
      expect(
        callStatusLine(
          { ...connected, isOnHold: true, transfer: { ...toMorgan, status } },
          75,
        ),
      ).toEqual({
        text: 'Transferring to Morgan Reyes...',
        tone: 'transferring',
      });
    },
  );

  test('a transfer being called off, or answered, says which', () => {
    expect(
      callStatusLine(
        { ...connected, transfer: { ...toMorgan, status: 'cancelling' } },
        75,
      ).text,
    ).toBe('Cancelling transfer...');
    expect(
      callStatusLine(
        { ...connected, transfer: { ...toMorgan, status: 'answered' } },
        75,
      ).text,
    ).toBe('Morgan Reyes answered');
  });

  test.each<TransferProgress['status']>(['requesting', 'ringing'])(
    'an ask that is %s names the teammate being asked',
    (status) => {
      expect(
        callStatusLine(
          {
            ...connected,
            isOnHold: true,
            transfer: { ...askingMorgan, status },
          },
          75,
        ),
      ).toEqual({ text: 'Asking Morgan Reyes...', tone: 'transferring' });
    },
  );

  test('an ask whose teammate is on the line says the customer is on hold and whom the agent talks to', () => {
    expect(
      callStatusLine(
        {
          ...connected,
          isOnHold: true,
          transfer: askingMorgan,
          talkingTo: 'Morgan Reyes',
        },
        75,
      ),
    ).toEqual({ text: 'On hold · talking to Morgan Reyes', tone: 'held' });
  });

  test('an ask being completed reads as the transfer it is', () => {
    for (const status of ['completing', 'answered'] as const) {
      expect(
        callStatusLine(
          {
            ...connected,
            isOnHold: true,
            transfer: { ...askingMorgan, status },
            talkingTo: 'Morgan Reyes',
          },
          75,
        ).text,
      ).toBe('Transferring to Morgan Reyes...');
    }
    expect(
      callStatusLine(
        {
          ...connected,
          transfer: { ...askingMorgan, status: 'cancelling' },
          talkingTo: 'Morgan Reyes',
        },
        75,
      ).text,
    ).toBe('Cancelling transfer...');
  });

  test("a call being sent to a teammate's voicemail says so until the leg goes, never that they answered", () => {
    for (const transfer of [
      { ...toMorgan, toVoicemail: true, status: 'requesting' },
      { ...toMorgan, toVoicemail: true, status: 'answered' },
      { ...askingMorgan, toVoicemail: true, status: 'completing' },
      { ...askingMorgan, toVoicemail: true, status: 'answered' },
    ] satisfies TransferProgress[]) {
      expect(
        callStatusLine(
          { ...connected, isOnHold: true, transfer, talkingTo: 'Morgan Reyes' },
          75,
        ),
      ).toEqual({
        text: "Sending to Morgan Reyes's voicemail...",
        tone: 'transferring',
      });
    }
    expect(
      callStatusLine(
        {
          ...connected,
          callStatus: 'disconnected',
          endReason: 'transferred',
          transfer: { ...toMorgan, toVoicemail: true, status: 'answered' },
        },
        75,
      ).text,
    ).toBe('Call transferred');
  });

  test('the teammate being asked reads whom they talk to while the customer waits', () => {
    expect(
      callStatusLine({ ...connected, talkingTo: 'Avery Stone' }, 75),
    ).toEqual({ text: 'On hold · talking to Avery Stone', tone: 'held' });
  });

  test('somebody being added is named instead of the timer', () => {
    expect(callStatusLine({ ...connected, adding: 'Jordan Lee' }, 75)).toEqual({
      text: 'Adding Jordan Lee...',
      tone: 'adding',
    });
    expect(callStatusLine({ ...connected, adding: null }, 75)).toEqual({
      text: '1:15',
      tone: 'connected',
    });
  });

  test('a call that is over says so, whoever was being added', () => {
    expect(
      callStatusLine(
        { ...connected, callStatus: 'disconnected', adding: 'Jordan Lee' },
        0,
      ).text,
    ).toBe('Call ended');
  });

  test('a call that was handed over does not read as one that ended', () => {
    expect(
      callStatusLine(
        { ...connected, callStatus: 'disconnected', endReason: 'transferred' },
        0,
      ),
    ).toEqual({ text: 'Call transferred', tone: 'over' });
    expect(
      callStatusLine({ ...connected, callStatus: 'disconnected' }, 0),
    ).toEqual({ text: 'Call ended', tone: 'over' });
  });

  test('a call being set up or torn down shows that, whatever else is set', () => {
    expect(
      callStatusLine({ ...connected, callStatus: 'ringing-out' }, 0),
    ).toEqual({ text: 'Ringing...', tone: 'ringing' });
    expect(
      callStatusLine({ ...connected, callStatus: 'connecting' }, 0),
    ).toEqual({ text: 'Connecting...', tone: 'connecting' });
    expect(
      callStatusLine({ ...connected, callStatus: 'disconnecting' }, 0),
    ).toEqual({ text: 'Ending...', tone: 'ending' });
    expect(callStatusLine({ ...connected, callStatus: 'idle' }, 0).text).toBe(
      '',
    );
  });
});
