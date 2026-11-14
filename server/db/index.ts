import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { migrations } from "./migrations.js";
export type Db = Database.Database;
/**
 * Low-level opener for fixtures and tools. Runtime callers must acquire the
 * data-directory lock before opening/migrating; buildApp owns that lifecycle.
 */
export function openDb(path: string): Db {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    db.exec(
      "CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
    );
    for (const m of migrations)
      db.transaction(() => {
        if (
          !db
            .prepare("SELECT 1 FROM schema_migrations WHERE version=?")
            .get(m.version)
        ) {
          db.exec(m.sql);
          db.prepare("INSERT INTO schema_migrations VALUES(?,?)").run(
            m.version,
            new Date().toISOString(),
          );
        }
      }).immediate();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
export const now = () => new Date().toISOString();
export const immediate = <T>(db: Db, fn: () => T): T =>
  db.transaction(fn).immediate();
