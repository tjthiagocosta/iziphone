import {
  type CallActorType,
  CallEventType,
  type CallJoinedAs,
  type Prisma,
  type PrismaClient,
} from '@repo/db';
import type { CallStatus } from '@repo/dto';
import {
  type CallConversationMigratedEvent,
  type CallEndedEvent,
  type CallHoldEvent,
  type CallIncomingEvent,
  type CallMissedEvent,
  type CallParticipantStatusEvent,
  type CallPartyAddedEvent,
  type CallRecordingReadyEvent,
  type CallSentToVoicemailEvent,
  type CallStartedEvent,
  type CallTranscriptionReadyEvent,
  type CallTransferredEvent,
  CHANNELS,
  type ReadableEventStreamEntry,
  readEvents,
} from '@repo/events';
import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import {
  type AfterCommit,
  type CallEventConsumer,
  sleep,
  startCallEventConsumer,
} from './call-event-consumer.js';
import type { CallRecordingService } from './recording.service.js';
import { recordingContextOf, recordingEventType } from './recording-copy.js';
import { twilioRecordingSid } from './twilio-recording.js';

/** How much one read of the call event stream takes, and how long it waits. */
const STREAM_READ = { count: 100, blockMs: 5_000 } as const;

/**
 * What an entry's handler writes through: the transaction the consumer opened
 * for the entry, so that the entry's changes commit with the cursor.
 */
type CallStore = Pick<
  Prisma.TransactionClient,
  'call' | 'callEvent' | 'callParticipant' | 'callRecording' | 'user'
>;

const CALL_EVENT_TYPES = new Set<string>(Object.values(CallEventType));

const END_STATUS_EVENT: Record<CallEndedEvent['status'], CallEventType> = {
  completed: 'CALL_COMPLETED',
  busy: 'CALL_BUSY',
  canceled: 'CALL_CANCELED',
  failed: 'CALL_FAILED',
  'no-answer': 'CALL_NO_ANSWER',
};

/**
 * A call the controller reported missed stays missed, whatever Twilio says
 * of its end. The caller's leg of a call nobody answered still completes,
 * after ringing out or after leaving a voicemail, and the two reports reach
 * this service in either order.
 */
const MISSED: CallStatus = 'missed';

/**
 * The only status an answer moves a call out of. The controller can append
 * the end of a call before its start, and the stream keeps the order of the
 * appends, so a start that arrives after the end must not reopen the call.
 */
const RINGING: CallStatus = 'ringing';
const IN_PROGRESS: CallStatus = 'in-progress';

interface TimelineEntry {
  callId: string;
  /** When it happened: the event's time, not the time it was applied. */
  at: Date;
  eventType: CallEventType;
  actorType: CallActorType;
  actorId?: string | undefined;
  description: string;
  metadata?: Record<string, unknown>;
}

/**
 * Somebody joining a call, as `call_participants` keeps it: an agent, or an
 * outside number the agent on the call added. Never both and never neither,
 * and a number has no way onto a call but being added.
 */
type Participation = {
  callId: string;
  /** The participant's own leg; null where the event names none. */
  legUuid: string | undefined;
  /** The event's time, not the time it was applied. */
  at: Date;
} & (
  | { userId: string; joinedAs: CallJoinedAs }
  | { phoneNumber: string; joinedAs: 'ADDED' }
);

/** How the timeline tells why nobody answered the call. */
function missedEntry(
  event: CallMissedEvent,
): Pick<TimelineEntry, 'actorType' | 'actorId' | 'description'> {
  switch (event.reason) {
    case 'voicemail':
      return {
        actorType: 'SYSTEM',
        description: 'Call missed: no agent answered',
      };
    case 'caller-hung-up':
      return {
        actorType: 'CALLER',
        actorId: event.from,
        description: 'Call missed: the caller hung up before anyone answered',
      };
  }
}

/**
 * Persists the call history the call controller appends to the call event
 * stream: one `Call` row per conversation, who was on it (the agent who
 * placed or answered it, each teammate it was transferred to, a teammate
 * or an outside number added to it, and a teammate whose voicemail took
 * the other party), a
 * `CallEvent` timeline, and the recordings Twilio announces, which
 * `recordings` copies into the media store once the entry has committed.
 * Each entry is applied once, in its own transaction, by the consumer in
 * `call-event-consumer.ts`; a handler that throws rolls the entry back and
 * has it tried again. Phone numbers and transcripts are stored, never
 * logged.
 */
export class CallEventSubscriberService {
  private consumer: CallEventConsumer | null = null;

  constructor(
    private readonly redis: Redis,
    private readonly db: PrismaClient,
    private readonly logger: FastifyBaseLogger,
    private readonly recordings: Pick<
      CallRecordingService,
      'register' | 'copy'
    >,
  ) {}

  async start(): Promise<void> {
    // A read waits up to five seconds for an entry, so it gets a connection
    // of its own, and one that holds it through an outage rather than
    // failing it after three tries as the shared connection does.
    const reader = this.redis.duplicate({ maxRetriesPerRequest: null });
    // Such a read never fails while the connection is down, it waits, so the
    // consumer has nothing to log: this connection says when call history
    // stops, once per outage, and when it reads again.
    let readerDown = false;
    reader.on('error', (error: Error) => {
      if (readerDown) return;
      readerDown = true;
      this.logger.warn(
        { err: error },
        'Lost the connection that reads the call event stream; call history waits until it is back',
      );
    });
    reader.on('ready', () => {
      if (!readerDown) return;
      readerDown = false;
      this.logger.info(
        'The connection that reads the call event stream is back',
      );
    });

    this.consumer = startCallEventConsumer({
      read: (afterId) => readEvents(reader, afterId, STREAM_READ),
      stopReading: () => reader.disconnect(),
      db: this.db,
      apply: (tx, entry) => this.apply(tx, entry),
      log: this.logger,
      sleep,
    });

    this.logger.info('Call event subscriber started');
  }

  async close(): Promise<void> {
    if (this.consumer) {
      await this.consumer.close();
      this.consumer = null;
      this.logger.info('Call event subscriber stopped');
    }
  }

  /** Writes one entry through the transaction it is applied in. */
  private async apply(
    store: CallStore,
    entry: ReadableEventStreamEntry,
  ): Promise<AfterCommit | undefined> {
    this.logger.info(
      {
        channel: entry.channel,
        conversationUuid: entry.event.conversationUuid,
      },
      'Received call event',
    );

    switch (entry.channel) {
      case CHANNELS.CALL_INCOMING:
        await this.onCallIncoming(store, entry.event);
        return undefined;
      case CHANNELS.CALL_STARTED:
        await this.onCallStarted(store, entry.event);
        return undefined;
      case CHANNELS.CALL_ENDED:
        await this.onCallEnded(store, entry.event);
        return undefined;
      case CHANNELS.CALL_MISSED:
        await this.onCallMissed(store, entry.event);
        return undefined;
      case CHANNELS.CALL_TRANSFERRED:
        await this.onCallTransferred(store, entry.event);
        return undefined;
      case CHANNELS.CALL_PARTY_ADDED:
        await this.onPartyAdded(store, entry.event);
        return undefined;
      case CHANNELS.CALL_SENT_TO_VOICEMAIL:
        await this.onSentToVoicemail(store, entry.event);
        return undefined;
      case CHANNELS.CALL_HELD:
        await this.onHoldChanged(store, entry.event, true);
        return undefined;
      case CHANNELS.CALL_RESUMED:
        await this.onHoldChanged(store, entry.event, false);
        return undefined;
      case CHANNELS.CALL_PARTICIPANT_STATUS:
        await this.onParticipantStatus(store, entry.event);
        return undefined;
      case CHANNELS.CALL_RECORDING_READY:
        return this.onRecordingReady(store, entry.event);
      case CHANNELS.CALL_TRANSCRIPTION_READY:
        await this.onTranscriptionReady(store, entry.event);
        return undefined;
      case CHANNELS.CALL_CONVERSATION_MIGRATED:
        await this.onConversationMigrated(store, entry.event);
        return undefined;
    }
  }

  private async onCallIncoming(
    store: CallStore,
    event: CallIncomingEvent,
  ): Promise<void> {
    const outbound = event.direction === 'outbound';
    const at = new Date(event.timestamp);

    const call = await store.call.upsert({
      where: { conversationUuid: event.conversationUuid },
      create: {
        conversationUuid: event.conversationUuid,
        callerLegUuid: event.callerLegUuid,
        agentLegUuid: event.agentLegUuid,
        from: event.from,
        to: event.to,
        direction: event.direction,
        status: RINGING,
        departmentId: event.departmentId ?? null,
        userId: event.userId ?? null,
        createdAt: at,
      },
      update: {
        callerLegUuid: event.callerLegUuid,
        agentLegUuid: event.agentLegUuid,
        from: event.from,
        to: event.to,
        direction: event.direction,
        departmentId: event.departmentId ?? null,
        userId: event.userId ?? null,
      },
    });

    await this.addTimelineEntry(store, {
      callId: call.id,
      at,
      eventType: outbound ? 'DIAL_INITIATED' : 'CALL_RINGING',
      actorType: outbound ? 'AGENT' : 'CALLER',
      actorId: outbound ? event.userId : event.from,
      description: outbound
        ? `Outbound call initiated to ${event.to}`
        : `Incoming call from ${event.from}`,
      metadata: {
        direction: event.direction,
        departmentId: event.departmentId,
        userId: event.userId,
        callerLegUuid: event.callerLegUuid,
        agentLegUuid: event.agentLegUuid,
      },
    });

    // The agent who dialled is on an outbound call from the start, so one
    // nobody picked up still says who placed it. An inbound call's `userId`
    // is the line's owner, who is on it only once they answer.
    if (outbound && event.userId) {
      await this.addParticipant(store, {
        callId: call.id,
        userId: event.userId,
        legUuid: event.agentLegUuid,
        joinedAs: 'PLACED',
        at,
      });
    }
  }

  /**
   * The call was answered. A start that names no agent is an inbound call
   * picked up at the outside number it was forwarded to: the call keeps the
   * owner it was written under, and nobody joins it as a participant.
   */
  private async onCallStarted(
    store: CallStore,
    event: CallStartedEvent,
  ): Promise<void> {
    const at = new Date(event.timestamp);
    const call = await store.call.upsert({
      where: { conversationUuid: event.conversationUuid },
      create: {
        conversationUuid: event.conversationUuid,
        from: event.from,
        to: event.to,
        direction: event.direction,
        status: IN_PROGRESS,
        userId: event.userId,
        departmentId: event.departmentId,
        agentLegUuid: event.agentLegUuid,
        externalLegUuid: event.externalLegUuid,
        createdAt: at,
      },
      update: {
        userId: event.userId,
        departmentId: event.departmentId,
        agentLegUuid: event.agentLegUuid,
        externalLegUuid: event.externalLegUuid,
      },
    });
    // Conditional on the row as it is when written, as the end's status is.
    await store.call.updateMany({
      where: { id: call.id, status: RINGING },
      data: { status: IN_PROGRESS },
    });

    await this.addTimelineEntry(store, {
      callId: call.id,
      at,
      eventType: 'CALL_ANSWERED',
      ...(event.userId
        ? {
            actorType: 'AGENT',
            actorId: event.userId,
            description: 'Call answered by agent',
          }
        : {
            actorType: 'PROVIDER',
            description: 'Call answered at the number it was forwarded to',
          }),
      metadata: {
        direction: event.direction,
        agentLegUuid: event.agentLegUuid,
        externalLegUuid: event.externalLegUuid,
      },
    });

    // An outbound call starts when the number dialled answers; the agent on
    // it joined when they placed it.
    if (event.direction === 'inbound' && event.userId) {
      await this.addParticipant(store, {
        callId: call.id,
        userId: event.userId,
        legUuid: event.agentLegUuid,
        joinedAs: 'ANSWERED',
        at,
      });
    }
  }

  private async onCallEnded(
    store: CallStore,
    event: CallEndedEvent,
  ): Promise<void> {
    const existing = await this.findCall(store, event.conversationUuid);
    if (!existing) return;

    // In the entry's transaction, so the end is stored whole or not at all.
    // The status is conditional on the row as it is when written, not as it
    // was read, so that a `call:missed` already stored is not overwritten.
    const call = await store.call.update({
      where: { id: existing.id },
      data: {
        duration: event.duration,
        callerLegUuid: event.callerLegUuid ?? existing.callerLegUuid,
        agentLegUuid: event.agentLegUuid ?? existing.agentLegUuid,
        externalLegUuid: event.externalLegUuid ?? existing.externalLegUuid,
      },
    });
    await store.call.updateMany({
      where: { id: existing.id, status: { not: MISSED } },
      data: { status: event.status },
    });

    await this.addTimelineEntry(store, {
      callId: call.id,
      at: new Date(event.timestamp),
      eventType: END_STATUS_EVENT[event.status],
      actorType: 'PROVIDER',
      description: `Call ${event.status} after ${event.duration}s`,
      metadata: {
        duration: event.duration,
        status: event.status,
        callerLegUuid: event.callerLegUuid,
        agentLegUuid: event.agentLegUuid,
        externalLegUuid: event.externalLegUuid,
      },
    });
  }

  private async onCallMissed(
    store: CallStore,
    event: CallMissedEvent,
  ): Promise<void> {
    const at = new Date(event.timestamp);
    const call = await store.call.upsert({
      where: { conversationUuid: event.conversationUuid },
      create: {
        conversationUuid: event.conversationUuid,
        from: event.from,
        to: event.to ?? '',
        direction: 'inbound',
        status: MISSED,
        departmentId: event.departmentId ?? null,
        userId: event.userId ?? null,
        createdAt: at,
      },
      update: { status: MISSED },
    });

    await this.addTimelineEntry(store, {
      callId: call.id,
      at,
      eventType: 'CALL_NO_ANSWER',
      ...missedEntry(event),
      metadata: {
        departmentId: event.departmentId,
        userId: event.userId,
        reason: event.reason,
      },
    });
  }

  private async onCallTransferred(
    store: CallStore,
    event: CallTransferredEvent,
  ): Promise<void> {
    const existing = await this.findCall(store, event.conversationUuid);
    if (!existing) return;

    // The call keeps the agent it was stored under; the teammate is added as
    // a participant. The leg follows the transfer: hanging up and recording
    // the call go through whoever is on it now.
    const call = await store.call.update({
      where: { id: existing.id },
      data: {
        agentLegUuid: event.agentLegUuid ?? existing.agentLegUuid,
      },
    });
    const at = new Date(event.timestamp);

    // Stored whenever the transfer lands, after the call's end included: the
    // stream keeps the order of the appends, not of what happened.
    await this.addParticipant(store, {
      callId: call.id,
      userId: event.toUserId,
      legUuid: event.agentLegUuid,
      joinedAs: 'TRANSFERRED',
      at,
    });

    await this.addTimelineEntry(store, {
      callId: call.id,
      at,
      eventType: 'CALL_TRANSFERRED',
      actorType: 'AGENT',
      actorId: event.fromUserId,
      description: 'Call transferred to another agent',
      metadata: {
        fromUserId: event.fromUserId,
        toUserId: event.toUserId,
        agentLegUuid: event.agentLegUuid,
      },
    });
  }

  /**
   * The agent on the call added somebody to it, and they joined. A teammate
   * becomes one of the agents on the call, so the call is theirs to see; an
   * outside number is named on the call as well, by its number and with no
   * user, so it is in nobody's history because of it. The call keeps its
   * agent and its leg: the agent who added the party still hosts it.
   */
  private async onPartyAdded(
    store: CallStore,
    event: CallPartyAddedEvent,
  ): Promise<void> {
    const existing = await this.findCall(store, event.conversationUuid);
    if (!existing) return;

    const at = new Date(event.timestamp);
    const { party } = event;

    // Stored whenever the add lands, after the call's end included, as for
    // a transfer. The event is only sent for a party that answered: one that
    // rang and never joined has none, and so no row.
    await this.addParticipant(store, {
      callId: existing.id,
      legUuid: event.legUuid,
      joinedAs: 'ADDED',
      at,
      ...(party.kind === 'teammate'
        ? { userId: party.userId }
        : { phoneNumber: party.phoneNumber }),
    });

    await this.addTimelineEntry(store, {
      callId: existing.id,
      at,
      eventType: 'DIAL_ANSWERED',
      actorType: 'AGENT',
      actorId: event.addedBy,
      description:
        party.kind === 'teammate'
          ? 'Another agent joined the call'
          : 'An outside number joined the call',
      metadata: {
        addedBy: event.addedBy,
        legUuid: event.legUuid,
        ...party,
      },
    });
  }

  /**
   * The agent on the call sent the other party to a teammate's voicemail.
   * The teammate is named on the call with no leg, since nobody rang them:
   * the call is in their history and its voicemail is theirs to hear. The
   * call keeps its agent. A row with no leg is matched by nothing in the
   * table, so an event delivered twice is found here by the teammate and
   * the way they joined; entries are applied one at a time, so nothing
   * writes the row between the look and the write.
   */
  private async onSentToVoicemail(
    store: CallStore,
    event: CallSentToVoicemailEvent,
  ): Promise<void> {
    const existing = await this.findCall(store, event.conversationUuid);
    if (!existing) return;

    const at = new Date(event.timestamp);

    // The controller asks this API before it sends a call to a teammate's
    // voicemail, but the user can be deleted between that answer and this
    // entry. A row naming nobody would fail its key, and the entry would
    // hold the stream for good; the timeline still says where the call went.
    const teammate = await store.user.findUnique({
      where: { id: event.toUserId },
      select: { id: true },
    });
    if (!teammate) {
      this.logger.warn(
        { conversationUuid: event.conversationUuid },
        'A call was sent to the voicemail of a user who does not exist; nobody is named on it',
      );
    } else {
      const recorded = await store.callParticipant.findFirst({
        where: {
          callId: existing.id,
          userId: event.toUserId,
          joinedAs: 'VOICEMAIL',
        },
        select: { id: true },
      });
      if (!recorded) {
        await this.addParticipant(store, {
          callId: existing.id,
          userId: event.toUserId,
          legUuid: undefined,
          joinedAs: 'VOICEMAIL',
          at,
        });
      }
    }

    await this.addTimelineEntry(store, {
      callId: existing.id,
      at,
      eventType: 'VOICEMAIL_STARTED',
      actorType: 'AGENT',
      actorId: event.fromUserId,
      description: "Call sent to another agent's voicemail",
      metadata: {
        fromUserId: event.fromUserId,
        toUserId: event.toUserId,
        legUuid: event.legUuid,
      },
    });
  }

  /**
   * The agent's hold button, or a transfer holding the other party while the
   * teammate rings. A resume with nobody named is the controller ending that
   * hold by itself once the transfer settled.
   */
  private async onHoldChanged(
    store: CallStore,
    event: CallHoldEvent,
    held: boolean,
  ): Promise<void> {
    const existing = await this.findCall(store, event.conversationUuid);
    if (!existing) return;

    await this.addTimelineEntry(store, {
      callId: existing.id,
      at: new Date(event.timestamp),
      eventType: held ? 'CALL_HELD' : 'CALL_RESUMED',
      actorType: event.userId ? 'AGENT' : 'SYSTEM',
      actorId: event.userId,
      description: held ? 'Call placed on hold' : 'Call taken off hold',
      metadata: { legUuid: event.legUuid },
    });
  }

  private async onParticipantStatus(
    store: CallStore,
    event: CallParticipantStatusEvent,
  ): Promise<void> {
    if (!CALL_EVENT_TYPES.has(event.eventType)) {
      this.logger.warn(
        {
          conversationUuid: event.conversationUuid,
          eventType: event.eventType,
        },
        'Dropped participant status with an unknown event type',
      );
      return;
    }

    const existing = await this.findCall(store, event.conversationUuid);
    if (!existing) return;

    const actorType: CallActorType =
      event.participantType === 'agent'
        ? 'AGENT'
        : event.participantType === 'caller'
          ? 'CALLER'
          : 'PROVIDER';

    await this.addTimelineEntry(store, {
      callId: existing.id,
      at: new Date(event.timestamp),
      eventType: event.eventType as CallEventType,
      actorType,
      actorId: event.participantId,
      description: event.description,
      metadata: {
        participantType: event.participantType,
        status: event.status,
        duration: event.duration,
        legUuid: event.legUuid,
      },
    });
  }

  /**
   * Twilio finished a recording. It is recorded and put on the timeline in
   * the entry's transaction, so that it is playable from Twilio whatever
   * becomes of the copy. The copy into the media store is handed back to run
   * once that transaction has committed: a fetch from Twilio never holds one
   * open.
   */
  private async onRecordingReady(
    store: CallStore,
    event: CallRecordingReadyEvent,
  ): Promise<AfterCommit | undefined> {
    const existing = await this.findCall(store, event.conversationUuid);
    if (!existing) return undefined;

    const at = new Date(event.timestamp);
    const context = recordingContextOf(event.context);
    const recording = await this.recordings.register(
      {
        callId: existing.id,
        conversationUuid: event.conversationUuid,
        context,
        providerUrl: event.recordingUrl,
        duration: event.duration,
        announcedAt: at,
      },
      store,
    );
    if (!recording) return undefined;

    await this.addTimelineEntry(store, {
      callId: existing.id,
      at,
      eventType: recordingEventType(context),
      actorType: 'PROVIDER',
      description:
        context === 'VOICEMAIL'
          ? 'Voicemail recording ready'
          : 'Call recording ready',
      metadata: {
        recordingSid: recording.recordingSid,
        duration: event.duration,
        context: event.context,
      },
    });

    return async () => {
      await this.recordings.copy(recording, event.conversationUuid);
    };
  }

  private async onTranscriptionReady(
    store: CallStore,
    event: CallTranscriptionReadyEvent,
  ): Promise<void> {
    const existing = await this.findCall(store, event.conversationUuid);
    if (!existing) return;

    await store.call.update({
      where: { id: existing.id },
      data: { transcript: event.transcript },
    });

    if (recordingContextOf(event.context) !== 'VOICEMAIL') return;

    await this.addTimelineEntry(store, {
      callId: existing.id,
      at: new Date(event.timestamp),
      eventType: 'VOICEMAIL_COMPLETED',
      actorType: 'PROVIDER',
      description: 'Voicemail transcription ready',
      metadata: {
        // The SID names the recording the transcript is of; its URL at Twilio
        // stops working once the recording is copied and deleted there.
        recordingSid: event.recordingUrl
          ? twilioRecordingSid(event.recordingUrl)
          : null,
        context: event.context,
      },
    });
  }

  private async onConversationMigrated(
    store: CallStore,
    event: CallConversationMigratedEvent,
  ): Promise<void> {
    const alreadyMigrated = await store.call.findUnique({
      where: { conversationUuid: event.conversationUuid },
      select: { id: true },
    });

    if (alreadyMigrated) {
      this.logger.info(
        {
          previousConversationUuid: event.previousConversationUuid,
          conversationUuid: event.conversationUuid,
        },
        'Conversation migration already applied',
      );
      return;
    }

    const updated = await store.call.updateMany({
      where: { conversationUuid: event.previousConversationUuid },
      data: { conversationUuid: event.conversationUuid },
    });

    if (updated.count === 0) {
      this.logger.warn(
        {
          previousConversationUuid: event.previousConversationUuid,
          conversationUuid: event.conversationUuid,
        },
        'No call found to migrate',
      );
    }
  }

  private async findCall(store: CallStore, conversationUuid: string) {
    const call = await store.call.findUnique({
      where: { conversationUuid },
      select: {
        id: true,
        callerLegUuid: true,
        agentLegUuid: true,
        externalLegUuid: true,
      },
    });

    if (!call) {
      this.logger.warn({ conversationUuid }, 'No call record for event');
    }

    return call;
  }

  /**
   * One row per leg, an agent's or an added number's: an event the
   * controller appended twice names the same leg, and adds nothing the
   * second time. An event that names no leg is not matched by anything (the
   * controller sends one on every event a participant comes from).
   */
  private async addParticipant(
    store: CallStore,
    participation: Participation,
  ): Promise<void> {
    await store.callParticipant.createMany({
      data: [
        {
          callId: participation.callId,
          userId: 'userId' in participation ? participation.userId : null,
          phoneNumber:
            'phoneNumber' in participation ? participation.phoneNumber : null,
          legUuid: participation.legUuid ?? null,
          joinedAs: participation.joinedAs,
          joinedAt: participation.at,
        },
      ],
      skipDuplicates: true,
    });
  }

  private async addTimelineEntry(
    store: CallStore,
    entry: TimelineEntry,
  ): Promise<void> {
    await store.callEvent.create({
      data: {
        callId: entry.callId,
        timestamp: entry.at,
        eventType: entry.eventType,
        actorType: entry.actorType,
        actorId: entry.actorId,
        description: entry.description,
        metadata: entry.metadata as Prisma.InputJsonValue | undefined,
      },
    });
  }
}
