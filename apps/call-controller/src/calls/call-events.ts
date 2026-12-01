import {
  type AppendConnection,
  appendEvent,
  CHANNELS,
  type ChannelInput,
  type EventChannel,
  type PublishConnection,
  publish,
} from '@repo/events';

/*
 * The events this service reports to the API, stamped with the time they are
 * reported. Each is appended to the call event stream, which the API reads
 * from where it left off, so nothing is lost while the API is away. The end
 * of a call is also published, after it is appended, because this service's
 * own instances tell the softphones from it. The schemas and validation live
 * in @repo/events.
 */

type Unstamped<C extends EventChannel> = Omit<ChannelInput<C>, 'timestamp'>;

export interface CallEventPublisher {
  callIncoming(event: Unstamped<'call:incoming'>): Promise<void>;
  callStarted(event: Unstamped<'call:started'>): Promise<void>;
  callEnded(event: Unstamped<'call:ended'>): Promise<void>;
  callMissed(event: Unstamped<'call:missed'>): Promise<void>;
  callTransferred(event: Unstamped<'call:transferred'>): Promise<void>;
  callHeld(event: Unstamped<'call:held'>): Promise<void>;
  callResumed(event: Unstamped<'call:resumed'>): Promise<void>;
  callParticipantStatus(
    event: Unstamped<'call:participant-status'>,
  ): Promise<void>;
  callRecordingReady(event: Unstamped<'call:recording-ready'>): Promise<void>;
  callTranscriptionReady(
    event: Unstamped<'call:transcription-ready'>,
  ): Promise<void>;
}

export function createCallEventPublisher(
  connection: AppendConnection & PublishConnection,
): CallEventPublisher {
  const stamped = <T extends object>(event: T) => ({
    ...event,
    timestamp: new Date().toISOString(),
  });

  return {
    async callIncoming(event) {
      await appendEvent(connection, CHANNELS.CALL_INCOMING, stamped(event));
    },
    async callStarted(event) {
      await appendEvent(connection, CHANNELS.CALL_STARTED, stamped(event));
    },
    async callEnded(event) {
      const ended = stamped(event);
      await appendEvent(connection, CHANNELS.CALL_ENDED, ended);
      await publish(connection, CHANNELS.CALL_ENDED, ended);
    },
    async callMissed(event) {
      await appendEvent(connection, CHANNELS.CALL_MISSED, stamped(event));
    },
    async callTransferred(event) {
      await appendEvent(connection, CHANNELS.CALL_TRANSFERRED, stamped(event));
    },
    async callHeld(event) {
      await appendEvent(connection, CHANNELS.CALL_HELD, stamped(event));
    },
    async callResumed(event) {
      await appendEvent(connection, CHANNELS.CALL_RESUMED, stamped(event));
    },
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
  };
}
