// Test-only adapter: node:sqlite in memory, same interface as the D1 adapter
// in functions/api/[[path]].js, with the real migrations/ applied.
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const MIGRATIONS = new URL("../migrations/", import.meta.url);

export function openTestDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
  }
  const all = (sql, params = []) => db.prepare(sql).all(...params).map((r) => ({ ...r }));
  return {
    all: async (sql, params) => all(sql, params),
    // Same contract as D1's batch(): one transaction, all or nothing.
    batch: async (statements) => {
      db.exec("BEGIN");
      try {
        const out = statements.map(([sql, params]) => all(sql, params));
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}
