/**
 * @packageDocumentation
 *
 * SQLite-backed store for authored data.
 *
 * `SqliteBlobStore` implements `IAuthoredDataSyncStore` on top of SQLite, so
 * stored blobs survive a node restart instead of having to be re-synced.
 *
 * ## Design
 *
 * The store holds no SQLite dependency of its own. All database access goes
 * through the synchronous {@link SqliteDriver} interface, which a platform
 * adapter implements:
 *
 * - `@peerkit/data-store-sqlite/node` — Node.js via the built-in `node:sqlite`
 *   module (no native dependency).
 * - Expo/React Native adapters using `expo-sqlite`'s sync API, and a browser
 *   adapter, are the next step. They implement the same interface, so the
 *   schema and query logic here are shared verbatim.
 *
 * The methods of `IAuthoredDataSyncStore` are synchronous, so the driver is
 * too. Every platform adapter must offer synchronous access (`DatabaseSync`,
 * `openDatabaseSync` + `execSync`, or a worker-hosted WASM SQLite for the
 * browser).
 *
 * The store is independent of how blobs travel between nodes. It persists
 * blobs, owns their content hash and the per-author clock, and answers the
 * queries distribution algorithms need:
 *
 * - by hash and author,
 * - the latest blob per author,
 * - time-range segments, either per author (author-scoped delta sync) or
 *   across all authors (share-everything sync).
 *
 * Distribution policies and modules are layered on top of it.
 *
 * ## Schema
 *
 * One table, one row per `(author, hash)`:
 *
 * ```sql
 * CREATE TABLE blob (
 *   author      TEXT    NOT NULL,
 *   hash        BLOB    NOT NULL,
 *   blob        BLOB    NOT NULL,
 *   authored_at INTEGER NOT NULL,
 *   PRIMARY KEY (author, hash)
 * );
 * CREATE INDEX blob_by_author_authored_at
 *   ON blob (author, authored_at);
 * CREATE INDEX blob_by_authored_at
 *   ON blob (authored_at);
 * ```
 *
 * `hash` is the store's own content hash (blake2s over the blob bytes), so a
 * repeated put of the same bytes is a no-op. The composite index serves the
 * per-author lookups, the `authored_at` index the author-agnostic segments.
 *
 * Schema changes are versioned with `PRAGMA user_version` and applied in
 * order by {@link migrate}, which runs on construction.
 *
 * ## Authoring clock
 *
 * The per-author monotonic clock is seeded from persisted data via
 * `getLastKnownByAuthor` and then held in memory, exactly as the in-memory
 * store does — so a restart cannot rewind an author's timeline.
 */
export type { SqliteDriver, SqlRow, SqlValue } from "./driver.js";
export { migrate, SCHEMA_VERSION } from "./schema.js";
export { SqliteBlobStore } from "./sqlite-blob-store.js";
