// All storage goes through createStore(db). `db` is a two-method SQL adapter:
//   db.all(sql, params)            -> Promise<rows[]>
//   db.batch([[sql, params], ...]) -> Promise<rows[][]>  (atomic: all or nothing)
// D1 in functions/api/[[path]].js, node:sqlite in test/db-node.js.
// Schema: migrations/*.sql. Times are UTC ISO strings, durations whole seconds.
import { CHORES } from "./config.js";
import { aggregate, statsWindowStart, streak } from "./stats.js";
import { dayKey } from "./time.js";

const choreById = new Map(CHORES.map((c) => [c.id, c]));
const round1 = (n) => Math.round(n * 10) / 10;

// Stopwatch runs shorter than this are not saved.
export const MIN_TIMER_SECONDS = 60;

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
    seconds: r.seconds,
  };
}

const sessionOut = (r) => ({ personId: r.person_id, startedAt: r.started_at });

// Streaks (current and longest) are counted within this many days back.
export const STREAK_DAYS = 400;

const personOut = (r) => r && { id: r.id, name: r.name, linked: !!r.linked };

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
    // `linked`: whether a login email is tied to the person (the email itself is never sent out).
    listPeople: async () => (await db.all("SELECT id, name, email IS NOT NULL AS linked FROM people ORDER BY id", [])).map(personOut),
    async getPerson(id) {
      return personOut(await one("SELECT id, name, email IS NOT NULL AS linked FROM people WHERE id = ?", [id]));
    },
    async renamePerson(id, name) {
      return personOut(await one("UPDATE people SET name = ? WHERE id = ? RETURNING id, name, email IS NOT NULL AS linked", [name, id]));
    },
    async personByEmail(email) {
      return personOut(await one("SELECT id, name, 1 AS linked FROM people WHERE email = ?", [email]));
    },
    /**
     * Link a new login to the first person without one, naming them `name`.
     * One statement, so two first logins at once can't take the same person.
     * Returns null when everyone is linked already.
     */
    async claimPerson(email, name) {
      return personOut(
        await one(
          `UPDATE people SET email = ?, name = ?
           WHERE id = (SELECT MIN(id) FROM people WHERE email IS NULL)
             AND NOT EXISTS (SELECT 1 FROM people WHERE email = ?)
           RETURNING id, name, 1 AS linked`,
          [email, name, email],
        ),
      );
    },
    /** Free a person for the next new login (entries stay on the person). */
    async unlinkPerson(id) {
      return personOut(await one("UPDATE people SET email = NULL WHERE id = ? RETURNING id, name, 0 AS linked", [id]));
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
    /**
     * Stop the clock. Atomic: the entry is made from the session row in the
     * same batch that deletes it, so two phones stopping at once give one entry.
     * Returns null if it was not running, else { entry, tooShort } where entry
     * is null when the run was under MIN_TIMER_SECONDS (nothing is saved).
     */
    async stopSession(personId) {
      const t = iso();
      const secs = "CAST(ROUND((julianday(?) - julianday(started_at)) * 86400) AS INTEGER)";
      const [inserted, deleted] = await db.batch([
        [
          `INSERT INTO entries (person_id, kind, chore, note, start, seconds, created_at)
           SELECT person_id, 'timer', NULL, '', started_at, ${secs}, ?
           FROM sessions WHERE person_id = ? AND ${secs} >= ?
           RETURNING *`,
          [t, t, personId, t, MIN_TIMER_SECONDS],
        ],
        ["DELETE FROM sessions WHERE person_id = ? RETURNING *", [personId]],
      ]);
      if (!deleted.length) return null;
      return { entry: inserted[0] ? entryOut(inserted[0]) : null, tooShort: !inserted.length };
    },
    /** Throw a running clock away without an entry. */
    async cancelSession(personId) {
      return (await one("DELETE FROM sessions WHERE person_id = ? RETURNING *", [personId])) !== null;
    },

    async addBonus(personId, choreId) {
      const c = choreById.get(choreId);
      return insertEntry({ personId, kind: "bonus", chore: c.id, start: iso(), seconds: c.minutes * 60 });
    },
    /** Explicit entry (manual, or re-creating a deleted one). Give minutes or exact seconds. */
    addManual: ({ personId, minutes, seconds, start, note, chore, kind }) =>
      insertEntry({ personId, kind: kind ?? "manual", chore: chore ?? null, note: note ?? "", start: start ?? iso(), seconds: seconds ?? Math.round(minutes * 60) }),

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
     * running from the entry's start (undo of "Stop"), in the same atomic
     * batch. If that person's clock was started again meanwhile, the running
     * clock is moved back to the entry's start, so no time is lost.
     */
    async deleteEntry(id, { resume = false } = {}) {
      const del = ["DELETE FROM entries WHERE id = ? RETURNING *", [id]];
      if (!resume) {
        const [rows] = await db.batch([del]);
        return rows[0] ? { deleted: entryOut(rows[0]), resumed: null } : null;
      }
      const [resumed, rows] = await db.batch([
        [
          `INSERT INTO sessions (person_id, started_at)
           SELECT person_id, start FROM entries WHERE id = ? AND kind = 'timer'
           ON CONFLICT(person_id) DO UPDATE SET started_at = MIN(sessions.started_at, excluded.started_at)
           RETURNING *`,
          [id],
        ],
        del,
      ]);
      if (!rows[0]) return null;
      return { deleted: entryOut(rows[0]), resumed: resumed[0] ? sessionOut(resumed[0]) : null };
    },

    async stats() {
      const at = now();
      const [rows, people, hours] = await Promise.all([
        db.all("SELECT * FROM entries WHERE start >= ? ORDER BY start", [statsWindowStart(at)]),
        this.listPeople(),
        // Distinct UTC hours with at least a minute logged: small, and enough
        // to bucket into days in any whole-hour time zone. Only the last
        // STREAK_DAYS, so a poll doesn't scan the whole history.
        db.all("SELECT DISTINCT substr(start, 1, 13) AS h FROM entries WHERE seconds >= 60 AND start >= ?", [
          new Date(at.getTime() - STREAK_DAYS * 86400e3).toISOString(),
        ]),
      ]);
      const out = aggregate(rows.map(entryOut), people, at);
      out.streak = streak(hours.map((r) => dayKey(`${r.h}:00:00Z`)), out.today);
      return out;
    },
  };
}
