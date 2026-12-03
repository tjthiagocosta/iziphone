import { Prisma, type PrismaClient } from '@repo/db';
import type { FastifyBaseLogger } from 'fastify';
import { describe, expect, test, vi } from 'vitest';
import type { AuditLogService } from '../admin/index.js';
import { AdminServiceError } from '../admin/index.js';
import { InMemoryMediaStore } from '../media-store/index.js';
import type { RoutingCacheService } from '../routing/index.js';
import { DepartmentService } from './department.service.js';

const MAIN_LINE = '+15555550101';
const SECOND_LINE = '+15555550102';
const PUBLIC_URL = 'https://api.example.com';
const MP3 = Buffer.from('greeting');

const log = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as FastifyBaseLogger;

function fakeDb(tables: Record<string, unknown>): PrismaClient {
  const departmentSettings = {
    findUnique: vi.fn(async () => null),
    ...(tables.departmentSettings as Record<string, unknown> | undefined),
  };
  const db: Record<string, unknown> = { ...tables, departmentSettings };
  db.$transaction = async (run: (tx: unknown) => unknown) => run(db);
  return db as unknown as PrismaClient;
}

/**
 * Two numbers: `phone-1`, the primary of `dept-1`, and `phone-2`, unassigned.
 * Another administrator's assignment can be set to commit right after the
 * service has read a number, between its check and its transaction, where a
 * concurrent request lands; `updateMany` then applies its `where` to the rows
 * as they stand, as the database does.
 */
function departmentNumbers() {
  const rows: Array<Record<string, unknown>> = [
    {
      id: 'phone-1',
      phoneNumber: MAIN_LINE,
      deletedAt: null,
      userId: null,
      departmentId: 'dept-1',
      isPrimary: true,
      status: 'ACTIVE',
    },
    {
      id: 'phone-2',
      phoneNumber: SECOND_LINE,
      deletedAt: null,
      userId: null,
      departmentId: null,
      isPrimary: false,
      status: 'RESERVED',
    },
  ];
  const row = (id: string) => rows.find((candidate) => candidate.id === id);
  let afterNextRead: (() => void) | null = null;

  const matches = (candidate: Record<string, unknown>, where: object) =>
    Object.entries(where).every(([field, condition]) => {
      if (condition !== null && typeof condition === 'object') {
        if ('not' in condition) return candidate[field] !== condition.not;
        if ('notIn' in condition && Array.isArray(condition.notIn)) {
          return !condition.notIn.includes(candidate[field]);
        }
      }
      return candidate[field] === condition;
    });

  return {
    row,
    assignRightAfterItIsRead(
      id: string,
      owner: { userId: string } | { departmentId: string },
    ) {
      afterNextRead = () => {
        const target = row(id);
        if (target) {
          Object.assign(target, owner, { status: 'ACTIVE' });
        }
      };
    },
    /** A release or removal marks the number right after the next read of it. */
    markRightAfterItIsRead(id: string, status: 'RELEASED' | 'REMOVED') {
      afterNextRead = () => {
        const target = row(id);
        if (target) {
          Object.assign(target, { status });
        }
      };
    },
    table: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const found = row(where.id);
        const read = found ? { ...found } : null;
        afterNextRead?.();
        afterNextRead = null;
        return read;
      }),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: object;
          data: Record<string, unknown>;
        }) => {
          const matching = rows.filter((candidate) =>
            matches(candidate, where),
          );
          for (const candidate of matching) {
            Object.assign(candidate, data);
          }
          return { count: matching.length };
        },
      ),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => Object.assign(row(where.id) ?? {}, data),
      ),
    },
  };
}

function buildService(
  tables: Record<string, unknown>,
  mediaStore: InMemoryMediaStore = new InMemoryMediaStore(),
) {
  const db = fakeDb(tables);
  const auditCreate = vi.fn(async () => undefined);
  const routingCache = {
    refreshPhoneNumbers: vi.fn(async () => undefined),
    refreshDepartment: vi.fn(async () => undefined),
  };
  const service = new DepartmentService(
    db,
    log,
    { create: auditCreate } as unknown as AuditLogService,
    routingCache as unknown as RoutingCacheService,
    PUBLIC_URL,
    mediaStore,
  );

  return { service, db, auditCreate, routingCache, mediaStore };
}

describe('DepartmentService', () => {
  test('should release the numbers of a deleted department and refresh them', async () => {
    const updateMany = vi.fn(async () => ({ count: 2 }));
    const { service, routingCache } = buildService({
      department: {
        findUnique: vi.fn(async () => ({
          id: 'dept-1',
          deletedAt: null,
          phoneNumbers: [
            { phoneNumber: MAIN_LINE },
            { phoneNumber: SECOND_LINE },
          ],
        })),
        update: vi.fn(async () => ({})),
      },
      phoneNumber: { updateMany },
    });

    expect(await service.delete('dept-1', 'admin-1')).toBe(true);
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          departmentId: null,
          status: 'RESERVED',
        }),
      }),
    );
    expect(routingCache.refreshPhoneNumbers).toHaveBeenCalledWith([
      MAIN_LINE,
      SECOND_LINE,
    ]);
    expect(routingCache.refreshDepartment).toHaveBeenCalledWith('dept-1');
  });

  test('should discard the greeting and clear its fields when deleting a department that has one', async () => {
    const mediaStore = new InMemoryMediaStore();
    await mediaStore.put({
      key: 'greetings/dept-1/greeting-1.mp3',
      contentType: 'audio/mpeg',
      body: MP3,
    });
    const settingsUpdateMany = vi.fn(async () => ({ count: 1 }));
    const {
      service,
      auditCreate,
      mediaStore: store,
    } = buildService(
      {
        department: {
          findUnique: vi.fn(async () => ({
            id: 'dept-1',
            deletedAt: null,
            phoneNumbers: [],
          })),
          update: vi.fn(async () => ({})),
        },
        phoneNumber: { updateMany: vi.fn(async () => ({ count: 0 })) },
        departmentSettings: {
          findUnique: vi.fn(async () => ({
            voicemailGreetingId: 'greeting-1',
            voicemailGreetingKey: 'greetings/dept-1/greeting-1.mp3',
          })),
          updateMany: settingsUpdateMany,
        },
      },
      mediaStore,
    );

    expect(await service.delete('dept-1', 'admin-1')).toBe(true);

    expect(settingsUpdateMany).toHaveBeenCalledWith({
      where: { departmentId: 'dept-1', voicemailGreetingId: 'greeting-1' },
      data: { voicemailGreetingId: null, voicemailGreetingKey: null },
    });
    expect(store.keys()).toEqual([]);
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'department.deleted',
        entityId: 'dept-1',
        changes: { greetingDiscarded: true, greetingId: 'greeting-1' },
      }),
      expect.anything(),
    );
  });

  test('should still delete the department when its greeting cannot be discarded', async () => {
    const mediaStore = new InMemoryMediaStore();
    vi.spyOn(mediaStore, 'delete').mockRejectedValue(new Error('bucket away'));
    const { service } = buildService(
      {
        department: {
          findUnique: vi.fn(async () => ({
            id: 'dept-1',
            deletedAt: null,
            phoneNumbers: [],
          })),
          update: vi.fn(async () => ({})),
        },
        phoneNumber: { updateMany: vi.fn(async () => ({ count: 0 })) },
        departmentSettings: {
          findUnique: vi.fn(async () => ({
            voicemailGreetingId: 'greeting-1',
            voicemailGreetingKey: 'greetings/dept-1/greeting-1.mp3',
          })),
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
      },
      mediaStore,
    );

    expect(await service.delete('dept-1', 'admin-1')).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        departmentId: 'dept-1',
        key: 'greetings/dept-1/greeting-1.mp3',
      }),
      expect.stringContaining('Could not delete'),
    );
  });

  test('should leave a greeting replaced by someone else during the delete alone', async () => {
    const mediaStore = new InMemoryMediaStore();
    await mediaStore.put({
      key: 'greetings/dept-1/theirs.mp3',
      contentType: 'audio/mpeg',
      body: MP3,
    });
    const settingsUpdateMany = vi.fn(async () => ({ count: 0 }));
    const {
      service,
      auditCreate,
      mediaStore: store,
    } = buildService(
      {
        department: {
          findUnique: vi.fn(async () => ({
            id: 'dept-1',
            deletedAt: null,
            phoneNumbers: [],
          })),
          update: vi.fn(async () => ({})),
        },
        phoneNumber: { updateMany: vi.fn(async () => ({ count: 0 })) },
        departmentSettings: {
          // What this delete read, before another admin's replace committed.
          findUnique: vi.fn(async () => ({
            voicemailGreetingId: 'stale',
            voicemailGreetingKey: 'greetings/dept-1/stale.mp3',
          })),
          updateMany: settingsUpdateMany,
        },
      },
      mediaStore,
    );

    expect(await service.delete('dept-1', 'admin-1')).toBe(true);

    expect(settingsUpdateMany).toHaveBeenCalledWith({
      where: { departmentId: 'dept-1', voicemailGreetingId: 'stale' },
      data: { voicemailGreetingId: null, voicemailGreetingKey: null },
    });
    // Nothing is discarded from the store, and the audit entry does not
    // claim a greeting that was not actually cleared.
    expect(store.keys()).toEqual(['greetings/dept-1/theirs.mp3']);
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'department.deleted',
        entityId: 'dept-1',
        changes: undefined,
      }),
      expect.anything(),
    );
  });

  test('should not touch the media store when deleting a department without a greeting', async () => {
    const { service, mediaStore } = buildService({
      department: {
        findUnique: vi.fn(async () => ({
          id: 'dept-1',
          deletedAt: null,
          phoneNumbers: [],
        })),
        update: vi.fn(async () => ({})),
      },
      phoneNumber: { updateMany: vi.fn(async () => ({ count: 0 })) },
      departmentSettings: {
        findUnique: vi.fn(async () => ({
          voicemailGreetingId: null,
          voicemailGreetingKey: null,
        })),
      },
    });
    const deleteSpy = vi.spyOn(mediaStore, 'delete');

    expect(await service.delete('dept-1', 'admin-1')).toBe(true);
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  test('should not touch the settings row when a deleted department has no settings at all', async () => {
    const { service, mediaStore } = buildService({
      department: {
        findUnique: vi.fn(async () => ({
          id: 'dept-1',
          deletedAt: null,
          phoneNumbers: [],
        })),
        update: vi.fn(async () => ({})),
      },
      phoneNumber: { updateMany: vi.fn(async () => ({ count: 0 })) },
    });
    const deleteSpy = vi.spyOn(mediaStore, 'delete');

    expect(await service.delete('dept-1', 'admin-1')).toBe(true);
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  test('should demote the current primary when assigning a new primary number', async () => {
    const numbers = departmentNumbers();
    const { service, db, auditCreate, routingCache } = buildService({
      department: { findUnique: vi.fn(async () => ({ id: 'dept-1' })) },
      phoneNumber: numbers.table,
    });

    expect(
      await service.assignPhoneNumber('dept-1', 'phone-2', true, 'admin-1'),
    ).toBe(true);
    expect(numbers.row('phone-1')).toMatchObject({
      departmentId: 'dept-1',
      isPrimary: false,
    });
    expect(numbers.row('phone-2')).toMatchObject({
      userId: null,
      departmentId: 'dept-1',
      isPrimary: true,
      status: 'ACTIVE',
    });
    expect(routingCache.refreshPhoneNumbers).toHaveBeenCalledWith([
      SECOND_LINE,
    ]);
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'department.phone_number_assigned' }),
      db,
    );
  });

  test.each([
    ['a user', { userId: 'user-1' }],
    ['another department', { departmentId: 'dept-2' }],
  ])(
    'should refuse a number another administrator gave to %s while it was being assigned',
    async (_, owner) => {
      const numbers = departmentNumbers();
      numbers.assignRightAfterItIsRead('phone-2', owner);
      const { service, auditCreate, routingCache } = buildService({
        department: { findUnique: vi.fn(async () => ({ id: 'dept-1' })) },
        phoneNumber: numbers.table,
      });

      expect(
        await service.assignPhoneNumber('dept-1', 'phone-2', true, 'admin-1'),
      ).toBe(false);
      // Held by the other assignment alone, never by both, and the
      // department keeps the primary it had.
      expect(numbers.row('phone-2')).toMatchObject({
        userId: null,
        departmentId: null,
        isPrimary: false,
        ...owner,
      });
      expect(numbers.row('phone-1')).toMatchObject({
        departmentId: 'dept-1',
        isPrimary: true,
      });
      expect(auditCreate).not.toHaveBeenCalled();
      expect(routingCache.refreshPhoneNumbers).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['a release', 'RELEASED'],
    ['a removal', 'REMOVED'],
  ] as const)(
    'should refuse a number %s marked while it was being assigned, and assign nothing',
    async (_, status) => {
      const numbers = departmentNumbers();
      numbers.markRightAfterItIsRead('phone-2', status);
      const { service, auditCreate, routingCache } = buildService({
        department: { findUnique: vi.fn(async () => ({ id: 'dept-1' })) },
        phoneNumber: numbers.table,
      });

      expect(
        await service.assignPhoneNumber('dept-1', 'phone-2', true, 'admin-1'),
      ).toBe(false);
      expect(numbers.row('phone-2')).toMatchObject({
        status,
        userId: null,
        departmentId: null,
        isPrimary: false,
      });
      expect(numbers.row('phone-1')).toMatchObject({ isPrimary: true });
      expect(auditCreate).not.toHaveBeenCalled();
      expect(routingCache.refreshPhoneNumbers).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['released', 'RELEASED'],
    ['removed from this deployment', 'REMOVED'],
  ])('should refuse a number that is being %s', async (_doing, status) => {
    const update = vi.fn(async () => ({}));
    const { service, routingCache } = buildService({
      department: { findUnique: vi.fn(async () => ({ id: 'dept-1' })) },
      phoneNumber: {
        // One row, on its way out, read through the filter the service asks for.
        findUnique: vi.fn(
          async ({ where }: { where: { status?: { notIn?: string[] } } }) =>
            where.status?.notIn?.includes(status)
              ? null
              : {
                  id: 'phone-2',
                  phoneNumber: SECOND_LINE,
                  userId: null,
                  departmentId: null,
                  status,
                },
        ),
        updateMany: vi.fn(async () => ({ count: 0 })),
        update,
      },
    });

    expect(
      await service.assignPhoneNumber('dept-1', 'phone-2', false, 'admin-1'),
    ).toBe(false);
    expect(update).not.toHaveBeenCalled();
    expect(routingCache.refreshPhoneNumbers).not.toHaveBeenCalled();
  });

  test('should refresh a number removed from the department', async () => {
    const numbers = departmentNumbers();
    const { service, db, auditCreate, routingCache } = buildService({
      phoneNumber: numbers.table,
    });

    expect(
      await service.removePhoneNumber('dept-1', 'phone-1', 'admin-1'),
    ).toBe(true);
    expect(numbers.row('phone-1')).toMatchObject({
      departmentId: null,
      isPrimary: false,
      status: 'RESERVED',
    });
    expect(routingCache.refreshPhoneNumbers).toHaveBeenCalledWith([MAIN_LINE]);
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'department.phone_number_removed' }),
      db,
    );
  });

  test('should leave a number alone that another administrator moved while it was being removed', async () => {
    const numbers = departmentNumbers();
    numbers.assignRightAfterItIsRead('phone-1', { departmentId: 'dept-2' });
    const { service, auditCreate, routingCache } = buildService({
      phoneNumber: numbers.table,
    });

    expect(
      await service.removePhoneNumber('dept-1', 'phone-1', 'admin-1'),
    ).toBe(false);
    // Still working for its new owner, not reserved under them.
    expect(numbers.row('phone-1')).toMatchObject({
      departmentId: 'dept-2',
      status: 'ACTIVE',
    });
    expect(auditCreate).not.toHaveBeenCalled();
    expect(routingCache.refreshPhoneNumbers).not.toHaveBeenCalled();
  });

  test('should refresh the department when an agent is added or removed', async () => {
    const { service, routingCache } = buildService({
      department: { findUnique: vi.fn(async () => ({ id: 'dept-1' })) },
      user: {
        findUnique: vi.fn(async () => ({ id: 'user-1', name: 'Agent One' })),
      },
      userDepartment: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ id: 'ud-1' }),
        create: vi.fn(async () => ({})),
        delete: vi.fn(async () => ({})),
      },
    });

    expect(
      await service.addAgent(
        'dept-1',
        { userId: 'user-1', order: 0 },
        'admin-1',
      ),
    ).toBe(true);
    expect(await service.removeAgent('dept-1', 'user-1', 'admin-1')).toBe(true);
    expect(routingCache.refreshDepartment.mock.calls).toEqual([
      ['dept-1'],
      ['dept-1'],
    ]);
  });

  test('should reject an agent order that names a user outside the department', async () => {
    const update = vi.fn(async () => ({}));
    const { service, routingCache } = buildService({
      department: { findUnique: vi.fn(async () => ({ id: 'dept-1' })) },
      userDepartment: {
        findMany: vi.fn(async () => [{ userId: 'user-1' }]),
        update,
      },
    });

    await expect(
      service.updateAgentOrder(
        'dept-1',
        {
          agentOrder: [
            { userId: 'user-1', order: 0 },
            { userId: 'user-99', order: 1 },
          ],
        },
        'admin-1',
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(update).not.toHaveBeenCalled();
    expect(routingCache.refreshDepartment).not.toHaveBeenCalled();
  });

  test('should refresh the department after settings change', async () => {
    const { service, routingCache } = buildService({
      department: { findUnique: vi.fn(async () => ({ id: 'dept-1' })) },
      departmentSettings: { update: vi.fn(async () => ({})) },
    });

    expect(
      await service.updateSettings(
        'dept-1',
        { timezone: 'America/Sao_Paulo' },
        'admin-1',
      ),
    ).toBe(true);
    expect(routingCache.refreshDepartment).toHaveBeenCalledWith('dept-1');
  });

  test.each([
    'SIMULTANEOUS',
    'FIXED_ORDER',
    'ROUND_ROBIN',
    'LONGEST_IDLE',
  ] as const)(
    'should store the %s ring order, audit it and refresh the routing cache',
    async (openHoursRoutingType) => {
      const update = vi.fn(async () => ({}));
      const { service, auditCreate, routingCache } = buildService({
        department: { findUnique: vi.fn(async () => ({ id: 'dept-1' })) },
        departmentSettings: { update },
      });

      expect(
        await service.updateSettings(
          'dept-1',
          { openHoursRoutingType, ringDuration: 25 },
          'admin-1',
          '203.0.113.7',
        ),
      ).toBe(true);
      expect(update).toHaveBeenCalledWith({
        where: { departmentId: 'dept-1' },
        data: expect.objectContaining({
          openHoursRoutingType,
          ringDuration: 25,
        }),
      });
      expect(auditCreate).toHaveBeenCalledWith(
        {
          action: 'department.settings_updated',
          entityType: 'Department',
          entityId: 'dept-1',
          userId: 'admin-1',
          changes: { openHoursRoutingType, ringDuration: 25 },
          ipAddress: '203.0.113.7',
        },
        expect.anything(),
      );
      expect(routingCache.refreshDepartment).toHaveBeenCalledWith('dept-1');
    },
  );

  test('should store a new member order, audit it and refresh the routing cache', async () => {
    const update = vi.fn(async () => ({}));
    const { service, auditCreate, routingCache } = buildService({
      department: { findUnique: vi.fn(async () => ({ id: 'dept-1' })) },
      userDepartment: {
        findMany: vi.fn(async () => [
          { userId: 'user-1' },
          { userId: 'user-2' },
        ]),
        update,
      },
    });
    const agentOrder = [
      { userId: 'user-2', order: 0 },
      { userId: 'user-1', order: 1 },
    ];

    expect(
      await service.updateAgentOrder('dept-1', { agentOrder }, 'admin-1'),
    ).toBe(true);
    expect(update.mock.calls).toEqual([
      [
        {
          where: {
            userId_departmentId: { userId: 'user-2', departmentId: 'dept-1' },
          },
          data: { order: 0 },
        },
      ],
      [
        {
          where: {
            userId_departmentId: { userId: 'user-1', departmentId: 'dept-1' },
          },
          data: { order: 1 },
        },
      ],
    ]);
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'department.agent_order_updated',
        changes: { agentOrder },
      }),
      expect.anything(),
    );
    expect(routingCache.refreshDepartment).toHaveBeenCalledWith('dept-1');
  });

  test('should store the department call waiting, audit it and refresh the routing cache', async () => {
    const update = vi.fn(async () => ({}));
    const { service, auditCreate, routingCache } = buildService({
      department: { findUnique: vi.fn(async () => ({ id: 'dept-1' })) },
      departmentSettings: { update },
    });

    expect(
      await service.updateSettings('dept-1', { callWaiting: true }, 'admin-1'),
    ).toBe(true);
    expect(update).toHaveBeenCalledWith({
      where: { departmentId: 'dept-1' },
      data: expect.objectContaining({ callWaiting: true }),
    });
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'department.settings_updated',
        changes: { callWaiting: true },
      }),
      expect.anything(),
    );
    expect(routingCache.refreshDepartment).toHaveBeenCalledWith('dept-1');
  });

  test.each([false, true])(
    'should set a member active %s, audit it and refresh the routing cache',
    async (active) => {
      const update = vi.fn(async () => ({}));
      const { service, auditCreate, routingCache } = buildService({
        department: { findUnique: vi.fn(async () => ({ id: 'dept-1' })) },
        userDepartment: {
          findUnique: vi.fn(async () => ({ id: 'membership-2' })),
          update,
        },
      });

      expect(
        await service.updateAgent(
          'dept-1',
          'user-2',
          { active },
          'admin-1',
          '203.0.113.7',
        ),
      ).toBe(true);
      // Only the activity changes: the member keeps their place and stays a member.
      expect(update).toHaveBeenCalledWith({
        where: {
          userId_departmentId: { userId: 'user-2', departmentId: 'dept-1' },
        },
        data: { active },
      });
      expect(auditCreate).toHaveBeenCalledWith(
        {
          action: 'department.agent_updated',
          entityType: 'Department',
          entityId: 'dept-1',
          userId: 'admin-1',
          changes: { userId: 'user-2', active },
          ipAddress: '203.0.113.7',
        },
        expect.anything(),
      );
      expect(routingCache.refreshDepartment).toHaveBeenCalledWith('dept-1');
    },
  );

  test('should change nothing for somebody who is not a member', async () => {
    const update = vi.fn(async () => ({}));
    const { service, auditCreate, routingCache } = buildService({
      department: { findUnique: vi.fn(async () => ({ id: 'dept-1' })) },
      userDepartment: { findUnique: vi.fn(async () => null), update },
    });

    expect(
      await service.updateAgent(
        'dept-1',
        'user-99',
        { active: false },
        'admin-1',
      ),
    ).toBe(false);
    expect(update).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
    expect(routingCache.refreshDepartment).not.toHaveBeenCalled();
  });

  test('should report a duplicate name as a conflict', async () => {
    const { service } = buildService({
      department: {
        create: vi.fn(async () => {
          throw new Prisma.PrismaClientKnownRequestError(
            'Unique constraint failed',
            { code: 'P2002', clientVersion: 'test' },
          );
        }),
      },
    });

    const attempt = service.create({ name: 'Support' }, 'admin-1');

    await expect(attempt).rejects.toBeInstanceOf(AdminServiceError);
    await expect(attempt).rejects.toMatchObject({ statusCode: 409 });
  });
});
