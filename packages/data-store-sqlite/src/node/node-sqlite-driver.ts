import { DatabaseSync } from "node:sqlite";
import type { SqliteDriver, SqlRow, SqlValue } from "../driver.js";

/**
 * {@link SqliteDriver} backed by Node.js' built-in `node:sqlite` module.
 *
 * No native dependency and no rebuild step: the SQLite library ships with the
 * Node.js runtime. Requires Node.js >= 22.13, where `node:sqlite` is available
 * without the `--experimental-sqlite` flag.
 *
 * @example
 * ```ts
 * const driver = new NodeSqliteDriver("/var/lib/my-app/peerkit.sqlite");
 * ```
 */
export class NodeSqliteDriver implements SqliteDriver {
  private readonly db: DatabaseSync;
  private closed = false;

  /**
   * @param path Database file path, or `":memory:"` for a transient database.
   * The parent directory must exist.
   */
  constructor(path: string) {
    this.db = new DatabaseSync(path);
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  all(sql: string, params: SqlValue[] = []): SqlRow[] {
    return this.db.prepare(sql).all(...params);
  }

  run(sql: string, params: SqlValue[] = []): void {
    this.db.prepare(sql).run(...params);
  }

  close(): void {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }
}
