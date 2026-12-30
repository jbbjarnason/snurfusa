// JSON API as a fetch-style handler: (Request, store) -> Response | null.
// Uses only web-standard APIs, so the same code can run in a Cloudflare Worker.
// Returns null for paths it does not own (static files are served elsewhere).
import { CHORES } from "./config.js";

const MAX_BODY = 10_000;
const MAX_MINUTES = 24 * 60;
const choreIds = new Set(CHORES.map((c) => c.id));

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (msg) => new HttpError(400, msg);

export const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError(413, "body too large");
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) throw 0;
    return v;
  } catch {
    throw bad("body must be a JSON object");
  }
}

// ---- validators (each returns the clean value or throws 400) ----
const cleanText = (v, max, field) => {
  if (typeof v !== "string") throw bad(`${field} must be a string`);
  // Strip control characters; the UI always renders text with textContent.
  const s = v.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (s.length > max) throw bad(`${field} is longer than ${max} characters`);
  return s;
};
const intId = (v, field) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw bad(`${field} must be a positive integer`);
  return n;
};
const minutesVal = (v) => {
  const n = typeof v === "number" ? v : NaN;
  if (!Number.isFinite(n) || n < 0 || n > MAX_MINUTES) throw bad(`minutes must be a number 0..${MAX_MINUTES}`);
  return n;
};
const instant = (v, field) => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  if (!Number.isFinite(t) || t < Date.parse("2020-01-01") || t > Date.now() + 366 * 864e5) throw bad(`${field} must be an ISO date-time`);
  return new Date(t).toISOString();
};
const choreVal = (v) => {
  if (v === null) return null;
  if (!choreIds.has(v)) throw bad("unknown chore");
  return v;
};

const kindVal = (v) => {
  if (!["timer", "bonus", "manual"].includes(v)) throw bad("kind must be timer, bonus or manual");
  return v;
};

async function person(store, v) {
  const id = intId(v, "personId");
  if (!(await store.getPerson(id))) throw new HttpError(404, "no such person");
  return id;
}

async function route(request, store, url) {
  const method = request.method;
  const p = url.pathname.replace(/\/+$/, "").split("/").slice(2); // drop "", "api"

  // GET /api/state — everything the clock screen needs, polled every few seconds.
  if (method === "GET" && p[0] === "state" && p.length === 1) {
    const [people, running] = await Promise.all([store.listPeople(), store.listSessions()]);
    return json(200, { people, running, chores: CHORES, serverTime: new Date().toISOString() });
  }

  if (p[0] === "people" && p.length === 1 && method === "GET") return json(200, await store.listPeople());
  if (p[0] === "people" && p.length === 2 && method === "PUT") {
    const id = await person(store, p[1]);
    const name = cleanText((await readJson(request)).name, 40, "name");
    if (!name) throw bad("name must not be empty");
    return json(200, await store.renamePerson(id, name));
  }

  // /api/sessions/:personId/(start|stop) and DELETE /api/sessions/:personId
  if (p[0] === "sessions" && p.length >= 2) {
    const id = await person(store, p[1]);
    if (method === "POST" && p[2] === "start" && p.length === 3) return json(200, await store.startSession(id));
    if (method === "POST" && p[2] === "stop" && p.length === 3) {
      const entry = await store.stopSession(id);
      return entry ? json(201, entry) : json(409, { error: "clock is not running" });
    }
    if (method === "DELETE" && p.length === 2) return json(200, { cancelled: await store.cancelSession(id) });
  }

  if (p[0] === "entries" && p.length === 1) {
    if (method === "GET") {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
      const before = url.searchParams.get("before");
      const pid = url.searchParams.get("personId");
      return json(200, await store.listEntries({ limit, before: before ? instant(before, "before") : undefined, personId: pid ? intId(pid, "personId") : undefined }));
    }
    if (method === "POST") {
      const b = await readJson(request);
      const personId = await person(store, b.personId);
      // Bonus: { personId, chore } — fixed minutes from the chore list.
      if (b.minutes === undefined) {
        if (!choreIds.has(b.chore)) throw bad("unknown chore");
        return json(201, await store.addBonus(personId, b.chore));
      }
      // Manual: { personId, minutes, start?, note?, chore?, kind? } (kind lets undo re-create a deleted entry as it was)
      return json(
        201,
        await store.addManual({
          personId,
          minutes: minutesVal(b.minutes),
          start: b.start === undefined ? undefined : instant(b.start, "start"),
          note: b.note === undefined ? "" : cleanText(b.note, 200, "note"),
          chore: b.chore === undefined ? null : choreVal(b.chore),
          kind: b.kind === undefined ? undefined : kindVal(b.kind),
        }),
      );
    }
  }

  if (p[0] === "entries" && p.length === 2) {
    const id = intId(p[1], "id");
    if (method === "GET") {
      const e = await store.getEntry(id);
      return e ? json(200, e) : json(404, { error: "no such entry" });
    }
    if (method === "PATCH") {
      const b = await readJson(request);
      const patch = {};
      if (b.personId !== undefined) patch.personId = await person(store, b.personId);
      if (b.minutes !== undefined) patch.minutes = minutesVal(b.minutes);
      if (b.start !== undefined) patch.start = instant(b.start, "start");
      if (b.chore !== undefined) patch.chore = choreVal(b.chore);
      if (b.note !== undefined) patch.note = cleanText(b.note, 200, "note");
      const e = await store.updateEntry(id, patch);
      return e ? json(200, e) : json(404, { error: "no such entry" });
    }
    if (method === "DELETE") {
      const r = await store.deleteEntry(id, { resume: url.searchParams.get("resume") === "1" });
      return r ? json(200, r) : json(404, { error: "no such entry" });
    }
  }

  if (method === "GET" && p[0] === "stats" && p.length === 1) return json(200, await store.stats());

  return json(404, { error: "not found" });
}

export async function handle(request, store) {
  const url = new URL(request.url);
  if (url.pathname === "/healthz") return json(200, { ok: true });
  if (!url.pathname.startsWith("/api/")) return null;
  try {
    return await route(request, store, url);
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { error: e.message });
    console.error(e);
    return json(500, { error: "internal error" });
  }
}
