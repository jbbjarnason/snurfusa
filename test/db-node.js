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
  return {
    all: async (sql, params = []) => db.prepare(sql).all(...params).map((r) => ({ ...r })),
  };
}
