/*
 * An entry of the call event stream is passed over after its writes fail a
 * few times (docs/decisions/0025), so that one entry the database refuses
 * cannot hold the stream for ever. A failure of the database itself must
 * never count towards that: an entry passed over because Postgres was failing
 * over is a call lost from history. This decides which of the two a failure
 * is, from what Prisma 7 and its pg driver adapter actually throw:
 *
 * - A Postgres error the adapter recognises becomes a Prisma code, with the
 *   adapter's own error under `meta.driverAdapterError`. Connection failures
 *   are `P1xxx`; a write conflict or deadlock (40001, 40P01) `P2034`; too many
 *   connections (53300) `P2037`.
 * - Any other Postgres error becomes `P2039`, its SQLSTATE kept as
 *   `meta.driverAdapterError.cause.originalCode`.
 * - The interactive transaction's own failures, a connection not had within
 *   `maxWait` and a transaction past its `timeout` among them, are `P2028`.
 * - A socket error the adapter does not map (EPIPE, EHOSTUNREACH and the
 *   like) keeps its Node error code, as the `code` of the error Prisma throws.
 * - What pg and its pool throw without any code, a connection that ended or a
 *   pool that timed out, reaches the caller as it was thrown, by its message.
 */

/**
 * Prisma codes that are the database's or the connection's: the `P1xxx`
 * family is matched by its prefix.
 */
const DATABASE_PRISMA_CODES = new Set([
  // Timed out fetching a connection from the pool.
  'P2024',
  // The interactive transaction failed: no connection within `maxWait`, past
  // its `timeout`, or already closed.
  'P2028',
  // A write conflict or a deadlock; Prisma's own advice is to retry.
  'P2034',
  // Too many connections.
  'P2037',
]);

/**
 * SQLSTATE classes that are the server's state rather than the statement:
 * connection exception, transaction rollback (deadlock and serialization
 * failure among them), insufficient resources, operator intervention (a
 * failover's "terminating connection") and system error.
 */
const DATABASE_SQLSTATE_CLASSES = new Set(['08', '40', '53', '57', '58']);

/**
 * Single states outside those classes that are still the server's: a lock not
 * had in time, a write sent to a server that is read-only (a connection still
 * pointing at the old primary after a failover), and a session the server
 * ended for idling in its transaction. The rest of class `25` is not here:
 * `25P02` is what follows a statement of the entry's own that failed.
 */
const DATABASE_SQLSTATES = new Set(['55P03', '25006', '25P03']);

/** The messages pg 8 and pg-pool 3 throw, without a code, for a lost connection. */
const CONNECTION_MESSAGES = new Set([
  'Connection terminated',
  'Connection terminated unexpectedly',
  'Connection terminated due to connection timeout',
  'timeout exceeded when trying to connect',
  'Client has encountered a connection error and is not queryable',
  'Client was closed and is not queryable',
  'Query read timeout',
  'Cannot use a pool after calling end on the pool',
]);

/**
 * Whether a failure to apply an entry is the database's rather than the
 * entry's. Only the entry's own failures, a value or a constraint the
 * database refuses, a validation error, a bug in a handler, count towards
 * passing it over.
 */
export function isDatabaseFailure(error: unknown): boolean {
  if (readProperty(error, 'name') === 'PrismaClientInitializationError') {
    return true;
  }

  const code = readProperty(error, 'code');
  if (typeof code === 'string') {
    if (/^P1\d{3}$/.test(code) || DATABASE_PRISMA_CODES.has(code)) {
      return true;
    }
    // A Node system error code, from a socket the adapter did not map. Not
    // Node's `ERR_…` codes: those are a wrong argument, a bug in a handler.
    if (/^E(?!RR_)[A-Z0-9_]+$/.test(code)) {
      return true;
    }
  }

  const sqlState = sqlStateOf(error);
  if (sqlState !== undefined) {
    return (
      DATABASE_SQLSTATES.has(sqlState) ||
      DATABASE_SQLSTATE_CLASSES.has(sqlState.slice(0, 2))
    );
  }

  const message = readProperty(error, 'message');
  return (
    code === undefined &&
    typeof message === 'string' &&
    CONNECTION_MESSAGES.has(message)
  );
}

/**
 * The SQLSTATE behind a failure: where the driver adapter keeps it, or on a
 * pg error that reached the caller unconverted, which carries a `severity`
 * besides its `code`.
 */
function sqlStateOf(error: unknown): string | undefined {
  const cause = readProperty(
    readProperty(readProperty(error, 'meta'), 'driverAdapterError'),
    'cause',
  );
  const originalCode = readProperty(cause, 'originalCode');
  if (typeof originalCode === 'string') {
    return originalCode;
  }

  const code = readProperty(error, 'code');
  if (
    typeof code === 'string' &&
    typeof readProperty(error, 'severity') === 'string'
  ) {
    return code;
  }
  return undefined;
}

function readProperty(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;
}
