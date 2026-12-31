// JSON API as a fetch-style handler: (Request, store) -> Response | null.
// Uses only web-standard APIs, so the same code can run in a Cloudflare Worker.
// Only /api/* reaches it on Pages; anything it does not know is a JSON 404.
import { CHORES } from "./config.js";
import { AccessError, accessEmail } from "./access.js";

const MAX_BODY = 10_000;
const MAX_MINUTES = 24 * 60;
const MAX_SECONDS = 7 * 24 * 3600; // only for re-creating a deleted entry exactly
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
const secondsVal = (v) => {
  if (!Number.isInteger(v) || v < 0 || v > MAX_SECONDS) throw bad(`seconds must be an integer 0..${MAX_SECONDS}`);
  return v;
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

// Behind Cloudflare Access a login may only touch its own clock and entries.
// Without Access (local dev) `me` is null and everything is allowed.
const own = (me, personId) => {
  if (me && personId !== me.id) throw new HttpError(403, "not_yours");
  return personId;
};
async function ownEntry(store, me, id) {
  const e = await store.getEntry(id);
  if (!e) throw new HttpError(404, "no such entry");
  own(me, e.personId);
  return e;
}

// Name for a newly linked person: the Google first name the app sends
// (URI-encoded, from /cdn-cgi/access/get-identity), else the email's local part.
function loginName(request, email) {
  let n = "";
  try {
    n = cleanText(decodeURIComponent(request.headers.get("x-snurfusa-name") || ""), 40, "name");
  } catch {
    n = "";
  }
  if (!n) n = email.split("@")[0].slice(0, 40);
  return n.charAt(0).toLocaleUpperCase("is") + n.slice(1);
}

/**
 * Who is asking, from Cloudflare Access (src/access.js: the verified Access
 * JWT, or Access's email header). A new email takes the first unlinked
 * person; when both are linked, any other email is not a member.
 * Returns { identity: false } when the request carries no Access data (local dev).
 */
async function whoami(request, store, opts) {
  let email;
  try {
    email = await accessEmail(request, opts);
  } catch (e) {
    if (e instanceof AccessError) throw new HttpError(401, "bad_token");
    throw e;
  }
  if (!email) return { identity: false, me: null };
  const me = (await store.personByEmail(email)) || (await store.claimPerson(email, loginName(request, email))) || (await store.personByEmail(email)); // last: a parallel first request linked it
  if (!me) throw new HttpError(403, "not_member");
  return { identity: true, me };
}

async function route(request, store, url, opts) {
  const method = request.method;
  const p = url.pathname.replace(/\/+$/, "").split("/").slice(2); // drop "", "api"

  if (method === "GET" && p[0] === "healthz" && p.length === 1) return json(200, { ok: true });

  const { identity, me } = await whoami(request, store, opts);

  // GET /api/state: everything the app shows, polled every few seconds (one request).
  if (method === "GET" && p[0] === "state" && p.length === 1) {
    const [people, running, stats] = await Promise.all([store.listPeople(), store.listSessions(), store.stats()]);
    // me: the logged-in person's id (null in local dev without Access).
    return json(200, { me: me?.id ?? null, identity, people, running, chores: CHORES, stats, serverTime: new Date().toISOString() });
  }

  if (p[0] === "people" && p.length === 1 && method === "GET") return json(200, await store.listPeople());
  if (p[0] === "people" && p.length === 2 && method === "PUT") {
    const id = await person(store, p[1]);
    const name = cleanText((await readJson(request)).name, 40, "name");
    if (!name) throw bad("name must not be empty");
    return json(200, await store.renamePerson(id, name));
  }
  // DELETE /api/people/:id/email: unlink a login (the next new login takes this person).
  if (p[0] === "people" && p.length === 3 && p[2] === "email" && method === "DELETE") {
    const id = await person(store, p[1]);
    return json(200, await store.unlinkPerson(id));
  }

  // /api/sessions/:personId/(start|stop) and DELETE /api/sessions/:personId
  if (p[0] === "sessions" && p.length >= 2) {
    const id = own(me, await person(store, p[1]));
    if (method === "POST" && p[2] === "start" && p.length === 3) return json(200, await store.startSession(id));
    if (method === "POST" && p[2] === "stop" && p.length === 3) {
      const r = await store.stopSession(id);
      if (!r) return json(409, { error: "clock is not running" });
      return json(r.entry ? 201 : 200, r); // { entry, tooShort }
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
      const personId = own(me, await person(store, b.personId));
      // Bonus: { personId, chore } — fixed minutes from the chore list.
      if (b.minutes === undefined && b.seconds === undefined) {
        if (!choreIds.has(b.chore)) throw bad("unknown chore");
        return json(201, await store.addBonus(personId, b.chore));
      }
      // Manual: { personId, minutes, start?, note?, chore?, kind?, seconds? }
      // kind + seconds let undo re-create a deleted entry exactly as it was.
      const seconds = b.seconds === undefined ? undefined : secondsVal(b.seconds);
      return json(
        201,
        await store.addManual({
          personId,
          minutes: seconds === undefined ? minutesVal(b.minutes) : undefined,
          seconds,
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
      await ownEntry(store, me, id);
      const b = await readJson(request);
      const patch = {};
      if (b.personId !== undefined) patch.personId = own(me, await person(store, b.personId));
      if (b.minutes !== undefined) patch.minutes = minutesVal(b.minutes);
      if (b.start !== undefined) patch.start = instant(b.start, "start");
      if (b.chore !== undefined) patch.chore = choreVal(b.chore);
      if (b.note !== undefined) patch.note = cleanText(b.note, 200, "note");
      const e = await store.updateEntry(id, patch);
      return e ? json(200, e) : json(404, { error: "no such entry" });
    }
    if (method === "DELETE") {
      await ownEntry(store, me, id);
      const r = await store.deleteEntry(id, { resume: url.searchParams.get("resume") === "1" });
      return r ? json(200, r) : json(404, { error: "no such entry" });
    }
  }

  if (method === "GET" && p[0] === "stats" && p.length === 1) return json(200, await store.stats());

  return json(404, { error: "not found" });
}

/** opts: { aud } (Access application AUD tag, checked when set), { fetchImpl } for tests. */
export async function handle(request, store, opts = {}) {
  const url = new URL(request.url);
  if (url.pathname !== "/api" && !url.pathname.startsWith("/api/")) return json(404, { error: "not found" });
  try {
    return await route(request, store, url, opts);
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { error: e.message });
    console.error(e);
    return json(500, { error: "internal error" });
  }
}
