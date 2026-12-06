import { blake2s } from "@noble/hashes/blake2.js";
import type { IDataDistributionPolicy } from "@peerkit/api";
import type {
  IAuthoredDataSyncStore,
  StoredBlob,
} from "@peerkit/api/authored-data";
import { MemoryBlobStore } from "@peerkit/data-store";
import { describe, expect, test, vi } from "vitest";
import { SqliteBlobStore } from "../src/index.js";
import { NodeSqliteDriver } from "../src/node/index.js";

const blob = (text: string) => new TextEncoder().encode(text);
const agentA = "agent-a";
const agentB = "agent-b";

interface StoreOptions {
  policy?: IDataDistributionPolicy;
  maxBlobSize?: number;
}

interface StoreUnderTest extends IAuthoredDataSyncStore {
  close?: () => void;
}

/**
 * Contract every `IAuthoredDataSyncStore` implementation must satisfy.
 *
 * The same assertions run against the in-memory and the SQLite store, which
 * keeps the persisted implementation from drifting semantically.
 */
const implementations: {
  name: string;
  create: (options?: StoreOptions) => StoreUnderTest;
}[] = [
  {
    name: "MemoryBlobStore",
    create: (options = {}) =>
      new MemoryBlobStore(options.policy, options.maxBlobSize),
  },
  {
    name: "SqliteBlobStore",
    create: (options = {}) =>
      new SqliteBlobStore(
        new NodeSqliteDriver(":memory:"),
        options.policy,
        options.maxBlobSize,
      ),
  },
];

function withClock<T>(run: () => T): T {
  vi.useFakeTimers();
  try {
    return run();
  } finally {
    vi.useRealTimers();
  }
}

describe.each(implementations)("$name", ({ create }) => {
  test("store hashes the bytes and stamps the wall clock", () => {
    withClock(() => {
      vi.setSystemTime(1_000);
      const store = create();
      const bytes = blob("hello");
      const hash = store.store(bytes, agentA);

      expect(Array.from(hash)).toStrictEqual(Array.from(blake2s(bytes)));
      expect(store.get(hash, agentA)).toStrictEqual({
        hash,
        blob: bytes,
        author: agentA,
        authoredAt: 1_000,
      });
      store.close?.();
    });
  });

  test("authoredAt is monotonic per author", () => {
    withClock(() => {
      const store = create();
      vi.setSystemTime(1_000);
      store.store(blob("first"), agentA);
      vi.setSystemTime(500);
      store.store(blob("second"), agentA);

      expect(
        store.getByAuthorBefore(agentA, 2_000).map((b) => b.authoredAt),
      ).toStrictEqual([1_000, 1_000]);
      store.close?.();
    });
  });

  test("onAuthored fires only for authored blobs, until unsubscribed", () => {
    withClock(() => {
      vi.setSystemTime(1_000);
      const store = create();
      const seen: StoredBlob[] = [];
      const unsubscribe = store.onAuthored((entry) => seen.push(entry));

      store.store(blob("mine"), agentA);
      store.accept(blob("theirs"), agentB, 42);
      unsubscribe();
      store.store(blob("after"), agentA);

      expect(seen).toHaveLength(1);
      expect(seen[0]!.author).toBe(agentA);
      expect(seen[0]!.authoredAt).toBe(1_000);
      store.close?.();
    });
  });

  test("re-storing identical bytes keeps and announces the canonical time", () => {
    withClock(() => {
      const store = create();
      const announced: number[] = [];
      store.onAuthored((entry) => announced.push(entry.authoredAt));
      const bytes = blob("duplicate");

      vi.setSystemTime(1_000);
      store.store(bytes, agentA);
      vi.setSystemTime(2_000);
      store.store(bytes, agentA);

      expect(store.getSince(0).map((b) => b.authoredAt)).toStrictEqual([1_000]);
      // Subscribers — and therefore push — must see the persisted timestamp,
      // not the freshly assigned one.
      expect(announced).toStrictEqual([1_000, 1_000]);
      store.close?.();
    });
  });

  test("accept keeps the author's authoredAt as-is", () => {
    const store = create();
    const bytes = blob("from peer");
    const hash = store.accept(bytes, agentB, 42);

    expect(hash).not.toBeNull();
    expect(store.get(hash!, agentB)?.authoredAt).toBe(42);
    store.close?.();
  });

  test("accept declines an invalid authoredAt", () => {
    const store = create();
    for (const invalid of [Number.NaN, -1, 1.5, 2 ** 60]) {
      expect(store.accept(blob("bad timestamp"), agentB, invalid)).toBeNull();
    }
    expect(store.getSince(0)).toStrictEqual([]);
    store.close?.();
  });

  test("accepting a later timestamp advances the authoring clock", () => {
    withClock(() => {
      const store = create();
      vi.setSystemTime(1_000);
      store.store(blob("own early"), agentA);
      // Same agent, authored elsewhere (e.g. a second device).
      store.accept(blob("own from elsewhere"), agentA, 5_000);

      vi.setSystemTime(1_500);
      const hash = store.store(blob("own later"), agentA);
      expect(store.get(hash, agentA)?.authoredAt).toBe(5_000);
      store.close?.();
    });
  });

  test("accept returns null when the policy declines the blob", () => {
    const store = create({ policy: { willStore: () => false } });
    expect(store.accept(blob("not for me"), agentB, 1)).toBeNull();
    expect(store.getLastKnownByAuthor(agentB)).toBeUndefined();
    store.close?.();
  });

  test("store throws and accept returns null for oversized blobs", () => {
    const store = create({ maxBlobSize: 4 });
    expect(() => store.store(blob("too large"), agentA)).toThrow(/too large/);
    expect(store.accept(blob("too large"), agentB, 1)).toBeNull();
    store.close?.();
  });

  test("range queries are ascending, per author and across authors", () => {
    withClock(() => {
      const store = create();
      vi.setSystemTime(1);
      store.store(blob("a1"), agentA);
      vi.setSystemTime(2);
      store.store(blob("b2"), agentB);
      vi.setSystemTime(3);
      store.store(blob("a3"), agentA);

      expect(
        store.getByAuthorSince(agentA, 2).map((b) => b.authoredAt),
      ).toStrictEqual([3]);
      expect(
        store.getByAuthorBefore(agentA, 2).map((b) => b.authoredAt),
      ).toStrictEqual([1]);
      expect(
        store.getSince(2).map((b) => [b.author, b.authoredAt]),
      ).toStrictEqual([
        [agentB, 2],
        [agentA, 3],
      ]);
      expect(
        store.getBefore(2).map((b) => [b.author, b.authoredAt]),
      ).toStrictEqual([[agentA, 1]]);
      expect(store.getLastKnownByAuthor(agentA)?.authoredAt).toBe(3);
      store.close?.();
    });
  });

  test("identical bytes are stored once per author", () => {
    withClock(() => {
      vi.setSystemTime(1);
      const store = create();
      const bytes = blob("same");
      expect(store.store(bytes, agentA)).toStrictEqual(
        store.store(bytes, agentB),
      );

      expect(store.getByAuthorSince(agentA, 0)).toHaveLength(1);
      expect(store.getByAuthorSince(agentB, 0)).toHaveLength(1);
      expect(store.getSince(0)).toHaveLength(2);
      store.close?.();
    });
  });

  test("returned values are copies", () => {
    withClock(() => {
      vi.setSystemTime(1);
      const store = create();
      const bytes = blob("immutable");
      const hash = store.store(bytes, agentA);

      for (const fetched of [
        store.get(hash, agentA)!,
        store.getLastKnownByAuthor(agentA)!,
        store.getSince(0)[0]!,
        store.getByAuthorSince(agentA, 0)[0]!,
      ]) {
        fetched.blob[0] = 0xff;
        fetched.hash[0] = 0xff;
      }

      expect(store.get(hash, agentA)).toStrictEqual({
        hash: blake2s(bytes),
        blob: bytes,
        author: agentA,
        authoredAt: 1,
      });
      store.close?.();
    });
  });
});
