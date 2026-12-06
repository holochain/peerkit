import { reset } from "@logtape/logtape";
import { SqliteBlobStore } from "@peerkit/data-store-sqlite";
import { NodeSqliteDriver } from "@peerkit/data-store-sqlite/node";
import { MemoryAgentKeyStore, setupTestLogger } from "@peerkit/test-utils";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createTestNode } from "./util.js";

beforeEach(setupTestLogger);
afterEach(reset);

test("Authored data survives a restart and is still served to peers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peerkit-restart-"));
  const dbPath = join(dir, "data.sqlite");
  const enc = (s: string) => new TextEncoder().encode(s);
  // One identity across the restart, so the restored node is the same agent.
  const agentKeyStore = new MemoryAgentKeyStore();
  const authored = enc("authored before restart");

  try {
    const firstStore = new SqliteBlobStore(new NodeSqliteDriver(dbPath));
    const before = await createTestNode({
      id: "node-a",
      store: firstStore,
      agentKeyStore,
    });
    const agentId = before.node.ownAgentId;
    const hash = before.dataSync.store(authored);
    await before.shutDown();
    firstStore.close();

    // Restart: new node, new store instance, same database file and identity.
    const restoredStore = new SqliteBlobStore(new NodeSqliteDriver(dbPath));
    const after = await createTestNode({
      id: "node-a",
      store: restoredStore,
      agentKeyStore,
    });
    expect(after.node.ownAgentId).toBe(agentId);
    expect(after.dataSync.get(hash, agentId)!.blob).toStrictEqual(authored);

    // A peer that never saw the data can still pull it from the restarted node.
    const peer = await createTestNode({ id: "node-b" });
    await peer.node.transport.connect(after.nodeAddresses);
    await peer.dataSync.pullFromAllPeers();
    expect(peer.store.get(hash, agentId)!.blob).toStrictEqual(authored);

    await peer.shutDown();
    await after.shutDown();
    restoredStore.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
