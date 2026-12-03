'use client';

import type { CallParties, CallTransferOutcome, IncomingCall } from '@repo/dto';
import { Device } from '@twilio/voice-sdk';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchCallParties,
  fetchVoiceToken,
  requestAddParty,
  requestAnswerGrant,
  requestAskToVoicemail,
  requestHangup,
  requestHold,
  requestOutboundGrant,
  requestRemoveParty,
  requestResume,
  requestTransfer,
  requestTransferCancel,
  requestTransferComplete,
  requestTransferToVoicemail,
} from '@/lib/api/call-controller';
import type { AddTarget } from '@/lib/telephony/call-roster';
import {
  INITIAL_TELEPHONY_STATE,
  TelephonySession,
  type TelephonyState,
  type TransferTarget,
} from '@/lib/telephony/telephony-session';

export type {
  CallEndReason,
  CallStatus,
  DeviceStatus,
  HeldCall,
  OfferAnswer,
  TelephonyState,
  TransferProgress,
  TransferTarget,
} from '@/lib/telephony/telephony-session';

export interface TelephonyClientOptions {
  /** The user id, which is also the Twilio client identity. Absent while signed out. */
  identity: string | undefined;
  getRealtimeToken: () => Promise<string>;
}

export interface TelephonyClient extends TelephonyState {
  /** Dials `to` from `line`, the E.164 number of one of the user's lines. */
  makeCall: (to: string, line: string) => Promise<void>;
  hangUp: () => Promise<void>;
  /**
   * Answers a call offered to the user by joining it, behind the call on
   * the phone if there is one; `offerOnPhone` is the offer that call was
   * answered from. See the session.
   */
  answerOffer: (
    conversationUuid: string,
    offerOnPhone?: IncomingCall | null,
  ) => Promise<void>;
  /** Brings back the call set aside, swapping it with the call on the phone. */
  resumeHeldCall: (offerOnPhone: IncomingCall | null) => Promise<void>;
  /** Ends the call set aside. */
  endHeldCall: () => Promise<void>;
  /** Forgets the Answer pressed on an offer that is going; see the session. */
  forgetOfferAnswer: (conversationUuid: string) => void;
  toggleMute: () => void;
  sendDigits: (digits: string) => void;
  toggleHold: () => Promise<void>;
  /** Hands the call over, or with `askFirst` talks to the teammate first. */
  transferTo: (
    target: TransferTarget,
    how?: { askFirst: boolean },
  ) => Promise<void>;
  cancelTransfer: () => Promise<void>;
  completeTransfer: () => Promise<void>;
  /** Sends the other party to a teammate's voicemail, ringing nobody. */
  sendToVoicemail: (target: TransferTarget) => Promise<void>;
  /** Sends the other party to the voicemail of the teammate an ask has on the line. */
  sendAskToVoicemail: () => Promise<void>;
  applyTransferOutcome: (outcome: CallTransferOutcome) => void;
  addParty: (target: AddTarget) => Promise<void>;
  removeParty: () => Promise<void>;
  /**
   * Who is on a call. `offer` is the offer the call on screen was answered
   * from, or null for a call the user placed.
   */
  applyCallParties: (roster: CallParties, offer: IncomingCall | null) => void;
  /** Reads back who is on the call on screen, for a roster that may have been missed. */
  readCallParties: (offer: IncomingCall | null) => Promise<void>;
  /** Takes away why the last attempt to place a call failed. */
  dismissCallError: () => void;
}

async function requestMicrophone(): Promise<void> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

/** Runs a telephony session for the signed-in user and mirrors its state into React. */
export function useTelephonyClient({
  identity,
  getRealtimeToken,
}: TelephonyClientOptions): TelephonyClient {
  const [state, setState] = useState<TelephonyState>(INITIAL_TELEPHONY_STATE);
  const sessionRef = useRef<TelephonySession | null>(null);
  const getRealtimeTokenRef = useRef(getRealtimeToken);

  useEffect(() => {
    getRealtimeTokenRef.current = getRealtimeToken;
  }, [getRealtimeToken]);

  useEffect(() => {
    if (!identity) {
      setState(INITIAL_TELEPHONY_STATE);
      return;
    }

    const session = new TelephonySession(
      {
        requestMicrophone,
        fetchVoiceToken: async () =>
          fetchVoiceToken(await getRealtimeTokenRef.current()),
        requestOutboundGrant: async (to, line) =>
          requestOutboundGrant(await getRealtimeTokenRef.current(), to, line),
        requestAnswerGrant: async (conversationUuid, setAside) =>
          requestAnswerGrant(
            await getRealtimeTokenRef.current(),
            conversationUuid,
            setAside,
          ),
        requestResume: async (legSid, setAside) =>
          requestResume(await getRealtimeTokenRef.current(), legSid, setAside),
        requestHangup: async (legSid) =>
          requestHangup(await getRealtimeTokenRef.current(), legSid),
        requestHold: async (legSid, hold) =>
          requestHold(await getRealtimeTokenRef.current(), legSid, hold),
        requestTransfer: async (legSid, targetUserId, askFirst) =>
          requestTransfer(
            await getRealtimeTokenRef.current(),
            legSid,
            targetUserId,
            askFirst,
          ),
        requestTransferCancel: async (legSid) =>
          requestTransferCancel(await getRealtimeTokenRef.current(), legSid),
        requestTransferComplete: async (legSid) =>
          requestTransferComplete(await getRealtimeTokenRef.current(), legSid),
        requestTransferToVoicemail: async (legSid, targetUserId) =>
          requestTransferToVoicemail(
            await getRealtimeTokenRef.current(),
            legSid,
            targetUserId,
          ),
        requestAskToVoicemail: async (legSid) =>
          requestAskToVoicemail(await getRealtimeTokenRef.current(), legSid),
        requestCallParties: async (legSid) =>
          fetchCallParties(await getRealtimeTokenRef.current(), legSid),
        requestAddParty: async (legSid, party) =>
          requestAddParty(await getRealtimeTokenRef.current(), legSid, party),
        requestRemoveParty: async (legSid) =>
          requestRemoveParty(await getRealtimeTokenRef.current(), legSid),
        createDevice: (token) =>
          new Device(token, {
            closeProtection: true,
            logLevel: 'error',
            tokenRefreshMs: 30_000,
          }),
      },
      setState,
      identity,
    );
    sessionRef.current = session;
    void session.start();

    return () => {
      session.dispose();
      sessionRef.current = null;
      setState(INITIAL_TELEPHONY_STATE);
    };
  }, [identity]);

  const makeCall = useCallback(
    (to: string, line: string) =>
      sessionRef.current?.makeCall(to, line) ?? Promise.resolve(),
    [],
  );
  const hangUp = useCallback(
    () => sessionRef.current?.hangUp() ?? Promise.resolve(),
    [],
  );
  const answerOffer = useCallback(
    async (
      conversationUuid: string,
      offerOnPhone: IncomingCall | null = null,
    ) => {
      await sessionRef.current?.answerOffer(conversationUuid, offerOnPhone);
    },
    [],
  );
  const resumeHeldCall = useCallback(
    (offerOnPhone: IncomingCall | null) =>
      sessionRef.current?.resumeHeldCall(offerOnPhone) ?? Promise.resolve(),
    [],
  );
  const endHeldCall = useCallback(
    () => sessionRef.current?.endHeldCall() ?? Promise.resolve(),
    [],
  );
  const forgetOfferAnswer = useCallback((conversationUuid: string) => {
    sessionRef.current?.forgetOfferAnswer(conversationUuid);
  }, []);
  const toggleMute = useCallback(() => {
    sessionRef.current?.toggleMute();
  }, []);
  const sendDigits = useCallback((digits: string) => {
    sessionRef.current?.sendDigits(digits);
  }, []);
  const toggleHold = useCallback(
    () => sessionRef.current?.toggleHold() ?? Promise.resolve(),
    [],
  );
  const transferTo = useCallback(
    (target: TransferTarget, how?: { askFirst: boolean }) =>
      sessionRef.current?.transferTo(target, how) ?? Promise.resolve(),
    [],
  );
  const cancelTransfer = useCallback(
    () => sessionRef.current?.cancelTransfer() ?? Promise.resolve(),
    [],
  );
  const completeTransfer = useCallback(
    () => sessionRef.current?.completeTransfer() ?? Promise.resolve(),
    [],
  );
  const sendToVoicemail = useCallback(
    (target: TransferTarget) =>
      sessionRef.current?.sendToVoicemail(target) ?? Promise.resolve(),
    [],
  );
  const sendAskToVoicemail = useCallback(
    () => sessionRef.current?.sendAskToVoicemail() ?? Promise.resolve(),
    [],
  );
  const applyTransferOutcome = useCallback((outcome: CallTransferOutcome) => {
    sessionRef.current?.applyTransferOutcome(outcome);
  }, []);
  const addParty = useCallback(
    (target: AddTarget) =>
      sessionRef.current?.addParty(target) ?? Promise.resolve(),
    [],
  );
  const removeParty = useCallback(
    () => sessionRef.current?.removeParty() ?? Promise.resolve(),
    [],
  );
  const applyCallParties = useCallback(
    (roster: CallParties, offer: IncomingCall | null) => {
      sessionRef.current?.applyCallParties(roster, offer);
    },
    [],
  );
  const readCallParties = useCallback(
    (offer: IncomingCall | null) =>
      sessionRef.current?.readCallParties(offer) ?? Promise.resolve(),
    [],
  );
  const dismissCallError = useCallback(() => {
    sessionRef.current?.dismissCallError();
  }, []);

  return {
    ...state,
    makeCall,
    hangUp,
    answerOffer,
    resumeHeldCall,
    endHeldCall,
    forgetOfferAnswer,
    toggleMute,
    sendDigits,
    toggleHold,
    transferTo,
    cancelTransfer,
    completeTransfer,
    sendToVoicemail,
    sendAskToVoicemail,
    applyTransferOutcome,
    addParty,
    removeParty,
    applyCallParties,
    readCallParties,
    dismissCallError,
  };
}
