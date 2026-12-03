import { Prisma, type PrismaClient } from '@repo/db';
import type {
  ImportPhoneNumber,
  MessagingServiceOption,
  PurchasePhoneNumber,
} from '@repo/dto';
import type { FastifyBaseLogger } from 'fastify';
import { describe, expect, type Mock, test, vi } from 'vitest';
import type { AuditLogService } from '../admin/index.js';
import { AdminServiceError } from '../admin/index.js';
import type { RoutingCacheService } from '../routing/index.js';
import {
  type NumberProvider,
  PhoneNumberService,
} from './phone-number.service.js';
import { ReleaseRefusedError, TwilioProviderError } from './twilio-numbers.js';

const NEW_LINE = '+15555550101';
const OTHER_LINE = '+15555550102';

const log = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as FastifyBaseLogger;

type Row = Record<string, unknown> & { id: string };

const USERS: Row[] = [
  { id: 'user-alex', name: 'Alex Example', email: 'alex@example.com' },
  { id: 'user-blair', name: null, email: 'blair@example.com' },
];
const DEPARTMENTS: Row[] = [
  { id: 'dept-sales', name: 'Sales' },
  { id: 'dept-support', name: 'Support' },
];

function phoneRow(overrides: Record<string, unknown> = {}): Row {
  return {
    id: 'phone-1',
    phoneNumber: NEW_LINE,
    friendlyName: '(555) 555-0101',
    type: 'LOCAL',
    label: null,
    provider: 'TWILIO',
    locality: null,
    region: null,
    country: 'US',
    voiceEnabled: true,
    smsEnabled: true,
    mmsEnabled: false,
    faxEnabled: false,
    status: 'RESERVED',
    isPrimary: false,
    userId: null,
    departmentId: null,
    deletedAt: null,
    createdAt: new Date('2026-03-23T00:00:00.000Z'),
    updatedAt: new Date('2026-03-23T00:00:00.000Z'),
    ...overrides,
  };
}

/** Equality, `null`, `{ not }`, `{ in }` and `{ notIn }`: all the filters the service writes. */
function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (
      expected !== null &&
      typeof expected === 'object' &&
      'not' in expected
    ) {
      return row[key] !== expected.not;
    }
    if (
      expected !== null &&
      typeof expected === 'object' &&
      'in' in expected &&
      Array.isArray(expected.in)
    ) {
      return expected.in.includes(row[key]);
    }
    if (
      expected !== null &&
      typeof expected === 'object' &&
      'notIn' in expected &&
      Array.isArray(expected.notIn)
    ) {
      return !expected.notIn.includes(row[key]);
    }

    return (row[key] ?? null) === expected;
  });
}

/**
 * The `phone_numbers` table as the service uses it, with the user and
 * department relations it includes, so tests read who holds a number after
 * the fact instead of which calls were made.
 */
function fakePhoneNumbers(initial: Row[]) {
  const rows = initial.map((row) => ({ ...row }));
  const withRelations = (row: Row) => ({
    ...row,
    user: USERS.find((user) => user.id === row.userId) ?? null,
    department:
      DEPARTMENTS.find((dept) => dept.id === row.departmentId) ?? null,
  });
  const find = (where: Record<string, unknown>) =>
    rows.find((row) => matches(row, where)) ?? null;

  return {
    rows,
    table: {
      findUnique: vi.fn(
        async ({ where }: { where: Record<string, unknown> }) => {
          const row = find(where);
          return row ? withRelations(row) : null;
        },
      ),
      findUniqueOrThrow: vi.fn(
        async ({ where }: { where: Record<string, unknown> }) => {
          const row = find(where);
          if (!row) throw new Error('not found');
          return withRelations(row);
        },
      ),
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        rows.filter((row) => matches(row, where)).map(withRelations),
      ),
      count: vi.fn(
        async ({ where }: { where: Record<string, unknown> }) =>
          rows.filter((row) => matches(row, where)).length,
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          const hit = rows.filter((row) => matches(row, where));
          for (const row of hit) {
            Object.assign(row, definedOnly(data));
          }
          return { count: hit.length };
        },
      ),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          const row = find(where);
          if (!row) throw new Error('not found');
          Object.assign(row, definedOnly(data));
          return withRelations(row);
        },
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = phoneRow({ id: `phone-${rows.length + 1}`, ...data });
        rows.push(row);
        return withRelations(row);
      }),
    },
  };
}

/** Prisma leaves a field alone when it is `undefined`. */
function definedOnly(data: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(data).filter(([, value]) => value !== undefined),
  );
}

/** What a number carried before it was pointed here: a demo app's webhook and a TwiML App. */
const ATTACHED_BEFORE = {
  voiceUrl: 'https://demo.example.com/welcome/voice',
  voiceMethod: 'POST',
  voiceFallbackUrl: null,
  voiceFallbackMethod: null,
  statusCallback: null,
  statusCallbackMethod: null,
  smsUrl: 'https://demo.example.com/sms',
  smsMethod: 'POST',
  voiceApplicationSid: 'APaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  smsApplicationSid: null,
  trunkSid: null,
};

/** What a number pointed here carries, as Twilio describes it. */
const POINTED_HERE = {
  voiceUrl: 'https://calls.example.com/api/voice/incoming',
  voiceMethod: 'POST',
  voiceFallbackUrl: 'https://api.example.com/api/voice/fallback',
  voiceFallbackMethod: 'POST',
  statusCallback: 'https://calls.example.com/api/voice/status',
  statusCallbackMethod: 'POST',
  smsUrl: 'https://api.example.com/webhooks/sms',
  smsMethod: 'POST',
  voiceApplicationSid: null,
  smsApplicationSid: null,
  trunkSid: null,
};

/** A number the account holds, as Twilio describes it. */
const HELD_METADATA = {
  phoneNumber: NEW_LINE,
  friendlyName: 'Old front desk',
  type: 'TOLL_FREE' as const,
  providerType: 'toll-free' as const,
  locality: null,
  region: null,
  country: 'US',
  voiceEnabled: true,
  smsEnabled: true,
  mmsEnabled: true,
  faxEnabled: false,
};

const CUSTOMER_CARE = {
  sid: 'MGaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  friendlyName: 'Customer Care',
};
const APPOINTMENTS = {
  sid: 'MGbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  friendlyName: 'Appointments',
};
const APPROVED = {
  status: 'approved' as const,
  twilioStatus: 'VERIFIED',
  useCase: 'CUSTOMER_CARE',
  description: 'Replies to customers who wrote first',
};

/** The account's messaging services as the provider reads them. */
const SERVICES: MessagingServiceOption[] = [
  { ...CUSTOMER_CARE, campaign: APPROVED, keepsIncomingTexts: false },
  { ...APPOINTMENTS, campaign: APPROVED, keepsIncomingTexts: false },
];

function fakeProvider(overrides: Partial<NumberProvider> = {}) {
  return {
    searchAvailableNumbers: vi.fn(async () => ({ numbers: [] })),
    getMonthlyPrice: vi.fn(async () => ({ amount: '1.15', currency: 'USD' })),
    buyNumber: vi.fn(async () => undefined),
    // Hands what the number had to the caller before changing it, as Twilio's does.
    configureNumber: vi.fn(
      async (
        _phoneNumber: string,
        beforeChange?: (previously: typeof ATTACHED_BEFORE) => Promise<void>,
      ) => {
        await beforeChange?.(ATTACHED_BEFORE);
        return ATTACHED_BEFORE;
      },
    ),
    getOwnedNumberMetadata: vi.fn(async () => null),
    cancelNumber: vi.fn(async () => 'released' as const),
    disconnectNumber: vi.fn<NumberProvider['disconnectNumber']>(async () => ({
      state: 'disconnected',
      previously: POINTED_HERE,
    })),
    readNumberForImport: vi.fn(async () => ({
      metadata: HELD_METADATA,
      settings: ATTACHED_BEFORE,
    })),
    listAccountNumbers: vi.fn(async () => ({ numbers: [], truncated: false })),
    checkConnection: vi.fn(async () => ({
      state: 'checked' as const,
      needsReconnect: [],
      texting: null,
      messagingService: null,
    })),
    listMessagingServices: vi.fn<NumberProvider['listMessagingServices']>(
      async () => SERVICES,
    ),
    readMessagingService: vi.fn<NumberProvider['readMessagingService']>(
      async (sid) => SERVICES.find((service) => service.sid === sid) ?? null,
    ),
    addToMessagingService: vi.fn<NumberProvider['addToMessagingService']>(
      async () => ({ state: 'joined' }),
    ),
    currentMessagingService: vi.fn<NumberProvider['currentMessagingService']>(
      async () => null,
    ),
    // Hands the service it leaves to the caller before changing it, as Twilio's does.
    moveToMessagingService: vi.fn<NumberProvider['moveToMessagingService']>(
      async (_phoneNumber, _sid, expected, beforeChange) => {
        const from =
          SERVICES.find((service) => service.sid === expected) ?? null;
        const named = from
          ? { sid: from.sid, friendlyName: from.friendlyName }
          : null;

        await beforeChange?.(named);
        return { from: named, changed: true };
      },
    ),
    ...overrides,
  };
}

function importOf(
  overrides: Partial<ImportPhoneNumber> = {},
): ImportPhoneNumber {
  return { phoneNumber: NEW_LINE, isPrimary: false, ...overrides };
}

/** An account number as the import list describes it. */
function accountNumber(phoneNumber: string) {
  return {
    phoneNumber,
    friendlyName: phoneNumber,
    type: 'LOCAL' as const,
    capabilities: { voice: true, sms: true, mms: false, fax: false },
    attached: {
      voiceUrlHost: 'demo.example.com',
      smsUrlHost: null,
      voiceApplication: null,
      smsApplication: null,
      sipTrunkSid: null,
      messagingService: null,
    },
    texting: null,
  };
}

function buildService(
  phoneNumbers: Row[] = [],
  provider = fakeProvider(),
  defaultMessagingServiceSid: string | null = null,
) {
  const store = fakePhoneNumbers(phoneNumbers);
  const db: Record<string, unknown> = {
    phoneNumber: store.table,
    user: {
      findUnique: vi.fn(
        async ({ where }: { where: { id: string } }) =>
          USERS.find((user) => user.id === where.id) ?? null,
      ),
    },
    department: {
      findUnique: vi.fn(
        async ({ where }: { where: { id: string } }) =>
          DEPARTMENTS.find((dept) => dept.id === where.id) ?? null,
      ),
    },
  };
  db.$transaction = async (run: (tx: unknown) => unknown) => run(db);
  const auditCreate = vi.fn(async () => undefined);
  const routingCache = {
    refreshPhoneNumbers: vi.fn(async () => undefined),
    refreshDepartment: vi.fn(async () => undefined),
  };
  const textingDefaults = {
    readDefaultMessagingService: vi.fn(async () => defaultMessagingServiceSid),
    updateDefaultMessagingService: vi.fn(async () => undefined),
  };
  const service = new PhoneNumberService(
    db as unknown as PrismaClient,
    log,
    { create: auditCreate } as unknown as AuditLogService,
    routingCache as unknown as RoutingCacheService,
    provider as unknown as NumberProvider,
    textingDefaults,
  );

  return {
    service,
    rows: store.rows,
    table: store.table,
    auditCreate,
    routingCache,
    provider,
    textingDefaults,
  };
}

/** When a mock was first called, across every mock; NaN when it never was. */
function firstCall(fake: (...args: never[]) => unknown): number {
  return vi.mocked(fake).mock.invocationCallOrder[0] ?? Number.NaN;
}

/** A fake's own behaviour, for one that changes the world around it to call. */
function implementationOf<T extends (...args: never[]) => unknown>(
  fake: Mock<T>,
) {
  const implementation = fake.getMockImplementation();
  if (!implementation) {
    throw new Error('The fake has no implementation to call');
  }
  return implementation;
}

function purchaseOf(
  overrides: Partial<PurchasePhoneNumber> = {},
): PurchasePhoneNumber {
  return {
    phoneNumber: NEW_LINE,
    country: 'US',
    type: 'LOCAL',
    isPrimary: false,
    ...overrides,
  };
}

describe('PhoneNumberService.purchase', () => {
  test('should record the number before configuring it and make a department first number its primary', async () => {
    const provider = fakeProvider();
    const { service, table, routingCache } = buildService([], provider);

    const result = await service.purchase(
      purchaseOf({ owner: { type: 'department', id: 'dept-sales' } }),
      'admin-1',
    );

    expect(firstCall(provider.buyNumber)).toBeLessThan(firstCall(table.create));
    expect(firstCall(table.create)).toBeLessThan(
      firstCall(provider.configureNumber),
    );
    expect(result).toMatchObject({
      status: 'ACTIVE',
      isPrimary: true,
      assignedTo: { type: 'department', id: 'dept-sales', name: 'Sales' },
    });
    expect(routingCache.refreshPhoneNumbers).toHaveBeenCalledWith([NEW_LINE]);
  });

  test('should keep the details Twilio reports for the number', async () => {
    const { service } = buildService(
      [],
      fakeProvider({
        getOwnedNumberMetadata: vi.fn(async () => ({
          phoneNumber: NEW_LINE,
          friendlyName: '(555) 555-0101',
          type: 'LOCAL' as const,
          providerType: 'local' as const,
          locality: 'Example City',
          region: 'PA',
          country: 'US',
          voiceEnabled: true,
          smsEnabled: true,
          mmsEnabled: true,
          faxEnabled: false,
        })),
      }),
    );

    const result = await service.purchase(purchaseOf(), 'admin-1');

    expect(result).toMatchObject({
      locality: 'Example City',
      mmsEnabled: true,
      status: 'RESERVED',
      assignedTo: null,
    });
  });

  test('should make the bought number primary on request and demote the one before', async () => {
    const { service, rows } = buildService([
      phoneRow({
        id: 'phone-old',
        phoneNumber: OTHER_LINE,
        departmentId: 'dept-sales',
        status: 'ACTIVE',
        isPrimary: true,
      }),
    ]);

    await service.purchase(
      purchaseOf({
        owner: { type: 'department', id: 'dept-sales' },
        isPrimary: true,
      }),
      'admin-1',
    );

    expect(rows.find((row) => row.id === 'phone-old')?.isPrimary).toBe(false);
    expect(rows.find((row) => row.phoneNumber === NEW_LINE)?.isPrimary).toBe(
      true,
    );
  });

  test('should not make a later department number primary unless asked', async () => {
    const { service, rows } = buildService([
      phoneRow({
        id: 'phone-old',
        phoneNumber: OTHER_LINE,
        departmentId: 'dept-sales',
        status: 'ACTIVE',
        isPrimary: true,
      }),
    ]);

    await service.purchase(
      purchaseOf({ owner: { type: 'department', id: 'dept-sales' } }),
      'admin-1',
    );

    expect(rows.find((row) => row.id === 'phone-old')?.isPrimary).toBe(true);
    expect(rows.find((row) => row.phoneNumber === NEW_LINE)?.isPrimary).toBe(
      false,
    );
  });

  test('should reject an unknown owner before buying', async () => {
    const { service, provider } = buildService();

    await expect(
      service.purchase(
        purchaseOf({ owner: { type: 'user', id: 'user-404' } }),
        'admin-1',
      ),
    ).rejects.toEqual(new AdminServiceError('User not found'));
    expect(provider.buyNumber).not.toHaveBeenCalled();
  });

  test('should refuse a number already on the account before paying for it again', async () => {
    const { service, provider } = buildService([
      phoneRow({ userId: 'user-alex', status: 'ACTIVE' }),
    ]);

    await expect(
      service.purchase(purchaseOf(), 'admin-1'),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(provider.buyNumber).not.toHaveBeenCalled();
  });

  test('should send the admin to finish a release before buying the number again', async () => {
    const { service, provider } = buildService([
      phoneRow({ status: 'RELEASED' }),
    ]);

    await expect(
      service.purchase(purchaseOf(), 'admin-1'),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('Finish release'),
    });
    expect(provider.buyNumber).not.toHaveBeenCalled();
  });

  test('should bring back the row of a number released here before instead of failing after the purchase', async () => {
    const { service, rows, table, auditCreate } = buildService([
      phoneRow({
        status: 'RELEASED',
        deletedAt: new Date('2026-06-01T00:00:00.000Z'),
        label: 'Old front desk',
      }),
    ]);

    const result = await service.purchase(
      purchaseOf({ owner: { type: 'user', id: 'user-alex' } }),
      'admin-1',
    );

    expect(table.create).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'phone-1',
      deletedAt: null,
      status: 'ACTIVE',
      userId: 'user-alex',
      label: null,
      createdBy: 'admin-1',
    });
    // Bought back today, so it lists with today's purchases.
    expect(rows[0]?.createdAt).not.toEqual(
      new Date('2026-03-23T00:00:00.000Z'),
    );
    expect(result.assignedTo).toEqual({
      type: 'user',
      id: 'user-alex',
      name: 'Alex Example',
    });
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.purchased',
        changes: expect.objectContaining({ boughtBack: true }),
      }),
      expect.anything(),
    );
  });

  test('should tell a purchase that another one recorded first that the number is on the account', async () => {
    const { service, table, auditCreate } = buildService();
    table.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );

    await expect(
      service.purchase(purchaseOf(), 'admin-1'),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: 'This number is already on your account.',
    });
    expect(auditCreate).not.toHaveBeenCalled();
  });

  test('should bring a number back once when two purchases of it finish together', async () => {
    const { service, rows, table, auditCreate } = buildService([
      phoneRow({
        status: 'RELEASED',
        deletedAt: new Date('2026-06-01T00:00:00.000Z'),
      }),
    ]);
    const read = implementationOf(table.findUnique);
    table.findUnique.mockImplementationOnce(async (args) => {
      const seen = await read(args);
      // The other purchase brings it back between our read and our write.
      Object.assign(rows[0] ?? {}, {
        deletedAt: null,
        status: 'ACTIVE',
        userId: 'user-blair',
      });
      return seen;
    });

    await expect(
      service.purchase(
        purchaseOf({ owner: { type: 'user', id: 'user-alex' } }),
        'admin-1',
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(rows[0]).toMatchObject({ userId: 'user-blair' });
    expect(auditCreate).not.toHaveBeenCalled();
  });

  test('should not create a local record when the provider purchase fails', async () => {
    const { service, rows } = buildService(
      [],
      fakeProvider({
        buyNumber: vi.fn(async () => {
          throw new TwilioProviderError(
            'That number is no longer available.',
            409,
          );
        }),
      }),
    );

    await expect(
      service.purchase(purchaseOf(), 'admin-1'),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(rows).toHaveLength(0);
  });

  test('should write and change nothing for a number the account held before', async () => {
    const { service, rows, auditCreate, routingCache, provider } = buildService(
      [],
      fakeProvider({
        buyNumber: vi.fn(async () => {
          throw new TwilioProviderError(
            'Your Twilio account has had this number since 2025-03-14, so it was not bought again and nothing was changed. To bring it into this list, use Add a number you own, which keeps a record of how it is set up today.',
            409,
          );
        }),
      }),
    );

    await expect(
      service.purchase(purchaseOf(), 'admin-1'),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('Add a number you own'),
    });
    expect(rows).toHaveLength(0);
    expect(auditCreate).not.toHaveBeenCalled();
    expect(provider.configureNumber).not.toHaveBeenCalled();
    expect(routingCache.refreshPhoneNumbers).not.toHaveBeenCalled();
  });

  test('should flag a bought number that could not be recorded', async () => {
    const { service, table, provider } = buildService();
    table.create.mockRejectedValueOnce(new Error('db down'));

    await expect(
      service.purchase(purchaseOf(), 'admin-1'),
    ).rejects.toMatchObject({ statusCode: 500 });
    expect(provider.configureNumber).not.toHaveBeenCalled();
  });

  test('should answer a number whose webhooks cannot be set as bought but not connected', async () => {
    const { service, rows, routingCache } = buildService(
      [],
      fakeProvider({
        configureNumber: vi.fn(async () => {
          throw new TwilioProviderError('Twilio is unreachable');
        }),
      }),
    );

    const result = await service.purchase(
      purchaseOf({ owner: { type: 'user', id: 'user-alex' } }),
      'admin-1',
    );

    expect(result).toMatchObject({
      phoneNumber: NEW_LINE,
      status: 'ACTIVE',
      connected: false,
    });
    expect(rows).toHaveLength(1);
    // Its holder is routed already, so Reconnect is all that is left.
    expect(routingCache.refreshPhoneNumbers).toHaveBeenCalledWith([NEW_LINE]);
  });

  test('should still answer when Twilio cannot describe the number it just sold', async () => {
    const { service } = buildService(
      [],
      fakeProvider({
        getOwnedNumberMetadata: vi.fn(async () => {
          throw new Error('timeout');
        }),
      }),
    );

    await expect(
      service.purchase(purchaseOf(), 'admin-1'),
    ).resolves.toMatchObject({ phoneNumber: NEW_LINE, connected: true });
  });

  test('should answer a recorded purchase as bought when what follows it fails', async () => {
    const { service, rows, table, routingCache } = buildService(
      [],
      fakeProvider({
        getOwnedNumberMetadata: vi.fn(async () => ({
          phoneNumber: NEW_LINE,
          friendlyName: '(555) 555-0101',
          type: 'LOCAL' as const,
          providerType: 'local' as const,
          locality: 'Springfield',
          region: 'IL',
          country: 'US',
          voiceEnabled: true,
          smsEnabled: true,
          mmsEnabled: true,
          faxEnabled: false,
        })),
      }),
    );
    table.update.mockRejectedValueOnce(new Error('database is down'));
    routingCache.refreshPhoneNumbers.mockRejectedValueOnce(
      new Error('redis is down'),
    );

    await expect(
      service.purchase(purchaseOf(), 'admin-1'),
    ).resolves.toMatchObject({ phoneNumber: NEW_LINE, connected: true });
    expect(rows).toHaveLength(1);
  });
});

describe('PhoneNumberService.importOwned', () => {
  test('should record the number as Twilio describes it, audit what it carried, then point it here', async () => {
    const provider = fakeProvider();
    const { service, table, auditCreate, routingCache } = buildService(
      [],
      provider,
    );

    const result = await service.importOwned(
      importOf({
        label: 'Front desk',
        owner: { type: 'department', id: 'dept-sales' },
      }),
      'admin-1',
      '203.0.113.7',
    );

    expect(firstCall(provider.readNumberForImport)).toBeLessThan(
      firstCall(table.create),
    );
    expect(firstCall(auditCreate)).toBeLessThan(
      firstCall(provider.configureNumber),
    );
    expect(result).toMatchObject({
      phoneNumber: NEW_LINE,
      friendlyName: 'Old front desk',
      type: 'TOLL_FREE',
      mmsEnabled: true,
      label: 'Front desk',
      provider: 'TWILIO',
      status: 'ACTIVE',
      // A department's first number is its primary, as with a purchase.
      isPrimary: true,
      assignedTo: { type: 'department', id: 'dept-sales', name: 'Sales' },
      connected: true,
    });
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.imported',
        userId: 'admin-1',
        ipAddress: '203.0.113.7',
        changes: expect.objectContaining({
          phoneNumber: NEW_LINE,
          owner: { type: 'department', id: 'dept-sales' },
          previously: ATTACHED_BEFORE,
        }),
      }),
      expect.anything(),
    );
    expect(provider.configureNumber).toHaveBeenCalledWith(NEW_LINE);
    expect(routingCache.refreshPhoneNumbers).toHaveBeenCalledWith([NEW_LINE]);
  });

  test('should put a number imported for nobody in the reserve', async () => {
    const { service } = buildService();

    await expect(
      service.importOwned(importOf(), 'admin-1'),
    ).resolves.toMatchObject({
      status: 'RESERVED',
      assignedTo: null,
      isPrimary: false,
    });
  });

  test('should refuse a number already in the list before asking Twilio', async () => {
    const provider = fakeProvider();
    const { service, rows } = buildService(
      [phoneRow({ status: 'ACTIVE', userId: 'user-alex' })],
      provider,
    );

    await expect(
      service.importOwned(importOf(), 'admin-1'),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: 'This number is already in the list.',
    });
    expect(provider.readNumberForImport).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ userId: 'user-alex' });
  });

  test('should send the admin to finish a release before adding the number again', async () => {
    const provider = fakeProvider();
    const { service } = buildService(
      [phoneRow({ status: 'RELEASED' })],
      provider,
    );

    await expect(
      service.importOwned(importOf(), 'admin-1'),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('Finish release'),
    });
    expect(provider.readNumberForImport).not.toHaveBeenCalled();
  });

  test('should bring back the row of a number released here before', async () => {
    const { service, rows, table, auditCreate } = buildService([
      phoneRow({
        status: 'RELEASED',
        deletedAt: new Date('2026-06-01T00:00:00.000Z'),
        label: 'Old front desk',
      }),
    ]);

    const result = await service.importOwned(
      importOf({ owner: { type: 'user', id: 'user-alex' } }),
      'admin-1',
    );

    expect(table.create).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'phone-1',
      deletedAt: null,
      status: 'ACTIVE',
      userId: 'user-alex',
      label: null,
      createdBy: 'admin-1',
    });
    expect(result.id).toBe('phone-1');
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.imported',
        changes: expect.objectContaining({ releasedHereBefore: true }),
      }),
      expect.anything(),
    );
  });

  test('should answer a number Twilio would not point here as added but not connected', async () => {
    const { service, rows, routingCache } = buildService(
      [],
      fakeProvider({
        configureNumber: vi.fn(async () => {
          throw new TwilioProviderError('Twilio is unreachable');
        }),
      }),
    );

    await expect(
      service.importOwned(importOf(), 'admin-1'),
    ).resolves.toMatchObject({ phoneNumber: NEW_LINE, connected: false });
    expect(rows).toHaveLength(1);
    expect(routingCache.refreshPhoneNumbers).toHaveBeenCalledWith([NEW_LINE]);
  });

  test('should record nothing when the account does not hold the number', async () => {
    const provider = fakeProvider({
      readNumberForImport: vi.fn(async () => {
        throw new TwilioProviderError(
          'This Twilio account does not have the number, so its calls and texts cannot be pointed here.',
          409,
        );
      }),
    });
    const { service, rows, auditCreate } = buildService([], provider);

    await expect(
      service.importOwned(importOf(), 'admin-1'),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(rows).toHaveLength(0);
    expect(auditCreate).not.toHaveBeenCalled();
    expect(provider.configureNumber).not.toHaveBeenCalled();
  });

  test('should leave Twilio alone when the number cannot be recorded', async () => {
    const provider = fakeProvider();
    const { service, table } = buildService([], provider);
    table.create.mockRejectedValueOnce(new Error('db down'));

    await expect(service.importOwned(importOf(), 'admin-1')).rejects.toThrow(
      'db down',
    );
    expect(provider.configureNumber).not.toHaveBeenCalled();
  });

  test('should tell an import that another one recorded first that the number is in the list', async () => {
    const provider = fakeProvider();
    const { service, table } = buildService([], provider);
    table.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );

    await expect(
      service.importOwned(importOf(), 'admin-1'),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: 'This number is already in the list.',
    });
    expect(provider.configureNumber).not.toHaveBeenCalled();
  });

  test('should refuse a number outside the US and an unknown owner before asking Twilio', async () => {
    const provider = fakeProvider();
    const { service } = buildService([], provider);

    await expect(
      service.importOwned(
        importOf({ phoneNumber: '+445555550101' }),
        'admin-1',
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      service.importOwned(
        importOf({ owner: { type: 'user', id: 'user-nobody' } }),
        'admin-1',
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(provider.readNumberForImport).not.toHaveBeenCalled();
  });
});

describe('PhoneNumberService texting registration on purchase and import', () => {
  const NO_CAMPAIGN = {
    ...APPOINTMENTS,
    campaign: null,
    keepsIncomingTexts: false,
  };
  const LOCAL_HELD = {
    metadata: {
      ...HELD_METADATA,
      type: 'LOCAL' as const,
      providerType: 'local' as const,
    },
    settings: ATTACHED_BEFORE,
  };
  const joinedEntries = (auditCreate: Mock) =>
    auditCreate.mock.calls
      .map(([entry]) => entry as { action: string; changes: unknown })
      .filter(
        (entry) => entry.action === 'phone_number.messaging_service_joined',
      );

  test('should add a bought local number to the default service once it is set up', async () => {
    const provider = fakeProvider();
    const { service, auditCreate } = buildService(
      [],
      provider,
      CUSTOMER_CARE.sid,
    );

    const result = await service.purchase(
      purchaseOf(),
      'admin-1',
      '203.0.113.7',
    );

    expect(provider.addToMessagingService).toHaveBeenCalledWith(
      NEW_LINE,
      CUSTOMER_CARE.sid,
    );
    expect(firstCall(provider.configureNumber)).toBeLessThan(
      firstCall(provider.addToMessagingService),
    );
    expect(result.messagingService).toEqual({
      state: 'joined',
      service: CUSTOMER_CARE,
    });
    expect(joinedEntries(auditCreate)).toEqual([
      expect.objectContaining({
        userId: 'admin-1',
        ipAddress: '203.0.113.7',
        changes: { phoneNumber: NEW_LINE, from: null, to: CUSTOMER_CARE },
      }),
    ]);
  });

  test('should add it to the service the admin named instead of the default', async () => {
    const provider = fakeProvider();
    const { service } = buildService([], provider, CUSTOMER_CARE.sid);

    const result = await service.purchase(
      purchaseOf({ messagingServiceSid: APPOINTMENTS.sid }),
      'admin-1',
    );

    expect(provider.addToMessagingService).toHaveBeenCalledWith(
      NEW_LINE,
      APPOINTMENTS.sid,
    );
    expect(result.messagingService).toEqual({
      state: 'joined',
      service: APPOINTMENTS,
    });
  });

  test('should leave it in no service when the admin chose none', async () => {
    const provider = fakeProvider();
    const { service } = buildService([], provider, CUSTOMER_CARE.sid);

    const result = await service.purchase(
      purchaseOf({ messagingServiceSid: null }),
      'admin-1',
    );

    expect(provider.addToMessagingService).not.toHaveBeenCalled();
    expect(result.messagingService).toEqual({ state: 'none' });
  });

  test('should leave it in no service when there is no default', async () => {
    const provider = fakeProvider();
    const { service } = buildService([], provider);

    const result = await service.purchase(purchaseOf(), 'admin-1');

    expect(provider.addToMessagingService).not.toHaveBeenCalled();
    expect(result.messagingService).toEqual({ state: 'none' });
  });

  test.each([
    ['one with no campaign', NO_CAMPAIGN.sid, 'has no A2P 10DLC campaign'],
    [
      'one the account does not have',
      'MGcccccccccccccccccccccccccccccccc',
      'no messaging service by that id',
    ],
  ])(
    'should buy nothing when the admin named %s',
    async (_what, messagingServiceSid, says) => {
      const provider = fakeProvider({
        readMessagingService: vi.fn(async (sid: string) =>
          sid === NO_CAMPAIGN.sid ? NO_CAMPAIGN : null,
        ),
      });
      const { service, rows } = buildService([], provider);

      await expect(
        service.purchase(purchaseOf({ messagingServiceSid }), 'admin-1'),
      ).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining(says),
      });
      expect(provider.buyNumber).not.toHaveBeenCalled();
      expect(rows).toEqual([]);
    },
  );

  test('should refuse a service for a toll-free number before buying it', async () => {
    const provider = fakeProvider();
    const { service } = buildService([], provider);

    await expect(
      service.purchase(
        purchaseOf({
          type: 'TOLL_FREE',
          messagingServiceSid: CUSTOMER_CARE.sid,
        }),
        'admin-1',
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(provider.buyNumber).not.toHaveBeenCalled();
  });

  test('should not add a toll-free number to the default', async () => {
    const provider = fakeProvider();
    const { service } = buildService([], provider, CUSTOMER_CARE.sid);

    const result = await service.purchase(
      purchaseOf({ type: 'TOLL_FREE' }),
      'admin-1',
    );

    expect(provider.readMessagingService).not.toHaveBeenCalled();
    expect(result.messagingService).toEqual({ state: 'none' });
  });

  test.each([
    [
      'has no campaign',
      fakeProvider({ readMessagingService: vi.fn(async () => NO_CAMPAIGN) }),
      {
        state: 'failed',
        service: APPOINTMENTS,
        message: expect.stringContaining('no A2P 10DLC campaign'),
      },
    ],
    [
      'keeps its incoming texts',
      fakeProvider({
        readMessagingService: vi.fn(async () => ({
          ...CUSTOMER_CARE,
          campaign: APPROVED,
          keepsIncomingTexts: true,
        })),
      }),
      {
        state: 'failed',
        service: CUSTOMER_CARE,
        message: expect.stringContaining('incoming texts'),
      },
    ],
    [
      'is gone from the account',
      fakeProvider({ readMessagingService: vi.fn(async () => null) }),
      {
        state: 'failed',
        service: null,
        message: expect.stringContaining('no longer on your Twilio account'),
      },
    ],
    [
      'cannot be read',
      fakeProvider({
        readMessagingService: vi.fn(async () => {
          throw new TwilioProviderError('Twilio is unreachable');
        }),
      }),
      {
        state: 'failed',
        service: null,
        message: expect.stringContaining('could not be read'),
      },
    ],
  ])(
    'should still buy the number when the default %s, and say it did not join',
    async (_what, provider, outcome) => {
      const { service, rows } = buildService([], provider, CUSTOMER_CARE.sid);

      const result = await service.purchase(purchaseOf(), 'admin-1');

      // A number just sold is in no service, so nothing is asked about it.
      expect(provider.currentMessagingService).not.toHaveBeenCalled();
      expect(provider.buyNumber).toHaveBeenCalled();
      expect(rows).toHaveLength(1);
      expect(provider.addToMessagingService).not.toHaveBeenCalled();
      expect(result.messagingService).toEqual(outcome);
    },
  );

  test('should answer a number Twilio would not add as bought, with the reason', async () => {
    const provider = fakeProvider({
      addToMessagingService: vi.fn(async () => {
        throw new TwilioProviderError(
          'Twilio did not add the number to the messaging service: busy',
        );
      }),
    });
    const { service, auditCreate } = buildService(
      [],
      provider,
      CUSTOMER_CARE.sid,
    );

    const result = await service.purchase(purchaseOf(), 'admin-1');

    expect(result).toMatchObject({ phoneNumber: NEW_LINE, connected: true });
    expect(result.messagingService).toEqual({
      state: 'failed',
      service: CUSTOMER_CARE,
      message: expect.stringContaining('busy'),
    });
    expect(joinedEntries(auditCreate)).toEqual([]);
  });

  test('should still try to register a number whose webhooks could not be set', async () => {
    const provider = fakeProvider({
      configureNumber: vi.fn(async () => {
        throw new TwilioProviderError('Twilio is unreachable');
      }),
    });
    const { service } = buildService([], provider, CUSTOMER_CARE.sid);

    const result = await service.purchase(purchaseOf(), 'admin-1');

    expect(result.connected).toBe(false);
    expect(result.messagingService).toMatchObject({ state: 'joined' });
  });

  test('should add an imported local number in no service to the service named', async () => {
    const provider = fakeProvider({
      readNumberForImport: vi.fn(async () => LOCAL_HELD),
    });
    const { service, auditCreate } = buildService([], provider);

    const result = await service.importOwned(
      importOf({ messagingServiceSid: APPOINTMENTS.sid }),
      'admin-1',
    );

    expect(provider.addToMessagingService).toHaveBeenCalledWith(
      NEW_LINE,
      APPOINTMENTS.sid,
    );
    expect(result.messagingService).toEqual({
      state: 'joined',
      service: APPOINTMENTS,
    });
    expect(joinedEntries(auditCreate)).toHaveLength(1);
  });

  test('should leave an imported number in the service it was in, with no audit entry', async () => {
    const provider = fakeProvider({
      readNumberForImport: vi.fn(async () => LOCAL_HELD),
      addToMessagingService: vi.fn(async () => ({
        state: 'kept' as const,
        service: APPOINTMENTS,
      })),
    });
    const { service, auditCreate } = buildService(
      [],
      provider,
      CUSTOMER_CARE.sid,
    );

    const result = await service.importOwned(importOf(), 'admin-1');

    expect(result.messagingService).toEqual({
      state: 'kept',
      service: APPOINTMENTS,
    });
    expect(joinedEntries(auditCreate)).toEqual([]);
  });

  test('should not call an unusable default a failure for an imported number in a service', async () => {
    const provider = fakeProvider({
      readNumberForImport: vi.fn(async () => LOCAL_HELD),
      readMessagingService: vi.fn(async () => NO_CAMPAIGN),
      currentMessagingService: vi.fn(async () => CUSTOMER_CARE),
    });
    const { service } = buildService([], provider, NO_CAMPAIGN.sid);

    const result = await service.importOwned(importOf(), 'admin-1');

    expect(result.messagingService).toEqual({
      state: 'kept',
      service: CUSTOMER_CARE,
    });
    expect(provider.addToMessagingService).not.toHaveBeenCalled();
  });

  test('should report an unusable default for an imported number in none', async () => {
    const provider = fakeProvider({
      readNumberForImport: vi.fn(async () => LOCAL_HELD),
      readMessagingService: vi.fn(async () => NO_CAMPAIGN),
    });
    const { service } = buildService([], provider, NO_CAMPAIGN.sid);

    const result = await service.importOwned(importOf(), 'admin-1');

    expect(result.messagingService).toMatchObject({ state: 'failed' });
  });

  test('should not read a service for an imported toll-free number', async () => {
    const provider = fakeProvider();
    const { service } = buildService([], provider, CUSTOMER_CARE.sid);

    const result = await service.importOwned(importOf(), 'admin-1');

    expect(provider.readMessagingService).not.toHaveBeenCalled();
    expect(result.messagingService).toEqual({ state: 'none' });
  });
});

describe('PhoneNumberService messaging service default', () => {
  test('should list the services with the default', async () => {
    const { service } = buildService([], fakeProvider(), CUSTOMER_CARE.sid);

    await expect(service.messagingServices()).resolves.toEqual({
      services: SERVICES,
      defaultSid: CUSTOMER_CARE.sid,
    });
  });

  test('should answer null services when Twilio cannot list them', async () => {
    const { service } = buildService(
      [],
      fakeProvider({
        listMessagingServices: vi.fn(async () => 'unknown' as const),
      }),
    );

    await expect(service.messagingServices()).resolves.toEqual({
      services: null,
      defaultSid: null,
    });
  });

  test('should store a service that can be the default', async () => {
    const { service, textingDefaults } = buildService();

    await expect(
      service.setDefaultMessagingService(
        CUSTOMER_CARE.sid,
        'admin-1',
        '203.0.113.7',
      ),
    ).resolves.toEqual({ defaultSid: CUSTOMER_CARE.sid });
    expect(textingDefaults.updateDefaultMessagingService).toHaveBeenCalledWith(
      CUSTOMER_CARE.sid,
      'admin-1',
      '203.0.113.7',
    );
  });

  test('should store none without asking Twilio', async () => {
    const provider = fakeProvider();
    const { service, textingDefaults } = buildService([], provider);

    await service.setDefaultMessagingService(null, 'admin-1');

    expect(provider.readMessagingService).not.toHaveBeenCalled();
    expect(textingDefaults.updateDefaultMessagingService).toHaveBeenCalledWith(
      null,
      'admin-1',
      undefined,
    );
  });

  test.each([
    [
      'has no campaign',
      { campaign: null, keepsIncomingTexts: false },
      'no A2P 10DLC campaign',
    ],
    [
      'has a campaign that was not approved',
      {
        campaign: { ...APPROVED, status: 'not-approved' as const },
        keepsIncomingTexts: false,
      },
      'was not approved',
    ],
    [
      'keeps its incoming texts',
      { campaign: APPROVED, keepsIncomingTexts: true },
      "Defer to sender's webhook",
    ],
  ])('should refuse a default that %s', async (_what, fields, says) => {
    const { service, textingDefaults } = buildService(
      [],
      fakeProvider({
        readMessagingService: vi.fn(async () => ({
          ...CUSTOMER_CARE,
          ...fields,
        })),
      }),
    );

    await expect(
      service.setDefaultMessagingService(CUSTOMER_CARE.sid, 'admin-1'),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining(says),
    });
    expect(
      textingDefaults.updateDefaultMessagingService,
    ).not.toHaveBeenCalled();
  });

  test('should take a campaign still in review as the default', async () => {
    const { service } = buildService(
      [],
      fakeProvider({
        readMessagingService: vi.fn(async () => ({
          ...CUSTOMER_CARE,
          campaign: { ...APPROVED, status: 'in-review' as const },
          keepsIncomingTexts: false,
        })),
      }),
    );

    await expect(
      service.setDefaultMessagingService(CUSTOMER_CARE.sid, 'admin-1'),
    ).resolves.toEqual({ defaultSid: CUSTOMER_CARE.sid });
  });
});

describe('PhoneNumberService.setMessagingService', () => {
  const listed = phoneRow({ status: 'ACTIVE', userId: 'user-1' });

  test('should move the number, writing the audit entry before Twilio is changed', async () => {
    const provider = fakeProvider();
    const { service, auditCreate } = buildService([listed], provider);

    const change = await service.setMessagingService(
      'phone-1',
      {
        messagingServiceSid: APPOINTMENTS.sid,
        expectedMessagingServiceSid: CUSTOMER_CARE.sid,
      },
      'admin-1',
      '203.0.113.7',
    );

    expect(change).toEqual({ from: CUSTOMER_CARE, to: APPOINTMENTS });
    expect(provider.moveToMessagingService).toHaveBeenCalledWith(
      NEW_LINE,
      APPOINTMENTS.sid,
      CUSTOMER_CARE.sid,
      expect.any(Function),
    );
    expect(auditCreate).toHaveBeenCalledWith({
      action: 'phone_number.messaging_service_changed',
      entityType: 'PhoneNumber',
      entityId: 'phone-1',
      userId: 'admin-1',
      changes: { phoneNumber: NEW_LINE, from: CUSTOMER_CARE, to: APPOINTMENTS },
      ipAddress: '203.0.113.7',
    });
  });

  test('should answer null for a number that is not listed', async () => {
    const { service } = buildService([]);

    await expect(
      service.setMessagingService(
        'phone-1',
        {
          messagingServiceSid: APPOINTMENTS.sid,
          expectedMessagingServiceSid: null,
        },
        'admin-1',
      ),
    ).resolves.toBeNull();
  });

  test.each([
    ['being released', { status: 'RELEASED' }, 409],
    ['toll-free', { type: 'TOLL_FREE' }, 400],
    ['unable to text', { smsEnabled: false }, 400],
  ])(
    'should refuse a number that is %s',
    async (_what, overrides, statusCode) => {
      const provider = fakeProvider();
      const { service } = buildService([phoneRow(overrides)], provider);

      await expect(
        service.setMessagingService(
          'phone-1',
          {
            messagingServiceSid: APPOINTMENTS.sid,
            expectedMessagingServiceSid: null,
          },
          'admin-1',
        ),
      ).rejects.toMatchObject({ statusCode });
      expect(provider.moveToMessagingService).not.toHaveBeenCalled();
    },
  );

  test('should refuse a service whose campaign registers nothing, and change nothing', async () => {
    const provider = fakeProvider({
      readMessagingService: vi.fn(async () => ({
        ...APPOINTMENTS,
        campaign: null,
        keepsIncomingTexts: false,
      })),
    });
    const { service, auditCreate } = buildService([listed], provider);

    await expect(
      service.setMessagingService(
        'phone-1',
        {
          messagingServiceSid: APPOINTMENTS.sid,
          expectedMessagingServiceSid: null,
        },
        'admin-1',
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(provider.moveToMessagingService).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  test('should let a single number join a service that keeps its incoming texts', async () => {
    const provider = fakeProvider({
      readMessagingService: vi.fn(async () => ({
        ...APPOINTMENTS,
        campaign: APPROVED,
        keepsIncomingTexts: true,
      })),
    });
    const { service } = buildService([listed], provider);

    await expect(
      service.setMessagingService(
        'phone-1',
        {
          messagingServiceSid: APPOINTMENTS.sid,
          expectedMessagingServiceSid: null,
        },
        'admin-1',
      ),
    ).resolves.toEqual({ from: null, to: APPOINTMENTS });
  });

  test('should pass on Twilio’s refusal of a stale move', async () => {
    const provider = fakeProvider({
      moveToMessagingService: vi.fn(async () => {
        throw new TwilioProviderError('moved since you opened it', 409);
      }),
    });
    const { service } = buildService([listed], provider);

    await expect(
      service.setMessagingService(
        'phone-1',
        {
          messagingServiceSid: APPOINTMENTS.sid,
          expectedMessagingServiceSid: null,
        },
        'admin-1',
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe('PhoneNumberService.listOwned', () => {
  test('should offer the account’s US numbers the list does not hold, saying which were released here', async () => {
    const { service } = buildService(
      [
        phoneRow({ id: 'phone-1', phoneNumber: NEW_LINE, status: 'ACTIVE' }),
        phoneRow({
          id: 'phone-2',
          phoneNumber: OTHER_LINE,
          status: 'RELEASED',
          deletedAt: new Date('2026-06-01T00:00:00.000Z'),
        }),
        // Its release did not finish, so it is still in the list.
        phoneRow({
          id: 'phone-3',
          phoneNumber: '+15555550103',
          status: 'RELEASED',
        }),
      ],
      fakeProvider({
        listAccountNumbers: vi.fn(async () => ({
          numbers: [
            accountNumber(NEW_LINE),
            accountNumber(OTHER_LINE),
            accountNumber('+15555550103'),
            accountNumber('+15555550104'),
            accountNumber('+445555550105'),
          ],
          truncated: true,
        })),
      }),
    );

    const owned = await service.listOwned();

    expect(owned.truncated).toBe(true);
    expect(
      owned.numbers.map(({ phoneNumber, releasedHere }) => ({
        phoneNumber,
        releasedHere,
      })),
    ).toEqual([
      { phoneNumber: OTHER_LINE, releasedHere: true },
      { phoneNumber: '+15555550104', releasedHere: false },
    ]);
  });
});

describe('PhoneNumberService.connection', () => {
  test('should ask Twilio about the listed number as its row describes it', async () => {
    const provider = fakeProvider({
      checkConnection: vi.fn(async () => ({
        state: 'checked' as const,
        needsReconnect: ['voice-application' as const],
        texting: { kind: 'unregistered' as const },
        messagingService: null,
      })),
    });
    const { service } = buildService(
      [phoneRow({ type: 'TOLL_FREE' })],
      provider,
    );

    await expect(service.connection('phone-1')).resolves.toEqual({
      state: 'checked',
      needsReconnect: ['voice-application'],
      texting: { kind: 'unregistered' },
      messagingService: null,
    });
    expect(provider.checkConnection).toHaveBeenCalledWith(
      NEW_LINE,
      'TOLL_FREE',
    );
  });

  test('should answer null for a number that is not listed', async () => {
    const provider = fakeProvider();
    const { service } = buildService([], provider);

    await expect(service.connection('phone-404')).resolves.toBeNull();
    expect(provider.checkConnection).not.toHaveBeenCalled();
  });
});

describe('PhoneNumberService.update', () => {
  test('should move a number from a department to a user and refresh its routing', async () => {
    const { service, rows, routingCache, auditCreate } = buildService([
      phoneRow({
        departmentId: 'dept-sales',
        status: 'ACTIVE',
        isPrimary: true,
      }),
    ]);

    const result = await service.update(
      'phone-1',
      { owner: { type: 'user', id: 'user-alex' } },
      'admin-1',
    );

    expect(rows[0]).toMatchObject({
      userId: 'user-alex',
      departmentId: null,
      isPrimary: false,
      status: 'ACTIVE',
    });
    expect(result?.assignedTo).toMatchObject({ type: 'user', id: 'user-alex' });
    expect(routingCache.refreshPhoneNumbers).toHaveBeenCalledWith([NEW_LINE]);
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.assigned',
        changes: expect.objectContaining({
          owner: {
            from: { type: 'department', id: 'dept-sales' },
            to: { type: 'user', id: 'user-alex' },
          },
        }),
      }),
      expect.anything(),
    );
  });

  test('should put a number in the reserve', async () => {
    const { service, rows, auditCreate } = buildService([
      phoneRow({ userId: 'user-alex', status: 'ACTIVE' }),
    ]);

    await service.update('phone-1', { owner: null }, 'admin-1');

    expect(rows[0]).toMatchObject({
      userId: null,
      departmentId: null,
      status: 'RESERVED',
    });
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'phone_number.unassigned' }),
      expect.anything(),
    );
  });

  test('should answer a committed move as done when the routing cache cannot be refreshed', async () => {
    const { service, rows, routingCache } = buildService([
      phoneRow({ userId: 'user-alex', status: 'ACTIVE' }),
    ]);
    routingCache.refreshPhoneNumbers.mockRejectedValueOnce(
      new Error('redis is down'),
    );

    await expect(
      service.update('phone-1', { owner: null }, 'admin-1'),
    ).resolves.toMatchObject({ assignedTo: null });
    expect(rows[0]).toMatchObject({ userId: null, status: 'RESERVED' });
  });

  test('should refuse the move when the number changed hands after it was read', async () => {
    const { service, rows, table, routingCache } = buildService([phoneRow()]);
    const read = implementationOf(table.findUnique);
    table.findUnique.mockImplementationOnce(async (args) => {
      const seen = await read(args);
      // Another admin gives the number to Blair between our read and write.
      Object.assign(rows[0] ?? {}, { userId: 'user-blair', status: 'ACTIVE' });
      return seen;
    });

    await expect(
      service.update(
        'phone-1',
        { owner: { type: 'department', id: 'dept-sales' } },
        'admin-1',
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(rows[0]).toMatchObject({ userId: 'user-blair', departmentId: null });
    expect(routingCache.refreshPhoneNumbers).not.toHaveBeenCalled();
  });

  test('should refuse a move decided on a holder the number no longer has', async () => {
    const { service, rows, table } = buildService([
      phoneRow({ departmentId: 'dept-sales', status: 'ACTIVE' }),
    ]);

    await expect(
      service.update(
        'phone-1',
        {
          owner: { type: 'user', id: 'user-blair' },
          // The admin's screen still showed Alex holding it.
          expectedOwner: { type: 'user', id: 'user-alex' },
        },
        'admin-1',
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(table.updateMany).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ departmentId: 'dept-sales', userId: null });
  });

  test('should apply a move decided on the holder the number still has', async () => {
    const { service, rows } = buildService([phoneRow()]);

    await service.update(
      'phone-1',
      {
        owner: { type: 'department', id: 'dept-support' },
        expectedOwner: null,
      },
      'admin-1',
    );

    expect(rows[0]).toMatchObject({
      departmentId: 'dept-support',
      status: 'ACTIVE',
    });
  });

  test('should not carry a primary into a department that already has one', async () => {
    const { service, rows } = buildService([
      phoneRow({
        departmentId: 'dept-sales',
        status: 'ACTIVE',
        isPrimary: true,
      }),
      phoneRow({
        id: 'phone-support',
        phoneNumber: OTHER_LINE,
        departmentId: 'dept-support',
        status: 'ACTIVE',
        isPrimary: true,
      }),
    ]);

    await service.update(
      'phone-1',
      { owner: { type: 'department', id: 'dept-support' } },
      'admin-1',
    );

    expect(
      rows.filter(
        (row) => row.departmentId === 'dept-support' && row.isPrimary,
      ),
    ).toHaveLength(1);
    expect(rows[0]?.isPrimary).toBe(false);
  });

  test('should make a number primary when it joins a department that has none', async () => {
    const { service, rows } = buildService([phoneRow()]);

    await service.update(
      'phone-1',
      { owner: { type: 'department', id: 'dept-support' } },
      'admin-1',
    );

    expect(rows[0]).toMatchObject({
      departmentId: 'dept-support',
      isPrimary: true,
    });
  });

  test('should demote the other primary when promoting a number in the same department', async () => {
    const { service, rows, routingCache } = buildService([
      phoneRow({ departmentId: 'dept-sales', status: 'ACTIVE' }),
      phoneRow({
        id: 'phone-2',
        phoneNumber: OTHER_LINE,
        departmentId: 'dept-sales',
        status: 'ACTIVE',
        isPrimary: true,
      }),
    ]);

    const result = await service.update(
      'phone-1',
      { isPrimary: true },
      'admin-1',
    );

    expect(result?.isPrimary).toBe(true);
    expect(rows[1]?.isPrimary).toBe(false);
    expect(routingCache.refreshPhoneNumbers).not.toHaveBeenCalled();
  });

  test('should save a label even when somebody moved the number meanwhile', async () => {
    const { service, rows, table } = buildService([phoneRow()]);
    const read = implementationOf(table.findUnique);
    table.findUnique.mockImplementationOnce(async (args) => {
      const seen = await read(args);
      // Another admin gives the number to Blair between our read and write.
      Object.assign(rows[0] ?? {}, { userId: 'user-blair', status: 'ACTIVE' });
      return seen;
    });

    await service.update('phone-1', { label: 'Front desk' }, 'admin-1');

    expect(rows[0]).toMatchObject({
      label: 'Front desk',
      userId: 'user-blair',
      status: 'ACTIVE',
    });
  });

  test('should refuse to make a number primary when no department will hold it', async () => {
    const { service, rows, auditCreate } = buildService([
      phoneRow({ userId: 'user-alex', status: 'ACTIVE' }),
    ]);

    await expect(
      service.update(
        'phone-1',
        { isPrimary: true, expectedOwner: { type: 'user', id: 'user-alex' } },
        'admin-1',
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(rows[0]).toMatchObject({ userId: 'user-alex', isPrimary: false });
    expect(auditCreate).not.toHaveBeenCalled();
  });

  test('should refuse a primary switch once somebody moved the number', async () => {
    const { service, rows, table } = buildService([
      phoneRow({ departmentId: 'dept-sales', status: 'ACTIVE' }),
    ]);
    const read = implementationOf(table.findUnique);
    table.findUnique.mockImplementationOnce(async (args) => {
      const seen = await read(args);
      Object.assign(rows[0] ?? {}, {
        departmentId: 'dept-support',
        isPrimary: false,
      });
      return seen;
    });

    await expect(
      service.update('phone-1', { isPrimary: true }, 'admin-1'),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(rows[0]).toMatchObject({
      departmentId: 'dept-support',
      isPrimary: false,
    });
  });

  test('should change only the label when that is all that was asked', async () => {
    const { service, rows, auditCreate } = buildService([
      phoneRow({ userId: 'user-alex', status: 'ACTIVE' }),
    ]);

    await service.update('phone-1', { label: 'Front desk' }, 'admin-1');

    expect(rows[0]).toMatchObject({ label: 'Front desk', userId: 'user-alex' });
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.updated',
        changes: { label: { from: null, to: 'Front desk' } },
      }),
      expect.anything(),
    );
  });

  test('should write nothing when nothing changes', async () => {
    const { service, table, auditCreate } = buildService([
      phoneRow({ userId: 'user-alex', status: 'ACTIVE' }),
    ]);

    await service.update(
      'phone-1',
      { owner: { type: 'user', id: 'user-alex' } },
      'admin-1',
    );

    expect(table.updateMany).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  test('should reject a move to a department that does not exist', async () => {
    const { service, rows } = buildService([phoneRow()]);

    await expect(
      service.update(
        'phone-1',
        { owner: { type: 'department', id: 'dept-404' } },
        'admin-1',
      ),
    ).rejects.toEqual(new AdminServiceError('Department not found'));
    expect(rows[0]?.departmentId).toBeNull();
  });

  test('should answer null for a released number', async () => {
    const { service } = buildService([
      phoneRow({ deletedAt: new Date(), status: 'RELEASED' }),
    ]);

    expect(await service.update('phone-1', { owner: null }, 'admin-1')).toBe(
      null,
    );
  });
});

describe('PhoneNumberService.reconnect', () => {
  test('should point the webhooks here again and record who did it', async () => {
    const { service, provider, auditCreate, routingCache } = buildService([
      phoneRow({ userId: 'user-alex', status: 'ACTIVE' }),
    ]);

    const result = await service.reconnect('phone-1', 'admin-1');

    expect(result?.id).toBe('phone-1');
    expect(provider.configureNumber).toHaveBeenCalledWith(
      NEW_LINE,
      expect.any(Function),
    );
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.reconnected',
        // What it detached or replaced, so it can be put back by hand.
        changes: { phoneNumber: NEW_LINE, previously: ATTACHED_BEFORE },
      }),
    );
    expect(routingCache.refreshPhoneNumbers).toHaveBeenCalledWith([NEW_LINE]);
  });

  test('should record nothing when the number cannot be read from Twilio', async () => {
    const { service, auditCreate } = buildService(
      [phoneRow({ userId: 'user-alex', status: 'ACTIVE' })],
      fakeProvider({
        configureNumber: vi.fn(async () => {
          throw new TwilioProviderError(
            'This Twilio account does not have the number, so its calls and texts cannot be pointed here.',
            409,
          );
        }),
      }),
    );

    await expect(service.reconnect('phone-1', 'admin-1')).rejects.toMatchObject(
      { statusCode: 409 },
    );
    expect(auditCreate).not.toHaveBeenCalled();
  });

  test('should keep what the number had when the change fails after Twilio was asked', async () => {
    const { service, auditCreate, routingCache } = buildService(
      [phoneRow({ userId: 'user-alex', status: 'ACTIVE' })],
      fakeProvider({
        configureNumber: vi.fn(
          async (
            _phoneNumber: string,
            beforeChange?: (
              previously: typeof ATTACHED_BEFORE,
            ) => Promise<void>,
          ) => {
            await beforeChange?.(ATTACHED_BEFORE);
            throw new TwilioProviderError(
              'Twilio took the change, but a TwiML App takes its calls.',
            );
          },
        ),
      }),
    );

    await expect(service.reconnect('phone-1', 'admin-1')).rejects.toMatchObject(
      { statusCode: 502 },
    );
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.reconnected',
        changes: { phoneNumber: NEW_LINE, previously: ATTACHED_BEFORE },
      }),
    );
    expect(routingCache.refreshPhoneNumbers).not.toHaveBeenCalled();
  });

  test('should answer null for a number that is not listed', async () => {
    const { service, provider } = buildService();

    expect(await service.reconnect('phone-404', 'admin-1')).toBe(null);
    expect(provider.configureNumber).not.toHaveBeenCalled();
  });
});

describe('PhoneNumberService.release', () => {
  test('should keep the number listed as being released while Twilio cancels it, then take it off the list and drop the routing entry', async () => {
    let duringCancel: Row | undefined;
    const provider = fakeProvider({
      cancelNumber: vi.fn(async () => {
        duringCancel = { ...(built.rows[0] ?? { id: 'missing' }) };
        return 'released' as const;
      }),
    });
    const built = buildService([phoneRow({ country: null })], provider);

    expect(await built.service.release('phone-1', 'admin-1')).toEqual({
      cancelledAtTwilio: true,
    });
    expect(duringCancel).toMatchObject({ status: 'RELEASED', deletedAt: null });
    expect(provider.cancelNumber).toHaveBeenCalledWith(NEW_LINE);
    expect(built.rows[0]).toMatchObject({ status: 'RELEASED' });
    expect(built.rows[0]?.deletedAt).toBeInstanceOf(Date);
    expect(built.auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.released',
        changes: { phoneNumber: NEW_LINE },
      }),
      expect.anything(),
    );
    expect(built.routingCache.refreshPhoneNumbers).toHaveBeenCalledWith([
      NEW_LINE,
    ]);
  });

  test('should refuse to release a number somebody holds, before asking Twilio', async () => {
    const provider = fakeProvider();
    const { service, rows } = buildService(
      [
        phoneRow({ userId: 'user-alex', status: 'ACTIVE' }),
        phoneRow({
          id: 'phone-2',
          phoneNumber: OTHER_LINE,
          departmentId: 'dept-sales',
          status: 'ACTIVE',
        }),
      ],
      provider,
    );

    for (const id of ['phone-1', 'phone-2']) {
      await expect(service.release(id, 'admin-1')).rejects.toMatchObject({
        statusCode: 409,
      });
    }
    expect(provider.cancelNumber).not.toHaveBeenCalled();
    expect(rows.every((row) => row.deletedAt === null)).toBe(true);
  });

  test('should release a number Twilio no longer has, and say so in the audit log', async () => {
    const { service, rows, auditCreate } = buildService(
      [phoneRow({ provider: 'VONAGE' })],
      fakeProvider({
        cancelNumber: vi.fn(async () => 'not-in-account' as const),
      }),
    );

    expect(await service.release('phone-1', 'admin-1')).toEqual({
      cancelledAtTwilio: false,
    });
    expect(rows[0]).toMatchObject({ status: 'RELEASED' });
    expect(rows[0]?.deletedAt).toBeInstanceOf(Date);
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.released',
        changes: { phoneNumber: NEW_LINE, alreadyGoneFromTwilio: true },
      }),
      expect.anything(),
    );
  });

  test('should keep the number listed when Twilio refuses the release, and record the refusal', async () => {
    const { service, rows, auditCreate } = buildService(
      [phoneRow()],
      fakeProvider({
        cancelNumber: vi.fn(async () => {
          throw new TwilioProviderError('Twilio is unreachable');
        }),
      }),
    );

    await expect(service.release('phone-1', 'admin-1')).rejects.toMatchObject({
      statusCode: 502,
    });
    expect(rows[0]).toMatchObject({ status: 'RESERVED', deletedAt: null });
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.release_failed',
        userId: 'admin-1',
        changes: {
          phoneNumber: NEW_LINE,
          reason: 'Twilio is unreachable',
          returnedToReserve: true,
        },
      }),
    );
  });

  test('should keep the number marked when Twilio does not confirm the release', async () => {
    const { service, rows, auditCreate } = buildService(
      [phoneRow()],
      fakeProvider({
        cancelNumber: vi.fn(async () => 'unconfirmed' as const),
      }),
    );

    await expect(service.release('phone-1', 'admin-1')).rejects.toMatchObject({
      statusCode: 504,
      message: expect.stringContaining('Finish release'),
    });
    expect(rows[0]).toMatchObject({ status: 'RELEASED', deletedAt: null });
    expect(auditCreate).toHaveBeenCalledTimes(1);
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.release_failed',
        changes: expect.objectContaining({ returnedToReserve: false }),
      }),
    );
  });

  test('should tell a second release of the same number that one is under way', async () => {
    const provider = fakeProvider();
    const { service, rows, table } = buildService([phoneRow()], provider);
    const read = implementationOf(table.findUnique);
    table.findUnique.mockImplementationOnce(async (args) => {
      const seen = await read(args);
      // Another admin's release marks it between our read and our mark.
      Object.assign(rows[0] ?? {}, { status: 'RELEASED' });
      return seen;
    });

    await expect(service.release('phone-1', 'admin-1')).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('releasing this number already'),
    });
    expect(provider.cancelNumber).not.toHaveBeenCalled();
  });

  test('should answer a finished release as finished when the routing cache cannot be refreshed', async () => {
    const { service, rows, routingCache } = buildService([phoneRow()]);
    routingCache.refreshPhoneNumbers.mockRejectedValueOnce(
      new Error('redis is down'),
    );

    expect(await service.release('phone-1', 'admin-1')).toEqual({
      cancelledAtTwilio: true,
    });
    expect(rows[0]?.deletedAt).toBeInstanceOf(Date);
  });

  test('should not release a number somebody was given while the release began', async () => {
    const provider = fakeProvider();
    const { service, rows, table } = buildService([phoneRow()], provider);
    const read = implementationOf(table.findUnique);
    table.findUnique.mockImplementationOnce(async (args) => {
      const seen = await read(args);
      // Another admin gives the number to Sales between our read and claim.
      Object.assign(rows[0] ?? {}, {
        departmentId: 'dept-sales',
        status: 'ACTIVE',
      });
      return seen;
    });

    await expect(service.release('phone-1', 'admin-1')).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(provider.cancelNumber).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({
      departmentId: 'dept-sales',
      deletedAt: null,
    });
  });

  test('should keep the number out of reach of other changes while Twilio cancels it', async () => {
    const refusals: unknown[] = [];
    const provider = fakeProvider({
      cancelNumber: vi.fn(async () => {
        // Other admins try to give the number away, reconnect it or buy it
        // back while Twilio works.
        for (const attempt of [
          built.service.update(
            'phone-1',
            { owner: { type: 'user', id: 'user-alex' } },
            'admin-2',
          ),
          built.service.reconnect('phone-1', 'admin-2'),
          built.service.purchase(purchaseOf(), 'admin-2'),
        ]) {
          refusals.push(await attempt.catch((error: unknown) => error));
        }
        return 'released' as const;
      }),
    });
    const built = buildService([phoneRow()], provider);

    await built.service.release('phone-1', 'admin-1');

    expect(refusals).toEqual([
      expect.objectContaining({ statusCode: 409 }),
      expect.objectContaining({ statusCode: 409 }),
      expect.objectContaining({ statusCode: 409 }),
    ]);
    expect(provider.configureNumber).not.toHaveBeenCalled();
    expect(provider.buyNumber).not.toHaveBeenCalled();
    expect(built.rows[0]).toMatchObject({ status: 'RELEASED', userId: null });
  });

  test('should not give away a number a release took between the read and the write', async () => {
    const { service, rows, table } = buildService([phoneRow()]);
    const read = implementationOf(table.findUnique);
    table.findUnique.mockImplementationOnce(async (args) => {
      const seen = await read(args);
      // Another admin starts releasing it between our read and our write.
      Object.assign(rows[0] ?? {}, { status: 'RELEASED' });
      return seen;
    });

    await expect(
      service.update(
        'phone-1',
        { owner: { type: 'user', id: 'user-alex' } },
        'admin-1',
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('being released'),
    });
    expect(rows[0]).toMatchObject({ status: 'RELEASED', userId: null });
  });

  test('should tell a label saved while a release began that the number is being released', async () => {
    const { service, rows, table } = buildService([phoneRow()]);
    const read = implementationOf(table.findUnique);
    table.findUnique.mockImplementationOnce(async (args) => {
      const seen = await read(args);
      Object.assign(rows[0] ?? {}, { status: 'RELEASED' });
      return seen;
    });

    await expect(
      service.update('phone-1', { label: 'Front desk' }, 'admin-1'),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('being released'),
    });
    expect(rows[0]?.label).toBeNull();
  });

  test('should finish a release that stopped after Twilio let go of the number', async () => {
    const { service, rows, auditCreate } = buildService(
      [phoneRow({ status: 'RELEASED' })],
      fakeProvider({
        cancelNumber: vi.fn(async () => 'not-in-account' as const),
      }),
    );

    // Most likely its first try took it: no advice to look elsewhere.
    expect(await service.release('phone-1', 'admin-1')).toEqual({
      cancelledAtTwilio: true,
    });
    expect(rows[0]?.deletedAt).toBeInstanceOf(Date);
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.released',
        changes: {
          phoneNumber: NEW_LINE,
          alreadyGoneFromTwilio: true,
          finishedEarlierRelease: true,
        },
      }),
      expect.anything(),
    );
  });

  test('should send the admin to the previous provider when the release of an imported number finishes with nothing at Twilio', async () => {
    const { service } = buildService(
      [phoneRow({ status: 'RELEASED', provider: 'VONAGE' })],
      fakeProvider({
        cancelNumber: vi.fn(async () => 'not-in-account' as const),
      }),
    );

    // It was most likely never on Twilio, so it may still be billed there.
    expect(await service.release('phone-1', 'admin-1')).toEqual({
      cancelledAtTwilio: false,
    });
  });

  test('should answer once when another request finished the same release first', async () => {
    const provider = fakeProvider({
      cancelNumber: vi.fn(async () => {
        Object.assign(built.rows[0] ?? {}, { deletedAt: new Date() });
        return 'released' as const;
      }),
    });
    const built = buildService([phoneRow()], provider);

    expect(await built.service.release('phone-1', 'admin-1')).toEqual({
      cancelledAtTwilio: true,
    });
    expect(built.auditCreate).not.toHaveBeenCalled();
  });

  test('should tell the admin when the number was changed here while Twilio let go of it', async () => {
    const provider = fakeProvider({
      cancelNumber: vi.fn(async () => {
        // Another request put it back in the reserve meanwhile.
        Object.assign(built.rows[0] ?? {}, { status: 'RESERVED' });
        return 'released' as const;
      }),
    });
    const built = buildService([phoneRow()], provider);

    await expect(
      built.service.release('phone-1', 'admin-1'),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('Twilio no longer has this number'),
    });
    expect(built.rows[0]).toMatchObject({ deletedAt: null });
    expect(built.auditCreate).not.toHaveBeenCalled();
  });

  test('should put an unfinished release back in the reserve when Twilio refuses it while it has the number', async () => {
    const { service, rows, auditCreate } = buildService(
      [phoneRow({ status: 'RELEASED' })],
      fakeProvider({
        cancelNumber: vi.fn(async () => {
          throw new ReleaseRefusedError(
            'Number is in use by a regulatory bundle',
          );
        }),
      }),
    );

    await expect(service.release('phone-1', 'admin-1')).rejects.toMatchObject({
      statusCode: 502,
    });
    expect(rows[0]).toMatchObject({ status: 'RESERVED', deletedAt: null });
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.release_failed',
        changes: expect.objectContaining({ returnedToReserve: true }),
      }),
    );
  });

  test('should leave an unfinished release marked when Twilio cannot be asked again', async () => {
    const { service, rows, auditCreate } = buildService(
      [phoneRow({ status: 'RELEASED' })],
      fakeProvider({
        cancelNumber: vi.fn(async () => {
          throw new TwilioProviderError('Twilio is unreachable');
        }),
      }),
    );

    await expect(service.release('phone-1', 'admin-1')).rejects.toMatchObject({
      statusCode: 502,
    });
    expect(rows[0]).toMatchObject({ status: 'RELEASED', deletedAt: null });
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.release_failed',
        changes: expect.objectContaining({ returnedToReserve: false }),
      }),
    );
  });

  test('should answer with the Twilio refusal even when the number cannot be put back', async () => {
    const { service, table } = buildService(
      [phoneRow()],
      fakeProvider({
        cancelNumber: vi.fn(async () => {
          throw new TwilioProviderError('Twilio is unreachable');
        }),
      }),
    );
    const write = implementationOf(table.updateMany);
    table.updateMany
      .mockImplementationOnce(async (args) => write(args))
      .mockRejectedValueOnce(new Error('database is down'));

    await expect(service.release('phone-1', 'admin-1')).rejects.toMatchObject({
      statusCode: 502,
      message: 'Twilio is unreachable',
    });
  });

  test('should tell the admin to release again when Twilio let go but the list could not be updated', async () => {
    const { service, auditCreate } = buildService([phoneRow()]);
    auditCreate.mockRejectedValueOnce(new Error('database is down'));

    await expect(service.release('phone-1', 'admin-1')).rejects.toMatchObject({
      statusCode: 500,
      message: expect.stringContaining('Release it again to finish'),
    });
  });

  test('should answer null for a number that is not listed', async () => {
    const { service } = buildService([phoneRow({ deletedAt: new Date() })]);

    expect(await service.release('phone-1', 'admin-1')).toBeNull();
  });
});

describe('PhoneNumberService.remove', () => {
  test('should clear the number’s webhooks without giving it back to Twilio, then take it off the list and refresh its routing', async () => {
    let duringDisconnect: Row | undefined;
    const provider = fakeProvider({
      disconnectNumber: vi.fn<NumberProvider['disconnectNumber']>(async () => {
        duringDisconnect = { ...(built.rows[0] ?? { id: 'missing' }) };
        return { state: 'disconnected', previously: POINTED_HERE };
      }),
    });
    const built = buildService([phoneRow()], provider);

    expect(
      await built.service.remove('phone-1', 'admin-1', '192.0.2.10'),
    ).toEqual({
      clearedAtTwilio: true,
    });
    expect(duringDisconnect).toMatchObject({
      status: 'REMOVED',
      deletedAt: null,
    });
    expect(provider.disconnectNumber).toHaveBeenCalledWith(NEW_LINE);
    expect(provider.cancelNumber).not.toHaveBeenCalled();
    expect(built.rows[0]).toMatchObject({ status: 'REMOVED' });
    expect(built.rows[0]?.deletedAt).toBeInstanceOf(Date);
    expect(built.auditCreate).toHaveBeenCalledTimes(1);
    expect(built.auditCreate).toHaveBeenCalledWith(
      {
        action: 'phone_number.removed',
        entityType: 'PhoneNumber',
        entityId: 'phone-1',
        userId: 'admin-1',
        changes: { phoneNumber: NEW_LINE, previously: POINTED_HERE },
        ipAddress: '192.0.2.10',
      },
      expect.anything(),
    );
    expect(built.routingCache.refreshPhoneNumbers).toHaveBeenCalledWith([
      NEW_LINE,
    ]);
  });

  test('should refuse to remove a number somebody holds, before asking Twilio', async () => {
    const provider = fakeProvider();
    const { service, rows } = buildService(
      [
        phoneRow({ userId: 'user-alex', status: 'ACTIVE' }),
        phoneRow({
          id: 'phone-2',
          phoneNumber: OTHER_LINE,
          departmentId: 'dept-sales',
          status: 'ACTIVE',
        }),
      ],
      provider,
    );

    for (const id of ['phone-1', 'phone-2']) {
      await expect(service.remove(id, 'admin-1')).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining('Move this number to the reserve'),
      });
    }
    expect(provider.disconnectNumber).not.toHaveBeenCalled();
    expect(rows.every((row) => row.status === 'ACTIVE')).toBe(true);
  });

  test('should not remove a number being released, nor release one being removed', async () => {
    const provider = fakeProvider();
    const { service, rows, auditCreate } = buildService(
      [
        phoneRow({ status: 'RELEASED' }),
        phoneRow({ id: 'phone-2', phoneNumber: OTHER_LINE, status: 'REMOVED' }),
      ],
      provider,
    );

    await expect(service.remove('phone-1', 'admin-1')).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('being released'),
    });
    await expect(service.release('phone-2', 'admin-1')).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('being removed'),
    });
    expect(provider.disconnectNumber).not.toHaveBeenCalled();
    expect(provider.cancelNumber).not.toHaveBeenCalled();
    expect(rows.map((row) => row.status)).toEqual(['RELEASED', 'REMOVED']);
    expect(auditCreate).not.toHaveBeenCalled();
  });

  test('should put the number back in the reserve when Twilio refuses, and record the refusal', async () => {
    const { service, rows, auditCreate } = buildService(
      [phoneRow()],
      fakeProvider({
        disconnectNumber: vi.fn(async () => {
          throw new TwilioProviderError('Account suspended');
        }),
      }),
    );

    await expect(service.remove('phone-1', 'admin-1')).rejects.toMatchObject({
      statusCode: 502,
      message: 'Account suspended',
    });
    expect(rows[0]).toMatchObject({ status: 'RESERVED', deletedAt: null });
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.removal_failed',
        userId: 'admin-1',
        changes: {
          phoneNumber: NEW_LINE,
          reason: 'Account suspended',
          returnedToReserve: true,
        },
      }),
    );
  });

  test('should finish a removal that stopped after its mark', async () => {
    const { service, rows, auditCreate, provider } = buildService([
      phoneRow({ status: 'REMOVED' }),
    ]);

    expect(await service.remove('phone-1', 'admin-1')).toEqual({
      clearedAtTwilio: true,
    });
    expect(provider.disconnectNumber).toHaveBeenCalledWith(NEW_LINE);
    expect(rows[0]).toMatchObject({ status: 'REMOVED' });
    expect(rows[0]?.deletedAt).toBeInstanceOf(Date);
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.removed',
        changes: {
          phoneNumber: NEW_LINE,
          previously: POINTED_HERE,
          finishedEarlierRemoval: true,
        },
      }),
      expect.anything(),
    );
  });

  test('should leave an unfinished removal marked when Twilio cannot be asked again', async () => {
    const { service, rows, auditCreate } = buildService(
      [phoneRow({ status: 'REMOVED' })],
      fakeProvider({
        disconnectNumber: vi.fn(async () => {
          throw new TwilioProviderError('Twilio is unreachable');
        }),
      }),
    );

    await expect(service.remove('phone-1', 'admin-1')).rejects.toMatchObject({
      statusCode: 502,
    });
    expect(rows[0]).toMatchObject({ status: 'REMOVED', deletedAt: null });
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.removal_failed',
        changes: expect.objectContaining({ returnedToReserve: false }),
      }),
    );
  });

  test('should remove a number Twilio’s account no longer has, and say so', async () => {
    const { service, rows, auditCreate } = buildService(
      [phoneRow()],
      fakeProvider({
        disconnectNumber: vi.fn<NumberProvider['disconnectNumber']>(
          async () => ({ state: 'not-in-account' }),
        ),
      }),
    );

    expect(await service.remove('phone-1', 'admin-1')).toEqual({
      clearedAtTwilio: false,
    });
    expect(rows[0]).toMatchObject({ status: 'REMOVED' });
    expect(rows[0]?.deletedAt).toBeInstanceOf(Date);
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'phone_number.removed',
        changes: { phoneNumber: NEW_LINE, alreadyGoneFromTwilio: true },
      }),
      expect.anything(),
    );
  });

  test('should keep a number being removed out of reach of other changes', async () => {
    const { service, rows, provider } = buildService([
      phoneRow({ status: 'REMOVED', smsEnabled: true }),
    ]);

    const attempts = [
      service.update(
        'phone-1',
        { owner: { type: 'user', id: 'user-alex' } },
        'admin-2',
      ),
      service.update('phone-1', { label: 'Front desk' }, 'admin-2'),
      service.reconnect('phone-1', 'admin-2'),
      service.setMessagingService(
        'phone-1',
        {
          messagingServiceSid: CUSTOMER_CARE.sid,
          expectedMessagingServiceSid: null,
        },
        'admin-2',
      ),
      service.importOwned(importOf(), 'admin-2'),
      service.purchase(purchaseOf(), 'admin-2'),
    ];

    for (const attempt of attempts) {
      await expect(attempt).rejects.toMatchObject({ statusCode: 409 });
    }
    await expect(
      service.update('phone-1', { label: 'Front desk' }, 'admin-2'),
    ).rejects.toMatchObject({
      message: expect.stringContaining('being removed'),
    });
    await expect(
      service.importOwned(importOf(), 'admin-2'),
    ).rejects.toMatchObject({
      message: expect.stringContaining('Finish removal'),
    });
    expect(provider.configureNumber).not.toHaveBeenCalled();
    expect(provider.moveToMessagingService).not.toHaveBeenCalled();
    expect(provider.buyNumber).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({
      status: 'REMOVED',
      userId: null,
      label: null,
    });
    expect(
      (await service.list({ page: 1, limit: 20, assignedTo: 'nobody' })).total,
    ).toBe(0);
  });

  test('should tell a second removal of the same number that one is under way', async () => {
    const provider = fakeProvider();
    const { service, rows, table } = buildService([phoneRow()], provider);
    const read = implementationOf(table.findUnique);
    table.findUnique.mockImplementationOnce(async (args) => {
      const seen = await read(args);
      // Another admin's removal marks it between our read and our mark.
      Object.assign(rows[0] ?? {}, { status: 'REMOVED' });
      return seen;
    });

    await expect(service.remove('phone-1', 'admin-1')).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('removing this number already'),
    });
    expect(provider.disconnectNumber).not.toHaveBeenCalled();
  });

  test('should not remove a number somebody was given while the removal began', async () => {
    const provider = fakeProvider();
    const { service, rows, table } = buildService([phoneRow()], provider);
    const read = implementationOf(table.findUnique);
    table.findUnique.mockImplementationOnce(async (args) => {
      const seen = await read(args);
      Object.assign(rows[0] ?? {}, {
        departmentId: 'dept-sales',
        status: 'ACTIVE',
      });
      return seen;
    });

    await expect(service.remove('phone-1', 'admin-1')).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('changed hands'),
    });
    expect(provider.disconnectNumber).not.toHaveBeenCalled();
  });

  test('should tell the admin when the number was changed here while its webhooks were cleared', async () => {
    const provider = fakeProvider({
      disconnectNumber: vi.fn<NumberProvider['disconnectNumber']>(async () => {
        Object.assign(built.rows[0] ?? {}, { status: 'RESERVED' });
        return { state: 'disconnected', previously: POINTED_HERE };
      }),
    });
    const built = buildService([phoneRow()], provider);

    await expect(
      built.service.remove('phone-1', 'admin-1'),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('Reconnect'),
    });
    expect(built.rows[0]).toMatchObject({ deletedAt: null });
    expect(built.auditCreate).not.toHaveBeenCalled();
  });

  test('should tell the admin to remove again when the webhooks are cleared but the list could not be updated', async () => {
    const { service, auditCreate } = buildService([phoneRow()]);
    auditCreate.mockRejectedValueOnce(new Error('database is down'));

    await expect(service.remove('phone-1', 'admin-1')).rejects.toMatchObject({
      statusCode: 500,
      message: expect.stringContaining('Remove it again to finish'),
    });
  });

  test('should not promise the texts stop when the list could not be updated, as a messaging service may still send them here', async () => {
    const { service, auditCreate } = buildService([phoneRow()]);
    auditCreate.mockRejectedValueOnce(new Error('database is down'));

    await expect(service.remove('phone-1', 'admin-1')).rejects.toMatchObject({
      message: expect.stringContaining(
        'nor its texts unless its messaging service sends them here itself',
      ),
    });
  });

  test('should answer null for a number that is not listed', async () => {
    const { service } = buildService([phoneRow({ deletedAt: new Date() })]);

    expect(await service.remove('phone-1', 'admin-1')).toBeNull();
  });

  test('should add a removed number back as a live line with its row and history', async () => {
    const built = buildService(
      [phoneRow({ label: 'Old front desk' })],
      fakeProvider({
        listAccountNumbers: vi.fn(async () => ({
          numbers: [accountNumber(NEW_LINE)],
          truncated: false,
        })),
      }),
    );

    await built.service.remove('phone-1', 'admin-1');
    const owned = await built.service.listOwned();
    const added = await built.service.importOwned(
      importOf({ owner: { type: 'user', id: 'user-alex' } }),
      'admin-2',
    );

    expect(owned.numbers).toEqual([
      expect.objectContaining({
        phoneNumber: NEW_LINE,
        releasedHere: false,
        removedHere: true,
      }),
    ]);
    expect(added).toMatchObject({ id: 'phone-1', status: 'ACTIVE' });
    expect(built.rows).toHaveLength(1);
    expect(built.rows[0]).toMatchObject({
      status: 'ACTIVE',
      userId: 'user-alex',
      deletedAt: null,
    });
    expect(built.provider.configureNumber).toHaveBeenCalledWith(NEW_LINE);
    expect(built.auditCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'phone_number.imported',
        changes: expect.objectContaining({ removedHereBefore: true }),
      }),
      expect.anything(),
    );
  });
});

describe('PhoneNumberService.searchAvailable', () => {
  const query = { country: 'US', type: 'LOCAL', limit: 10 } as const;

  test('should quote the monthly price with the numbers found', async () => {
    const { service } = buildService();

    expect(await service.searchAvailable(query)).toEqual({
      numbers: [],
      monthlyPrice: { amount: '1.15', currency: 'USD' },
    });
  });

  test('should still answer when the price list cannot be read', async () => {
    const { service } = buildService(
      [],
      fakeProvider({
        getMonthlyPrice: vi.fn(async () => {
          throw new TwilioProviderError('Twilio is unreachable');
        }),
      }),
    );

    expect(await service.searchAvailable(query)).toEqual({
      numbers: [],
      monthlyPrice: null,
    });
  });
});

describe('PhoneNumberService.list', () => {
  test('should match a number typed with punctuation, and the name of whoever holds it', async () => {
    const { service, table } = buildService();

    await service.list({ page: 1, limit: 20, search: '(555) 555-01' });
    await service.list({ page: 1, limit: 20, search: 'alex' });

    const [first, second] = (table.count as ReturnType<typeof vi.fn>).mock
      .calls as [
      [{ where: { OR: unknown[] } }],
      [{ where: { OR: unknown[] } }],
    ];
    expect(first[0].where.OR).toContainEqual({
      phoneNumber: { contains: '55555501' },
    });
    expect(second[0].where.OR).toContainEqual({
      user: { name: { contains: 'alex', mode: 'insensitive' } },
    });
  });

  test('should list only the numbers held by the kind of holder asked for', async () => {
    const { service } = buildService([
      phoneRow({ userId: 'user-alex', status: 'ACTIVE' }),
      phoneRow({
        id: 'phone-2',
        phoneNumber: OTHER_LINE,
        departmentId: 'dept-sales',
        status: 'ACTIVE',
      }),
      phoneRow({ id: 'phone-3', phoneNumber: '+15555550103' }),
      phoneRow({
        id: 'phone-4',
        phoneNumber: '+15555550104',
        status: 'RELEASED',
        deletedAt: new Date(),
      }),
      // A release that did not finish: listed, but not in the reserve.
      phoneRow({
        id: 'phone-5',
        phoneNumber: '+15555550105',
        status: 'RELEASED',
      }),
    ]);
    const listed = async (assignedTo?: 'user' | 'department' | 'nobody') => {
      const { phoneNumbers, total } = await service.list({
        page: 1,
        limit: 20,
        assignedTo,
      });
      return { ids: phoneNumbers.map((number) => number.id), total };
    };

    expect(await listed('user')).toEqual({ ids: ['phone-1'], total: 1 });
    expect(await listed('department')).toEqual({ ids: ['phone-2'], total: 1 });
    expect(await listed('nobody')).toEqual({ ids: ['phone-3'], total: 1 });
    expect((await listed()).total).toBe(4);
  });
});
