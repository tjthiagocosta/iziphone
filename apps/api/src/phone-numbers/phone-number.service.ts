import type { Prisma, PrismaClient } from '@repo/db';
import {
  type AvailableNumbersResponse,
  DEPARTING_NUMBER_STATUSES,
  type DefaultMessagingServiceResponse,
  defaultRefusal,
  type ImportedPhoneNumber,
  type ImportPhoneNumber,
  joinRefusal,
  type MessagingServiceChange,
  type MessagingServiceJoin,
  type MessagingServiceName,
  type MessagingServiceOption,
  type MessagingServicesResponse,
  type MonthlyPrice,
  type OwnedPhoneNumbersResponse,
  type PhoneNumberConnection,
  type PhoneNumberListQuery,
  type PhoneNumberListResponse,
  type PhoneNumberOwner,
  type PhoneNumberResponse,
  type PhoneNumberType,
  type PurchasedPhoneNumber,
  type PurchasePhoneNumber,
  REFUSAL_TEXT,
  type ReleasedPhoneNumber,
  type RemovedPhoneNumber,
  type SearchAvailableNumbers,
  type SetMessagingService,
  type UpdatePhoneNumber,
} from '@repo/dto';
import type { FastifyBaseLogger } from 'fastify';
import type { AuditLogParams, AuditLogService } from '../admin/index.js';
import {
  AdminServiceError,
  isUniqueConstraintViolation,
} from '../admin/index.js';
import type { RoutingCacheService } from '../routing/index.js';
import {
  holderOf,
  isPrimaryAfter,
  type NumberHolder,
  ownerOf,
  RESERVE,
  requestedHolder,
  sameHolder,
  statusFor,
} from './number-holder.js';
import {
  type CancelOutcome,
  type DisconnectOutcome,
  type OwnedNumberMetadata,
  ReleaseRefusedError,
  type TwilioNumberManagementService,
  TwilioProviderError,
} from './twilio-numbers.js';

const phoneNumberInclude = {
  user: { select: { id: true, name: true, email: true } },
  department: { select: { id: true, name: true } },
} as const satisfies Prisma.PhoneNumberInclude;

type PhoneNumberRow = Prisma.PhoneNumberGetPayload<{
  include: typeof phoneNumberInclude;
}>;

/** The provider calls the service makes; tests substitute a fake. */
export type NumberProvider = Pick<
  TwilioNumberManagementService,
  | 'searchAvailableNumbers'
  | 'getMonthlyPrice'
  | 'buyNumber'
  | 'configureNumber'
  | 'getOwnedNumberMetadata'
  | 'cancelNumber'
  | 'disconnectNumber'
  | 'readNumberForImport'
  | 'listAccountNumbers'
  | 'checkConnection'
  | 'listMessagingServices'
  | 'readMessagingService'
  | 'addToMessagingService'
  | 'moveToMessagingService'
  | 'currentMessagingService'
>;

/**
 * Where the deployment keeps the messaging service new local numbers join.
 * Writing it records the change in the audit log.
 */
export interface TextingDefaults {
  readDefaultMessagingService(): Promise<string | null>;
  updateDefaultMessagingService(
    messagingServiceSid: string | null,
    actorId: string,
    ipAddress?: string,
  ): Promise<void>;
}

/**
 * The messaging service a number about to be bought or added joins, settled
 * before anything is bought: none, a service checked to register its texts,
 * or a default that cannot be used now, which never stops the purchase.
 */
type JoinPlan =
  | { kind: 'none' }
  | { kind: 'join'; service: MessagingServiceName }
  | {
      kind: 'unusable-default';
      service: MessagingServiceName | null;
      message: string;
    };

/** A number the account holds, about to be written to the list with its holder. */
interface HeldNumberRecord {
  phoneNumber: string;
  /** The row the number left behind when it was released or removed here, to revive. */
  releasedRow: { id: string } | null;
  holder: NumberHolder;
  /** The form's primary switch, which defaults to off; off means "not asked". */
  isPrimary: boolean;
  label: string | undefined;
  metadata: OwnedNumberMetadata;
  actorId: string;
  /** What the request that finds the number recorded already is told. */
  conflict: () => AdminServiceError;
  /** The audit entry, written in the same transaction as the row. */
  audit: (row: PhoneNumberRow) => AuditLogParams;
}

export class PhoneNumberService {
  constructor(
    private readonly db: PrismaClient,
    private readonly log: FastifyBaseLogger,
    private readonly auditLog: AuditLogService,
    private readonly routingCache: RoutingCacheService,
    private readonly provider: NumberProvider,
    private readonly textingDefaults: TextingDefaults,
  ) {}

  async list(query: PhoneNumberListQuery): Promise<PhoneNumberListResponse> {
    const { page, limit, status, type, assignedTo, search } = query;
    const where: Prisma.PhoneNumberWhereInput = { deletedAt: null };

    if (status) {
      where.status = status;
    }

    if (type) {
      where.type = type;
    }

    if (assignedTo === 'user') {
      where.userId = { not: null };
    } else if (assignedTo === 'department') {
      where.departmentId = { not: null };
    } else if (assignedTo === 'nobody') {
      where.userId = null;
      where.departmentId = null;
      // A number whose release or removal did not finish is on its way out,
      // and cannot be given to anyone.
      where.status ??= notDeparting();
    }

    if (search) {
      const text = { contains: search, mode: 'insensitive' } as const;

      where.OR = [
        { phoneNumber: { contains: numberSearchText(search) } },
        { label: text },
        { user: { name: text } },
        { user: { email: text } },
        { department: { name: text } },
      ];
    }

    const [phoneNumbers, total] = await Promise.all([
      this.db.phoneNumber.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: phoneNumberInclude,
      }),
      this.db.phoneNumber.count({ where }),
    ]);

    return {
      phoneNumbers: phoneNumbers.map(toPhoneNumberResponse),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async searchAvailable(
    query: SearchAvailableNumbers,
  ): Promise<AvailableNumbersResponse> {
    const [found, monthlyPrice] = await Promise.all([
      this.provider.searchAvailableNumbers(query),
      this.monthlyPriceOrNull(query.country, query.type),
    ]);

    return { ...found, monthlyPrice };
  }

  async getById(id: string): Promise<PhoneNumberResponse | null> {
    const phoneNumber = await this.db.phoneNumber.findUnique({
      where: { id, deletedAt: null },
      include: phoneNumberInclude,
    });

    return phoneNumber ? toPhoneNumberResponse(phoneNumber) : null;
  }

  /**
   * Buys the number, records it, then points its webhooks here. The row is
   * written before configuration so a webhook failure leaves a visible number
   * to reconnect instead of an orphan in the Twilio account; that failure is
   * answered as a purchase that is not `connected`, since the number is
   * bought either way.
   *
   * A number released here earlier keeps its row, so buying it back revives
   * that row rather than inserting a second one: its conversations and calls
   * stay attached to the line and to the owners they were written under.
   *
   * @throws AdminServiceError 400 on an unknown owner, 409 when the number is
   *   already on the account; both before anything is bought.
   */
  async purchase(
    data: PurchasePhoneNumber,
    actorId: string,
    ipAddress?: string,
  ): Promise<PurchasedPhoneNumber> {
    if (data.owner) {
      await this.assertOwnerExists(data.owner);
    }

    const previous = await this.db.phoneNumber.findUnique({
      where: { phoneNumber: data.phoneNumber },
      select: { id: true, deletedAt: true, status: true },
    });

    if (previous && !previous.deletedAt) {
      const departing = departingStatus(previous.status);

      throw departing
        ? unfinishedDeparture(departing, 'buying it again')
        : alreadyOnAccount();
    }

    // Search offers only numbers that can text, so a bought number does.
    const joining = await this.serviceToJoin(data.messagingServiceSid, {
      local: data.type === 'LOCAL',
      texts: true,
    });

    await this.provider.buyNumber({
      country: data.country,
      phoneNumber: data.phoneNumber,
    });

    const holder = holderOf(data.owner ?? null);
    let recorded: PhoneNumberRow;

    try {
      recorded = await this.recordHeld({
        phoneNumber: data.phoneNumber,
        releasedRow: previous,
        holder,
        isPrimary: data.isPrimary,
        label: data.label,
        metadata: fallbackMetadata(data),
        actorId,
        conflict: alreadyOnAccount,
        audit: (row) => ({
          action: 'phone_number.purchased',
          entityType: 'PhoneNumber',
          entityId: row.id,
          userId: actorId,
          changes: {
            phoneNumber: row.phoneNumber,
            type: row.type,
            label: data.label,
            country: data.country,
            owner: ownerOf(holder),
            ...(previous ? { boughtBack: true } : {}),
          },
          ipAddress,
        }),
      });
    } catch (error) {
      // Another purchase of the same number, from a second tab or one that
      // met Twilio's "taken" on this account, recorded it first.
      if (error instanceof AdminServiceError) {
        throw error;
      }
      if (isUniqueConstraintViolation(error)) {
        throw alreadyOnAccount();
      }

      this.log.error(
        { error, actorId },
        'Twilio number was bought but could not be recorded locally',
      );
      throw new AdminServiceError(
        'Twilio number was purchased but local persistence failed. Manual reconciliation is required.',
        500,
      );
    }

    let connected = true;

    try {
      await this.provider.configureNumber(data.phoneNumber);
    } catch (error) {
      // The number is bought and recorded either way. Failing the request
      // would read as a failed purchase and invite a second one; instead the
      // admin is told, and Reconnect on the number's page finishes the job.
      connected = false;
      this.log.error(
        { error, phoneNumberId: recorded.id, actorId },
        'Bought number could not be pointed at this deployment',
      );
    }

    // Registering its texts does not depend on its webhooks, so it is tried
    // whether or not Twilio took them. A number just sold is in no service.
    const messagingService = await this.joinAfterAdding(
      recorded,
      joining,
      { mayBeInOne: false },
      actorId,
      ipAddress,
    );
    const described = connected
      ? await this.applyOwnedMetadata(recorded, data.type)
      : recorded;

    // Routing follows the holder whether or not Twilio took the settings, so
    // the line is ready the moment Reconnect succeeds.
    await this.refreshRoutingAfterward(described, actorId);
    this.log.info(
      {
        phoneNumberId: described.id,
        actorId,
        boughtBack: Boolean(previous),
        connected,
        messagingService: messagingService.state,
      },
      'Phone number purchased',
    );

    return {
      ...toPhoneNumberResponse(described),
      connected,
      messagingService,
    };
  }

  /**
   * The numbers the Twilio account holds that the list does not: those never
   * added here and those released or removed here before, each with what
   * takes its calls and texts today. A number whose release or removal did
   * not finish is still in the list, so it is not offered.
   */
  async listOwned(): Promise<OwnedPhoneNumbersResponse> {
    const account = await this.provider.listAccountNumbers();
    const rows = await this.db.phoneNumber.findMany({
      where: {
        phoneNumber: {
          in: account.numbers.map((number) => number.phoneNumber),
        },
      },
      select: { phoneNumber: true, deletedAt: true, status: true },
    });
    const listed = new Set(
      rows.filter((row) => !row.deletedAt).map((row) => row.phoneNumber),
    );
    const removed = new Set(
      rows
        .filter((row) => row.deletedAt && row.status === 'REMOVED')
        .map((row) => row.phoneNumber),
    );
    const released = new Set(
      rows
        .filter((row) => row.deletedAt && row.status !== 'REMOVED')
        .map((row) => row.phoneNumber),
    );

    return {
      truncated: account.truncated,
      numbers: account.numbers
        .filter(
          (number) =>
            isUsNumber(number.phoneNumber) && !listed.has(number.phoneNumber),
        )
        .map((number) => ({
          ...number,
          releasedHere: released.has(number.phoneNumber),
          removedHere: removed.has(number.phoneNumber),
        })),
    };
  }

  /**
   * Brings a number the Twilio account already holds into the list with its
   * holder, then points it here and takes off the TwiML App, SMS application
   * or SIP trunk that would win over its webhooks. The row, and an audit
   * entry recording everything the number carried so an operator can put it
   * back by hand, are written before Twilio is touched: a failure there
   * changes nothing at Twilio, and a failure at Twilio afterwards leaves a
   * listed number to reconnect, answered as not `connected`. A number
   * released or removed here earlier revives its row, as a purchase does.
   *
   * @throws AdminServiceError 400 on a number outside the US or an unknown
   *   owner, 409 when the number is in the list already or its release or
   *   removal did not finish.
   * @throws TwilioProviderError 409 when the account does not hold the
   *   number, 503 when this deployment could not point it here; both before
   *   anything is recorded.
   */
  async importOwned(
    data: ImportPhoneNumber,
    actorId: string,
    ipAddress?: string,
  ): Promise<ImportedPhoneNumber> {
    if (!isUsNumber(data.phoneNumber)) {
      throw new AdminServiceError('Only US numbers can be added.');
    }
    if (data.owner) {
      await this.assertOwnerExists(data.owner);
    }

    const previous = await this.db.phoneNumber.findUnique({
      where: { phoneNumber: data.phoneNumber },
      select: { id: true, deletedAt: true, status: true },
    });

    if (previous && !previous.deletedAt) {
      const departing = departingStatus(previous.status);

      throw departing
        ? unfinishedDeparture(departing, 'adding it again')
        : alreadyListed();
    }

    const cameBack = previous
      ? previous.status === 'REMOVED'
        ? { removedHereBefore: true }
        : { releasedHereBefore: true }
      : {};

    const { metadata, settings } = await this.provider.readNumberForImport(
      data.phoneNumber,
    );
    const joining = await this.serviceToJoin(data.messagingServiceSid, {
      local: metadata.type === 'LOCAL',
      texts: metadata.smsEnabled,
    });
    const holder = holderOf(data.owner ?? null);
    let recorded: PhoneNumberRow;

    try {
      recorded = await this.recordHeld({
        phoneNumber: data.phoneNumber,
        releasedRow: previous,
        holder,
        isPrimary: data.isPrimary,
        label: data.label,
        metadata,
        actorId,
        conflict: alreadyListed,
        audit: (row) => ({
          action: 'phone_number.imported',
          entityType: 'PhoneNumber',
          entityId: row.id,
          userId: actorId,
          changes: {
            phoneNumber: row.phoneNumber,
            type: row.type,
            label: data.label,
            owner: ownerOf(holder),
            // Nothing puts these back: removing the number later only
            // clears the webhooks importing sets.
            previously: settings,
            ...cameBack,
          },
          ipAddress,
        }),
      });
    } catch (error) {
      // Another import of the same number recorded it first.
      if (isUniqueConstraintViolation(error)) {
        throw alreadyListed();
      }
      throw error;
    }

    let connected = true;

    try {
      await this.provider.configureNumber(data.phoneNumber);
    } catch (error) {
      // The number is in the list either way, and Reconnect on its page
      // finishes the job; failing the request would hide that it was added.
      connected = false;
      this.log.error(
        { error, phoneNumberId: recorded.id, actorId },
        'Imported number could not be pointed at this deployment',
      );
    }

    const messagingService = await this.joinAfterAdding(
      recorded,
      joining,
      { mayBeInOne: true },
      actorId,
      ipAddress,
    );

    await this.refreshRoutingAfterward(recorded, actorId);
    this.log.info(
      {
        phoneNumberId: recorded.id,
        actorId,
        ...cameBack,
        connected,
        messagingService: messagingService.state,
      },
      'Phone number imported',
    );

    return { ...toPhoneNumberResponse(recorded), connected, messagingService };
  }

  /** The account's messaging services an administrator can choose between, and the default. */
  async messagingServices(): Promise<MessagingServicesResponse> {
    const [services, defaultSid] = await Promise.all([
      this.provider.listMessagingServices(),
      this.textingDefaults.readDefaultMessagingService(),
    ]);

    return { services: services === 'unknown' ? null : services, defaultSid };
  }

  /**
   * Sets the messaging service new local numbers join, or none. A service is
   * checked against Twilio first: one whose campaign registers nothing, or
   * that keeps its senders' incoming texts, would leave every new number
   * unable to text or to receive texts.
   *
   * @throws AdminServiceError 400 when the account has no such service or it
   *   cannot be the default.
   */
  async setDefaultMessagingService(
    messagingServiceSid: string | null,
    actorId: string,
    ipAddress?: string,
  ): Promise<DefaultMessagingServiceResponse> {
    if (messagingServiceSid) {
      const refusal = defaultRefusal(
        await this.requireMessagingService(messagingServiceSid),
      );

      if (refusal) {
        throw new AdminServiceError(REFUSAL_TEXT[refusal]);
      }
    }

    await this.textingDefaults.updateDefaultMessagingService(
      messagingServiceSid,
      actorId,
      ipAddress,
    );

    return { defaultSid: messagingServiceSid };
  }

  /**
   * Puts a listed local number in a messaging service, moving it from the one
   * it is in. The audit entry, naming both services, is written once Twilio
   * says where the number is and before it is changed, so a move that fails
   * half-way is on record. Null when the number is not listed.
   *
   * @throws AdminServiceError 400 when the number cannot text through a
   *   service here or the service cannot register it, 409 while it is being
   *   released or removed.
   * @throws TwilioProviderError 409 when the number is in a service other
   *   than the one the admin saw.
   */
  async setMessagingService(
    id: string,
    data: SetMessagingService,
    actorId: string,
    ipAddress?: string,
  ): Promise<MessagingServiceChange | null> {
    const row = await this.db.phoneNumber.findUnique({
      where: { id, deletedAt: null },
      select: { phoneNumber: true, type: true, smsEnabled: true, status: true },
    });

    if (!row) {
      return null;
    }
    const departing = departingStatus(row.status);
    if (departing) {
      throw leaving(departing);
    }
    if (row.type !== 'LOCAL' || !row.smsEnabled) {
      throw cannotJoin();
    }

    const target = await this.requireMessagingService(data.messagingServiceSid);
    const refusal = joinRefusal(target);

    if (refusal) {
      throw new AdminServiceError(REFUSAL_TEXT[refusal]);
    }

    const to = serviceName(target);
    const moved = await this.provider.moveToMessagingService(
      row.phoneNumber,
      to.sid,
      data.expectedMessagingServiceSid,
      async (from) => {
        await this.auditLog.create({
          action: 'phone_number.messaging_service_changed',
          entityType: 'PhoneNumber',
          entityId: id,
          userId: actorId,
          changes: { phoneNumber: row.phoneNumber, from, to },
          ipAddress,
        });
      },
    );

    this.log.info(
      { phoneNumberId: id, actorId, changed: moved.changed },
      'Phone number messaging service set',
    );

    return { from: moved.from, to };
  }

  /**
   * Whether the number's calls and texts reach this deployment, as Twilio
   * has it now. Null when the number is not in the list.
   */
  async connection(id: string): Promise<PhoneNumberConnection | null> {
    const row = await this.db.phoneNumber.findUnique({
      where: { id, deletedAt: null },
      select: { phoneNumber: true, type: true },
    });

    return row
      ? this.provider.checkConnection(row.phoneNumber, row.type)
      : null;
  }

  /**
   * Changes a number's label, holder or department primary. A change that
   * names the holder the admin saw is refused once somebody else has moved
   * the number, and the new holder is written only if the number still has
   * the holder read here, so of two admins moving it at once one wins and the
   * other is told.
   *
   * @throws AdminServiceError 400 on an unknown owner, 409 when the number
   *   changed hands since the admin saw it or since it was read.
   */
  async update(
    id: string,
    data: UpdatePhoneNumber,
    actorId: string,
    ipAddress?: string,
  ): Promise<PhoneNumberResponse | null> {
    const existing = await this.db.phoneNumber.findUnique({
      where: { id, deletedAt: null },
      include: phoneNumberInclude,
    });

    if (!existing) {
      return null;
    }

    const departing = departingStatus(existing.status);
    if (departing) {
      throw leaving(departing);
    }

    const before: NumberHolder = {
      userId: existing.userId,
      departmentId: existing.departmentId,
    };

    if (
      data.expectedOwner !== undefined &&
      !sameHolder(before, holderOf(data.expectedOwner))
    ) {
      throw changedHands();
    }

    const after = requestedHolder(before, data.owner);
    const holderChanged = !sameHolder(before, after);

    // Would otherwise be dropped without a word and answered as done.
    if (data.isPrimary === true && !after.departmentId) {
      throw new AdminServiceError(
        'Only a number a department holds can be its primary number.',
        400,
      );
    }

    if (holderChanged && data.owner) {
      await this.assertOwnerExists(data.owner);
    }

    const updated = await this.db.$transaction(async (tx) => {
      const isPrimary = isPrimaryAfter({
        before,
        after,
        wasPrimary: existing.isPrimary,
        requested: data.isPrimary,
        departmentHasPrimary: await departmentHasPrimary(tx, after, id),
      });
      const changes: Record<string, unknown> = {};

      if (data.label !== undefined && data.label !== existing.label) {
        changes.label = { from: existing.label, to: data.label };
      }
      if (holderChanged) {
        changes.owner = { from: ownerOf(before), to: ownerOf(after) };
      }
      if (isPrimary !== existing.isPrimary) {
        changes.isPrimary = { from: existing.isPrimary, to: isPrimary };
      }

      if (Object.keys(changes).length === 0) {
        return existing;
      }

      // Only what depends on the holder is refused once somebody moved the
      // number meanwhile; a label is the number's own.
      const holderMatters = holderChanged || isPrimary !== existing.isPrimary;
      const { count } = await tx.phoneNumber.updateMany({
        where: {
          id,
          deletedAt: null,
          status: notDeparting(),
          ...(holderMatters
            ? { userId: before.userId, departmentId: before.departmentId }
            : {}),
        },
        data: {
          label: data.label,
          updatedBy: actorId,
          ...(holderMatters ? { isPrimary } : {}),
          ...(holderChanged
            ? {
                userId: after.userId,
                departmentId: after.departmentId,
                status: statusFor(after),
              }
            : {}),
        },
      });

      if (count === 0) {
        const departed = await departureOf(tx, id);
        throw departed ? leaving(departed) : changedHands();
      }

      if (isPrimary && after.departmentId) {
        await demoteOtherPrimaries(tx, after.departmentId, id);
      }

      await this.auditLog.create(
        {
          action: auditActionFor(holderChanged, after),
          entityType: 'PhoneNumber',
          entityId: id,
          userId: actorId,
          changes,
          ipAddress,
        },
        tx,
      );

      return tx.phoneNumber.findUniqueOrThrow({
        where: { id },
        include: phoneNumberInclude,
      });
    });

    if (holderChanged) {
      await this.refreshRoutingAfterward(updated, actorId);
    }

    return toPhoneNumberResponse(updated);
  }

  /**
   * Points the number's webhooks at this deployment again and takes off
   * whatever Twilio would use instead: after a purchase or an import whose
   * setup failed, after the deployment moved to another address, or after
   * somebody changed the number in the Twilio Console. The audit entry
   * records what the number carried before.
   */
  async reconnect(
    id: string,
    actorId: string,
    ipAddress?: string,
  ): Promise<PhoneNumberResponse | null> {
    const existing = await this.db.phoneNumber.findUnique({
      where: { id, deletedAt: null },
      include: phoneNumberInclude,
    });

    if (!existing) {
      return null;
    }

    const leavingNow = departingStatus(existing.status);
    if (leavingNow) {
      throw leaving(leavingNow);
    }

    // Written once the number is read and before Twilio changes it, so what
    // a Reconnect that fails half-way detached is still on record.
    await this.provider.configureNumber(
      existing.phoneNumber,
      async (previously) => {
        await this.auditLog.create({
          action: 'phone_number.reconnected',
          entityType: 'PhoneNumber',
          entityId: id,
          userId: actorId,
          changes: { phoneNumber: existing.phoneNumber, previously },
          ipAddress,
        });
      },
    );

    const reconnected = await this.applyOwnedMetadata(existing, existing.type);

    await this.refreshRoutingAfterward(reconnected, actorId);
    this.log.info({ phoneNumberId: id, actorId }, 'Phone number reconnected');

    return toPhoneNumberResponse(reconnected);
  }

  /**
   * Gives a number in the reserve back to Twilio. Only a number in the
   * reserve can be released, so taking a line away from the people who answer
   * it is always its own, earlier step.
   *
   * The number is first marked as being released, on the condition that it
   * is still in the reserve, so nobody can give it to someone or buy it back
   * while Twilio is cancelling it. It stays listed until Twilio has let go of
   * it: a number we may still pay for must stay visible. If Twilio refuses,
   * it goes back to the reserve; if this stops after Twilio let go, releasing
   * it again finishes the job. One Twilio's account no longer has (released
   * in its console, ported out) is released here as well, and the answer says
   * nothing was cancelled at Twilio.
   *
   * @throws AdminServiceError 409 when a user or department holds the number,
   *   somebody gave it to one while this release began, or it is being
   *   removed from this deployment.
   */
  async release(
    id: string,
    actorId: string,
    ipAddress?: string,
  ): Promise<ReleasedPhoneNumber | null> {
    const phoneNumber = await this.db.phoneNumber.findUnique({
      where: { id, deletedAt: null },
      select: {
        id: true,
        phoneNumber: true,
        provider: true,
        userId: true,
        departmentId: true,
        status: true,
      },
    });

    if (!phoneNumber) {
      return null;
    }

    if (ownerOf(phoneNumber)) {
      throw new AdminServiceError(
        'Move this number to the reserve before releasing it.',
        409,
      );
    }

    if (phoneNumber.status === 'REMOVED') {
      throw leaving('REMOVED');
    }

    // Already marked by an earlier release that did not finish: asking again
    // finishes it, and a failure leaves the mark for the next try.
    const resuming = phoneNumber.status === 'RELEASED';

    if (!resuming) {
      const { count } = await this.db.phoneNumber.updateMany({
        where: {
          id,
          deletedAt: null,
          userId: null,
          departmentId: null,
          status: notDeparting(),
        },
        data: { status: 'RELEASED', isPrimary: false, updatedBy: actorId },
      });

      if (count === 0) {
        throw await this.claimRefusal(id, 'RELEASED');
      }
    }

    let outcome: CancelOutcome;

    try {
      outcome = await this.provider.cancelNumber(phoneNumber.phoneNumber);
    } catch (error) {
      // A resumed release keeps its mark, since an earlier try may have let
      // go of the number, unless Twilio just refused while it had it.
      const returnedToReserve =
        resuming && !(error instanceof ReleaseRefusedError)
          ? false
          : await this.returnToReserve(id, 'RELEASED', actorId);

      await this.auditRefusal({
        action: 'phone_number.release_failed',
        id,
        phoneNumber: phoneNumber.phoneNumber,
        error,
        returnedToReserve,
        actorId,
        ipAddress,
      });
      throw error;
    }

    if (outcome === 'unconfirmed') {
      // Twilio may have taken the number back, so it must not return to the
      // reserve to be given to someone: it keeps its mark, and Finish release
      // asks Twilio again.
      const unconfirmed = new TwilioProviderError(
        'Twilio did not confirm the release. The number stays listed as Release unfinished: choose Finish release to ask Twilio again.',
        504,
      );

      await this.auditRefusal({
        action: 'phone_number.release_failed',
        id,
        phoneNumber: phoneNumber.phoneNumber,
        error: unconfirmed,
        returnedToReserve: false,
        actorId,
        ipAddress,
      });
      throw unconfirmed;
    }

    let finished: boolean;

    try {
      finished = await this.db.$transaction(async (tx) => {
        const { count } = await tx.phoneNumber.updateMany({
          where: { id, deletedAt: null, status: 'RELEASED' },
          data: { deletedAt: new Date(), updatedBy: actorId },
        });

        if (count === 0) {
          return false;
        }

        await this.auditLog.create(
          {
            action: 'phone_number.released',
            entityType: 'PhoneNumber',
            entityId: id,
            userId: actorId,
            changes: {
              phoneNumber: phoneNumber.phoneNumber,
              ...(outcome === 'not-in-account'
                ? { alreadyGoneFromTwilio: true }
                : {}),
              ...(resuming ? { finishedEarlierRelease: true } : {}),
            },
            ipAddress,
          },
          tx,
        );

        return true;
      });
    } catch (error) {
      this.log.error(
        { error, phoneNumberId: id, actorId, outcome },
        'Number is gone from Twilio but could not be taken off the list',
      );
      throw new AdminServiceError(
        'The number is no longer on your Twilio account, but it could not be taken off the list here. Release it again to finish.',
        500,
      );
    }

    if (!finished) {
      await this.assertFinishedElsewhere(id, 'RELEASED', actorId);
    }

    await this.refreshRoutingAfterward(phoneNumber, actorId);
    this.log.info(
      { phoneNumberId: id, actorId, outcome, resuming },
      'Phone number released',
    );

    // An unfinished release of a number bought on Twilio that finds nothing
    // there most likely lost it on its first try, and sending the admin to
    // look for it on another account would be the wrong advice. A number
    // imported from the previous provider was most likely never on Twilio,
    // and the admin must hear to cancel it there. The audit entry keeps
    // exactly what this request found.
    const lostOnFirstTry = resuming && phoneNumber.provider === 'TWILIO';

    return { cancelledAtTwilio: outcome === 'released' || lostOnFirstTry };
  }

  /**
   * Takes a number in the reserve off this deployment while the Twilio
   * account keeps it: its webhooks are cleared at Twilio, so its calls stop
   * coming here, and its texts too unless its messaging service sends them
   * here itself, and the row leaves the list as `REMOVED`. The
   * number stays on the account, billed there, and in its messaging service.
   * Only a number in the reserve can be removed, as only one can be released.
   *
   * It follows release's shape. The number is first marked as being removed,
   * on the condition that it is still in the reserve, so nobody gives it to
   * someone while Twilio is changed. If Twilio refuses, it goes back to the
   * reserve; if this stops after the mark, removing it again finishes the
   * job, since clearing webhooks twice changes nothing. One Twilio's account
   * no longer has is removed here all the same, and the answer says nothing
   * was cleared at Twilio.
   *
   * @throws AdminServiceError 409 when a user or department holds the number,
   *   somebody gave it to one while this removal began, or it is being
   *   released.
   */
  async remove(
    id: string,
    actorId: string,
    ipAddress?: string,
  ): Promise<RemovedPhoneNumber | null> {
    const phoneNumber = await this.db.phoneNumber.findUnique({
      where: { id, deletedAt: null },
      select: {
        id: true,
        phoneNumber: true,
        userId: true,
        departmentId: true,
        status: true,
      },
    });

    if (!phoneNumber) {
      return null;
    }

    if (ownerOf(phoneNumber)) {
      throw new AdminServiceError(
        'Move this number to the reserve before removing it from iziphone.',
        409,
      );
    }

    if (phoneNumber.status === 'RELEASED') {
      throw leaving('RELEASED');
    }

    // Already marked by an earlier removal that did not finish: asking again
    // finishes it, and a failure leaves the mark for the next try.
    const resuming = phoneNumber.status === 'REMOVED';

    if (!resuming) {
      const { count } = await this.db.phoneNumber.updateMany({
        where: {
          id,
          deletedAt: null,
          userId: null,
          departmentId: null,
          status: notDeparting(),
        },
        data: { status: 'REMOVED', isPrimary: false, updatedBy: actorId },
      });

      if (count === 0) {
        throw await this.claimRefusal(id, 'REMOVED');
      }
    }

    let outcome: DisconnectOutcome;

    try {
      outcome = await this.provider.disconnectNumber(phoneNumber.phoneNumber);
    } catch (error) {
      // A number Twilio still sends here stays usable. A resumed removal
      // keeps its mark: the admin asked for it twice, and the next try
      // finishes it.
      const returnedToReserve = resuming
        ? false
        : await this.returnToReserve(id, 'REMOVED', actorId);

      await this.auditRefusal({
        action: 'phone_number.removal_failed',
        id,
        phoneNumber: phoneNumber.phoneNumber,
        error,
        returnedToReserve,
        actorId,
        ipAddress,
      });
      throw error;
    }

    let finished: boolean;

    try {
      finished = await this.db.$transaction(async (tx) => {
        const { count } = await tx.phoneNumber.updateMany({
          where: { id, deletedAt: null, status: 'REMOVED' },
          data: { deletedAt: new Date(), updatedBy: actorId },
        });

        if (count === 0) {
          return false;
        }

        await this.auditLog.create(
          {
            action: 'phone_number.removed',
            entityType: 'PhoneNumber',
            entityId: id,
            userId: actorId,
            changes: {
              phoneNumber: phoneNumber.phoneNumber,
              // What its webhooks were, so an operator can put them back by
              // hand in the Twilio Console.
              ...(outcome.state === 'disconnected'
                ? { previously: outcome.previously }
                : { alreadyGoneFromTwilio: true }),
              ...(resuming ? { finishedEarlierRemoval: true } : {}),
            },
            ipAddress,
          },
          tx,
        );

        return true;
      });
    } catch (error) {
      this.log.error(
        { error, phoneNumberId: id, actorId, outcome: outcome.state },
        'Number no longer reaches this deployment but could not be taken off the list',
      );
      throw new AdminServiceError(
        'The number’s calls no longer reach iziphone, nor its texts unless its messaging service sends them here itself, but it could not be taken off the list here. Remove it again to finish.',
        500,
      );
    }

    if (!finished) {
      await this.assertFinishedElsewhere(id, 'REMOVED', actorId);
    }

    await this.refreshRoutingAfterward(phoneNumber, actorId);
    this.log.info(
      { phoneNumberId: id, actorId, outcome: outcome.state, resuming },
      'Phone number removed',
    );

    return { clearedAtTwilio: outcome.state === 'disconnected' };
  }

  /**
   * The closing write found no number being released or removed. Another
   * request finishing the same job is fine; a number put back or given to
   * someone meanwhile is listed while Twilio no longer has it or no longer
   * sends it here, and the admin must hear that.
   */
  private async assertFinishedElsewhere(
    id: string,
    departure: DepartingStatus,
    actorId: string,
  ): Promise<void> {
    const current = await this.db.phoneNumber.findUnique({
      where: { id },
      select: { deletedAt: true },
    });

    if (current?.deletedAt) {
      return;
    }

    this.log.error(
      { phoneNumberId: id, actorId, departure },
      'Number was changed here while it was leaving the list',
    );
    throw new AdminServiceError(
      departure === 'RELEASED'
        ? 'Twilio no longer has this number, but it was changed here while it was being released. Move it to the reserve if it is not there, then release it again to take it off the list.'
        : 'Twilio no longer sends this number’s calls here, but it was changed here while it was being removed. Choose Reconnect on it to keep it, or move it to the reserve and remove it again.',
      409,
    );
  }

  /**
   * Undoes a release or removal Twilio refused: a number we still pay for
   * stays usable. Answers whether the number is back in the reserve.
   */
  private async returnToReserve(
    id: string,
    departure: DepartingStatus,
    actorId: string,
  ): Promise<boolean> {
    this.log.warn(
      { phoneNumberId: id, actorId, departure },
      'Twilio did not take the change; putting the number back in the reserve',
    );

    try {
      const { count } = await this.db.phoneNumber.updateMany({
        where: { id, deletedAt: null, status: departure },
        data: { status: 'RESERVED', updatedBy: actorId },
      });

      return count > 0;
    } catch (error) {
      // Twilio's refusal is what the admin must see. The number stays listed
      // as leaving, and asking again tries once more.
      this.log.error(
        { error, phoneNumberId: id, actorId },
        'Could not put a number Twilio kept back in the reserve',
      );
      return false;
    }
  }

  private async auditRefusal(refusal: {
    action: 'phone_number.release_failed' | 'phone_number.removal_failed';
    id: string;
    phoneNumber: string;
    error: unknown;
    returnedToReserve: boolean;
    actorId: string;
    ipAddress: string | undefined;
  }): Promise<void> {
    try {
      await this.auditLog.create({
        action: refusal.action,
        entityType: 'PhoneNumber',
        entityId: refusal.id,
        userId: refusal.actorId,
        changes: {
          phoneNumber: refusal.phoneNumber,
          reason:
            refusal.error instanceof Error
              ? refusal.error.message
              : 'Unknown error',
          returnedToReserve: refusal.returnedToReserve,
        },
        ipAddress: refusal.ipAddress,
      });
    } catch (error) {
      // Twilio's refusal is what the admin must see; the log keeps the rest.
      this.log.error(
        { error, phoneNumberId: refusal.id, actorId: refusal.actorId },
        'Could not record a refused release or removal in the audit log',
      );
    }
  }

  /**
   * Why a release or removal could not mark the number: another one of the
   * same got there first, the other one did, or somebody gave the number to
   * someone.
   */
  private async claimRefusal(
    id: string,
    attempt: DepartingStatus,
  ): Promise<AdminServiceError> {
    const departed = await departureOf(this.db, id);

    if (departed === attempt) {
      return new AdminServiceError(
        attempt === 'RELEASED'
          ? 'Somebody else is releasing this number already. Reload the list to see how it ended.'
          : 'Somebody else is removing this number already. Reload the list to see how it ended.',
        409,
      );
    }

    return departed ? leaving(departed) : changedHands();
  }

  /**
   * Writes a number the account holds to the list with its holder, applying
   * the department primary rule, and audits it in the same transaction. A
   * number released here before revives its row, conditionally, so that of
   * two requests bringing it back at once only one records it: its
   * conversations and calls stay attached to the line and to the owners they
   * were written under.
   */
  private async recordHeld(record: HeldNumberRecord): Promise<PhoneNumberRow> {
    const { holder, actorId, releasedRow } = record;

    return this.db.$transaction(async (tx) => {
      const isPrimary = isPrimaryAfter({
        before: RESERVE,
        after: holder,
        wasPrimary: false,
        // Off means "not asked", so a department's first number still
        // becomes its primary.
        requested: record.isPrimary || undefined,
        departmentHasPrimary: await departmentHasPrimary(tx, holder),
      });

      if (isPrimary && holder.departmentId) {
        await demoteOtherPrimaries(tx, holder.departmentId, null);
      }

      const fields = {
        ...metadataFields(record.metadata),
        // A number that comes back starts without the label it had before.
        label: record.label ?? null,
        provider: 'TWILIO',
        userId: holder.userId,
        departmentId: holder.departmentId,
        isPrimary,
        status: statusFor(holder),
      } as const;
      let row: PhoneNumberRow;

      if (releasedRow) {
        const { count } = await tx.phoneNumber.updateMany({
          where: { id: releasedRow.id, deletedAt: { not: null } },
          data: {
            ...fields,
            deletedAt: null,
            // Back in the list is added now, and by this admin: the list
            // puts the newest number first.
            createdAt: new Date(),
            createdBy: actorId,
            updatedBy: actorId,
          },
        });

        if (count === 0) {
          throw record.conflict();
        }

        row = await tx.phoneNumber.findUniqueOrThrow({
          where: { id: releasedRow.id },
          include: phoneNumberInclude,
        });
      } else {
        row = await tx.phoneNumber.create({
          data: {
            ...fields,
            phoneNumber: record.phoneNumber,
            createdBy: actorId,
          },
          include: phoneNumberInclude,
        });
      }

      await this.auditLog.create(record.audit(row), tx);

      return row;
    });
  }

  /**
   * The service a number about to be bought or added joins. A service the
   * request names must register its texts, or nothing is bought; left out,
   * the deployment's default applies, and a default that cannot be used now
   * is reported after the purchase instead of stopping it.
   */
  private async serviceToJoin(
    requested: string | null | undefined,
    number: { local: boolean; texts: boolean },
  ): Promise<JoinPlan> {
    if (!number.local || !number.texts) {
      if (requested) {
        throw cannotJoin();
      }
      return { kind: 'none' };
    }
    if (requested === null) {
      return { kind: 'none' };
    }
    if (requested !== undefined) {
      const service = await this.requireMessagingService(requested);
      const refusal = joinRefusal(service);

      if (refusal) {
        throw new AdminServiceError(REFUSAL_TEXT[refusal]);
      }
      return { kind: 'join', service: serviceName(service) };
    }

    const defaultSid = await this.textingDefaults.readDefaultMessagingService();

    if (!defaultSid) {
      return { kind: 'none' };
    }

    let service: MessagingServiceOption | null;

    try {
      service = await this.provider.readMessagingService(defaultSid);
    } catch (error) {
      // The number is worth buying without it; its page can add it later.
      this.log.warn({ error }, 'Could not read the default messaging service');
      return {
        kind: 'unusable-default',
        service: null,
        message:
          'The default messaging service could not be read from Twilio, so the number did not join it.',
      };
    }

    if (!service) {
      return {
        kind: 'unusable-default',
        service: null,
        message:
          'The default messaging service is no longer on your Twilio account. Choose another one in Settings.',
      };
    }

    const refusal = defaultRefusal(service);

    return refusal
      ? {
          kind: 'unusable-default',
          service: serviceName(service),
          message: REFUSAL_TEXT[refusal],
        }
      : { kind: 'join', service: serviceName(service) };
  }

  /**
   * Adds a number just bought or added to the service planned for it. The
   * number is listed either way, so a failure is answered, not thrown, and
   * the number's page can add it later; a number already in a service stays
   * in it, and an unusable default is no failure for such a number.
   */
  private async joinAfterAdding(
    row: { id: string; phoneNumber: string },
    plan: JoinPlan,
    { mayBeInOne }: { mayBeInOne: boolean },
    actorId: string,
    ipAddress?: string,
  ): Promise<MessagingServiceJoin> {
    if (plan.kind === 'none') {
      return { state: 'none' };
    }
    if (plan.kind === 'unusable-default') {
      const current = mayBeInOne
        ? await this.provider
            .currentMessagingService(row.phoneNumber)
            .catch((error: unknown) => {
              // Unknown is reported as not joined, which the page can check.
              this.log.warn(
                { error, phoneNumberId: row.id },
                'Could not read the messaging service of an added number',
              );
              return null;
            })
        : null;

      return current
        ? { state: 'kept', service: current }
        : { state: 'failed', service: plan.service, message: plan.message };
    }

    let placed: Awaited<ReturnType<NumberProvider['addToMessagingService']>>;

    try {
      placed = await this.provider.addToMessagingService(
        row.phoneNumber,
        plan.service.sid,
      );
    } catch (error) {
      this.log.error(
        { error, phoneNumberId: row.id, actorId },
        'Number could not join its messaging service',
      );
      return {
        state: 'failed',
        service: plan.service,
        message:
          error instanceof Error
            ? error.message
            : 'Twilio did not add it to the messaging service.',
      };
    }

    if (placed.state === 'kept') {
      return placed;
    }

    try {
      await this.auditLog.create({
        action: 'phone_number.messaging_service_joined',
        entityType: 'PhoneNumber',
        entityId: row.id,
        userId: actorId,
        changes: { phoneNumber: row.phoneNumber, from: null, to: plan.service },
        ipAddress,
      });
    } catch (error) {
      // The number joined; answering otherwise would send the admin to add
      // it a second time. The log keeps what the audit entry would have.
      this.log.error(
        {
          error,
          phoneNumberId: row.id,
          actorId,
          serviceSid: plan.service.sid,
        },
        'Number joined its messaging service, but the audit entry could not be written',
      );
    }

    return { state: 'joined', service: plan.service };
  }

  /** @throws AdminServiceError 400 when the account has no messaging service by that sid. */
  private async requireMessagingService(
    sid: string,
  ): Promise<MessagingServiceOption> {
    const service = await this.provider.readMessagingService(sid);

    if (!service) {
      throw new AdminServiceError(
        'Your Twilio account has no messaging service by that id.',
      );
    }

    return service;
  }

  /**
   * Refreshes routing after a change that has already happened, which a
   * failure here must not report as failed. The call controller asks the API
   * when the cache does not know a number.
   */
  private async refreshRoutingAfterward(
    changed: { id: string; phoneNumber: string },
    actorId: string,
  ): Promise<void> {
    try {
      await this.routingCache.refreshPhoneNumbers([changed.phoneNumber]);
    } catch (error) {
      this.log.error(
        { error, phoneNumberId: changed.id, actorId },
        'Routing cache could not be refreshed after a number changed',
      );
    }
  }

  /** @throws AdminServiceError 400 when the user or department does not exist. */
  private async assertOwnerExists(owner: PhoneNumberOwner): Promise<void> {
    if (owner.type === 'user') {
      const user = await this.db.user.findUnique({
        where: { id: owner.id, deletedAt: null },
        select: { id: true },
      });

      if (!user) {
        throw new AdminServiceError('User not found');
      }

      return;
    }

    const department = await this.db.department.findUnique({
      where: { id: owner.id, deletedAt: null },
      select: { id: true },
    });

    if (!department) {
      throw new AdminServiceError('Department not found');
    }
  }

  /**
   * Copies what Twilio says about an owned number onto its row. The number
   * already works without it; a failed read keeps the details we guessed at
   * purchase time, and the next reconnect reads them again.
   */
  private async applyOwnedMetadata(
    row: PhoneNumberRow,
    fallbackType: PhoneNumberType,
  ): Promise<PhoneNumberRow> {
    try {
      const metadata = await this.provider.getOwnedNumberMetadata(
        row.phoneNumber,
        fallbackType,
      );

      if (!metadata) {
        return row;
      }

      return await this.db.phoneNumber.update({
        where: { id: row.id },
        data: metadataFields(metadata),
        include: phoneNumberInclude,
      });
    } catch (error) {
      // Details are a nicety; the purchase or reconnect they follow has
      // already happened and must be answered as such.
      this.log.warn(
        { error, phoneNumberId: row.id },
        'Could not refresh the number details from Twilio; keeping the ones we had',
      );
      return row;
    }
  }

  /**
   * The price shown before buying. A search is still worth answering without
   * it, and the confirmation then says the price could not be read.
   */
  private async monthlyPriceOrNull(
    country: string,
    type: PhoneNumberType,
  ): Promise<MonthlyPrice | null> {
    try {
      return await this.provider.getMonthlyPrice(country, type);
    } catch (error) {
      this.log.warn({ error }, 'Could not read Twilio phone number prices');
      return null;
    }
  }
}

/** Whether the department a holder names already has a primary, this number aside. */
async function departmentHasPrimary(
  tx: Prisma.TransactionClient,
  holder: NumberHolder,
  exceptId?: string,
): Promise<boolean> {
  if (!holder.departmentId) {
    return false;
  }

  const primaries = await tx.phoneNumber.count({
    where: {
      departmentId: holder.departmentId,
      deletedAt: null,
      isPrimary: true,
      ...(exceptId ? { id: { not: exceptId } } : {}),
    },
  });

  return primaries > 0;
}

/** A department has one primary number; promoting one demotes the rest. */
async function demoteOtherPrimaries(
  tx: Prisma.TransactionClient,
  departmentId: string,
  keepId: string | null,
): Promise<void> {
  await tx.phoneNumber.updateMany({
    where: {
      departmentId,
      deletedAt: null,
      isPrimary: true,
      ...(keepId ? { id: { not: keepId } } : {}),
    },
    data: { isPrimary: false },
  });
}

type DepartingStatus = (typeof DEPARTING_NUMBER_STATUSES)[number];

/** The status a number leaving the list has, or null for a live one. */
function departingStatus(status: string): DepartingStatus | null {
  return (
    DEPARTING_NUMBER_STATUSES.find((departing) => departing === status) ?? null
  );
}

/** The filter that keeps a write or a list to numbers that are not leaving. */
function notDeparting() {
  return { notIn: [...DEPARTING_NUMBER_STATUSES] };
}

/**
 * Whether a number is being released or removed, or already was, and which:
 * what a conditional write that matched nothing ran into, if not a move. A
 * row gone from the list reads as released, as it always has.
 */
async function departureOf(
  db: Prisma.TransactionClient,
  id: string,
): Promise<DepartingStatus | null> {
  const current = await db.phoneNumber.findUnique({
    where: { id },
    select: { deletedAt: true, status: true },
  });

  if (!current) {
    return 'RELEASED';
  }

  return (
    departingStatus(current.status) ?? (current.deletedAt ? 'RELEASED' : null)
  );
}

function alreadyOnAccount(): AdminServiceError {
  return new AdminServiceError('This number is already on your account.', 409);
}

function alreadyListed(): AdminServiceError {
  return new AdminServiceError('This number is already in the list.', 409);
}

/**
 * Whether a number is one number management handles. Twilio does not say
 * which country a number the account holds is in, so its +1 calling code is
 * as close as the number itself tells; a Canadian number passes.
 */
function isUsNumber(phoneNumber: string): boolean {
  return phoneNumber.startsWith('+1');
}

function changedHands(): AdminServiceError {
  return new AdminServiceError(
    'This number changed hands while you were editing it. Reload it and try again.',
    409,
  );
}

function cannotJoin(): AdminServiceError {
  return new AdminServiceError(
    'Only a local number that can text joins a messaging service here; a toll-free number is verified in the Twilio Console.',
  );
}

function serviceName(service: MessagingServiceOption): MessagingServiceName {
  return { sid: service.sid, friendlyName: service.friendlyName };
}

/** What a change to a number that is leaving the list is told. */
function leaving(departure: DepartingStatus): AdminServiceError {
  return new AdminServiceError(
    departure === 'RELEASED'
      ? 'This number is being released. Release it again to finish, or reload the list.'
      : 'This number is being removed from iziphone. Remove it again to finish, or reload the list.',
    409,
  );
}

/** What bringing back a number whose release or removal did not finish is told. */
function unfinishedDeparture(
  departure: DepartingStatus,
  attempt: string,
): AdminServiceError {
  return new AdminServiceError(
    departure === 'RELEASED'
      ? `The last release of this number did not finish. Choose Finish release on it in the list before ${attempt}.`
      : `The last removal of this number did not finish. Choose Finish removal on it in the list before ${attempt}.`,
    409,
  );
}

function auditActionFor(holderChanged: boolean, after: NumberHolder) {
  if (!holderChanged) {
    return 'phone_number.updated' as const;
  }

  return ownerOf(after)
    ? ('phone_number.assigned' as const)
    : ('phone_number.unassigned' as const);
}

/**
 * Numbers are stored in E.164, so a number typed with punctuation, such as
 * `(312) 555-0101`, is matched by its digits.
 */
function numberSearchText(search: string): string {
  const digits = search.replace(/\D/g, '');

  return /^[\d\s()+.-]+$/.test(search) && digits ? digits : search;
}

/** What we know about a number before Twilio confirms its metadata. */
function fallbackMetadata(data: PurchasePhoneNumber): OwnedNumberMetadata {
  return {
    phoneNumber: data.phoneNumber,
    friendlyName: data.phoneNumber,
    type: data.type,
    providerType: data.type === 'TOLL_FREE' ? 'toll-free' : 'local',
    locality: null,
    region: null,
    country: data.country,
    voiceEnabled: true,
    smsEnabled: true,
    mmsEnabled: false,
    faxEnabled: false,
  };
}

function metadataFields(metadata: OwnedNumberMetadata) {
  return {
    friendlyName: metadata.friendlyName,
    type: metadata.type,
    locality: metadata.locality,
    region: metadata.region,
    country: metadata.country,
    voiceEnabled: metadata.voiceEnabled,
    smsEnabled: metadata.smsEnabled,
    mmsEnabled: metadata.mmsEnabled,
    faxEnabled: metadata.faxEnabled,
  };
}

function toPhoneNumberResponse(
  phoneNumber: PhoneNumberRow,
): PhoneNumberResponse {
  let assignedTo: PhoneNumberResponse['assignedTo'] = null;

  if (phoneNumber.user) {
    assignedTo = {
      type: 'user',
      id: phoneNumber.user.id,
      name: phoneNumber.user.name || phoneNumber.user.email,
    };
  } else if (phoneNumber.department) {
    assignedTo = {
      type: 'department',
      id: phoneNumber.department.id,
      name: phoneNumber.department.name,
    };
  }

  return {
    id: phoneNumber.id,
    phoneNumber: phoneNumber.phoneNumber,
    friendlyName: phoneNumber.friendlyName,
    type: phoneNumber.type,
    label: phoneNumber.label,
    provider: phoneNumber.provider,
    locality: phoneNumber.locality,
    region: phoneNumber.region,
    country: phoneNumber.country,
    voiceEnabled: phoneNumber.voiceEnabled,
    smsEnabled: phoneNumber.smsEnabled,
    mmsEnabled: phoneNumber.mmsEnabled,
    faxEnabled: phoneNumber.faxEnabled,
    status: phoneNumber.status,
    isPrimary: phoneNumber.isPrimary,
    assignedTo,
    createdAt: phoneNumber.createdAt.toISOString(),
    updatedAt: phoneNumber.updatedAt.toISOString(),
  };
}
