import { blake2s } from "@noble/hashes/blake2.js";
import type { AgentId, Hash, IDataDistributionPolicy } from "@peerkit/api";
import type {
  Blob,
  IAuthoredDataSyncStore,
  StoredBlob,
} from "@peerkit/api/authored-data";
import { isValidAuthoredAt } from "@peerkit/api/authored-data";
import { FullReplicationPolicy } from "@peerkit/data-store";
import type { SqliteDriver } from "./driver.js";
import { migrate } from "./schema.js";

const DEFAULT_MAX_BLOB_SIZE = 1024 * 1024 * 20; // 20 MiB

// `authored_at` is read as REAL: `node:sqlite` throws when an INTEGER column
// holds a value outside the safe-integer range, and rows written by another
// writer must not make queries fail. Valid timestamps are safe integers, which
// REAL represents exactly.
const COLUMNS = "author, hash, blob, CAST(authored_at AS REAL) AS authored_at";

interface BlobRow {
  author: string;
  hash: Uint8Array;
  blob: Uint8Array;
  authored_at: number;
}

function toStoredBlob(row: BlobRow): StoredBlob {
  return {
    // Copy both byte arrays, so callers cannot modify stored values.
    hash: row.hash.slice(),
    blob: row.blob.slice(),
    author: row.author,
    authoredAt: row.authored_at,
  };
}

/**
 * {@link IAuthoredDataSyncStore} backed by SQLite, persisting authored blobs
 * to a database file (or to memory for an in-memory connection).
 *
 * Behaves exactly like `MemoryBlobStore` — same authoring clock, hash
 * algorithm, deduplication, size limit and distribution-policy admission —
 * except that the blobs outlive the process.
 *
 * The store runs the schema migrations on construction, so a fresh database
 * file is initialised on first use and an existing one is upgraded in place on
 * later starts.
 *
 * @example
 * ```ts
 * import { SqliteBlobStore } from "@peerkit/data-store-sqlite";
 * import { NodeSqliteDriver } from "@peerkit/data-store-sqlite/node";
 *
 * const store = new SqliteBlobStore(new NodeSqliteDriver("./data.sqlite"));
 * store.store(new TextEncoder().encode("hello"), agentId);
 * // … restart …
 * const reopened = new SqliteBlobStore(new NodeSqliteDriver("./data.sqlite"));
 * reopened.getSince(0); // still holds the blob
 * ```
 */
export class SqliteBlobStore implements IAuthoredDataSyncStore {
  private readonly driver: SqliteDriver;
  private readonly policy: IDataDistributionPolicy;
  private readonly maxBlobSize: number;
  private readonly authoredSubscribers = new Set<(entry: StoredBlob) => void>();
  // Per-author authoring clock: max authoredAt this store has assigned for each
  // author. Seeded lazily from persisted data so it survives restarts.
  private readonly lastAuthoredAt = new Map<AgentId, number>();

  constructor(
    driver: SqliteDriver,
    policy: IDataDistributionPolicy = new FullReplicationPolicy(),
    maxBlobSize: number = DEFAULT_MAX_BLOB_SIZE,
  ) {
    this.driver = driver;
    this.policy = policy;
    this.maxBlobSize = maxBlobSize;
    this.applyPragmas();
    migrate(this.driver);
  }

  store(blob: Blob, author: AgentId): Hash {
    if (blob.byteLength > this.maxBlobSize) {
      throw new Error(
        `Blob to be stored too large: ${blob.byteLength} > ${this.maxBlobSize}`,
      );
    }
    const hash = this.hash(blob);
    const authoredAt = this.nextAuthoredAt(author);
    // A duplicate blob keeps the timestamp it was first stored with, so
    // subscribers are notified with the canonical, persisted value.
    const canonicalAuthoredAt = this.put(hash, blob, author, authoredAt);
    for (const subscriber of this.authoredSubscribers) {
      subscriber({ hash, blob, author, authoredAt: canonicalAuthoredAt });
    }
    return hash;
  }

  accept(blob: Blob, author: AgentId, authoredAt: number): Hash | null {
    if (blob.byteLength > this.maxBlobSize) {
      return null;
    }
    if (!isValidAuthoredAt(authoredAt)) {
      return null;
    }
    const hash = this.hash(blob);
    if (!this.policy.willStore(author, hash)) {
      return null;
    }
    // Store the author's authoredAt as-is; never re-stamp locally.
    this.put(hash, blob, author, authoredAt);
    // A received blob can carry a timestamp past what this node assigned, so
    // the cached clock moves on and the next local blob does not land below it.
    this.advanceClock(author, authoredAt);
    return hash;
  }

  onAuthored(listener: (entry: StoredBlob) => void): () => void {
    this.authoredSubscribers.add(listener);
    return () => this.authoredSubscribers.delete(listener);
  }

  get(hash: Hash, author: AgentId): StoredBlob | undefined {
    const row = this.driver.all(
      `SELECT ${COLUMNS} FROM blob WHERE author = ? AND hash = ?`,
      [author, hash],
    )[0] as BlobRow | undefined;
    return row === undefined ? undefined : toStoredBlob(row);
  }

  getLastKnownByAuthor(author: AgentId): StoredBlob | undefined {
    const row = this.driver.all(
      `SELECT ${COLUMNS} FROM blob WHERE author = ?
       ORDER BY authored_at DESC, hash DESC LIMIT 1`,
      [author],
    )[0] as BlobRow | undefined;
    return row === undefined ? undefined : toStoredBlob(row);
  }

  getByAuthorSince(author: AgentId, since: number): StoredBlob[] {
    return this.select(
      `SELECT ${COLUMNS} FROM blob WHERE author = ? AND authored_at >= ?
       ORDER BY authored_at ASC, hash ASC`,
      [author, since],
    );
  }

  getByAuthorBefore(author: AgentId, before: number): StoredBlob[] {
    return this.select(
      `SELECT ${COLUMNS} FROM blob WHERE author = ? AND authored_at < ?
       ORDER BY authored_at ASC, hash ASC`,
      [author, before],
    );
  }

  getSince(since: number): StoredBlob[] {
    return this.select(
      `SELECT ${COLUMNS} FROM blob WHERE authored_at >= ?
       ORDER BY authored_at ASC, hash ASC`,
      [since],
    );
  }

  getBefore(before: number): StoredBlob[] {
    return this.select(
      `SELECT ${COLUMNS} FROM blob WHERE authored_at < ?
       ORDER BY authored_at ASC, hash ASC`,
      [before],
    );
  }

  /**
   * Close the underlying database connection.
   *
   * The store is unusable afterwards. Call this on shutdown so SQLite's
   * write-ahead log is checkpointed and file handles are released.
   */
  close(): void {
    this.driver.close();
  }

  private hash(blob: Blob): Hash {
    return blake2s(blob);
  }

  /**
   * The next authoring timestamp for `author`: the wall clock, clamped up to
   * the last one assigned so own blobs never land below a timestamp a peer has
   * already advanced past.
   */
  private nextAuthoredAt(author: AgentId): number {
    const previous =
      this.lastAuthoredAt.get(author) ??
      this.getLastKnownByAuthor(author)?.authoredAt ??
      0;
    const authoredAt = Math.max(Date.now(), previous);
    this.lastAuthoredAt.set(author, authoredAt);
    return authoredAt;
  }

  /**
   * Advance the cached clock for `author` if it is already cached. Uncached
   * authors stay uncached; a later `store` seeds them from held data.
   */
  private advanceClock(author: AgentId, authoredAt: number): void {
    const current = this.lastAuthoredAt.get(author);
    if (current !== undefined && authoredAt > current) {
      this.lastAuthoredAt.set(author, authoredAt);
    }
  }

  /**
   * Insert the blob unless `(author, hash)` is already held, and return the
   * timestamp persisted for the entry.
   *
   * A duplicate keeps the timestamp it was first stored with, so callers can
   * use the returned value as the canonical one (for `onAuthored` and thus
   * push) instead of the freshly assigned, unpersisted timestamp.
   */
  private put(
    hash: Hash,
    blob: Blob,
    author: AgentId,
    authoredAt: number,
  ): number {
    // Dedup by hash: hash → content is immutable, so a repeat put of the same
    // hash is a no-op. The author's authoredAt is stored as-is, never
    // re-stamped locally.
    this.driver.run(
      "INSERT OR IGNORE INTO blob (author, hash, blob, authored_at) VALUES (?, ?, ?, ?)",
      [author, hash, blob, authoredAt],
    );
    return this.persistedAuthoredAtForBlob(hash, author) ?? authoredAt;
  }

  private persistedAuthoredAtForBlob(
    hash: Hash,
    author: AgentId,
  ): number | undefined {
    const row = this.driver.all(
      "SELECT CAST(authored_at AS REAL) AS authored_at FROM blob WHERE author = ? AND hash = ?",
      [author, hash],
    )[0];
    const value = row?.["authored_at"];
    return typeof value === "number" ? value : undefined;
  }

  private select(sql: string, params: (string | number)[]): StoredBlob[] {
    const rows = this.driver.all(sql, params) as unknown as BlobRow[];
    return rows.map(toStoredBlob);
  }

  private applyPragmas(): void {
    // WAL keeps readers from blocking the writer and survives crashes; NORMAL
    // sync is the standard durability/speed trade-off for WAL. An in-memory
    // database ignores both.
    this.driver.exec("PRAGMA journal_mode = WAL");
    this.driver.exec("PRAGMA synchronous = NORMAL");
    this.driver.exec("PRAGMA busy_timeout = 5000");
  }
}
