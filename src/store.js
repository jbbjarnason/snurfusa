// All storage goes through createStore(db). `db` is a one-method SQL adapter:
//   db.all(sql, params) -> Promise<rows[]>
// D1 in functions/api/[[path]].js, node:sqlite in test/db-node.js.
// Schema: migrations/*.sql. Times are UTC ISO strings, durations whole seconds.
import { CHORES } from "./config.js";
import { aggregate, statsWindowStart } from "./stats.js";

const choreById = new Map(CHORES.map((c) => [c.id, c]));
const round1 = (n) => Math.round(n * 10) / 10;

export function entryOut(r) {
  const startMs = Date.parse(r.start);
  return {
    id: r.id,
    personId: r.person_id,
    kind: r.kind,
    chore: r.chore,
    choreName: r.chore ? (choreById.get(r.chore)?.name ?? r.chore) : null,
    note: r.note,
    start: r.start,
    end: new Date(startMs + r.seconds * 1000).toISOString(),
    minutes: round1(r.seconds / 60),
  };
}

const sessionOut = (r) => ({ personId: r.person_id, startedAt: r.started_at });

export function createStore(db, { now = () => new Date() } = {}) {
  const one = async (sql, params) => (await db.all(sql, params))[0] ?? null;
  const iso = () => now().toISOString();

  async function insertEntry({ personId, kind, chore = null, note = "", start, seconds }) {
    const r = await one(
      `INSERT INTO entries (person_id, kind, chore, note, start, seconds, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      [personId, kind, chore, note, start, seconds, iso()],
    );
    return entryOut(r);
  }

  return {
    listPeople: () => db.all("SELECT id, name FROM people ORDER BY id", []),
    async getPerson(id) {
      return one("SELECT id, name FROM people WHERE id = ?", [id]);
    },
    async renamePerson(id, name) {
      return one("UPDATE people SET name = ? WHERE id = ? RETURNING id, name", [name, id]);
    },

    async listSessions() {
      return (await db.all("SELECT * FROM sessions ORDER BY person_id", [])).map(sessionOut);
    },
    /** Start a person's clock; if it is already running, return the running one (alreadyRunning: true). */
    async startSession(personId) {
      const created = await one("INSERT INTO sessions (person_id, started_at) VALUES (?, ?) ON CONFLICT(person_id) DO NOTHING RETURNING *", [personId, iso()]);
      const r = created ?? (await one("SELECT * FROM sessions WHERE person_id = ?", [personId]));
      return { ...sessionOut(r), alreadyRunning: !created };
    },
    /** Stop the clock and turn it into an entry. null if it was not running. */
    async stopSession(personId) {
      const s = await one("DELETE FROM sessions WHERE person_id = ? RETURNING *", [personId]);
      if (!s) return null;
      const seconds = Math.max(0, Math.round((now().getTime() - Date.parse(s.started_at)) / 1000));
      return insertEntry({ personId, kind: "timer", start: s.started_at, seconds });
    },
    /** Throw a running clock away without an entry. */
    async cancelSession(personId) {
      return (await one("DELETE FROM sessions WHERE person_id = ? RETURNING *", [personId])) !== null;
    },

    async addBonus(personId, choreId) {
      const c = choreById.get(choreId);
      return insertEntry({ personId, kind: "bonus", chore: c.id, start: iso(), seconds: c.minutes * 60 });
    },
    /** Explicit entry (manual, or re-creating a deleted one: kind defaults to "manual"). */
    addManual: ({ personId, minutes, start, note, chore, kind }) =>
      insertEntry({ personId, kind: kind ?? "manual", chore: chore ?? null, note: note ?? "", start: start ?? iso(), seconds: Math.round(minutes * 60) }),

    async listEntries({ limit = 50, before, personId } = {}) {
      const where = [];
      const params = [];
      if (before) where.push("start < ?"), params.push(before);
      if (personId) where.push("person_id = ?"), params.push(personId);
      const sql = `SELECT * FROM entries ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY start DESC, id DESC LIMIT ?`;
      return (await db.all(sql, [...params, limit])).map(entryOut);
    },
    async getEntry(id) {
      const r = await one("SELECT * FROM entries WHERE id = ?", [id]);
      return r && entryOut(r);
    },
    /** patch: any of { personId, minutes, start, chore, note } (already validated). */
    async updateEntry(id, patch) {
      const sets = [];
      const params = [];
      const col = { personId: "person_id", start: "start", chore: "chore", note: "note" };
      for (const [k, c] of Object.entries(col)) {
        if (patch[k] !== undefined) sets.push(`${c} = ?`), params.push(patch[k]);
      }
      if (patch.minutes !== undefined) sets.push("seconds = ?"), params.push(Math.round(patch.minutes * 60));
      if (!sets.length) return this.getEntry(id);
      const r = await one(`UPDATE entries SET ${sets.join(", ")} WHERE id = ? RETURNING *`, [...params, id]);
      return r && entryOut(r);
    },
    /**
     * Delete an entry. With resume, a stopwatch entry puts its clock back to
     * running from the original start (undo of "Stop"), unless that person's
     * clock was started again meanwhile.
     */
    async deleteEntry(id, { resume = false } = {}) {
      const r = await one("DELETE FROM entries WHERE id = ? RETURNING *", [id]);
      if (!r) return null;
      let resumed = null;
      if (resume && r.kind === "timer") {
        const s = await one(
          "INSERT INTO sessions (person_id, started_at) VALUES (?, ?) ON CONFLICT(person_id) DO NOTHING RETURNING *",
          [r.person_id, r.start],
        );
        resumed = s && sessionOut(s);
      }
      return { deleted: entryOut(r), resumed };
    },

    async stats() {
      const at = now();
      const rows = await db.all("SELECT * FROM entries WHERE start >= ? ORDER BY start", [statsWindowStart(at)]);
      return aggregate(rows.map(entryOut), await this.listPeople(), at);
    },
  };
}
