/**
 * Value that can be bound to a SQL parameter.
 *
 * Mirrors what SQLite itself accepts: `null`, numbers, bigints, strings and
 * byte arrays. Booleans are represented as `0` / `1` by the store.
 */
export type SqlValue = null | number | bigint | string | Uint8Array;

/**
 * A single row as returned by {@link SqliteDriver.all}.
 *
 * Columns are keyed by name. `BLOB` columns come back as `Uint8Array`,
 * `INTEGER` columns as `number` (or `bigint` for values beyond 2^53).
 */
export type SqlRow = Record<string, unknown>;

/**
 * Synchronous SQLite connection.
 *
 * `IAuthoredDataSyncStore` is a synchronous API, so the driver is too.
 * Implementations wrap a platform SQLite binding:
 *
 * - Node.js: `node:sqlite`'s `DatabaseSync`.
 * - Expo / React Native: `expo-sqlite`'s `openDatabaseSync`, `execSync` and
 *   prepared statements' `executeSync`.
 * - Browser: a WASM SQLite hosted in a worker (the worker owns the
 *   connection; the main thread talks to it synchronously).
 *
 * Implementations must:
 *
 * - open the connection when constructed (or expose {@link close} for the
 *   store to release it),
 * - copy parameter byte arrays before returning from a call, as the store may
 *   reuse its buffers,
 * - never return views into a row buffer that a later query could overwrite.
 */
export interface SqliteDriver {
  /** Execute one or more statements, discarding any results. */
  exec(sql: string): void;

  /** Run a statement and return every row. */
  all(sql: string, params?: SqlValue[]): SqlRow[];

  /** Run a statement, discarding any rows. */
  run(sql: string, params?: SqlValue[]): void;

  /** Close the connection. Idempotent. */
  close(): void;
}
