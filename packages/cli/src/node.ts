import { getFileSink } from "@logtape/file";
import { configure } from "@logtape/logtape";
import {
  AuthoredDataSync,
  FullReplicationPolicy,
} from "@peerkit/authored-data-pull";
import { startNode } from "@peerkit/peer-session";
import { defaultNodeListenAddrs } from "@peerkit/transport-libp2p-nodejs";
import type { Command } from "commander";
import { createWriteStream, mkdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";
import * as readline from "node:readline";
import { runNodeCommands } from "./commands.js";
import { logLevel } from "./logging.js";
import { FileAgentKeyStore } from "@peerkit/peerkit/node";

export function addNodeCommand(program: Command): void {
  program
    .command("node <relay-addrs...>")
    .description(
      "Start a peer node connected to the given relay address(es). Opens an interactive REPL.",
    )
    .option(
      "--listen <addrs>",
      "Comma-separated listen addresses (overrides transport defaults).",
    )
    .option(
      "--data <path>",
      "Path to the authored-data database file (defaults to the platform data dir).",
    )
    .option(
      "--epoch <ms>",
      "Epoch window in milliseconds for recent/historical sync (default: 1 day). Short values help observe blobs aging into the historical segment.",
    )
    .option(
      "--auto-sync",
      "Periodically pull from peers in the background. Off by default — use the `pull` command for manual, observable sync.",
    )
    .option(
      "--pull-interval <ms>",
      "Background auto-sync interval in milliseconds (default: 30000). --auto-sync has to be enabled for this to be effective.",
    )
    .action(
      async (
        relayAddrs: string[],
        opts: {
          listen?: string;
          identity?: string;
          data?: string;
          epoch?: string;
          autoSync?: boolean;
          pullInterval?: string;
        },
      ) => {
        // Create a temporary log file.
        const stderrLog = join(tmpdir(), `peerkit-${process.pid}.log`);
        // Pipe all outputs from stderr to the log file. That enables libraries
        // upstream from peerkit that log to stderr to be recorded in the file
        // too.
        const stderrStream = createWriteStream(stderrLog, { flags: "a" });
        process.stderr.write = (chunk: string | Uint8Array) =>
          stderrStream.write(chunk);

        await configure({
          sinks: {
            file: getFileSink(stderrLog, {
              // Do not block file stream, to allow everything else output to
              // stderr like the transport library's logs be written to the
              // file too.
              nonBlocking: true,
            }),
          },
          loggers: [
            { category: "peerkit", lowestLevel: logLevel, sinks: ["file"] },
            {
              category: ["peerkit", ""],
              lowestLevel: logLevel,
              sinks: ["file"],
            },
            {
              category: ["logtape", "meta"],
              lowestLevel: "warning",
              sinks: ["file"],
            },
          ],
        });

        const rl = readline.createInterface({
          input: process.stdin,
          output: process.stdout,
          prompt: "peerkit> ",
        });

        function printAbove(line: string): void {
          readline.cursorTo(process.stdout, 0);
          const timestamp = new Date().toISOString();
          console.log(`${timestamp} ${line}`);
          rl.prompt(true); // Redraw prompt
        }

        const addresses = opts.listen
          ? opts.listen.split(",").map((a) => a.trim())
          : defaultNodeListenAddrs;

        let epochDurationMs: number | undefined;
        if (opts.epoch !== undefined) {
          epochDurationMs = Number(opts.epoch);
          if (!Number.isInteger(epochDurationMs) || epochDurationMs <= 0) {
            console.error(
              `Invalid --epoch value: ${opts.epoch} (expected positive integer milliseconds)`,
            );
            process.exit(1);
          }
        }

        let pullIntervalMs = 30_000;
        if (opts.pullInterval !== undefined) {
          pullIntervalMs = Number(opts.pullInterval);
          if (!Number.isInteger(pullIntervalMs) || pullIntervalMs <= 0) {
            console.error(
              `Invalid --pull-interval value: ${opts.pullInterval} (expected positive integer milliseconds)`,
            );
            process.exit(1);
          }
        }

        // Authored data is persisted to SQLite so it survives restarts.
        // Precedence: --data flag, then $PEERKIT_DATA, then the platform data
        // dir. The parent directory is created if missing.
        const dataPath =
          opts.data ??
          process.env["PEERKIT_DATA"] ??
          join(defaultDataDir(), "peerkit", "data.sqlite");
        mkdirSync(dirname(dataPath), { recursive: true });
        const { SqliteBlobStore, NodeSqliteDriver } = await loadSqliteAdapter();
        const blobStore = new SqliteBlobStore(new NodeSqliteDriver(dataPath));
        const dataSync = new AuthoredDataSync(
          blobStore,
          new FullReplicationPolicy(),
          pullIntervalMs,
          epochDurationMs, // undefined falls back to the module default (1 day)
        );

        // Persist the node identity so its AgentId survives restarts. Precedence:
        // --identity flag, then $PEERKIT_IDENTITY, then the platform data dir.
        // Windows uses %LOCALAPPDATA% (its app data convention); elsewhere the XDG
        // data dir is used (macOS' "Application Support" path is deliberately avoided).
        const identityPath =
          opts.identity ??
          process.env["PEERKIT_IDENTITY"] ??
          join(defaultDataDir(), "peerkit", "identity.key");
        const agentKeyStore = new FileAgentKeyStore(identityPath);

        const session = await startNode({
          agentKeyStore,
          bootstrapRelays: relayAddrs,
          addresses,
          modules: [dataSync],
          callbacks: {
            onRelayConnected: (nodeId) => {
              printAbove(`[Connected to relay with ID]: ${nodeId}`);
            },
            onAddressesChanged: (addresses) => {
              printAbove(
                `[Addresses changed]: ${JSON.stringify(addresses, null, 4)}`,
              );
            },
            onAgentsReceived: (agentIds) => {
              for (const id of agentIds) {
                printAbove(`[Peer discovered]: ${id}`);
              }
            },
            onPeerConnected: (alias, agentId) => {
              printAbove(`[Peer connected]: ${alias}: ${agentId}`);
            },
            onPeerDisconnected: (alias) => {
              printAbove(`[Peer disconnected]: ${alias}`);
            },
            onMessageReceived: (alias, text) => {
              printAbove(`[Message from ${alias}]: ${text}`);
            },
          },
        });

        // The module auto-starts its periodic pull on registration. Unless the
        // operator opted into background auto-sync, halt the timer so `pull`
        // stays the only initiator — the responder side and manual pulls are
        // unaffected.
        if (!opts.autoSync) {
          await dataSync.stop();
        }

        // Guard prevents double-shutdown when exit/quit triggers rl.close(),
        // which fires the close event, which would otherwise call shutdown again.
        let shuttingDown = false;
        async function shutdownSession(): Promise<void> {
          if (shuttingDown) return;
          shuttingDown = true;
          rl.close();
          stderrStream.end();
          await session.shutdown();
          // Checkpoint the write-ahead log and release the database file.
          blobStore.close();
          process.exit(0);
        }

        // Startup output
        console.log();
        console.log(`Node session started with agent ID ${session.myAgentId}`);
        console.log(`Data store at ${dataPath}`);
        console.log(`Epoch window ${dataSync.epochDuration} ms`);
        console.log(
          `Auto-sync ${
            opts.autoSync
              ? `on, every ${pullIntervalMs} ms`
              : "off (use 'pull')"
          }`,
        );
        console.log(`Log file at ${stderrLog}`);
        console.log();
        rl.prompt();

        runNodeCommands(rl, session, dataSync, blobStore, shutdownSession);
      },
    );
}

const defaultDataDir = (): string => {
  if (process.platform === "win32") {
    return process.env["LOCALAPPDATA"] ?? join(homedir(), "AppData", "Local");
  }
  return process.env["XDG_DATA_HOME"] ?? join(homedir(), ".local", "share");
};

/**
 * Load the SQLite store and its Node.js driver on demand.
 *
 * Both entry points pull in `node:sqlite`, which is unavailable before Node.js
 * 22.13. Importing them lazily keeps the rest of the CLI — the relay command in
 * particular — runnable on older runtimes instead of crashing at module load.
 */
async function loadSqliteAdapter(): Promise<{
  SqliteBlobStore: typeof import("@peerkit/data-store-sqlite").SqliteBlobStore;
  NodeSqliteDriver: typeof import("@peerkit/data-store-sqlite/node").NodeSqliteDriver;
}> {
  try {
    const [{ SqliteBlobStore }, { NodeSqliteDriver }] = await Promise.all([
      import("@peerkit/data-store-sqlite"),
      import("@peerkit/data-store-sqlite/node"),
    ]);
    return { SqliteBlobStore, NodeSqliteDriver };
  } catch (error) {
    console.error(
      `Persisting authored data requires Node.js >= 22.13 (node:sqlite), but the SQLite adapter could not be loaded: ${error}`,
    );
    process.exit(1);
  }
}
