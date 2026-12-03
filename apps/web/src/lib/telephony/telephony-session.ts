/*
 * The softphone's state machine over a Twilio Voice device: registering the
 * browser, answering a call offered to the user by joining it, dialing,
 * muting, holding, handing a call to a teammate, adding one more person to it
 * and hanging up. The device is never rung: every call it carries is one it
 * placed. It decides what the UI shows; the hook that owns it wires it to
 * React and to the SDK, so everything here runs and is tested without a
 * browser.
 */

import {
  type AddCallParty,
  type AnswerOfferRefusal,
  type AnswerOfferResponse,
  type CallControlRefusal,
  CallControlRefusalSchema,
  type CallParties,
  type CallTransferOutcome,
  type IncomingCall,
} from '@repo/dto';
import { canPassByRetrying, retryDelay } from '../api/retry';
import {
  type AddProgress,
  type AddTarget,
  addedPartyOf,
  addRequestOf,
  askNewsOf,
  askStageOf,
  type CallControls,
  callControls,
  handoverNoticeOf,
  holdAfterRoster,
  makesHost,
  newerRoster,
  notJoinedText,
  type OwnTransfer,
  type RosterNotice,
  roleOnCall,
  rosterAnswersAdd,
  rosterNoticeOf,
  withoutAddedParty,
  withoutAsk,
} from './call-roster';
import { resumeRefusalText } from './call-waiting';

export type DeviceStatus = 'offline' | 'connecting' | 'ready' | 'error';

export type CallStatus =
  | 'idle'
  | 'connecting'
  /** The other party of a call this device dialed is being rung. */
  | 'ringing-out'
  | 'connected'
  | 'disconnecting'
  | 'disconnected';

/** Twilio ends a handed-over leg like any other; only the controller knows. */
export type CallEndReason = 'ended' | 'transferred';

/** The teammate a call is being handed to. */
export interface TransferTarget {
  id: string;
  name: string;
}

export interface TransferProgress extends OwnTransfer {
  /**
   * Asked of the controller, ringing the teammate, being called off, being
   * completed, or answered and waiting for this leg to be released. A
   * request whose answer was lost reads as ringing too, since it may be,
   * and can be called off. An ask stays `ringing` while its teammate talks
   * to the user, which only the roster says (`askStageOf`): it can be
   * called off or completed then.
   */
  status: 'requesting' | 'ringing' | 'cancelling' | 'completing' | 'answered';
  /**
   * The other party is being sent to the teammate's voicemail, from the
   * picker or from an ask they answered (`sendToVoicemail`,
   * `sendAskToVoicemail`); nobody rings, and nothing can be called off.
   */
  toVoicemail?: true;
}

/**
 * How answering a call offered to the user stands. No device rings for
 * it: the softphone asks the controller for it, and joins it by placing
 * a call of its own on the grant it is given.
 */
export type OfferAnswer =
  /** The controller is being asked for the call. */
  | { conversationUuid: string; status: 'asking' }
  /** The call was granted and the device is placing its call into it. */
  | { conversationUuid: string; status: 'joining' }
  /** Somebody pressed first; `answeringUserId` may be the user themselves. */
  | {
      conversationUuid: string;
      status: 'being-answered';
      answeringUserId: string;
    }
  /** The call no longer rings the user. */
  | { conversationUuid: string; status: 'gone' }
  | { conversationUuid: string; status: 'phone-not-ready' }
  /** The controller could not be asked, or the device could not call. */
  | { conversationUuid: string; status: 'failed'; message: string }
  /** The call on the phone could not be set aside for it; see `call-waiting`. */
  | { conversationUuid: string; status: 'refused'; reason: AnswerOfferRefusal };

/**
 * The call the user set aside to answer another: the controller holds
 * everybody on it and mutes the user's own leg there, which stays up. It
 * waits for Resume, which swaps it with the call on the phone, or for End.
 */
export interface HeldCall {
  /** The user's own leg on it, which Resume and End are asked by. */
  legSid: string;
  /** As `TelephonyState.dialedNumber` was while it was on the phone. */
  dialedNumber: string | null;
  /** The offer it was answered from, for a call that was offered. */
  offer: IncomingCall | null;
  /** Who was on it, as the last roster before it was set aside said. */
  roster: CallParties | null;
  /** As `TelephonyState.connectedAt` was while it was on the phone. */
  connectedAt: number | null;
  /** Waiting, being brought back, or being ended. */
  status: 'on-hold' | 'resuming' | 'ending';
  /** Why the last Resume did not bring it back. */
  error: string | null;
}

export interface TelephonyState {
  deviceStatus: DeviceStatus;
  callStatus: CallStatus;
  /**
   * The number this device dialed, for the call it placed or its last attempt
   * to place one. Null on a call answered from an offer: the call the device
   * placed to join it names nobody, so the other party is named by the offer.
   */
  dialedNumber: string | null;
  isMuted: boolean;
  /** The other party hears the hold audio and the two cannot hear each other. */
  isOnHold: boolean;
  /** A hold or a resume is in flight; a second press waits for its answer. */
  isHoldPending: boolean;
  /**
   * The transfer this user started and is still on the line for, an ask
   * included until it is completed or called off.
   */
  transfer: TransferProgress | null;
  /** Why the last transfer did not go through, until the next hold or transfer. */
  notice: string | null;
  /**
   * The last Answer pressed on a call offered to the user, while it is
   * under way; what it came to instead of a call stays for
   * `OFFER_ANSWER_NOTICE_MS`, for the offer to say.
   */
  offerAnswer: OfferAnswer | null;
  /**
   * Who is on the call, as the latest roster for it says; null on an
   * ordinary call, which is sent none and only has one if it was read back.
   * See `call-roster`.
   */
  roster: CallParties | null;
  /** The add this user asked for, until a roster answers it. */
  addition: AddProgress | null;
  /** Taking the added party off, or calling their ring off, is in flight. */
  isRemovingParty: boolean;
  /**
   * What the latest roster changed that the user should hear about. The
   * call bar words it, since it has the names. It and `notice` take each
   * other's place.
   */
  rosterNotice: RosterNotice | null;
  /** A hangup is in flight; the button stays disabled until the call drops. */
  isEndingCall: boolean;
  /** How the call that just finished ended; read while it shows as disconnected. */
  endReason: CallEndReason;
  /** Why the phone cannot take or place calls, until it is ready again. */
  phoneError: string | null;
  /**
   * What went wrong with the current call, or with the last attempt to place
   * one. It goes when its call leaves the screen; an attempt that never
   * became a call keeps it until it is dismissed or the next call starts or
   * rings.
   */
  callError: string | null;
  /** The call set aside to answer the one on the phone, or to wait for Resume. */
  heldCall: HeldCall | null;
  /**
   * The call Resume brought back last, as it was while it waited: the call
   * on the phone since then, named by its offer if it has one.
   */
  resumedCall: HeldCall | null;
  /** When the call on the phone connected (`Date.now()`), for its length. */
  connectedAt: number | null;
}

export const INITIAL_TELEPHONY_STATE: TelephonyState = {
  deviceStatus: 'offline',
  callStatus: 'idle',
  dialedNumber: null,
  isMuted: false,
  isOnHold: false,
  isHoldPending: false,
  transfer: null,
  notice: null,
  offerAnswer: null,
  roster: null,
  addition: null,
  isRemovingParty: false,
  rosterNotice: null,
  isEndingCall: false,
  endReason: 'ended',
  phoneError: null,
  callError: null,
  heldCall: null,
  resumedCall: null,
  connectedAt: null,
};

/** The slice of a Twilio `Call` the session drives. */
export interface VoiceCall {
  parameters: Record<string, string>;
  on(event: 'accept', listener: (call: VoiceCall) => void): unknown;
  on(event: 'ringing' | 'disconnect', listener: () => void): unknown;
  on(event: 'mute', listener: (muted: boolean) => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  disconnect(): void;
  mute(shouldMute: boolean): void;
  isMuted(): boolean;
  sendDigits(digits: string): void;
  /** One of the SDK's `Call.State` values. */
  status(): string;
}

/** The slice of a Twilio `Device` the session drives. */
export interface VoiceDevice {
  on(
    event: 'registering' | 'registered' | 'unregistered' | 'tokenWillExpire',
    listener: () => void,
  ): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  register(): Promise<void>;
  destroy(): void;
  connect(options: { params: Record<string, string> }): Promise<VoiceCall>;
  updateToken(token: string): void;
}

export interface TelephonySessionDeps {
  /** Prompts for the microphone; rejects when the browser denies it. */
  requestMicrophone(): Promise<void>;
  /** A Twilio access token for this user; asked again before one expires. */
  fetchVoiceToken(): Promise<string>;
  createDevice(token: string): VoiceDevice;
  /**
   * Asks the call controller whether this user may call `to` from `line`.
   * Resolves to the grant the call is placed on; rejects with the refusal.
   */
  requestOutboundGrant(to: string, line: string): Promise<string>;
  /**
   * Tells the call controller the user pressed Answer on a call that rings
   * them by its offer. Resolves to what came of it; rejects only when the
   * controller could not be asked. `setAside` is the user's own leg on the
   * call the controller sets aside first, for an answer behind it.
   */
  requestAnswerGrant(
    conversationUuid: string,
    setAside?: string,
  ): Promise<AnswerOfferResponse>;
  /**
   * Asks the controller to bring back the call of this leg, set aside, after
   * setting aside the call of `setAside`, the leg the user talks on.
   */
  requestResume(legSid: string, setAside?: string): Promise<void>;
  /** Asks the call controller to end the conversation this leg belongs to. */
  requestHangup(legSid: string): Promise<void>;
  /**
   * Asks the controller to hold or resume the other party of this leg's
   * call. Resolves to whether they are held now.
   */
  requestHold(legSid: string, hold: boolean): Promise<boolean>;
  /**
   * Asks the controller to ring a teammate to take this leg's call over,
   * or, with `askFirst`, to talk to the user first. Resolves once they
   * ring, with the conversation the outcome will name.
   */
  requestTransfer(
    legSid: string,
    targetUserId: string,
    askFirst: boolean,
  ): Promise<{ conversationUuid: string }>;
  /**
   * Asks the controller to stop ringing the teammate, or drop the one an
   * ask is talking to, and give the call back.
   */
  requestTransferCancel(legSid: string): Promise<void>;
  /** Asks the controller to hand the call to the teammate an ask is talking to. */
  requestTransferComplete(legSid: string): Promise<void>;
  /**
   * Asks the controller to send the other party of this leg's call to a
   * teammate's voicemail. Resolves once they are on their way there.
   */
  requestTransferToVoicemail(
    legSid: string,
    targetUserId: string,
  ): Promise<{ conversationUuid: string }>;
  /**
   * Asks the controller to send the other party to the voicemail of the
   * teammate an ask is talking to.
   */
  requestAskToVoicemail(legSid: string): Promise<void>;
  /** Asks the controller who is on this leg's call now, as a roster says it. */
  requestCallParties(legSid: string): Promise<CallParties>;
  /**
   * Asks the controller to add a teammate or a number to this leg's call.
   * Resolves once they ring; who is on the call arrives as a roster.
   */
  requestAddParty(legSid: string, party: AddCallParty): Promise<void>;
  /** Asks the controller to take the added party off, ringing or on the call. */
  requestRemoveParty(legSid: string): Promise<void>;
}

/** How long "Call ended" stays on screen before the call UI goes away. */
export const ENDED_DISPLAY_MS = 1000;

/**
 * How long the offer says what an Answer came to when it was not a call:
 * that somebody else is answering, or why it could not be. As long as the
 * controller keeps a call for whoever pressed first, so that "is answering"
 * is gone when pressing Answer again can succeed.
 */
export const OFFER_ANSWER_NOTICE_MS = 6000;

/**
 * How long a device may go without being registered before it is replaced.
 * Twilio reconnects a lost signalling connection itself, waiting up to 20 s
 * between tries, so this leaves it one full try before the device is given up.
 */
export const REGISTRATION_BOUND_MS = 45_000;

/**
 * A device that stayed registered this long ends a run of failures: the one
 * after it waits the shortest time again. One that fails sooner counts on, so
 * a device that registers and fails at once is not replaced every second.
 */
export const STEADY_REGISTRATION_MS = 60_000;

const CALL_STATE_CLOSED = 'closed';

/**
 * Twilio's SDK sets the leg's SID as `CallSid` once Twilio answers a call
 * this device placed; `CallSID` is read as well, the name the fakes in the
 * tests use. Only these are the SIDs the controller knows; the SDK's own
 * temporary connection ids are of no use to it.
 */
export function getCallSid(call: VoiceCall | null): string | null {
  if (!call) {
    return null;
  }
  return call.parameters.CallSID || call.parameters.CallSid || null;
}

/**
 * Why the softphone might have missed a roster for the call on screen: its
 * socket was down, and has just connected again; or the call was answered
 * from an offer, and a roster sent while the offer still rang was dropped,
 * since a call not yet on the phone shows none.
 */
export type RosterReadCause = 'socket-connected' | 'call-connected';

/**
 * Whether to read the roster of the call on screen back from the
 * controller (`TelephonySession.readCallParties`). After the socket comes
 * back, for any call being connected or on: the host of an ordinary call is
 * answered with a roster that changes nothing on screen. Once a call
 * connects, only for one the user was brought into by a teammate adding
 * them or asking them first, whose first roster can come while it rings.
 */
export function readsRosterBack({
  cause,
  callStatus,
  offer,
}: {
  cause: RosterReadCause;
  callStatus: CallStatus;
  offer: IncomingCall | null;
}): boolean {
  if (cause === 'socket-connected') {
    return callStatus === 'connecting' || callStatus === 'connected';
  }
  return (
    callStatus === 'connected' &&
    (offer?.addedBy !== undefined || offer?.transferredBy?.askFirst === true)
  );
}

/**
 * What the host's controls may do in `state`: the call bar draws them by it,
 * and the session refuses a control it would not offer.
 */
export function callControlsOf(
  state: Pick<
    TelephonyState,
    | 'callStatus'
    | 'isOnHold'
    | 'isHoldPending'
    | 'transfer'
    | 'roster'
    | 'addition'
    | 'isRemovingParty'
  >,
): CallControls {
  const { transfer, roster } = state;
  return callControls({
    isConnected: state.callStatus === 'connected',
    isOnHold: state.isOnHold,
    isHoldPending: state.isHoldPending,
    isTransferring: transfer !== null,
    isTransferOpen: transfer?.status === 'ringing',
    askStage: askStageOf(transfer, roster),
    roster,
    addition: state.addition,
    isRemovingParty: state.isRemovingParty,
  });
}

/**
 * A transfer this session asked for and has not seen settled. The
 * controller's answer and its outcome signal travel separately and arrive in
 * either order, so whichever comes second is recognised by the attempt no
 * longer being the current one.
 */
interface TransferAttempt {
  id: number;
  call: VoiceCall;
  target: TransferTarget;
  /** Known once the controller answers; checked against the outcome's. */
  conversationUuid: string | null;
  askFirst: boolean;
  /**
   * A roster for the call has named this ask, so one without it says the
   * ask is over (`askNewsOf`).
   */
  askSeen: boolean;
}

export class TelephonySession {
  private state = INITIAL_TELEPHONY_STATE;
  private device: VoiceDevice | null = null;
  /** The call in progress, or being set up. */
  private activeCall: VoiceCall | null = null;
  private transferAttempt: TransferAttempt | null = null;
  private transferAttemptCount = 0;
  /**
   * The add asked for on this call, until its answer or a roster settles
   * it; an answer that finds another one here is about an add already
   * settled.
   */
  private addAttempt: { call: VoiceCall } | null = null;
  /**
   * The user asked to take the added party off. The roster that says they
   * are gone can come after the controller's answer, and then says nothing.
   */
  private removalAsked = false;
  /** The call a teammate took over, until Twilio drops this device's leg. */
  private handedOverCall: VoiceCall | null = null;
  /**
   * The call this device placed to answer an offer.
   * Twilio reports it ringing as it does a dial, but nobody is being rung.
   */
  private joiningCall: VoiceCall | null = null;
  /** The Answer the controller is being asked about; replaced when it is given up. */
  private offerAnswerAttempt: object | null = null;
  private offerAnswerTimer: ReturnType<typeof setTimeout> | null = null;
  /** The call "Call ended" is on screen for. */
  private lastEndedCall: VoiceCall | null = null;
  private endedTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Starts and devices that failed in a row, each in a way that can pass. A
   * device that stays registered for `STEADY_REGISTRATION_MS` ends the row.
   */
  private failedStarts = 0;
  private startRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Runs while the device is not registered; replaces it once it runs out. */
  private registrationTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the device last registered, until a failure reads it. */
  private registeredAt: number | null = null;
  /**
   * A device that failed in a way only a new one cures, kept until no call
   * needs it: replacing it would end the call on it.
   */
  private failedDevice: { device: VoiceDevice; error: unknown } | null = null;
  /** The call behind `state.heldCall`. */
  private heldVoiceCall: VoiceCall | null = null;
  /**
   * The devices of calls placed while the registered one carried a call,
   * which the SDK does not let it carry two of. Never registered: each only
   * places its one call, and is destroyed when that call ends.
   */
  private readonly callDevices = new Map<VoiceCall, VoiceDevice>();
  private disposed = false;

  /**
   * `userId` is the signed-in user, whom a roster names among the people on
   * a call.
   */
  constructor(
    private readonly deps: TelephonySessionDeps,
    private readonly onChange: (state: TelephonyState) => void,
    private readonly userId: string,
  ) {}

  getState(): TelephonyState {
    return this.state;
  }

  /**
   * Registers the browser as the user's device. Resolves once the first
   * attempt registered, failed for good, or failed in a way that can pass;
   * that last is tried again, waiting longer each time, until the device
   * registers or the session is disposed. A device that registered and then
   * fails in a way it cannot recover from by itself is replaced the same
   * way, once no call is on it.
   */
  async start(): Promise<void> {
    try {
      await this.deps.requestMicrophone();
    } catch (error) {
      // Not tried again: asking would prompt the user again, or be refused
      // again. They have to allow the microphone, or plug one in, and reload.
      this.startFailed(error, false);
      return;
    }
    if (this.disposed) return;

    await this.registerDevice();
  }

  private async registerDevice(): Promise<void> {
    this.update({ deviceStatus: 'connecting', phoneError: null });

    let token: string;
    try {
      token = await this.deps.fetchVoiceToken();
    } catch (error) {
      this.startFailed(error, canPassByRetrying(error));
      return;
    }
    if (this.disposed) return;

    let device: VoiceDevice;
    try {
      device = this.deps.createDevice(token);
    } catch (error) {
      // The browser cannot run the phone, which trying again does not change.
      this.startFailed(error, false);
      return;
    }
    this.device = device;

    // A device that was replaced still reports while it is torn down, and
    // Twilio's own reconnection may answer late; only the current one counts.
    device.on('registering', () => {
      if (this.device !== device) return;
      this.awaitRegistration(device);
      this.update({ deviceStatus: 'connecting' });
    });
    device.on('registered', () => {
      if (this.device !== device) return;
      this.registered();
      this.update({ deviceStatus: 'ready', phoneError: null });
    });
    device.on('unregistered', () => {
      if (this.device !== device) return;
      this.awaitRegistration(device);
      this.update({ deviceStatus: 'offline' });
    });
    device.on('error', (error) => {
      if (this.device !== device) return;
      // The device reports its registration with its own events, and an
      // error does not change it: Twilio's device raises the errors of its
      // calls and of its signalling here too, and a device that is still
      // registered still places calls. Those of a call reach that call's own
      // listener, and Twilio logs the rest itself. A refused token is the one
      // that costs the registration, since Twilio stops renewing it.
      if (!isAccessTokenError(error)) return;
      this.update({
        deviceStatus: 'error',
        phoneError: messageOf(error, 'The phone reported an error'),
      });
      this.deviceFailed(device, error);
    });
    device.on('tokenWillExpire', () => {
      if (this.device !== device) return;
      void this.refreshToken(device);
    });

    this.awaitRegistration(device);
    try {
      await device.register();
    } catch (error) {
      if (this.disposed) return;
      this.deviceFailed(device, error);
    }
  }

  /**
   * Starts the bound a device has to register in, unless it is already
   * running: it counts from the moment the device stopped being registered.
   */
  private awaitRegistration(device: VoiceDevice): void {
    if (this.registrationTimer !== null) return;
    this.registrationTimer = setTimeout(() => {
      this.registrationTimer = null;
      this.deviceFailed(
        device,
        new Error('The phone took too long to connect'),
      );
    }, REGISTRATION_BOUND_MS);
  }

  private registered(): void {
    this.clearRegistrationTimer();
    this.registeredAt = Date.now();
    // It cured itself: Twilio reconnected it, with the token it had.
    this.failedDevice = null;
  }

  /**
   * The device failed in a way only a new one cures: a token Twilio no
   * longer takes, or a registration that did not complete in time. It is
   * replaced as a failed start would be, once no call is on it.
   */
  private deviceFailed(device: VoiceDevice, error: unknown): void {
    if (this.disposed || this.device !== device) return;
    this.clearRegistrationTimer();
    const registeredAt = this.registeredAt;
    this.registeredAt = null;
    if (
      registeredAt !== null &&
      Date.now() - registeredAt >= STEADY_REGISTRATION_MS
    ) {
      this.failedStarts = 0;
    }
    this.failedDevice = { device, error };
    this.replaceFailedDeviceWhenFree();
  }

  /**
   * Replaces a failed device unless a call is on it, set aside, being placed
   * through it, or about to be: an Answer whose grant is still being asked for
   * places its call through the device it started with. It waits, and is
   * asked again when that call or that answer ends.
   */
  private replaceFailedDeviceWhenFree(): void {
    const failed = this.failedDevice;
    if (
      !failed ||
      this.disposed ||
      this.hasCall() ||
      this.heldVoiceCall !== null ||
      this.state.offerAnswer?.status === 'asking'
    ) {
      return;
    }
    this.failedDevice = null;
    if (this.device !== failed.device) return;

    // Let go of before it is destroyed, so that what it reports while torn
    // down is ignored. Destroying it silences it, and the next attempt does
    // not leave two devices registering side by side.
    this.device = null;
    failed.device.destroy();
    // While a call held it, the failed device may have started the bound
    // again; left running, it would count for the next device and then fire
    // for a device nobody listens to, leaving the next one unbounded.
    this.clearRegistrationTimer();
    this.startFailed(failed.error, true);
  }

  /** Whether a call is on the device, or being placed through it. */
  private hasCall(): boolean {
    return (
      this.activeCall !== null ||
      (this.state.callStatus !== 'idle' &&
        this.state.callStatus !== 'disconnected')
    );
  }

  private clearRegistrationTimer(): void {
    if (this.registrationTimer !== null) {
      clearTimeout(this.registrationTimer);
      this.registrationTimer = null;
    }
  }

  /**
   * Shows why the phone could not start. One that can pass is tried again,
   * meanwhile reading as connecting rather than offline.
   */
  private startFailed(error: unknown, canPass: boolean): void {
    if (this.disposed) return;
    const message = messageOf(error, 'The phone could not start');
    if (!canPass) {
      this.update({ deviceStatus: 'error', phoneError: message });
      return;
    }

    this.update({ deviceStatus: 'connecting', phoneError: message });
    this.failedStarts += 1;
    this.startRetryTimer = setTimeout(
      () => {
        this.startRetryTimer = null;
        void this.registerDevice();
      },
      retryDelay(this.failedStarts, error),
    );
  }

  /** Tears the device down. Twilio drops any call still on it. */
  dispose(): void {
    this.disposed = true;
    this.clearEndedTimer();
    this.clearOfferAnswerTimer();
    if (this.startRetryTimer !== null) {
      clearTimeout(this.startRetryTimer);
      this.startRetryTimer = null;
    }
    this.clearRegistrationTimer();
    this.failedDevice = null;
    // Let go of first: a device reports going unregistered as it is
    // destroyed, which would otherwise start the registration bound again.
    const device = this.device;
    this.device = null;
    device?.destroy();
    const callDevices = [...this.callDevices.values()];
    this.callDevices.clear();
    for (const callDevice of callDevices) {
      callDevice.destroy();
    }
    this.heldVoiceCall = null;
    this.activeCall = null;
    this.joiningCall = null;
    this.transferAttempt = null;
    this.addAttempt = null;
    this.handedOverCall = null;
    this.lastEndedCall = null;
  }

  /**
   * Dials `to` from `line`, one of the user's own numbers. The call controller
   * decides whether the user may call from it: it is asked for a grant first,
   * and the call is placed on that grant, which is all Twilio is told. A
   * refusal ends the attempt here, with the controller's reason; a call
   * without a line is never asked for, because there is no number of the
   * deployment for it to fall back to.
   */
  async makeCall(to: string, line: string): Promise<void> {
    const device = this.device;
    if (!device || this.state.deviceStatus !== 'ready') {
      this.dialRefused(to, 'The phone is not ready');
      return;
    }
    if (!line) {
      this.dialRefused(to, 'Choose a number to call from');
      return;
    }
    if (
      this.activeCall ||
      this.state.callStatus === 'connecting' ||
      // Resume is about to put the call set aside on the phone.
      this.state.heldCall?.status === 'resuming'
    ) {
      this.dialRefused(to, 'A call is already in progress');
      return;
    }

    this.clearEndedTimer();
    this.update({
      callStatus: 'connecting',
      dialedNumber: to,
      isMuted: false,
      isEndingCall: false,
      callError: null,
    });

    try {
      const grant = await this.deps.requestOutboundGrant(to, line);
      // A call answered meanwhile has taken the phone; it is not ours to end.
      if (this.disposed || this.activeCall) return;

      const call = await this.placeCall(device, {
        type: 'outbound-pstn',
        grant,
      });
      if (this.disposed) return;

      this.activeCall = call;
      this.bind(call);
    } catch (error) {
      if (this.disposed || this.activeCall) return;
      // The number stays, to say which call was not placed.
      this.update({
        callStatus: 'idle',
        callError: messageOf(error, 'The call could not be started'),
      });
      this.replaceFailedDeviceWhenFree();
    }
  }

  /**
   * A dial turned down before anything was asked of the controller. With a
   * call on the phone the reason is said on that call's bar; otherwise it is
   * an attempt that never became a call, and it takes the place of whatever
   * call is still shown as ended.
   */
  private dialRefused(to: string, reason: string): void {
    if (this.hasCall()) {
      this.update({ callError: reason });
      return;
    }
    this.clearEndedTimer();
    this.update({ callStatus: 'idle', dialedNumber: to, callError: reason });
  }

  /** Takes away the reason an attempt to place a call failed, once it was read. */
  dismissCallError(): void {
    if (this.state.callStatus !== 'idle') return;
    this.update({ dialedNumber: null, callError: null });
  }

  /**
   * Ends the current call. The controller is asked to release the other
   * parties first; whether or not it answers, the local leg is dropped, so
   * the user is never stuck on a call because a server was unreachable.
   */
  async hangUp(): Promise<void> {
    const call = this.activeCall;
    if (!call || this.state.isEndingCall) return;

    this.update({ isEndingCall: true, callError: null });

    // A call placed to join that has not joined is no leg the controller
    // can be asked to hang up: to it the call still rings the user, and
    // whoever ends it here declines the offer it was answered from.
    const isUnjoined =
      call === this.joiningCall && this.state.offerAnswer?.status === 'joining';
    const legSid = isUnjoined ? null : getCallSid(call);
    if (legSid) {
      try {
        await this.deps.requestHangup(legSid);
      } catch (error) {
        // Said while this call, or its end, is on screen. Past that the user
        // has no call left here to act on, and on the next call it would
        // read as being about that one.
        if (this.activeCall === call || this.isEndShownFor(call)) {
          this.update({
            callError: messageOf(
              error,
              'The call could not be ended on the server',
            ),
          });
        }
      }
    }
    // The controller ends the leg before it answers, so Twilio's disconnect
    // can come first and end the call here. Marking it "disconnecting" then
    // would keep it there: a closed call emits nothing more.
    if (this.disposed || this.activeCall !== call) return;

    this.update({ callStatus: 'disconnecting' });
    call.disconnect();
  }

  /**
   * Answers a call offered to the user: no device rings for it, so the
   * controller is asked for the call, and the device joins it by placing a
   * call on the grant that comes back. The first to ask gets the grant;
   * anybody else is told who is answering, and the offer says so
   * (`offerAnswer`). The phone counts as free until the grant is here, so
   * the offer stays up to say how the answer goes; from then on it is a
   * call like one the user placed, and ends like one.
   *
   * With a call on the phone, the answer names it for the controller to set
   * aside first, and that call moves to `heldCall` once the grant is here,
   * keeping `offerOnPhone`, the offer it was answered from, to be named by.
   */
  async answerOffer(
    conversationUuid: string,
    offerOnPhone: IncomingCall | null = null,
  ): Promise<void> {
    const device = this.device;
    if (!device || this.state.deviceStatus !== 'ready') {
      this.offerAnswerCameTo({ conversationUuid, status: 'phone-not-ready' });
      return;
    }
    // A second press while the first is asked about.
    if (this.state.offerAnswer?.status === 'asking') {
      return;
    }
    const aside = this.callToSetAside();
    if (aside === undefined) {
      return;
    }
    // The call on the phone, which the controller sets aside before it
    // grants the answer; a call already aside stays where it is either way.
    const phoneCallAside =
      aside !== null && aside.call === this.activeCall ? aside : null;

    const attempt = {};
    this.offerAnswerAttempt = attempt;
    this.clearOfferAnswerTimer();
    this.update({ offerAnswer: { conversationUuid, status: 'asking' } });

    // Whether the phone was taken for this answer: until then it may be
    // taken by another call, which a failure here must leave alone.
    let isPlacing = false;
    try {
      const answer = await (aside === null
        ? this.deps.requestAnswerGrant(conversationUuid)
        : this.deps.requestAnswerGrant(conversationUuid, aside.legSid));
      if (this.disposed) return;
      // Declined meanwhile. A grant not used runs out, and the call goes
      // back to the others; the call on the phone, set aside for it, is
      // taken back.
      if (this.offerAnswerAttempt !== attempt) {
        if (answer.outcome === 'granted' && this.offerAnswerAttempt === null) {
          await this.takeBack(phoneCallAside, offerOnPhone);
        }
        return;
      }
      // A call dialed meanwhile has taken the phone.
      if (
        this.activeCall !== null
          ? this.activeCall !== aside?.call
          : this.hasCall()
      ) {
        this.update({ offerAnswer: null });
        return;
      }
      if (answer.outcome === 'refused') {
        this.offerAnswerCameTo({
          conversationUuid,
          status: 'refused',
          reason: answer.reason,
        });
        return;
      }
      if (answer.outcome !== 'granted') {
        this.offerAnswerCameTo(
          answer.outcome === 'being-answered'
            ? {
                conversationUuid,
                status: 'being-answered',
                answeringUserId: answer.answeringUserId,
              }
            : { conversationUuid, status: 'gone' },
        );
        return;
      }

      this.clearEndedTimer();
      isPlacing = true;
      // The controller has set the call on the phone aside by now.
      const onPhone = this.activeCall;
      const setAside =
        onPhone !== null && aside !== null
          ? this.moveAside(onPhone, aside.legSid, offerOnPhone)
          : {};
      this.update({
        ...setAside,
        callStatus: 'connecting',
        // The other party is named by the offer.
        dialedNumber: null,
        isMuted: false,
        isEndingCall: false,
        callError: null,
        offerAnswer: { conversationUuid, status: 'joining' },
      });
      const call = await this.placeCall(device, {
        type: 'answer-offer',
        grant: answer.grant,
      });
      if (this.disposed) return;

      this.activeCall = call;
      this.joiningCall = call;
      this.bind(call);
    } catch (error) {
      if (this.disposed) return;
      // No answer, or one that does not say: the controller may have set
      // the call on the phone aside for a grant that never came here.
      if (
        !isPlacing &&
        phoneCallAside !== null &&
        this.activeCall === phoneCallAside.call
      ) {
        const isCurrent = this.offerAnswerAttempt === attempt;
        if (isCurrent) {
          this.offerAnswerCameTo({
            conversationUuid,
            status: 'failed',
            message: messageOf(error, 'The call could not be answered'),
          });
        }
        if (isCurrent || this.offerAnswerAttempt === null) {
          await this.takeBack(phoneCallAside, offerOnPhone);
        }
        return;
      }
      if (this.offerAnswerAttempt !== attempt || this.activeCall) {
        return;
      }
      if (isPlacing) {
        this.update({ callStatus: 'idle' });
      } else if (this.hasCall()) {
        // A call dialed meanwhile has taken the phone.
        this.update({ offerAnswer: null });
        return;
      }
      this.offerAnswerCameTo({
        conversationUuid,
        status: 'failed',
        message: messageOf(error, 'The call could not be answered'),
      });
    } finally {
      // A device that failed while the controller was asked waited for this
      // answer; a call placed on it now holds it in turn.
      this.replaceFailedDeviceWhenFree();
    }
  }

  /**
   * Forgets the Answer pressed on this offer, for when the offer goes: the
   * user declined it after all, or it was taken away. An answer the
   * controller is still being asked about is given up; a call already being
   * placed is not, and ends as a call does.
   */
  forgetOfferAnswer(conversationUuid: string): void {
    const answer = this.state.offerAnswer;
    if (
      !answer ||
      answer.conversationUuid !== conversationUuid ||
      answer.status === 'joining'
    ) {
      return;
    }
    this.offerAnswerAttempt = null;
    this.clearOfferAnswerTimer();
    this.update({ offerAnswer: null });
    // The answer given up will place no call, so a failed device need not
    // wait for its grant to come back.
    this.replaceFailedDeviceWhenFree();
  }

  /** An Answer that did not become a call: said for a while, then forgotten. */
  private offerAnswerCameTo(answer: OfferAnswer): void {
    this.clearOfferAnswerTimer();
    this.update({ offerAnswer: answer });
    this.offerAnswerTimer = setTimeout(() => {
      this.offerAnswerTimer = null;
      if (this.state.offerAnswer === answer) {
        this.update({ offerAnswer: null });
      }
    }, OFFER_ANSWER_NOTICE_MS);
  }

  private clearOfferAnswerTimer(): void {
    if (this.offerAnswerTimer !== null) {
      clearTimeout(this.offerAnswerTimer);
      this.offerAnswerTimer = null;
    }
  }

  /**
   * Brings back the call set aside. With a call on the phone, the
   * controller sets that one aside first, so the two swap; without one, as
   * after the call on the phone ended, or after an answer that set this one
   * aside never became a call, it only comes back. A refusal leaves both
   * where they were, and the row says why.
   */
  async resumeHeldCall(
    offerOnPhone: IncomingCall | null = null,
  ): Promise<void> {
    const held = this.state.heldCall;
    const heldCall = this.heldVoiceCall;
    if (
      !held ||
      !heldCall ||
      held.status !== 'on-hold' ||
      this.state.offerAnswer?.status === 'asking'
    ) {
      return;
    }
    const onPhone = this.activeCall;
    const onPhoneLeg = getCallSid(onPhone);
    if (onPhone) {
      if (
        !onPhoneLeg ||
        this.state.callStatus !== 'connected' ||
        this.state.isEndingCall
      ) {
        return;
      }
    } else if (this.hasCall()) {
      return;
    }

    this.update({ heldCall: { ...held, status: 'resuming', error: null } });
    try {
      await (onPhoneLeg === null
        ? this.deps.requestResume(held.legSid)
        : this.deps.requestResume(held.legSid, onPhoneLeg));
    } catch (error) {
      const current = this.state.heldCall;
      if (this.heldVoiceCall !== heldCall || !current) return;
      this.update({
        heldCall: {
          ...current,
          status: 'on-hold',
          error:
            resumeRefusalText(refusalOf(error)) ??
            messageOf(error, 'The call could not be taken off hold'),
        },
      });
      return;
    }
    // Ended meanwhile: there is nothing left to bring back.
    if (this.disposed || this.heldVoiceCall !== heldCall) return;

    const resumed = this.state.heldCall ?? held;
    // The call on the phone may have ended meanwhile; otherwise the
    // controller has set it aside by now. No other call can have taken the
    // phone: a dial and an answer wait for this.
    const stillOnPhone = this.activeCall;
    const setAside =
      stillOnPhone !== null && onPhoneLeg !== null
        ? this.moveAside(stillOnPhone, onPhoneLeg, offerOnPhone)
        : { heldCall: null, callError: null };
    if (stillOnPhone === null) {
      this.heldVoiceCall = null;
    }
    this.backOnPhone(heldCall, resumed, setAside);
  }

  /** Puts a call that was set aside back on the phone, as it was. */
  private backOnPhone(
    call: VoiceCall,
    resumed: HeldCall,
    setAside: Partial<TelephonyState>,
  ): void {
    this.activeCall = call;
    this.clearEndedTimer();
    this.update({
      ...setAside,
      callStatus: 'connected',
      dialedNumber: resumed.dialedNumber,
      roster: resumed.roster,
      connectedAt: resumed.connectedAt,
      isMuted: call.isMuted(),
      endReason: 'ended',
      resumedCall: resumed,
    });
    // What changed on it while it waited was sent as rosters this window
    // did not show, since they were not for the call on the phone.
    if (resumed.roster !== null) {
      void this.readCallParties(resumed.offer);
    }
  }

  /**
   * Takes back the call on the phone that an answer named for the
   * controller to set aside, when the answer will not become a call: it was
   * given up before its grant came, or its outcome is not known here. The
   * controller is asked to resume it, and its row shows it on hold until it
   * answers, since by then it may have set the call aside. Refused because
   * the call was never set aside, it is simply back; refused for any other
   * reason, or not answered, the row stays, with Resume and why.
   */
  private async takeBack(
    aside: { call: VoiceCall; legSid: string } | null,
    offer: IncomingCall | null,
  ): Promise<void> {
    if (
      aside === null ||
      this.activeCall !== aside.call ||
      this.state.callStatus !== 'connected' ||
      this.state.isEndingCall
    ) {
      return;
    }
    const { call, legSid } = aside;
    const { heldCall: held, ...setAside } = this.moveAside(call, legSid, offer);
    this.update({
      ...setAside,
      heldCall: { ...held, status: 'resuming' },
      callStatus: 'idle',
      isMuted: false,
    });

    try {
      await this.deps.requestResume(legSid);
    } catch (error) {
      if (this.disposed || this.heldVoiceCall !== call) return;
      const refusal = refusalOf(error);
      const current = this.state.heldCall;
      if (refusal !== 'not-set-aside') {
        if (current) {
          this.update({
            heldCall: {
              ...current,
              status: 'on-hold',
              error:
                resumeRefusalText(refusal) ??
                messageOf(error, 'The call could not be taken off hold'),
            },
          });
        }
        return;
      }
      // Never set aside: the call was on the phone all along.
    }
    if (this.disposed || this.heldVoiceCall !== call) return;

    const resumed = this.state.heldCall ?? held;
    this.heldVoiceCall = null;
    this.backOnPhone(call, resumed, { heldCall: null, callError: null });
  }

  /**
   * Ends the call set aside, as `hangUp` ends the one on the phone: the
   * controller is asked to end it, and the leg is dropped either way.
   */
  async endHeldCall(): Promise<void> {
    const held = this.state.heldCall;
    const heldCall = this.heldVoiceCall;
    if (!held || !heldCall || held.status !== 'on-hold') return;

    this.update({ heldCall: { ...held, status: 'ending', error: null } });
    try {
      await this.deps.requestHangup(held.legSid);
    } catch (error) {
      // Dropping the leg below takes the row away, and with it the only
      // place this could be said; the call on the phone is not about it.
      console.warn(
        `The call on hold could not be ended on the server: ${messageOf(error, 'no reason given')}`,
      );
    }
    if (this.disposed || this.heldVoiceCall !== heldCall) return;
    heldCall.disconnect();
  }

  /**
   * The call an answer sets aside: the one on the phone, or, with none, the
   * one already aside, which the controller asks to be named all the same.
   * Null with no call at all. Undefined when the phone cannot take another
   * call now: one is being placed or ended, or there are two already.
   */
  private callToSetAside():
    | { call: VoiceCall; legSid: string }
    | null
    | undefined {
    const held = this.state.heldCall;
    if (!this.hasCall()) {
      if (!held || !this.heldVoiceCall) return null;
      return held.status === 'on-hold'
        ? { call: this.heldVoiceCall, legSid: held.legSid }
        : undefined;
    }
    const call = this.activeCall;
    const legSid = getCallSid(call);
    if (
      !call ||
      !legSid ||
      held !== null ||
      this.state.callStatus !== 'connected' ||
      this.state.isEndingCall
    ) {
      return undefined;
    }
    return { call, legSid };
  }

  /**
   * Takes the call on the phone off it, into the place of the call set
   * aside, once the controller has set it aside. Returns the state to apply
   * with the change that puts the other call on the phone.
   */
  private moveAside(
    call: VoiceCall,
    legSid: string,
    offer: IncomingCall | null,
  ): Partial<TelephonyState> & { heldCall: HeldCall } {
    const { state } = this;
    const heldCall: HeldCall = {
      legSid,
      dialedNumber: state.dialedNumber,
      offer,
      roster: state.roster,
      connectedAt: state.connectedAt,
      status: 'on-hold',
      error: null,
    };
    this.heldVoiceCall = call;
    this.activeCall = null;
    if (this.joiningCall === call) {
      this.joiningCall = null;
    }
    // What was under way on it went with the hold: the controller sets
    // aside only a call with no transfer, ask or add going on.
    this.addAttempt = null;
    this.removalAsked = false;
    return {
      heldCall,
      isOnHold: false,
      isHoldPending: false,
      transfer: null,
      notice: null,
      roster: null,
      addition: null,
      isRemovingParty: false,
      rosterNotice: null,
      isEndingCall: false,
      callError: null,
      connectedAt: null,
    };
  }

  /**
   * Places a call on the registered device when no call is on it, and
   * otherwise on a device of its own, never registered: the SDK carries one
   * call per device.
   */
  private async placeCall(
    device: VoiceDevice,
    params: Record<string, string>,
  ): Promise<VoiceCall> {
    const isTaken = [this.activeCall, this.heldVoiceCall].some(
      (call) => call !== null && !this.callDevices.has(call),
    );
    if (!isTaken) {
      return device.connect({ params });
    }

    const own = this.deps.createDevice(await this.deps.fetchVoiceToken());
    own.on('tokenWillExpire', () => {
      void this.refreshToken(own);
    });
    // Its call's own listener hears that call's errors. The device has no
    // registration to lose, and the rest Twilio logs itself.
    own.on('error', () => undefined);
    let call: VoiceCall;
    try {
      call = await own.connect({ params });
    } catch (error) {
      own.destroy();
      throw error;
    }
    if (this.disposed) {
      own.destroy();
    } else {
      this.callDevices.set(call, own);
    }
    return call;
  }

  toggleMute(): void {
    const call = this.activeCall;
    if (!call || this.state.callStatus !== 'connected') return;
    call.mute(!call.isMuted());
  }

  sendDigits(digits: string): void {
    if (this.state.callStatus !== 'connected') return;
    this.activeCall?.sendDigits(digits);
  }

  /**
   * Holds the other party, or takes them off hold. The controller does it,
   * so the state follows its answer, not the press; a press while one is in
   * flight, or while a transfer holds the call, does nothing.
   */
  async toggleHold(): Promise<void> {
    const call = this.controllableCall();
    const legSid = getCallSid(call);
    if (!call || !legSid || !this.controls().canHold) return;

    const hold = !this.state.isOnHold;
    this.update({
      isHoldPending: true,
      notice: null,
      rosterNotice: null,
      callError: null,
    });

    try {
      const held = await this.deps.requestHold(legSid, hold);
      // A call that ended meanwhile has had its hold state reset already.
      if (this.activeCall !== call) return;
      this.update({ isOnHold: held, isHoldPending: false });
    } catch (error) {
      if (this.activeCall !== call) return;
      this.update({
        isHoldPending: false,
        callError: messageOf(
          error,
          hold
            ? 'The call could not be put on hold'
            : 'The call could not be taken off hold',
        ),
      });
    }
  }

  /**
   * Hands the call to a teammate. The user stays on the line while the
   * teammate rings; `applyTransferOutcome` says how it went. With
   * `askFirst` the teammate who answers talks to the user while the other
   * party waits on hold, until the user completes the transfer
   * (`completeTransfer`) or calls it off (`cancelTransfer`); the rosters
   * say how the ask stands (`applyCallParties`). Refusals are the same
   * either way.
   */
  async transferTo(
    target: TransferTarget,
    { askFirst }: { askFirst: boolean } = { askFirst: false },
  ): Promise<void> {
    const call = this.controllableCall();
    const legSid = getCallSid(call);
    if (!call || !legSid || !this.controls().canTransfer) return;

    this.transferAttemptCount += 1;
    const attempt: TransferAttempt = {
      id: this.transferAttemptCount,
      call,
      target,
      conversationUuid: null,
      askFirst,
      askSeen: false,
    };
    this.transferAttempt = attempt;
    this.update({
      transfer: {
        targetUserId: target.id,
        targetName: target.name,
        askFirst,
        status: 'requesting',
      },
      // An ask the shown roster still names ended unseen; this one starts
      // with only what rosters say about it.
      roster: withoutAsk(this.state.roster),
      notice: null,
      rosterNotice: null,
      callError: null,
    });

    try {
      const { conversationUuid } = await this.deps.requestTransfer(
        legSid,
        target.id,
        askFirst,
      );
      const current = this.transferAttempt;
      if (current?.id !== attempt.id) return;

      this.transferAttempt = { ...current, conversationUuid };
      // Hung up meanwhile: the transfer goes on without this leg.
      if (this.activeCall !== call) return;

      const shown = this.state.transfer;
      this.update({
        // The controller holds the other party before it rings the teammate.
        isOnHold: true,
        transfer: shown && { ...shown, status: 'ringing' },
      });
    } catch (error) {
      if (this.transferAttempt?.id !== attempt.id) return;

      const refusal = refusalOf(error);
      if (refusal === null && !wasTurnedDown(error)) {
        // No answer, or one that does not say: the controller may be
        // ringing the teammate all the same, with the other party on hold.
        // The transfer stays on screen, where it can be called off, and the
        // attempt is kept for the outcome that would then still come.
        if (this.activeCall !== call) return;
        const shown = this.state.transfer;
        this.update({
          transfer: shown && { ...shown, status: 'ringing' },
          callError: UNCONFIRMED_TRANSFER_MESSAGE,
        });
        return;
      }

      // Refused because the teammate turned the call down, or could not be
      // rung, before the controller was done: the outcome on its way says
      // which, so the attempt is kept for it.
      const settledMeanwhile = refusal === 'no-transfer-pending';
      if (!settledMeanwhile) {
        this.transferAttempt = null;
      }
      if (this.activeCall !== call) return;

      this.update({
        transfer: null,
        notice: settledMeanwhile
          ? notJoinedText(undefined, target.name)
          : (teammateRefusalText(error, target.name) ??
            messageOf(error, 'The call could not be transferred')),
        ...(refusal !== null && HOLD_ENDING_REFUSALS.has(refusal)
          ? { isOnHold: false }
          : {}),
      });
    }
  }

  /**
   * Stops ringing the teammate, or drops the one an ask is talking to; the
   * other party comes back to the user. A transfer still being asked for
   * cannot be cancelled: the controller may not have marked the call yet,
   * and would answer that nothing is pending while it goes on to ring the
   * teammate.
   */
  async cancelTransfer(): Promise<void> {
    const call = this.activeCall;
    const attempt = this.transferAttempt;
    const shown = this.state.transfer;
    if (
      !call ||
      !attempt ||
      attempt.call !== call ||
      shown?.status !== 'ringing'
    ) {
      return;
    }
    const legSid = getCallSid(call);
    if (!legSid) return;

    this.update({
      transfer: { ...shown, status: 'cancelling' },
      callError: null,
    });

    try {
      await this.deps.requestTransferCancel(legSid);
    } catch (error) {
      const current = this.transferAttempt;
      if (current?.id !== attempt.id || this.activeCall !== call) return;

      if (refusalCodeOf(error) === 'no-transfer-pending') {
        // Answered or failed a moment ago, and either ended the hold. The
        // attempt is kept so that the outcome, still on its way, can say
        // which. A transfer the controller never confirmed may not have
        // begun at all, and then the hold is as the user left it.
        this.update({
          transfer: null,
          ...(attempt.conversationUuid !== null ? { isOnHold: false } : {}),
        });
        return;
      }
      this.update({
        transfer: shown,
        callError: messageOf(error, 'The transfer could not be cancelled'),
      });
      return;
    }

    if (this.transferAttempt?.id !== attempt.id) return;
    this.transferAttempt = null;
    if (this.activeCall !== call) return;
    this.update({ transfer: null, isOnHold: false });
  }

  /**
   * Hands the call to the teammate an ask has on the line. The controller
   * answers once they have it, and then releases this leg; its answer and
   * the `completed` outcome say the same, and whichever comes first marks
   * the call transferred. A refusal leaves the ask where it was, except one
   * saying it is already over, which the outcome on its way explains.
   */
  async completeTransfer(): Promise<void> {
    const call = this.activeCall;
    const attempt = this.transferAttempt;
    const shown = this.state.transfer;
    if (
      !call ||
      !attempt ||
      attempt.call !== call ||
      !shown ||
      !this.controls().canCompleteTransfer
    ) {
      return;
    }
    const legSid = getCallSid(call);
    if (!legSid) return;

    this.update({
      transfer: { ...shown, status: 'completing' },
      callError: null,
    });

    try {
      await this.deps.requestTransferComplete(legSid);
    } catch (error) {
      if (this.transferAttempt?.id !== attempt.id || this.activeCall !== call) {
        return;
      }

      if (refusalCodeOf(error) === 'no-transfer-pending') {
        // Called off, or left, a moment ago, which ended the hold; the
        // outcome on its way says which.
        this.update({ transfer: null, isOnHold: false });
        return;
      }
      const isRefused = refusalOf(error) !== null || wasTurnedDown(error);
      this.update({
        transfer: shown,
        callError: isRefused
          ? messageOf(error, 'The transfer could not be completed')
          : // No answer, or one that does not say: the teammate may have
            // the call already, and this leg is then released shortly.
            UNCONFIRMED_COMPLETION_MESSAGE,
      });
      return;
    }

    if (this.transferAttempt?.id !== attempt.id) return;
    this.handedOver(attempt);
  }

  /**
   * Sends the other party to a teammate's voicemail. Nobody is rung, so the
   * teammate's availability does not count and there is nothing to call
   * off: once the controller answers, the other party is on their way there
   * and this leg is released next, read as transferred, as the `completed`
   * outcome also says. A refusal leaves the call with the user and says
   * why; after a provider's, the controller may be ending the call, and the
   * leg going then reads as ended. An answer that does not say keeps the
   * attempt for the outcome, which comes only if the call went.
   */
  async sendToVoicemail(target: TransferTarget): Promise<void> {
    const call = this.controllableCall();
    const legSid = getCallSid(call);
    if (!call || !legSid || !this.controls().canTransfer) return;

    this.transferAttemptCount += 1;
    const attempt: TransferAttempt = {
      id: this.transferAttemptCount,
      call,
      target,
      conversationUuid: null,
      askFirst: false,
      askSeen: false,
    };
    this.transferAttempt = attempt;
    this.update({
      transfer: {
        targetUserId: target.id,
        targetName: target.name,
        askFirst: false,
        toVoicemail: true,
        status: 'requesting',
      },
      // An ask the shown roster still names ended unseen, as for a transfer.
      roster: withoutAsk(this.state.roster),
      notice: null,
      rosterNotice: null,
      callError: null,
    });

    let conversationUuid: string;
    try {
      ({ conversationUuid } = await this.deps.requestTransferToVoicemail(
        legSid,
        target.id,
      ));
    } catch (error) {
      if (this.transferAttempt?.id !== attempt.id) return;
      const isRefused = refusalOf(error) !== null || wasTurnedDown(error);
      if (isRefused) {
        this.transferAttempt = null;
      }
      if (this.activeCall !== call) return;
      this.update(
        isRefused
          ? {
              transfer: null,
              notice:
                teammateRefusalText(error, target.name) ??
                messageOf(error, 'The call could not be transferred'),
            }
          : // No answer, or one that does not say: the other party may be on
            // their way to the voicemail already, and this leg is then
            // released shortly. The attempt is kept for that outcome.
            { transfer: null, callError: UNCONFIRMED_VOICEMAIL_MESSAGE },
      );
      return;
    }

    const current = this.transferAttempt;
    if (current?.id !== attempt.id) return;
    this.transferAttempt = { ...current, conversationUuid };
    this.handedOver(this.transferAttempt);
  }

  /**
   * Sends the other party to the voicemail of the teammate an ask has on
   * the line, instead of handing them the call. It is offered where
   * Complete is, and settles the same way: the controller's answer and the
   * `completed` outcome both mark the call transferred, and a refusal leaves
   * the ask where it was, except one saying it is already over.
   */
  async sendAskToVoicemail(): Promise<void> {
    const call = this.activeCall;
    const attempt = this.transferAttempt;
    const shown = this.state.transfer;
    if (
      !call ||
      !attempt ||
      attempt.call !== call ||
      !shown ||
      !this.controls().canCompleteTransfer
    ) {
      return;
    }
    const legSid = getCallSid(call);
    if (!legSid) return;

    this.update({
      transfer: { ...shown, toVoicemail: true, status: 'completing' },
      callError: null,
    });

    try {
      await this.deps.requestAskToVoicemail(legSid);
    } catch (error) {
      if (this.transferAttempt?.id !== attempt.id || this.activeCall !== call) {
        return;
      }

      if (refusalCodeOf(error) === 'no-transfer-pending') {
        // Called off, or left, a moment ago, which ended the hold; the
        // outcome on its way says which.
        this.update({ transfer: null, isOnHold: false });
        return;
      }
      const isRefused = refusalOf(error) !== null || wasTurnedDown(error);
      this.update({
        transfer: shown,
        callError: isRefused
          ? messageOf(error, 'The call could not be transferred')
          : // No answer, or one that does not say: the other party may be
            // on their way to the voicemail already, and this leg is then
            // released shortly.
            UNCONFIRMED_ASK_VOICEMAIL_MESSAGE,
      });
      return;
    }

    if (this.transferAttempt?.id !== attempt.id) return;
    this.handedOver(attempt);
  }

  /**
   * What the controller says became of a transfer this user started. Twilio
   * ends a handed-over leg like any other, so this signal is the only thing
   * that tells "transferred" from "ended"; it may come before or after the
   * leg drops, and more than once.
   */
  applyTransferOutcome(outcome: CallTransferOutcome): void {
    const attempt = this.transferAttempt;
    if (
      !attempt ||
      attempt.target.id !== outcome.targetUserId ||
      (attempt.conversationUuid !== null &&
        attempt.conversationUuid !== outcome.conversationUuid)
    ) {
      return;
    }

    if (outcome.status === 'completed') {
      this.handedOver(attempt);
      return;
    }
    this.transferAttempt = null;

    if (attempt.call !== this.activeCall) return;
    this.update({
      transfer: null,
      // The controller takes the other party off hold when a transfer fails.
      isOnHold: false,
      notice: notJoinedText(outcome.reason, attempt.target.name),
      // What is left there is about the transfer this settles, a cancel that
      // did not get through, say, and it would hide the notice.
      callError: null,
    });
  }

  /** The teammate has the call: this leg is released next, if it is not gone. */
  private handedOver(attempt: TransferAttempt): void {
    this.transferAttempt = null;
    if (attempt.call === this.activeCall) {
      this.handedOverCall = attempt.call;
      const shown = this.state.transfer;
      this.update({
        transfer: shown ? { ...shown, status: 'answered' } : null,
        callError: null,
      });
    } else if (this.isEndShownFor(attempt.call)) {
      // The leg dropped first and "Call ended" is still on screen.
      this.update({ endReason: 'transferred' });
      this.clearEndedTimer();
      this.clearCallUiSoon();
    }
  }

  /**
   * Adds a teammate or a number to the call; nobody is held while they
   * ring. The controller's answer only says they ring: who is on the call
   * comes in rosters (`applyCallParties`), and the first one after the
   * request takes over from it.
   */
  async addParty(target: AddTarget): Promise<void> {
    const call = this.activeCall;
    const legSid = getCallSid(call);
    if (!call || !legSid || !this.controls().canAdd) return;

    const attempt = { call };
    this.addAttempt = attempt;
    this.removalAsked = false;
    this.update({
      addition: { target, status: 'requesting' },
      notice: null,
      rosterNotice: null,
      callError: null,
    });

    try {
      await this.deps.requestAddParty(legSid, addRequestOf(target));
      if (this.addAttempt !== attempt || this.activeCall !== call) return;
      this.update({ addition: { target, status: 'ringing' } });
    } catch (error) {
      if (this.addAttempt !== attempt || this.activeCall !== call) return;

      if (refusalOf(error) === null && !wasTurnedDown(error)) {
        // No answer, or one that does not say: the controller may be ringing
        // them all the same. The add stays where it can be called off, and
        // a roster, if one comes, shows what became of it.
        this.update({
          addition: { target, status: 'ringing' },
          callError: unconfirmedAddText(target.name),
        });
        return;
      }

      this.addAttempt = null;
      this.update({
        addition: null,
        callError:
          (target.kind === 'teammate'
            ? teammateRefusalText(error, target.name)
            : null) ?? messageOf(error, `${target.name} could not be added`),
      });
    }
  }

  /**
   * Takes the added party off the call, or calls their ring off. A party
   * already gone is no failure: there was nobody left to take off.
   */
  async removeParty(): Promise<void> {
    const call = this.activeCall;
    const legSid = getCallSid(call);
    if (!call || !legSid || !this.controls().canRemoveParty) return;

    const wasOnCall = addedPartyOf(this.state.roster)?.status === 'on-call';
    this.removalAsked = true;
    this.update({ isRemovingParty: true, callError: null });

    try {
      await this.deps.requestRemoveParty(legSid);
      if (this.activeCall !== call) return;
      this.addAttempt = null;
      this.update({ isRemovingParty: false, addition: null });
    } catch (error) {
      if (this.activeCall !== call) return;
      const refusal = refusalOf(error);
      if (refusal === 'no-party') {
        // Nobody is added, whatever the roster shown says: the one that took
        // them off was missed.
        this.addAttempt = null;
        this.removalAsked = false;
        this.update({
          isRemovingParty: false,
          addition: null,
          roster: withoutAddedParty(this.state.roster),
        });
        return;
      }
      // A removal the controller turned down did not happen. One it did not
      // answer may have, and the roster saying so must not read as them
      // leaving by themselves.
      if (refusal !== null || wasTurnedDown(error)) {
        this.removalAsked = false;
      }
      this.update({
        isRemovingParty: false,
        callError: messageOf(
          error,
          wasOnCall
            ? 'They could not be taken off the call'
            : 'The add could not be called off',
        ),
      });
    }
  }

  /**
   * Who is on a call, as the controller says whenever it changes, or as the
   * user's softphone read it back. Only a roster for the call on screen,
   * newer than the one shown, counts. A call this device placed is the
   * conversation of its own leg; any other is the conversation of the offer
   * it rang for, which only the offer names, so the caller passes the offer
   * in. The offer also says, until a roster does, who the user is on the
   * call.
   */
  applyCallParties(roster: CallParties, offer: IncomingCall | null): void {
    const call = this.activeCall;
    const status = this.state.callStatus;
    if (
      !call ||
      (status !== 'connecting' &&
        status !== 'connected' &&
        status !== 'disconnecting')
    ) {
      return;
    }
    const conversationUuid =
      this.state.dialedNumber !== null
        ? getCallSid(call)
        : (offer?.conversationUuid ?? null);
    const shown = this.state.roster;
    if (newerRoster(shown, roster, conversationUuid) === null) return;

    const change = { before: shown, after: roster, offer, userId: this.userId };
    const asked = this.state.addition;
    const rosterNotice =
      handoverNoticeOf(change) ??
      rosterNoticeOf({
        before: shown,
        after: roster,
        asked: asked?.target ?? null,
        removalAsked: this.removalAsked,
      });
    // A removal whose answer was lost is settled by the roster without them.
    const removalSettled = this.removalAsked && addedPartyOf(roster) === null;
    if (addedPartyOf(roster) === null) {
      this.removalAsked = false;
    }
    const askSettled = this.applyAskNews(call, roster);
    // A roster that says what became of the add leaves the answer to the
    // request nothing to say, and settles any doubt about that answer. One
    // about the call before the add leaves the add as it was.
    const addAnswered = rosterAnswersAdd({
      before: shown,
      after: roster,
      asked,
    });
    if (addAnswered) {
      this.addAttempt = null;
    }
    this.update({
      roster,
      ...(addAnswered ? { addition: null } : {}),
      rosterNotice,
      isOnHold: holdAfterRoster({
        isOnHold: this.state.isOnHold,
        roster,
        makesUserHost: makesHost(change),
        settlesAsk: askSettled,
        isAddedTeammate:
          roleOnCall({ roster, offer, userId: this.userId }) ===
          'added-teammate',
      }),
      ...(rosterNotice !== null ? { notice: null } : {}),
      ...(addAnswered || removalSettled ? { callError: null } : {}),
      // The ask is over and its outcome was missed: the transfer leaves the
      // bar with nothing said, and what was said about it goes with it.
      ...(askSettled ? { transfer: null, callError: null } : {}),
    });
  }

  /**
   * Takes what a newer roster for `call` says about the ask this user
   * started, if one is going on; true when it says the ask is over.
   */
  private applyAskNews(call: VoiceCall, roster: CallParties): boolean {
    const attempt = this.transferAttempt;
    const shown = this.state.transfer;
    // Once the call is handed over, nothing a roster says can undo it.
    if (
      !attempt ||
      attempt.call !== call ||
      !shown ||
      shown.status === 'answered'
    ) {
      return false;
    }
    const news = askNewsOf({
      transfer: shown,
      askSeen: attempt.askSeen,
      roster,
    });
    if (news === 'seen') {
      this.transferAttempt = { ...attempt, askSeen: true };
    } else if (news === 'settled') {
      this.transferAttempt = null;
    }
    return news === 'settled';
  }

  /**
   * Reads back who is on the call on screen, for when a roster may have been
   * missed (`readsRosterBack`), and shows it as the same roster sent as an
   * event would be shown: a read older than what is shown changes nothing.
   */
  async readCallParties(offer: IncomingCall | null): Promise<void> {
    const call = this.activeCall;
    const legSid = getCallSid(call);
    if (!call || !legSid) return;

    let roster: CallParties;
    try {
      roster = await this.deps.requestCallParties(legSid);
    } catch {
      // Nothing is shown or changed for a read that did not work. A refusal
      // is no failure: the controller may not have recorded this leg's join
      // yet, and then sends the roster as an event once it has. A read that
      // got no answer leaves the screen as the events made it, which is all
      // it was before the read.
      return;
    }
    if (this.activeCall !== call) return;
    this.applyCallParties(roster, offer);
  }

  /** What the controls may do, by the rule the call bar draws them with. */
  private controls(): CallControls {
    return callControlsOf(this.state);
  }

  /** The connected call, when nothing else is being asked of the controller for it. */
  private controllableCall(): VoiceCall | null {
    if (
      this.state.callStatus !== 'connected' ||
      this.state.isHoldPending ||
      this.state.transfer
    ) {
      return null;
    }
    return this.activeCall;
  }

  private bind(call: VoiceCall): void {
    call.on('accept', (accepted) => {
      this.activeCall = accepted;
      this.update({
        callStatus: 'connected',
        isMuted: accepted.isMuted(),
        isEndingCall: false,
        callError: null,
        offerAnswer: null,
        connectedAt: Date.now(),
      });
    });
    // Twilio raises it only on a call this device placed. One placed to
    // join a call rings nobody: the other party is already waiting on it.
    call.on('ringing', () => {
      if (call === this.joiningCall) return;
      this.update({ callStatus: 'ringing-out' });
    });
    call.on('mute', (muted) => this.update({ isMuted: muted }));
    call.on('disconnect', () => this.callDisconnected(call));
    call.on('error', (error) => {
      if (call === this.heldVoiceCall) {
        // The row of a call set aside says nothing but that it waits.
        if (call.status() === CALL_STATE_CLOSED) {
          this.callDisconnected(call);
        }
        return;
      }
      // A call that has left the screen has no bar to say it on, and with
      // the phone free it would read as a call that could not be placed.
      if (this.activeCall !== call && !this.isEndShownFor(call)) return;
      this.update({
        callError: messageOf(error, 'The call reported an error'),
      });
      if (call.status() === CALL_STATE_CLOSED) {
        this.callDisconnected(call);
      }
    });
  }

  /**
   * A call is over for this device. Its own device, if it had one, goes
   * with it; the call set aside ending leaves the call on the phone alone,
   * and the call on the phone ending leaves the one set aside waiting.
   */
  private callDisconnected(call: VoiceCall): void {
    const own = this.callDevices.get(call);
    if (own) {
      this.callDevices.delete(call);
      own.destroy();
    }
    if (call === this.heldVoiceCall) {
      this.heldVoiceCall = null;
      this.update({ heldCall: null });
      this.replaceFailedDeviceWhenFree();
      return;
    }
    // A call no longer on the phone has nothing left to end here.
    if (this.activeCall !== null && call !== this.activeCall) return;
    this.ended();
  }

  /**
   * The call is over: show how it ended briefly, then clear the call UI. A
   * transfer still ringing is left to go on; its outcome may yet arrive.
   */
  private ended(): void {
    if (
      this.state.callStatus === 'idle' ||
      this.state.callStatus === 'disconnected'
    ) {
      return;
    }

    const endedCall = this.activeCall;
    const wasHandedOver =
      endedCall !== null && endedCall === this.handedOverCall;

    this.activeCall = null;
    this.joiningCall = null;
    this.handedOverCall = null;
    this.lastEndedCall = endedCall;
    // Who was on the call goes with it: the next one starts as an ordinary call.
    this.addAttempt = null;
    this.removalAsked = false;
    this.update({
      callStatus: 'disconnected',
      endReason: wasHandedOver ? 'transferred' : 'ended',
      isMuted: false,
      isOnHold: false,
      isHoldPending: false,
      transfer: null,
      notice: null,
      // A call placed to join that ended before it connected. An answer
      // still asked about is for another call, offered behind this one.
      offerAnswer:
        this.state.offerAnswer?.status === 'asking'
          ? this.state.offerAnswer
          : null,
      roster: null,
      addition: null,
      isRemovingParty: false,
      rosterNotice: null,
      isEndingCall: false,
    });

    this.clearCallUiSoon();
    this.replaceFailedDeviceWhenFree();
  }

  /** Whether "Call ended" is on screen for this call. */
  private isEndShownFor(call: VoiceCall): boolean {
    return (
      this.lastEndedCall === call && this.state.callStatus === 'disconnected'
    );
  }

  private clearCallUiSoon(): void {
    this.endedTimer = setTimeout(() => {
      this.endedTimer = null;
      this.lastEndedCall = null;
      if (this.state.callStatus === 'disconnected') {
        // Past this point nothing on screen could still say "transferred".
        this.transferAttempt = null;
        this.update({
          callStatus: 'idle',
          dialedNumber: null,
          callError: null,
        });
      }
    }, ENDED_DISPLAY_MS);
  }

  private clearEndedTimer(): void {
    if (this.endedTimer !== null) {
      clearTimeout(this.endedTimer);
      this.endedTimer = null;
    }
  }

  private async refreshToken(device: VoiceDevice): Promise<void> {
    try {
      device.updateToken(await this.deps.fetchVoiceToken());
    } catch (error) {
      // The device stays registered on the token it has, which Twilio warned
      // about early enough to still be good for a while. If it runs out
      // before a renewal gets through, Twilio refuses it, and the device is
      // replaced with a new token like any other whose token was refused.
      console.warn(
        `The phone could not renew its token: ${messageOf(error, 'no reason given')}`,
      );
    }
  }

  private update(patch: Partial<TelephonyState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    this.onChange(this.state);
  }
}

/**
 * Whether Twilio refused the device's access token: expired, not yet valid,
 * or not one it accepts (its 20101 to 20199 codes). Twilio stops registering
 * a device it said this to, so only a new device with a new token recovers.
 */
function isAccessTokenError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  const { code } = error;
  return typeof code === 'number' && code > 20100 && code < 20200;
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** The controller's machine-readable reason for refusing, when it gave one. */
function refusalCodeOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return null;
  }
  return typeof error.code === 'string' ? error.code : null;
}

/**
 * Whether the controller answered that it would not do it, as it does with a
 * client error before it acts on a request. No answer at all, or a server
 * error, leaves open that it went ahead.
 */
function wasTurnedDown(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) {
    return false;
  }
  return (
    typeof error.status === 'number' &&
    error.status >= 400 &&
    error.status < 500
  );
}

const UNCONFIRMED_TRANSFER_MESSAGE =
  'The transfer could not be confirmed. Cancel it to take the call back.';

const UNCONFIRMED_COMPLETION_MESSAGE =
  'The transfer could not be confirmed. Complete it again, or cancel it to take the call back.';

const UNCONFIRMED_VOICEMAIL_MESSAGE =
  'Sending the call to voicemail could not be confirmed. If you are still on the call, try again.';

const UNCONFIRMED_ASK_VOICEMAIL_MESSAGE =
  'Sending the call to voicemail could not be confirmed. Send it again, or cancel it to take the call back.';

function unconfirmedAddText(name: string): string {
  return `Adding ${name} could not be confirmed. Cancel it if they should not ring.`;
}

function refusalOf(error: unknown): CallControlRefusal | null {
  const parsed = CallControlRefusalSchema.safeParse(refusalCodeOf(error));
  return parsed.success ? parsed.data : null;
}

/**
 * The refusals the controller gives once it has touched the hold. By then it
 * has taken the other party off hold again, whether the transfer held them
 * or the user had before it. The failed outcome says the same, but it can
 * come second, when the attempt it belongs to is already settled here.
 */
const HOLD_ENDING_REFUSALS: ReadonlySet<CallControlRefusal> = new Set([
  'provider-error',
  'no-transfer-pending',
  'call-gone',
]);

/**
 * The controller does not know names; the refusals about the teammate a
 * transfer or an add would ring get theirs here. Null for any other refusal.
 */
function teammateRefusalText(error: unknown, name: string): string | null {
  switch (refusalCodeOf(error)) {
    case 'target-offline':
      return `${name} is not online`;
    case 'target-on-call':
      return `${name} is already on this call`;
    case 'target-busy':
      return `${name} is on another call`;
    case 'target-dnd':
      return `${name} does not want to be disturbed`;
    case 'target-unknown':
      return `${name} is no longer on the team`;
    default:
      return null;
  }
}
