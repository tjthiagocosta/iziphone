import { Prisma, type PrismaClient } from '@repo/db';
import { vi } from 'vitest';
import { partialFake } from './partial-fake.js';

export interface DeviceRow {
  id: string;
  userId: string;
  sessionId: string;
  platform: 'IOS';
  callPushToken: string;
  notificationToken: string | null;
  environment: 'SANDBOX' | 'PRODUCTION';
  appId: string;
  appVersion: string;
  lastRegisteredAt: Date;
  createdAt: Date;
}

type DeviceWhere = {
  id?: string;
  userId?: { in: string[] };
  sessionId?: string | { not: string };
  session?: { expiresAt: { gt: Date } };
  callPushToken?: string;
  notificationToken?: string;
  lastRegisteredAt?: Date;
  OR?: DeviceWhere[];
};

function matches(
  row: DeviceRow,
  where: DeviceWhere,
  sessionExpiry: (sessionId: string) => Date,
): boolean {
  if (where.id !== undefined && row.id !== where.id) return false;
  if (where.userId !== undefined && !where.userId.in.includes(row.userId))
    return false;
  if (
    where.session !== undefined &&
    sessionExpiry(row.sessionId).getTime() <=
      where.session.expiresAt.gt.getTime()
  )
    return false;
  if (
    where.lastRegisteredAt !== undefined &&
    row.lastRegisteredAt.getTime() !== where.lastRegisteredAt.getTime()
  )
    return false;
  if (typeof where.sessionId === 'string' && row.sessionId !== where.sessionId)
    return false;
  if (
    typeof where.sessionId === 'object' &&
    row.sessionId === where.sessionId.not
  )
    return false;
  if (
    where.callPushToken !== undefined &&
    row.callPushToken !== where.callPushToken
  )
    return false;
  if (
    where.notificationToken !== undefined &&
    row.notificationToken !== where.notificationToken
  )
    return false;
  if (
    where.OR &&
    !where.OR.some((branch) => matches(row, branch, sessionExpiry))
  )
    return false;
  return true;
}

function project(
  row: DeviceRow,
  select: Partial<Record<keyof DeviceRow, true>> | undefined,
): Partial<DeviceRow> {
  if (!select) return { ...row };
  return Object.fromEntries(
    Object.keys(select).map((key) => [key, row[key as keyof DeviceRow]]),
  );
}

/**
 * Enough of Postgres's `devices` table to exercise the device service: the
 * three unique keys the schema declares (session, call push token, ordinary
 * token), and a transaction that runs its callback against the same rows
 * and puts them back as they were when the callback throws.
 * The unique violation it raises, like Postgres's, quotes no value here; the
 * real one does, which is why the service never lets it through.
 * Every session is alive until `2030-01-01` unless `sessionExpiry` says
 * otherwise.
 */
export function fakeDeviceDb(
  seed: DeviceRow[] = [],
  options: { sessionExpiry?: Record<string, Date> } = {},
) {
  let rows = seed.map((row) => ({ ...row }));
  let nextId = 1;
  const sessionExpiry = (sessionId: string) =>
    options.sessionExpiry?.[sessionId] ?? new Date('2030-01-01T00:00:00.000Z');
  const isMatch = (row: DeviceRow, filter: DeviceWhere) =>
    matches(row, filter, sessionExpiry);

  const assertUnique = (candidate: DeviceRow) => {
    for (const row of rows) {
      if (row.id === candidate.id) continue;
      if (
        row.sessionId === candidate.sessionId ||
        row.callPushToken === candidate.callPushToken ||
        (candidate.notificationToken !== null &&
          row.notificationToken === candidate.notificationToken)
      ) {
        throw new Prisma.PrismaClientKnownRequestError(
          'Unique constraint failed',
          { code: 'P2002', clientVersion: 'test' },
        );
      }
    }
  };

  const device = {
    findUnique: vi.fn(
      async ({
        where,
        select,
      }: {
        where: DeviceWhere;
        select?: Partial<Record<keyof DeviceRow, true>>;
      }) => {
        const row = rows.find((candidate) => isMatch(candidate, where));
        return row ? project(row, select) : null;
      },
    ),
    findMany: vi.fn(
      async ({
        where: filter,
        select,
      }: {
        where: DeviceWhere;
        select?: Partial<Record<keyof DeviceRow, true>>;
      }) =>
        rows
          .filter((row) => isMatch(row, filter))
          .map((row) => project(row, select)),
    ),
    deleteMany: vi.fn(async ({ where: filter }: { where: DeviceWhere }) => {
      const before = rows.length;
      rows = rows.filter((row) => !isMatch(row, filter));
      return { count: before - rows.length };
    }),
    upsert: vi.fn(
      async ({
        where,
        create,
        update,
        select,
      }: {
        where: { sessionId: string };
        create: Omit<DeviceRow, 'id' | 'createdAt'>;
        update: Partial<DeviceRow>;
        select?: Partial<Record<keyof DeviceRow, true>>;
      }) => {
        const existing = rows.find((row) => row.sessionId === where.sessionId);
        const next: DeviceRow = existing
          ? { ...existing, ...update }
          : {
              ...create,
              id: `device-${nextId++}`,
              createdAt: create.lastRegisteredAt,
            };

        assertUnique(next);
        rows = existing
          ? rows.map((row) => (row.id === existing.id ? next : row))
          : [...rows, next];

        return project(next, select);
      },
    ),
  };

  const fake = {
    device,
    $transaction: vi.fn(
      async <T>(work: (tx: typeof fake) => Promise<T>): Promise<T> => {
        const before = rows;
        try {
          return await work(fake);
        } catch (error) {
          rows = before;
          throw error;
        }
      },
    ),
  };

  return {
    db: partialFake<PrismaClient>(fake),
    device,
    rows: () => rows.map((row) => ({ ...row })),
  };
}
