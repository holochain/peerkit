import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blake2s } from "@noble/hashes/blake2.js";
import type { AgentId, IDataDistributionPolicy } from "@peerkit/api";
import { afterEach, expect, test, vi } from "vitest";
import { SqliteBlobStore } from "../src/index.js";
import { NodeSqliteDriver } from "../src/node/index.js";

const blob = (text: string) => new TextEncoder().encode(text);

const agentA: AgentId = "agent-a";
const agentB: AgentId = "agent-b";

// Track temp dirs so the database files are cleaned up after each test.
let tempDirs: string[] = [];

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "peerkit-data-store-sqlite-"));
  tempDirs.push(dir);
  return join(dir, "blobs.sqlite");
}

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
  vi.useRealTimers();
});

test("store hashes the blob and assigns the current time as authoredAt", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const store = new SqliteBlobStore(new NodeSqliteDriver(":memory:"));

  const bytes = blob("hello");
  const hash = store.store(bytes, agentA);

  expect(Array.from(hash)).toStrictEqual(Array.from(blake2s(bytes)));
  expect(store.get(hash, agentA)).toStrictEqual({
    hash,
    blob: bytes,
    author: agentA,
    authoredAt: 1_000,
  });
  store.close();
});

test("store keeps authoredAt monotonic per author, even if the clock goes back", () => {
  vi.useFakeTimers();
  const store = new SqliteBlobStore(new NodeSqliteDriver(":memory:"));

  vi.setSystemTime(1_000);
  store.store(blob("first"), agentA);
  vi.setSystemTime(500);
  store.store(blob("second"), agentA);
  // A different author has its own clock.
  store.store(blob("third"), agentB);

  expect(
    store.getByAuthorBefore(agentA, 2_000).map((b) => b.authoredAt),
  ).toStrictEqual([1_000, 1_000]);
  expect(
    store.getByAuthorBefore(agentB, 2_000).map((b) => b.authoredAt),
  ).toStrictEqual([500]);
  store.close();
});

test("onAuthored fires for locally authored blobs and not for accepted ones", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const store = new SqliteBlobStore(new NodeSqliteDriver(":memory:"));
  const seen: unknown[] = [];
  const unsubscribe = store.onAuthored((entry) => seen.push(entry));

  const bytes = blob("authored");
  store.store(bytes, agentA);
  store.accept(blob("received"), agentB, 42);

  expect(seen).toStrictEqual([
    { hash: blake2s(bytes), blob: bytes, author: agentA, authoredAt: 1_000 },
  ]);

  unsubscribe();
  store.store(blob("after unsubscribe"), agentA);
  expect(seen).toHaveLength(1);
  store.close();
});

test("accept keeps the author's authoredAt instead of re-stamping it", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const store = new SqliteBlobStore(new NodeSqliteDriver(":memory:"));

  const bytes = blob("from peer");
  const hash = store.accept(bytes, agentB, 42);

  expect(hash).not.toBeNull();
  expect(store.get(hash!, agentB)?.authoredAt).toBe(42);
  store.close();
});

test("accept declines blobs the distribution policy rejects", () => {
  const denyAll: IDataDistributionPolicy = { willStore: () => false };
  const store = new SqliteBlobStore(new NodeSqliteDriver(":memory:"), denyAll);

  const bytes = blob("denied");
  expect(store.accept(bytes, agentB, 42)).toBeNull();
  expect(store.get(blake2s(bytes), agentB)).toBeUndefined();
  store.close();
});

test("store throws and accept returns null for oversized blobs", () => {
  const store = new SqliteBlobStore(
    new NodeSqliteDriver(":memory:"),
    undefined,
    4,
  );

  expect(() => store.store(blob("too large"), agentA)).toThrow(/too large/);
  expect(store.accept(blob("too large"), agentB, 42)).toBeNull();
  store.close();
});

test("getByAuthorSince and getByAuthorBefore split an author's timeline", () => {
  vi.useFakeTimers();
  const store = new SqliteBlobStore(new NodeSqliteDriver(":memory:"));

  vi.setSystemTime(1);
  const early = store.store(blob("early"), agentA);
  vi.setSystemTime(2);
  const middle = store.store(blob("middle"), agentA);
  vi.setSystemTime(3);
  const late = store.store(blob("late"), agentA);

  expect(store.getByAuthorSince(agentA, 2).map((b) => b.hash)).toStrictEqual([
    middle,
    late,
  ]);
  expect(store.getByAuthorBefore(agentA, 2).map((b) => b.hash)).toStrictEqual([
    early,
  ]);
  expect(store.getByAuthorSince(agentA, 3).map((b) => b.hash)).toStrictEqual([
    late,
  ]);
  store.close();
});

test("getSince and getBefore span all authors, ascending by authoredAt", () => {
  vi.useFakeTimers();
  const store = new SqliteBlobStore(new NodeSqliteDriver(":memory:"));

  vi.setSystemTime(1);
  store.store(blob("a1"), agentA);
  vi.setSystemTime(2);
  store.store(blob("b2"), agentB);
  vi.setSystemTime(3);
  store.store(blob("a3"), agentA);

  expect(store.getSince(2).map((b) => [b.author, b.authoredAt])).toStrictEqual([
    [agentB, 2],
    [agentA, 3],
  ]);
  expect(store.getBefore(2).map((b) => [b.author, b.authoredAt])).toStrictEqual(
    [[agentA, 1]],
  );
  store.close();
});

test("identical blobs are stored once per author", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1);
  const store = new SqliteBlobStore(new NodeSqliteDriver(":memory:"));

  const bytes = blob("hello");
  const hashA = store.store(bytes, agentA);
  const hashB = store.store(bytes, agentB);

  expect(hashA).toStrictEqual(hashB);
  expect(store.getByAuthorSince(agentA, 0)).toHaveLength(1);
  expect(store.getByAuthorSince(agentB, 0)).toHaveLength(1);
  expect(store.getSince(0)).toHaveLength(2);
  store.close();
});

test("getLastKnownByAuthor returns undefined for an unknown author", () => {
  const store = new SqliteBlobStore(new NodeSqliteDriver(":memory:"));
  expect(store.getLastKnownByAuthor("nobody")).toBeUndefined();
  store.close();
});

test("returned blobs are copies and cannot corrupt the store", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1);
  const store = new SqliteBlobStore(new NodeSqliteDriver(":memory:"));
  const bytes = blob("immutable");
  const hash = store.store(bytes, agentA);

  const fetched = store.get(hash, agentA)!;
  fetched.blob[0] = 0xff;
  fetched.hash[0] = 0xff;

  expect(store.get(hash, agentA)).toStrictEqual({
    hash: blake2s(bytes),
    blob: bytes,
    author: agentA,
    authoredAt: 1,
  });
  store.close();
});

test("data, authoredAt and the authoring clock survive a restart", () => {
  vi.useFakeTimers();
  const path = tempDbPath();

  vi.setSystemTime(1_000);
  const first = new SqliteBlobStore(new NodeSqliteDriver(path));
  const earlyHash = first.store(blob("early"), agentA);
  vi.setSystemTime(2_000);
  const lateHash = first.store(blob("late"), agentA);
  first.close();

  // Reopen the same database file: everything is still there.
  const second = new SqliteBlobStore(new NodeSqliteDriver(path));
  expect(second.get(earlyHash, agentA)?.authoredAt).toBe(1_000);
  expect(second.getLastKnownByAuthor(agentA)?.hash).toStrictEqual(lateHash);
  expect(second.getSince(1_500).map((b) => b.hash)).toStrictEqual([lateHash]);

  // The clock is seeded from persisted data: even with a wall clock that went
  // backwards, the next authored blob cannot land below the last one.
  vi.setSystemTime(500);
  const nextHash = second.store(blob("after restart"), agentA);
  expect(second.get(nextHash, agentA)?.authoredAt).toBe(2_000);
  second.close();

  // Reopening again must not duplicate rows or lose the clock.
  const third = new SqliteBlobStore(new NodeSqliteDriver(path));
  expect(third.getSince(0)).toHaveLength(3);
  third.close();
});

test("re-accepting a known blob after restart is a no-op", () => {
  const path = tempDbPath();
  const bytes = blob("from peer");

  const first = new SqliteBlobStore(new NodeSqliteDriver(path));
  const hash = first.accept(bytes, agentB, 42);
  first.close();

  const second = new SqliteBlobStore(new NodeSqliteDriver(path));
  expect(second.accept(bytes, agentB, 42)).toStrictEqual(hash);
  expect(second.getSince(0)).toHaveLength(1);
  // Deduplication keeps the first stored timestamp.
  expect(second.get(hash!, agentB)?.authoredAt).toBe(42);
  second.close();
});

test("reads survive an out-of-range authored_at written by another writer", () => {
  const path = tempDbPath();
  const driver = new NodeSqliteDriver(path);
  const store = new SqliteBlobStore(driver);
  const bytes = blob("weird");
  driver.run(
    "INSERT INTO blob (author, hash, blob, authored_at) VALUES (?, ?, ?, ?)",
    [agentB, blake2s(bytes), bytes, 2n ** 62n],
  );

  expect(store.getSince(0)).toHaveLength(1);
  expect(store.getByAuthorSince(agentB, 0)).toHaveLength(1);
  expect(store.getLastKnownByAuthor(agentB)).toBeDefined();
  store.close();
});
