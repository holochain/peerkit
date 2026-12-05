/**
 * @packageDocumentation
 *
 * Node.js SQLite driver for `@peerkit/data-store-sqlite`, backed by the
 * built-in `node:sqlite` module.
 *
 * Importing this entry point is the only thing that ties the store to a
 * platform; the store itself is driver-agnostic.
 */
export { NodeSqliteDriver } from "./node-sqlite-driver.js";
