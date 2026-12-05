import type { SqliteDriver } from "./driver.js";

/**
 * Current schema version, tracked in SQLite's `PRAGMA user_version`.
 */
export const SCHEMA_VERSION = 1;

/**
 * Ordered schema migrations. Index `i` upgrades the database from version `i`
 * to `i + 1`. Never edit a released migration — append a new one.
 */
const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE IF NOT EXISTS blob (
    author      TEXT    NOT NULL,
    hash        BLOB    NOT NULL,
    blob        BLOB    NOT NULL,
    authored_at INTEGER NOT NULL,
    PRIMARY KEY (author, hash)
  );

  CREATE INDEX IF NOT EXISTS blob_by_author_authored_at
    ON blob (author, authored_at);

  CREATE INDEX IF NOT EXISTS blob_by_authored_at
    ON blob (authored_at);
  `,
];

/**
 * Bring the database up to {@link SCHEMA_VERSION}.
 *
 * Each pending migration runs in its own transaction together with the
 * `user_version` bump, so an interrupted upgrade leaves the database at the
 * last fully applied version. Being already current is a no-op, which makes
 * this safe to call on every construction (and therefore on every restart).
 *
 * @throws if the database was written by a newer schema version
 */
export function migrate(driver: SqliteDriver): void {
  const versionRow = driver.all("PRAGMA user_version")[0];
  const current = Number(versionRow?.["user_version"] ?? 0);

  if (current > SCHEMA_VERSION) {
    throw new Error(
      `Database schema version ${current} is newer than supported version ${SCHEMA_VERSION}`,
    );
  }

  for (let version = current; version < SCHEMA_VERSION; version++) {
    const migration = MIGRATIONS[version];
    if (migration === undefined) {
      throw new Error(`Missing migration for schema version ${version}`);
    }
    driver.exec("BEGIN");
    try {
      driver.exec(migration);
      driver.exec(`PRAGMA user_version = ${version + 1}`);
      driver.exec("COMMIT");
    } catch (error) {
      driver.exec("ROLLBACK");
      throw error;
    }
  }
}
