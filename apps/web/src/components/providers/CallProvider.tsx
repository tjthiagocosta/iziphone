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
  isOwnRing,
  NO_OFFER_MEMORY,
  OFFER_EXPIRY_MS,
  type OfferStatus,
  offerFate,
  offerStatusOf,
  ownRingBeingAnswered,
} from '@/lib/telephony/incoming-offer';
import { startRingtone } from '@/lib/telephony/ringtone';
import {
  callControlsOf,
  PENDING_ANSWER_TTL_MS,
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
   * A call the controller offered this user: one Twilio may be about to ring
   * the device for, or one that rings by this offer alone.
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
  /** Adds a teammate or a number to the call; see `TelephonySession.addParty`. */
  addParty: (target: AddTarget) => void;
  /** Takes the added party off the call, or calls their ring off. */
  removeParty: () => void;
  answerIncoming: () => void;
  rejectIncoming: () => void;
}

const CallContext = createContext<CallContextValue | null>(null);

/**
 * Owns the phone for the signed-in user: the Twilio device and the socket
 * over which the call controller offers calls. The socket shows the offer
 * and the device carries the audio. A call from outside rings by its offer
 * alone, and the device joins it when the user answers; a teammate bringing
 * the user into a call rings the device as well.
 *
 * That socket is the only one the app opens, so what the controller pushes
 * about message conversations comes through here too, as
 * `lastMessageActivity`.
 */
export function CallProvider({ children }: { children: ReactNode }) {
  const { user, getRealtimeToken, isLoading: isSessionLoading } = useAuth();
  const telephony = useTelephonyClient({
    identity: user?.id,
    getRealtimeToken,
  });
  const availability = useOwnAvailability({
    userId: user?.id,
    getRealtimeToken,
  });
  // The offer the call on screen rang for, kept for as long as it is shown;
  // see `lib/telephony/call-party`.
  const [callOffer, setCallOffer] = useState<IncomingCall | null>(null);
  const socket = useCallSocket({
    userId: user?.id,
    getRealtimeToken,
    onTransferOutcome: telephony.applyTransferOutcome,
    // Only the offer names the conversation of a call that rang in.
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
  const [heldOffer, setHeldOffer] = useState<IncomingCall | null>(null);
  // A new object on every press: pressing Answer again makes the session
  // remember for longer, and the clock here has to restart with it.
  const [answerPress, setAnswerPress] = useState<{
    offer: IncomingCall | null;
  } | null>(null);
  const { offerAnswer } = telephony;
  // An offer that is the ring itself is answered by asking the controller,
  // and counts as answered for as long as that is under way.
  const answeredOffer =
    ownRingBeingAnswered(offeredCall, offerAnswer) ??
    answerPress?.offer ??
    null;
  const [expiredOffer, setExpiredOffer] = useState<IncomingCall | null>(null);
  const offerMemory = useRef(NO_OFFER_MEMORY);
  const callPartyMemory = useRef(NO_CALL_PARTY);
  const [otherParty, setOtherParty] = useState<string | null>(null);
  // An offer that arrived during a call waits off screen for the device to ring.
  const incomingCall = offeredCall === heldOffer ? null : offeredCall;

  useEffect(() => {
    if (callStatus !== 'connected') {
      setCallDuration(0);
      return;
    }
    const timer = window.setInterval(() => {
      setCallDuration((seconds) => seconds + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [callStatus]);

  // The controller says a call ended only once the whole conversation is
  // over, so an offer the device never rings for needs a deadline of its own.
  useEffect(() => {
    if (!offeredCall) {
      return;
    }
    const timer = window.setTimeout(
      () => setExpiredOffer(offeredCall),
      OFFER_EXPIRY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [offeredCall]);

  // The offer arrives while the phone is still idle, before Twilio rings the
  // device, so the rule keeps what it saw last time to tell a ring that
  // stopped from one that has not started. A layout effect, so that an offer
  // that arrives during a call is held back before the browser paints it.
  useLayoutEffect(() => {
    const { fate, memory } = offerFate({
      memory: offerMemory.current,
      callStatus,
      offer: offeredCall,
      answeredOffer,
      expiredOffer,
    });
    offerMemory.current = memory;

    if (fate === 'dismiss' && offeredCall) {
      clearIncomingCall(offeredCall);
    }
    setHeldOffer(memory.heldOffer);
  }, [callStatus, offeredCall, answeredOffer, expiredOffer, clearIncomingCall]);

  // After the one above, which has just said which offer the ring is for.
  // The offer is gone from the screen once the call is answered, so the rule
  // keeps it for as long as the call is shown.
  const { dialedNumber } = telephony;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the rung offer is read from the memory the effect above has just written, which changes with `offeredCall`.
  useLayoutEffect(() => {
    const party = callPartyOf({
      memory: callPartyMemory.current,
      callStatus,
      dialedNumber,
      rungOffer: offerMemory.current.rungOffer,
      answeredOffer,
    });
    callPartyMemory.current = party.memory;
    setOtherParty(party.number);
    setCallOffer(party.memory.offer);
  }, [callStatus, dialedNumber, offeredCall, answeredOffer]);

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

  // The session forgets an early answer the device does not ring for in time;
  // the offer must stop saying "connecting" when it does.
  useEffect(() => {
    if (!answerPress) {
      return;
    }
    const timer = window.setTimeout(
      () => setAnswerPress(null),
      PENDING_ANSWER_TTL_MS,
    );
    return () => window.clearTimeout(timer);
  }, [answerPress]);

  // An Answer pressed before the device rang belongs to the offer it was
  // pressed on. Once that offer is gone — the caller hung up, a colleague took
  // it, it was declined, or another offer replaced it — the answer goes with
  // it; the session would otherwise apply it to whichever call rings next
  // inside its window, and answer a call nobody chose.
  const { cancelPendingAnswer } = telephony;
  useEffect(() => {
    if (!answerPress || answerPress.offer === offeredCall) {
      return;
    }
    cancelPendingAnswer();
    setAnswerPress(null);
  }, [answerPress, offeredCall, cancelPendingAnswer]);

  // A call that rings by its offer and turned out to be gone when the user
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

  // Nothing rings the device for a call that rings by its offer, so the
  // sound is made here, for as long as the offer is on screen and the user
  // has not answered it.
  const ringsHere =
    incomingCall !== null &&
    isOwnRing(incomingCall) &&
    answeredOffer !== incomingCall;
  useEffect(() => {
    if (ringsHere) {
      return startRingtone();
    }
  }, [ringsHere]);

  const answerIncoming = useCallback(() => {
    if (incomingCall && isOwnRing(incomingCall)) {
      void telephony.answerOffer(incomingCall.conversationUuid);
      return;
    }
    telephony.answerIncoming();
    // Before the device rings the session can only remember the answer, so
    // the offer stays up to say so; it is dismissed once the call connects.
    setAnswerPress({ offer: incomingCall });
  }, [telephony.answerOffer, telephony.answerIncoming, incomingCall]);

  const rejectIncoming = useCallback(() => {
    if (incomingCall && isOwnRing(incomingCall)) {
      // No device rings for it, so there is no ring to reject on the device:
      // a rejection remembered there would turn away the next call a
      // teammate rings it for.
      forgetOfferAnswer(incomingCall.conversationUuid);
      rejectCall(incomingCall.conversationUuid);
      return;
    }
    telephony.rejectIncoming();
    if (incomingCall) {
      rejectCall(incomingCall.conversationUuid);
    }
  }, [telephony.rejectIncoming, forgetOfferAnswer, incomingCall, rejectCall]);

  const hangUp = useCallback(() => {
    if (incomingCall) {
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
  }, [incomingCall, rejectIncoming, offerAnswer, rejectCall, telephony.hangUp]);

  const {
    toggleHold,
    transferTo,
    cancelTransfer,
    completeTransfer,
    addParty,
    removeParty,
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
      answeredOffer: answerPress?.offer ?? null,
      deviceStatus: telephony.deviceStatus,
      offerAnswer,
      userId,
      teammates: directory.teammates,
    }),
    incomingCallIntroduction: incomingCall
      ? offerIntroduction(incomingCall, directory.teammates)
      : null,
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
