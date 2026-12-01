import { Prisma } from '@repo/db';
import { describe, expect, test } from 'vitest';
import { isDatabaseFailure } from './call-event-failure.js';

/**
 * The pg driver adapter's error, as Prisma keeps it under
 * `meta.driverAdapterError`: the mapped kind, and for a Postgres error the
 * SQLSTATE it came with.
 */
function driverAdapterError(cause: Record<string, unknown>) {
  return Object.assign(new Error(String(cause.kind)), {
    name: 'DriverAdapterError',
    cause,
  });
}

/** What a query on the client throws for an error the adapter mapped. */
function known(code: string, cause?: Record<string, unknown>) {
  return new Prisma.PrismaClientKnownRequestError('Query failed', {
    code,
    clientVersion: 'test',
    meta: cause ? { driverAdapterError: driverAdapterError(cause) } : undefined,
  });
}

/** A Postgres error the adapter has no kind for: P2039, with its SQLSTATE. */
function postgres(sqlState: string, severity = 'ERROR') {
  return known('P2039', {
    kind: 'postgres',
    originalCode: sqlState,
    originalMessage: 'fictional server message',
    code: sqlState,
    severity,
  });
}

describe('isDatabaseFailure', () => {
  test.each([
    ['P1001', { kind: 'DatabaseNotReachable', host: 'db.example.com' }],
    ['P1008', { kind: 'SocketTimeout' }],
    ['P1017', { kind: 'ConnectionClosed' }],
    ['P1000', { kind: 'AuthenticationFailed', originalCode: '28P01' }],
    ['P1011', { kind: 'TlsConnectionError', reason: 'handshake failed' }],
  ])('blames the database for a connection failure, %s', (code, cause) => {
    expect(isDatabaseFailure(known(code, cause))).toBe(true);
  });

  test('blames the database for a write conflict or a deadlock', () => {
    for (const originalCode of ['40001', '40P01']) {
      expect(
        isDatabaseFailure(
          known('P2034', { kind: 'TransactionWriteConflict', originalCode }),
        ),
      ).toBe(true);
    }
  });

  test('blames the database for too many connections', () => {
    expect(
      isDatabaseFailure(
        known('P2037', { kind: 'TooManyConnections', originalCode: '53300' }),
      ),
    ).toBe(true);
  });

  test('blames the database for a pool that timed out', () => {
    expect(isDatabaseFailure(known('P2024'))).toBe(true);
  });

  test('blames the database for a transaction that could not start, or ran out of time', () => {
    for (const message of [
      'Transaction API error: Unable to start a transaction in the given time.',
      'Transaction API error: A query cannot be executed on an expired transaction. The timeout for this transaction was 10000 ms, however 10012 ms passed since the start of the transaction.',
    ]) {
      expect(
        isDatabaseFailure(
          new Prisma.PrismaClientKnownRequestError(message, {
            code: 'P2028',
            clientVersion: 'test',
          }),
        ),
      ).toBe(true);
    }
  });

  test('blames the database for a client that could not start', () => {
    expect(
      isDatabaseFailure(
        new Prisma.PrismaClientInitializationError(
          'Can not reach the database',
          'test',
        ),
      ),
    ).toBe(true);
  });

  test.each([
    ['08006', 'connection failure'],
    ['40P01', 'deadlock'],
    ['53100', 'disk full'],
    ['57P01', 'terminating connection due to administrator command'],
    ['57P03', 'the database system is starting up'],
    ['58030', 'I/O error'],
    ['55P03', 'lock not available'],
    ['25006', 'cannot execute INSERT in a read-only transaction'],
    ['25P03', 'terminating connection due to idle-in-transaction timeout'],
  ])(
    'blames the database for a Postgres error the adapter does not map, %s (%s)',
    (sqlState) => {
      expect(isDatabaseFailure(postgres(sqlState, 'FATAL'))).toBe(true);
    },
  );

  test('blames the database for a pg error that reached the caller unconverted', () => {
    expect(
      isDatabaseFailure(
        Object.assign(new Error('terminating connection'), {
          code: '57P01',
          severity: 'FATAL',
        }),
      ),
    ).toBe(true);
  });

  test('blames the database for a socket error the adapter does not map', () => {
    for (const code of ['EPIPE', 'EHOSTUNREACH', 'EAI_AGAIN']) {
      expect(
        isDatabaseFailure(
          new Prisma.PrismaClientKnownRequestError('write EPIPE', {
            code,
            clientVersion: 'test',
          }),
        ),
      ).toBe(true);
      expect(
        isDatabaseFailure(
          Object.assign(new Error('connect failed'), {
            code,
            syscall: 'write',
          }),
        ),
      ).toBe(true);
    }
  });

  test.each([
    'Connection terminated unexpectedly',
    'Connection terminated due to connection timeout',
    'timeout exceeded when trying to connect',
    'Client has encountered a connection error and is not queryable',
    'Query read timeout',
  ])('blames the database for "%s" from pg', (message) => {
    expect(isDatabaseFailure(new Error(message))).toBe(true);
  });

  test.each([
    [
      'a unique violation',
      known('P2002', {
        kind: 'UniqueConstraintViolation',
        originalCode: '23505',
      }),
    ],
    [
      'a foreign key violation',
      known('P2003', {
        kind: 'ForeignKeyConstraintViolation',
        originalCode: '23503',
      }),
    ],
    [
      'a value too long for its column',
      known('P2000', { kind: 'LengthMismatch', originalCode: '22001' }),
    ],
    ['a check constraint Postgres reports itself', postgres('23514')],
    ['a record that is not there', known('P2025')],
    [
      'a query Prisma refuses',
      new Prisma.PrismaClientValidationError('Unknown argument', {
        clientVersion: 'test',
      }),
    ],
    [
      'an error Prisma cannot place',
      new Prisma.PrismaClientUnknownRequestError('Something went wrong', {
        clientVersion: 'test',
      }),
    ],
    [
      'a bug in a handler',
      new TypeError('Cannot read properties of undefined'),
    ],
    [
      'a wrong argument Node itself refused',
      Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL' }),
    ],
    ['a plain error', new Error('Connection to the fictional CRM failed')],
    ['something that is not an error', 'failed'],
  ])('blames the entry for %s', (_name, error) => {
    expect(isDatabaseFailure(error)).toBe(false);
  });
});
