import {
  type AppendConnection,
  appendEvent,
  type CallEndedEvent,
  CHANNELS,
  type ChannelInput,
  type EncodedCallEvent,
  type EventChannel,
  encodeCallEvent,
  type PublishConnection,
  publish,
} from '@repo/events';

/*
 * The events this service reports to the API, stamped with the time they are
 * written. A change to a call and the events that report it are one write:
 * the change's decision names its events (`CallEvent`), and the write of the
 * call's state appends them in the same step (`TelephonyService`), so that
 * neither lands without the other. The events here report something that
 * changes no state of a call, and are appended by themselves. The end of a
 * call is also published, after its write, because this service's own
 * instances tell the softphones from it. The schemas, validation and the
 * stream's layout live in @repo/events.
 */

type Unstamped<C extends EventChannel> = Omit<ChannelInput<C>, 'timestamp'>;

/** A call event as a change decides it; it is stamped when it is written. */
export type CallEvent = {
  [C in EventChannel]: { channel: C; event: Unstamped<C> };
}[EventChannel];

/**
 * Stamp an event with the time of the write that carries it and lay it out
 * for the stream. Throws a `ZodError` when it does not match its channel's
 * schema, before anything is sent.
 */
export function encodeForWrite(decided: CallEvent): EncodedCallEvent {
  const stamped = { ...decided.event, timestamp: new Date().toISOString() };
  return encodeCallEvent(
    decided.channel,
    stamped as ChannelInput<EventChannel>,
  );
}

export interface CallEventPublisher {
  /** A Twilio leg's progress (initiated, ringing), which changes no state. */
  callParticipantStatus(
    event: Unstamped<'call:participant-status'>,
  ): Promise<void>;
  callRecordingReady(event: Unstamped<'call:recording-ready'>): Promise<void>;
  callTranscriptionReady(
    event: Unstamped<'call:transcription-ready'>,
  ): Promise<void>;
  /**
   * Tell this service's instances that a call ended, for the softphones. The
   * event is the one the call's last write appended, as it was appended.
   */
  announceCallEnded(event: CallEndedEvent): Promise<void>;
}

export function createCallEventPublisher(
  connection: AppendConnection & PublishConnection,
): CallEventPublisher {
  const stamped = <T extends object>(event: T) => ({
    ...event,
    timestamp: new Date().toISOString(),
  });

  return {
    async callParticipantStatus(event) {
      await appendEvent(
        connection,
        CHANNELS.CALL_PARTICIPANT_STATUS,
        stamped(event),
      );
    },
    async callRecordingReady(event) {
      await appendEvent(
        connection,
        CHANNELS.CALL_RECORDING_READY,
        stamped(event),
      );
    },
    async callTranscriptionReady(event) {
      await appendEvent(
        connection,
        CHANNELS.CALL_TRANSCRIPTION_READY,
        stamped(event),
      );
    },
    async announceCallEnded(event) {
      await publish(connection, CHANNELS.CALL_ENDED, event);
    },
  };
}
