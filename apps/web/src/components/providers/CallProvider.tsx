'use client';

import type {
  CallEnded,
  CallParties,
  CallParty,
  DoNotDisturb,
  IncomingCall,
  MessageActivity,
  Teammate,
} from '@repo/dto';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useCallLines } from '@/hooks/use-call-lines';
import { useCallSocket } from '@/hooks/use-call-socket';
import { useOwnAvailability } from '@/hooks/use-own-availability';
import { useTeammates } from '@/hooks/use-teammates';
import {
  type CallEndReason,
  type CallStatus,
  type DeviceStatus,
  type TransferProgress,
  type TransferTarget,
  useTelephonyClient,
} from '@/hooks/use-telephony-client';
import {
  type CallLineChoice,
  type CallLines,
  chosenLineIdFor,
} from '@/lib/telephony/call-line';
import { callPartyOf, NO_CALL_PARTY } from '@/lib/telephony/call-party';
import {
  type AddProgress,
  type AddTarget,
  type CallControls,
  type CallRole,
  peopleOnCall,
  type RosterNotice,
  roleOnCall,
  talkingToOnHold,
} from '@/lib/telephony/call-roster';
import {
  type HeldCallView,
  heldCallView,
  waitsBehindCall,
} from '@/lib/telephony/call-waiting';
import {
  type OfferStatus,
  offerBeingAnswered,
  offerFate,
  offerStatusOf,
} from '@/lib/telephony/incoming-offer';
import { startRingtone, startWaitingTone } from '@/lib/telephony/ringtone';
import {
  callControlsOf,
  readsRosterBack,
} from '@/lib/telephony/telephony-session';
import { offerIntroduction } from '@/lib/telephony/transfer-offer';
import { useAuth } from './AuthProvider';

export interface CallContextValue {
  deviceStatus: DeviceStatus;
  callStatus: CallStatus;
  /**
   * The number of the other party of the call on screen, or of the last
   * attempt to place one; null when nothing said who rang. See
   * `lib/telephony/call-party`.
   */
  otherParty: string | null;
  /** Seconds since the current call connected. */
  callDuration: number;
  isMuted: boolean;
  /** The other party hears the hold audio; the two cannot hear each other. */
  isOnHold: boolean;
  isHoldPending: boolean;
  /** The transfer this user started and is still on the line for, an ask included. */
  transfer: TransferProgress | null;
  /** Why the last transfer did not go through. */
  notice: string | null;
  /**
   * Who is on the call on screen, as the controller last said; null on an
   * ordinary call. See `lib/telephony/call-roster`.
   */
  roster: CallParties | null;
  /** The add the user asked for, until the controller says who is on the call. */
  addition: AddProgress | null;
  isRemovingParty: boolean;
  /** What the last change to who is on the call should tell the user. */
  rosterNotice: RosterNotice | null;
  /**
   * Whether the user hosts the call on screen, was added to it, or is the
   * teammate a transfer is asking first.
   */
  callRole: CallRole;
  /**
   * Whom the user talks to while the customer waits on hold for an ask; see
   * `talkingToOnHold` in `lib/telephony/call-roster`.
   */
  talkingToOnHold: string | null;
  /**
   * What the host's controls may do now, by the rule the softphone refuses
   * them with; see `callControlsOf` in `lib/telephony/telephony-session`.
   */
  controls: CallControls;
  /** Everybody on the call on screen, for its list; null on an ordinary call. */
  peopleOnCall: readonly CallParty[] | null;
  isEndingCall: boolean;
  /** How the call that just finished ended. */
  endReason: CallEndReason;
  /** Why the phone cannot take or place calls; the status dot says it. */
  phoneError: string | null;
  /** What went wrong with the call on screen, or the last attempt to place one. */
  callError: string | null;
  /** Takes away why the last attempt to place a call failed. */
  dismissCallError: () => void;
  /**
   * A call the controller offered this user, while the phone is free to take
   * it. Nothing else rings for it: answering joins it.
   */
  incomingCall: IncomingCall | null;
  /** What pressing Answer on the offer has come to, if it was pressed. */
  incomingCallStatus: OfferStatus | null;
  /**
   * Who is bringing the user into the offered call, when a teammate is
   * handing it over, asking them first or adding them to it; null for any
   * other call.
   */
  incomingCallIntroduction: string | null;
  /**
   * The offer on screen waits behind the call on the phone: answering it
   * puts that call on hold. See `lib/telephony/call-waiting`.
   */
  incomingCallWaits: boolean;
  /** The call set aside, as its row shows it; null without one. */
  heldCall: HeldCallView | null;
  /** Brings back the call set aside, putting the call on the phone on hold. */
  resumeHeldCall: () => void;
  /** Ends the call set aside. */
  endHeldCall: () => void;
  /** Everyone a call can be handed to; it does not say who is online. */
  teammates: Teammate[];
  teammatesError: Error | null;
  refreshTeammates: () => Promise<void>;
  /**
   * The call that ended most recently, for views that show call history: the
   * API writes that history from the same event, so it is the cue to refetch.
   */
  lastEndedCall: CallEnded | null;
  /**
   * The last message conversation of this user's that changed. It arrives on
   * the same socket as the calls, which is why it is here: the views that show
   * messages read the conversation from the API on it instead of waiting for
   * their next poll.
   */
  lastMessageActivity: MessageActivity | null;
  isSocketConnected: boolean;
  /**
   * Whether the user's do not disturb is on, as the controller keeps it; null
   * until it has said, or while it could not be read. It holds back every
   * call offered to the user, on all their devices, and not the calls they
   * place.
   */
  doNotDisturb: boolean | null;
  /** When do not disturb ends; null while it is off, unknown, or has no end. */
  doNotDisturbUntil: string | null;
  isChangingDoNotDisturb: boolean;
  doNotDisturbError: string | null;
  /** Turn it on, until turned off or for one of the durations, or off. */
  setDoNotDisturb: (request: DoNotDisturb) => void;
  /** Read do not disturb afresh, as after a read of it failed. */
  reloadDoNotDisturb: () => void;
  /** The user's numbers a call may leave from; see `lib/telephony/call-line`. */
  callLines: CallLines;
  /** Asks the API for the lines again; see `useCallLines`. */
  reloadCallLines: () => void;
  /**
   * The line the user picked for calls that no conversation ties to a line,
   * shared by every picker so the dialer and the contacts list agree. Null
   * until they pick one, which means the default line.
   */
  chosenCallLineId: string | null;
  chooseCallLine: (lineId: string) => void;
  /** Dials `to` from `line`, the E.164 number of one of `callLines`. */
  makeCall: (to: string, line: string) => Promise<void>;
  hangUp: () => void;
  sendDigits: (digits: string) => void;
  toggleMute: () => void;
  toggleHold: () => void;
  /**
   * Hands the call to a teammate, or with `askFirst` rings them to talk to
   * the user first; see `TelephonySession.transferTo`.
   */
  transferTo: (target: TransferTarget, how?: { askFirst: boolean }) => void;
  cancelTransfer: () => void;
  /** Hands the call to the teammate an ask has on the line. */
  completeTransfer: () => void;
  /** Sends the other party to a teammate's voicemail; nobody is rung. */
  sendToVoicemail: (target: TransferTarget) => void;
  /** Sends the other party to the voicemail of the teammate an ask has on the line. */
  sendAskToVoicemail: () => void;
  /** Adds a teammate or a number to the call; see `TelephonySession.addParty`. */
  addParty: (target: AddTarget) => void;
  /** Takes the added party off the call, or calls their ring off. */
  removeParty: () => void;
  /** Answers the offer on screen by joining its call. */
  answerIncoming: () => void;
  /** Declines the offer on screen. */
  rejectIncoming: () => void;
}

const CallContext = createContext<CallContextValue | null>(null);

/**
 * Owns the phone for the signed-in user: the Twilio device and the socket
 * over which the call controller offers calls. The socket shows the offer
 * and the device carries the audio. Every call offered to the user rings by
 * its offer alone, a call from outside and a teammate bringing the user into
 * a call alike, and the device joins it when the user answers.
 *
 * That socket is the only one the app opens, so what the controller pushes
 * about message conversations comes through here too, as
 * `lastMessageActivity`.
 */
export function CallProvider({ children }: { children: ReactNode }) {
  const {
    user,
    getRealtimeToken,
    getRealtimeTokenWithLifetime,
    isLoading: isSessionLoading,
  } = useAuth();
  const telephony = useTelephonyClient({
    identity: user?.id,
    getRealtimeToken,
  });
  const availability = useOwnAvailability({
    userId: user?.id,
    getRealtimeToken,
  });
  // The offer the call on screen was answered from, kept for as long as it is
  // shown; see `lib/telephony/call-party`.
  const [callOffer, setCallOffer] = useState<IncomingCall | null>(null);
  const socket = useCallSocket({
    userId: user?.id,
    getRealtimeToken: getRealtimeTokenWithLifetime,
    onTransferOutcome: telephony.applyTransferOutcome,
    // Only the offer names the conversation of a call answered from it.
    onCallParties: (roster) => telephony.applyCallParties(roster, callOffer),
    onConnected: () => {
      availability.resync();
      // A roster sent while the socket was down is lost.
      if (
        readsRosterBack({
          cause: 'socket-connected',
          callStatus: telephony.callStatus,
          offer: callOffer,
        })
      ) {
        void telephony.readCallParties(callOffer);
      }
    },
    onAvailability: availability.applyEvent,
  });
  const directory = useTeammates({ userId: user?.id });
  const { callLines, reload: reloadCallLines } = useCallLines({
    userId: user?.id,
    isLoading: isSessionLoading,
  });
  const [callLineChoice, setCallLineChoice] = useState<CallLineChoice | null>(
    null,
  );
  const userId = user?.id;
  const chooseCallLine = useCallback(
    (lineId: string) => {
      if (userId) {
        setCallLineChoice({ userId, lineId });
      }
    },
    [userId],
  );
  const [callDuration, setCallDuration] = useState(0);

  const { callStatus } = telephony;
  const { incomingCall: offeredCall, clearIncomingCall, rejectCall } = socket;
  const { offerAnswer } = telephony;
  // An offer is answered by asking the controller, and counts as answered
  // for as long as that is under way.
  const answeredOffer = offerBeingAnswered(offeredCall, offerAnswer);
  // The controller rings a user on a call only behind one they can set aside.
  const mayWaitBehind = waitsBehindCall({
    callStatus,
    isEndingCall: telephony.isEndingCall,
    transfer: telephony.transfer,
    addition: telephony.addition,
    heldCall: telephony.heldCall,
    role: roleOnCall({ roster: telephony.roster, offer: callOffer, userId }),
  });
  const fate = offerFate({
    callStatus,
    offer: offeredCall,
    answeredOffer,
    mayWaitBehind,
  });
  const callPartyMemory = useRef(NO_CALL_PARTY);
  const [otherParty, setOtherParty] = useState<string | null>(null);
  // An offer that arrived during a call waits off screen until the phone is
  // free, unless the controller withdraws it first.
  const incomingCall = fate === 'show' ? offeredCall : null;
  const incomingCallWaits =
    incomingCall !== null && callStatus === 'connected' && mayWaitBehind;

  // Counted from when the call first connected, so the time a call spent set
  // aside counts in its length, as time on Hold does.
  const { connectedAt } = telephony;
  useEffect(() => {
    if (callStatus !== 'connected' || connectedAt === null) {
      setCallDuration(0);
      return;
    }
    const tick = () => {
      setCallDuration(Math.floor((Date.now() - connectedAt) / 1000));
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [callStatus, connectedAt]);

  // The phone taken by the call the offer became: the offer has had its day.
  // A layout effect, so that it is gone before the browser paints the call.
  useLayoutEffect(() => {
    if (fate === 'dismiss' && offeredCall) {
      clearIncomingCall(offeredCall);
    }
  }, [fate, offeredCall, clearIncomingCall]);

  // The offer is gone from the screen once the call is answered, so the rule
  // keeps it for as long as the call is shown.
  const { dialedNumber, resumedCall } = telephony;
  useLayoutEffect(() => {
    const party = callPartyOf({
      memory: callPartyMemory.current,
      callStatus,
      dialedNumber,
      answeredOffer,
      resumedCall,
    });
    callPartyMemory.current = party.memory;
    setOtherParty(party.number);
    setCallOffer(party.memory.offer);
  }, [callStatus, dialedNumber, answeredOffer, resumedCall]);

  // A teammate brought into a call is sent its first roster as their leg
  // joins, which can be before this device shows the call connected and
  // takes a roster in.
  const { readCallParties } = telephony;
  useEffect(() => {
    if (
      readsRosterBack({ cause: 'call-connected', callStatus, offer: callOffer })
    ) {
      void readCallParties(callOffer);
    }
  }, [callStatus, callOffer, readCallParties]);

  // A call offered to the user that turned out to be gone when they
  // answered it: taken, over, or no longer ringing them. The offer goes
  // with it, and so does the answer, which would otherwise take away an
  // offer that rings them for the same call again.
  const { forgetOfferAnswer } = telephony;
  useEffect(() => {
    if (
      offerAnswer?.status !== 'gone' ||
      offeredCall?.conversationUuid !== offerAnswer.conversationUuid
    ) {
      return;
    }
    clearIncomingCall(offeredCall);
    forgetOfferAnswer(offerAnswer.conversationUuid);
  }, [offerAnswer, offeredCall, clearIncomingCall, forgetOfferAnswer]);

  // Nothing rings the device for a call offered to the user, so the sound
  // is made here, for as long as the offer is on screen and the user has not
  // answered it.
  const ringsHere = incomingCall !== null && answeredOffer !== incomingCall;
  useEffect(() => {
    if (ringsHere) {
      return incomingCallWaits ? startWaitingTone() : startRingtone();
    }
  }, [ringsHere, incomingCallWaits]);

  const answerIncoming = useCallback(() => {
    if (incomingCall) {
      void telephony.answerOffer(incomingCall.conversationUuid, callOffer);
    }
  }, [telephony.answerOffer, incomingCall, callOffer]);

  const rejectIncoming = useCallback(() => {
    if (incomingCall) {
      forgetOfferAnswer(incomingCall.conversationUuid);
      rejectCall(incomingCall.conversationUuid);
    }
  }, [forgetOfferAnswer, incomingCall, rejectCall]);

  const hangUp = useCallback(() => {
    // An offer waiting behind the call leaves End to the call.
    if (incomingCall && !incomingCallWaits) {
      rejectIncoming();
      return;
    }
    // The call the device placed to join has not joined: to the controller
    // the call still rings the user, and is kept for them. Ending it here
    // is declining it, so that it goes back to the others at once.
    if (offerAnswer?.status === 'joining') {
      rejectCall(offerAnswer.conversationUuid);
    }
    void telephony.hangUp();
  }, [
    incomingCall,
    incomingCallWaits,
    rejectIncoming,
    offerAnswer,
    rejectCall,
    telephony.hangUp,
  ]);

  const {
    toggleHold,
    transferTo,
    cancelTransfer,
    completeTransfer,
    sendToVoicemail,
    sendAskToVoicemail,
    addParty,
    removeParty,
    resumeHeldCall,
    endHeldCall,
  } = telephony;
  const { roster, transfer } = telephony;
  const callRole = roleOnCall({ roster, offer: callOffer, userId });

  const value: CallContextValue = {
    deviceStatus: telephony.deviceStatus,
    callStatus,
    otherParty,
    callDuration,
    isMuted: telephony.isMuted,
    isOnHold: telephony.isOnHold,
    isHoldPending: telephony.isHoldPending,
    transfer,
    notice: telephony.notice,
    roster,
    addition: telephony.addition,
    isRemovingParty: telephony.isRemovingParty,
    rosterNotice: telephony.rosterNotice,
    callRole,
    talkingToOnHold: talkingToOnHold({
      role: callRole,
      transfer,
      roster,
      offer: callOffer,
      teammates: directory.teammates,
    }),
    controls: callControlsOf(telephony),
    peopleOnCall: peopleOnCall({ roster, offer: callOffer, userId }),
    isEndingCall: telephony.isEndingCall,
    endReason: telephony.endReason,
    phoneError: telephony.phoneError,
    callError: telephony.callError,
    dismissCallError: telephony.dismissCallError,
    incomingCall,
    incomingCallStatus: offerStatusOf({
      offer: incomingCall,
      offerAnswer,
      userId,
      teammates: directory.teammates,
    }),
    incomingCallIntroduction: incomingCall
      ? offerIntroduction(incomingCall, directory.teammates)
      : null,
    incomingCallWaits,
    heldCall: heldCallView(telephony),
    resumeHeldCall: () => void resumeHeldCall(callOffer),
    endHeldCall: () => void endHeldCall(),
    teammates: directory.teammates,
    teammatesError: directory.error,
    refreshTeammates: directory.refetch,
    lastEndedCall: socket.lastEndedCall,
    lastMessageActivity: socket.lastMessageActivity,
    isSocketConnected: socket.isConnected,
    doNotDisturb: availability.doNotDisturb,
    doNotDisturbUntil: availability.doNotDisturbUntil,
    isChangingDoNotDisturb: availability.isChangingDoNotDisturb,
    doNotDisturbError: availability.doNotDisturbError,
    setDoNotDisturb: availability.setDoNotDisturb,
    reloadDoNotDisturb: availability.resync,
    callLines,
    reloadCallLines,
    chosenCallLineId: chosenLineIdFor(callLineChoice, userId),
    chooseCallLine,
    makeCall: telephony.makeCall,
    hangUp,
    sendDigits: telephony.sendDigits,
    toggleMute: telephony.toggleMute,
    toggleHold: () => void toggleHold(),
    transferTo: (target, how) => void transferTo(target, how),
    cancelTransfer: () => void cancelTransfer(),
    completeTransfer: () => void completeTransfer(),
    sendToVoicemail: (target) => void sendToVoicemail(target),
    sendAskToVoicemail: () => void sendAskToVoicemail(),
    addParty: (target) => void addParty(target),
    removeParty: () => void removeParty(),
    answerIncoming,
    rejectIncoming,
  };

  return <CallContext.Provider value={value}>{children}</CallContext.Provider>;
}

export function useCall(): CallContextValue {
  const context = useContext(CallContext);
  if (!context) {
    throw new Error('useCall must be used within CallProvider');
  }
  return context;
}
