import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { handle } from "../src/api.js";
import { createStore } from "../src/store.js";
import { openTestDb } from "./db-node.js";
import { streak } from "../src/stats.js";
import { addDays, dayKey, mondayOf } from "../src/time.js";

// A store on an in-memory database with a clock the test controls.
let clock;
let store;
const at = (iso) => (clock = new Date(iso));
const later = (minutes) => (clock = new Date(clock.getTime() + minutes * 60_000));

async function call(method, path, body, headers = {}) {
  const init = { method, headers: { "content-type": "application/json", ...headers } };
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  const res = await handle(new Request(`http://test${path}`, init), store);
  return { status: res.status, body: await res.json() };
}

beforeEach(async () => {
  at("2026-12-30T12:00:00Z"); // a Wednesday
  store = createStore(openTestDb(), { now: () => clock });
});

describe("people and state", () => {
  test("defaults, chores, rename, validation", async () => {
    const s = await call("GET", "/api/state");
    assert.equal(s.status, 200);
    assert.deepEqual(s.body.people, [{ id: 1, name: "Jón", linked: false }, { id: 2, name: "Maki", linked: false }]);
    assert.equal(s.body.me, null); // no Access header: local dev
    assert.equal(s.body.identity, false);
    assert.equal(s.body.chores.length, 6);
    assert.ok(s.body.chores.every((c) => c.minutes === 5));
    assert.deepEqual(s.body.running, []);
    assert.equal(s.body.stats.today, "2026-12-30"); // stats ride along with state

    assert.deepEqual((await call("PUT", "/api/people/2", { name: "  Gunna " })).body, { id: 2, name: "Gunna", linked: false });
    // Markup is stored as plain text; the UI never renders it as HTML.
    assert.equal((await call("PUT", "/api/people/1", { name: "<b>Jón</b>" })).body.name, "<b>Jón</b>");
    assert.equal((await call("PUT", "/api/people/1", { name: "" })).status, 400);
    assert.equal((await call("PUT", "/api/people/1", { name: "x".repeat(41) })).status, 400);
    assert.equal((await call("PUT", "/api/people/1", { name: 5 })).status, 400);
    assert.equal((await call("PUT", "/api/people/9", { name: "Enginn" })).status, 404);
    assert.equal((await call("PUT", "/api/people/1", "{nope")).status, 400);
  });
});

describe("stopwatch", () => {
  test("start, stop creates an entry, survives as server state", async () => {
    const start = await call("POST", "/api/sessions/1/start");
    assert.deepEqual(start.body, { personId: 1, startedAt: "2026-12-30T12:00:00.000Z", alreadyRunning: false });

    later(3);
    // Starting again (e.g. from the other phone) keeps the original start.
    const again = (await call("POST", "/api/sessions/1/start")).body;
    assert.equal(again.startedAt, "2026-12-30T12:00:00.000Z");
    assert.equal(again.alreadyRunning, true);
    assert.deepEqual((await call("GET", "/api/state")).body.running, [{ personId: 1, startedAt: "2026-12-30T12:00:00.000Z" }]);

    later(27.5);
    const stop = await call("POST", "/api/sessions/1/stop");
    assert.equal(stop.status, 201);
    assert.equal(stop.body.tooShort, false);
    const e = stop.body.entry;
    assert.equal(e.kind, "timer");
    assert.equal(e.personId, 1);
    assert.equal(e.minutes, 30.5);
    assert.equal(e.seconds, 1830);
    assert.equal(e.start, "2026-12-30T12:00:00.000Z");
    assert.equal(e.end, "2026-12-30T12:30:30.000Z");

    assert.deepEqual((await call("GET", "/api/state")).body.running, []);
    assert.equal((await call("POST", "/api/sessions/1/stop")).status, 409);
    assert.equal((await call("POST", "/api/sessions/7/start")).status, 404);
  });

  test("a run under one minute is not saved", async () => {
    await call("POST", "/api/sessions/1/start");
    later(59 / 60);
    const r = await call("POST", "/api/sessions/1/stop");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { entry: null, tooShort: true });
    assert.deepEqual((await call("GET", "/api/state")).body.running, []);
    assert.deepEqual((await call("GET", "/api/entries")).body, []);
    // exactly one minute is kept
    await call("POST", "/api/sessions/1/start");
    later(1);
    assert.equal((await call("POST", "/api/sessions/1/stop")).body.entry.minutes, 1);
  });

  test("two phones stopping at once give exactly one entry", async () => {
    await call("POST", "/api/sessions/2/start");
    later(10);
    const [a, b] = await Promise.all([call("POST", "/api/sessions/2/stop"), call("POST", "/api/sessions/2/stop")]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    assert.equal((await call("GET", "/api/entries")).body.length, 1);
  });

  test("cancel throws the running clock away", async () => {
    await call("POST", "/api/sessions/2/start");
    assert.deepEqual((await call("DELETE", "/api/sessions/2")).body, { cancelled: true });
    assert.deepEqual((await call("DELETE", "/api/sessions/2")).body, { cancelled: false });
    assert.deepEqual((await call("GET", "/api/entries")).body, []);
  });
});

describe("entries", () => {
  test("bonus chore adds a fixed 5 minutes", async () => {
    const r = await call("POST", "/api/entries", { personId: 2, chore: "ryksuga" });
    assert.equal(r.status, 201);
    assert.equal(r.body.kind, "bonus");
    assert.equal(r.body.minutes, 5);
    assert.equal(r.body.choreName, "Kveikja á ryksuguróbót");
    assert.equal((await call("POST", "/api/entries", { personId: 2, chore: "nope" })).status, 400);
    assert.equal((await call("POST", "/api/entries", { personId: 3, chore: "ryksuga" })).status, 404);
  });

  test("manual entry with validation", async () => {
    const r = await call("POST", "/api/entries", { personId: 1, minutes: 12, start: "2026-12-29T08:00:00Z", note: "Bílskúrinn" });
    assert.equal(r.status, 201);
    assert.equal(r.body.kind, "manual");
    assert.equal(r.body.end, "2026-12-29T08:12:00.000Z");
    assert.equal((await call("POST", "/api/entries", { personId: 1, minutes: -1 })).status, 400);
    assert.equal((await call("POST", "/api/entries", { personId: 1, minutes: "5" })).status, 400);
    assert.equal((await call("POST", "/api/entries", { personId: 1, minutes: 5, start: "í gær" })).status, 400);
    assert.equal((await call("POST", "/api/entries", { personId: 1, minutes: 5, note: "x".repeat(201) })).status, 400);
    // Undo of a delete re-creates the entry with its kind.
    const back = await call("POST", "/api/entries", { personId: 1, minutes: 5, chore: "ryksuga", kind: "bonus" });
    assert.equal(back.body.kind, "bonus");
    assert.equal((await call("POST", "/api/entries", { personId: 1, minutes: 5, kind: "other" })).status, 400);
  });

  test("undo (delete) a bonus, and undo of a stop resumes the clock", async () => {
    const bonus = (await call("POST", "/api/entries", { personId: 1, chore: "thurrkari-ut" })).body;
    const del = await call("DELETE", `/api/entries/${bonus.id}?resume=1`);
    assert.equal(del.status, 200);
    assert.equal(del.body.deleted.id, bonus.id);
    assert.equal(del.body.resumed, null);
    assert.equal((await call("DELETE", `/api/entries/${bonus.id}`)).status, 404);

    await call("POST", "/api/sessions/1/start");
    later(10);
    const stop = (await call("POST", "/api/sessions/1/stop")).body.entry;
    const undo = await call("DELETE", `/api/entries/${stop.id}?resume=1`);
    assert.deepEqual(undo.body.resumed, { personId: 1, startedAt: "2026-12-30T12:00:00.000Z" });
    assert.equal((await call("GET", "/api/state")).body.running.length, 1);
    assert.deepEqual((await call("GET", "/api/entries")).body, []);
  });

  test("undo of a stop after the clock was started again keeps the time", async () => {
    await call("POST", "/api/sessions/1/start"); // 12:00
    later(10);
    const stop = (await call("POST", "/api/sessions/1/stop")).body.entry; // 12:00-12:10
    later(2);
    await call("POST", "/api/sessions/1/start"); // 12:12, started again
    later(1);
    const undo = await call("DELETE", `/api/entries/${stop.id}?resume=1`);
    assert.equal(undo.status, 200);
    // The running clock is moved back to the original start: nothing is lost.
    assert.deepEqual(undo.body.resumed, { personId: 1, startedAt: "2026-12-30T12:00:00.000Z" });
    assert.deepEqual((await call("GET", "/api/state")).body.running, [{ personId: 1, startedAt: "2026-12-30T12:00:00.000Z" }]);
    assert.deepEqual((await call("GET", "/api/entries")).body, []);
  });

  test("undo of a delete re-creates the entry with its exact seconds", async () => {
    // A forgotten clock: 30 hours, longer than the 1440 min allowed for typed minutes.
    const back = await call("POST", "/api/entries", { personId: 1, seconds: 30 * 3600 + 7, start: "2026-12-28T08:00:00Z", kind: "timer" });
    assert.equal(back.status, 201);
    assert.equal(back.body.seconds, 108007);
    assert.equal((await call("POST", "/api/entries", { personId: 1, seconds: 1.5 })).status, 400);
    assert.equal((await call("POST", "/api/entries", { personId: 1, minutes: 1441 })).status, 400);
  });

  test("edit minutes, start, person, chore and note", async () => {
    const e = (await call("POST", "/api/entries", { personId: 1, chore: "ryksuga" })).body;
    const r = await call("PATCH", `/api/entries/${e.id}`, { minutes: 7.5, start: "2026-12-30T09:00:00Z", personId: 2, chore: null, note: "Stofan" });
    assert.equal(r.status, 200);
    assert.deepEqual(
      { personId: r.body.personId, minutes: r.body.minutes, start: r.body.start, end: r.body.end, chore: r.body.chore, note: r.body.note },
      { personId: 2, minutes: 7.5, start: "2026-12-30T09:00:00.000Z", end: "2026-12-30T09:07:30.000Z", chore: null, note: "Stofan" },
    );
    assert.equal((await call("PATCH", `/api/entries/${e.id}`, { minutes: 100000 })).status, 400);
    assert.equal((await call("PATCH", `/api/entries/${e.id}`, { personId: 5 })).status, 404);
    assert.equal((await call("PATCH", "/api/entries/999", { minutes: 1 })).status, 404);
    assert.equal((await call("PATCH", "/api/entries/abc", { minutes: 1 })).status, 400);
  });

  test("list is newest first with limit and before", async () => {
    for (const h of [8, 9, 10]) await call("POST", "/api/entries", { personId: 1, minutes: 1, start: `2026-12-30T${String(h).padStart(2, "0")}:00:00Z` });
    const all = (await call("GET", "/api/entries")).body;
    assert.deepEqual(all.map((e) => e.start.slice(11, 13)), ["10", "09", "08"]);
    const page = (await call("GET", "/api/entries?limit=1&before=2026-12-30T10:00:00Z")).body;
    assert.deepEqual(page.map((e) => e.start.slice(11, 13)), ["09"]);
    await call("POST", "/api/entries", { personId: 2, chore: "ryksuga" });
    assert.deepEqual((await call("GET", "/api/entries?personId=2")).body.map((e) => e.personId), [2]);
    assert.equal((await call("GET", "/api/entries?personId=x")).status, 400);
  });
});

describe("aggregation (Atlantic/Reykjavik, weeks start Monday)", () => {
  test("time helpers", () => {
    assert.equal(dayKey("2026-12-27T23:59:59Z"), "2026-12-27"); // Reykjavik = UTC, no DST
    assert.equal(dayKey("2026-07-01T23:30:00Z"), "2026-07-01"); // summer too
    assert.equal(mondayOf("2026-12-27"), "2026-12-21"); // Sunday belongs to the week before
    assert.equal(mondayOf("2026-12-28"), "2026-12-28");
    assert.equal(mondayOf("2027-01-03"), "2026-12-28");
    assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  });

  test("days, weeks, this week and this month", async () => {
    const add = (personId, minutes, start) => call("POST", "/api/entries", { personId, minutes, start });
    await add(1, 10, "2026-12-27T23:59:00Z"); // Sunday: last week, this month
    await add(1, 20, "2026-12-28T00:00:00Z"); // Monday: this week
    await add(2, 15, "2026-12-30T11:00:00Z"); // today
    await add(2, 40, "2026-11-30T10:00:00Z"); // Monday in November: 5 weeks ago, not this month
    await add(1, 99, "2026-09-01T10:00:00Z"); // older than 12 weeks: in no bucket

    const s = (await call("GET", "/api/stats")).body;
    assert.equal(s.today, "2026-12-30");
    assert.equal(s.days.length, 14);
    assert.equal(s.days[0].date, "2026-12-17");
    assert.equal(s.days.at(-1).date, "2026-12-30");
    assert.deepEqual(s.days.at(-1).minutes, { 1: 0, 2: 15 });
    assert.deepEqual(s.days.find((d) => d.date === "2026-12-27").minutes, { 1: 10, 2: 0 });

    assert.equal(s.weeks.length, 12);
    assert.equal(s.weeks.at(-1).week, "2026-12-28");
    assert.equal(s.weeks[0].week, "2026-10-12");
    assert.deepEqual(s.weeks.at(-1).minutes, { 1: 20, 2: 15 });
    assert.deepEqual(s.weeks.at(-2).minutes, { 1: 10, 2: 0 });
    assert.deepEqual(s.weeks.find((w) => w.week === "2026-11-30").minutes, { 1: 0, 2: 40 });
    assert.equal(s.weeks.reduce((n, w) => n + w.minutes[1], 0), 30);

    assert.deepEqual(s.thisWeek, { from: "2026-12-28", minutes: { 1: 20, 2: 15 } });
    assert.deepEqual(s.thisMonth, { month: "2026-12", minutes: { 1: 30, 2: 15 } });
  });
});

test("health and unknown paths", async () => {
  assert.deepEqual((await call("GET", "/api/healthz")).body, { ok: true });
  assert.equal((await call("GET", "/api")).status, 404);
  assert.equal((await call("GET", "/api/")).status, 404);
  assert.equal((await call("GET", "/api/nope")).status, 404);
  assert.equal((await handle(new Request("http://test/index.html"), store)).status, 404);
});

describe("streak (household, Reykjavik days)", () => {
  test("pure rule", () => {
    const t = "2026-12-30";
    assert.deepEqual(streak([], t), { days: 0, longest: 0, loggedToday: false });
    assert.deepEqual(streak(["2026-12-30", "2026-12-29", "2026-12-28"], t), { days: 3, longest: 3, loggedToday: true });
    // Nothing yet today: the streak still counts up to yesterday.
    assert.deepEqual(streak(["2026-12-29", "2026-12-28"], t), { days: 2, longest: 2, loggedToday: false });
    // A gap yesterday ends it; longest remembers an older run (across a month end).
    assert.deepEqual(streak(["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-28"], t), { days: 0, longest: 4, loggedToday: false });
  });

  test("in /api/state, from entries of at least a minute", async () => {
    const add = (personId, minutes, start) => call("POST", "/api/entries", { personId, minutes, start });
    await add(1, 5, "2026-12-28T23:30:00Z");
    await add(2, 5, "2026-12-29T00:10:00Z");
    await add(1, 0.5, "2026-12-30T08:00:00Z"); // under a minute: does not count
    let s = (await call("GET", "/api/state")).body.stats.streak;
    assert.deepEqual(s, { days: 2, longest: 2, loggedToday: false });
    await call("POST", "/api/entries", { personId: 2, chore: "ryksuga" }); // today
    s = (await call("GET", "/api/state")).body.stats.streak;
    assert.deepEqual(s, { days: 3, longest: 3, loggedToday: true });
  });
  test("only looks back STREAK_DAYS (400 days)", async () => {
    const day = (n) => new Date(clock.getTime() - n * 86400e3).toISOString();
    // A 5-day run 401-405 days ago is outside the window; a 2-day run inside it counts.
    for (const n of [401, 402, 403, 404, 405, 20, 21]) await store.addManual({ personId: 1, minutes: 5, start: day(n) });
    const s = (await call("GET", "/api/state")).body.stats.streak;
    assert.deepEqual(s, { days: 0, longest: 2, loggedToday: false });
  });
});

describe("identity (Cloudflare Access email)", () => {
  const as = (email, name) => ({ "cf-access-authenticated-user-email": email, ...(name ? { "x-snurfusa-name": encodeURIComponent(name) } : {}) });
  const A = as("jon@example.com", "Jón");
  const B = as("Maki.Person@Example.com");

  test("first login takes person 1 with its Google first name, second takes person 2", async () => {
    let s = await call("GET", "/api/state", undefined, A);
    assert.equal(s.body.me, 1);
    assert.equal(s.body.identity, true);
    assert.deepEqual(s.body.people[0], { id: 1, name: "Jón", linked: true });
    assert.equal(s.body.people[1].linked, false);
    // Same login again: same person, nothing re-linked.
    assert.equal((await call("GET", "/api/state", undefined, as("JON@example.com"))).body.me, 1);
    // Second login without a name: email local part, capitalised; case-insensitive.
    s = await call("GET", "/api/state", undefined, B);
    assert.equal(s.body.me, 2);
    assert.equal(s.body.people[1].name, "Maki.person");
    assert.ok(!JSON.stringify(s.body).includes("@")); // emails are never sent out
  });

  test("a third login is not a member, on every route", async () => {
    await call("GET", "/api/state", undefined, A);
    await call("GET", "/api/state", undefined, B);
    const C = as("someone@example.com", "Sigga");
    for (const [m, path, body] of [["GET", "/api/state"], ["GET", "/api/entries"], ["GET", "/api/stats"], ["POST", "/api/sessions/1/start"], ["POST", "/api/entries", { personId: 1, chore: "ryksuga" }], ["PUT", "/api/people/1", { name: "X" }]]) {
      const r = await call(m, path, body, C);
      assert.deepEqual([r.status, r.body], [403, { error: "not_member" }], `${m} ${path}`);
    }
    assert.equal((await call("GET", "/api/state")).body.people[0].name, "Jón"); // nothing changed
  });

  test("own clock and entries only", async () => {
    await call("GET", "/api/state", undefined, A);
    await call("GET", "/api/state", undefined, B);
    assert.equal((await call("POST", "/api/sessions/2/start", undefined, A)).status, 403);
    assert.equal((await call("POST", "/api/sessions/1/start", undefined, A)).status, 200);
    assert.equal((await call("POST", "/api/sessions/1/stop", undefined, B)).status, 403);
    assert.equal((await call("DELETE", "/api/sessions/1", undefined, B)).status, 403);
    assert.equal((await call("POST", "/api/entries", { personId: 2, chore: "ryksuga" }, A)).status, 403);
    const mine = (await call("POST", "/api/entries", { personId: 1, chore: "ryksuga" }, A)).body;
    assert.equal((await call("PATCH", `/api/entries/${mine.id}`, { minutes: 9 }, B)).status, 403);
    assert.equal((await call("DELETE", `/api/entries/${mine.id}`, undefined, B)).status, 403);
    // Can't hand an entry to the other person either.
    assert.equal((await call("PATCH", `/api/entries/${mine.id}`, { personId: 2 }, A)).status, 403);
    assert.equal((await call("PATCH", `/api/entries/${mine.id}`, { minutes: 9 }, A)).body.minutes, 9);
    // Reading the other's entries is fine.
    assert.equal((await call("GET", "/api/entries", undefined, B)).body.length, 1);
    assert.equal((await call("DELETE", `/api/entries/${mine.id}`, undefined, A)).status, 200);
  });

  test("unlink frees the person for the next new login; entries stay", async () => {
    await call("GET", "/api/state", undefined, A);
    await call("GET", "/api/state", undefined, B);
    await call("POST", "/api/entries", { personId: 2, chore: "ryksuga" }, B);
    const u = await call("DELETE", "/api/people/2/email", undefined, A);
    assert.deepEqual(u.body, { id: 2, name: "Maki.person", linked: false });
    const s = await call("GET", "/api/state", undefined, as("maki@example.com", "Maki"));
    assert.equal(s.body.me, 2);
    assert.equal(s.body.people[1].name, "Maki");
    assert.equal(s.body.stats.thisWeek.minutes[2], 5); // the entry stayed on person 2
    assert.equal((await call("GET", "/api/state", undefined, B)).status, 403); // old login is out now
  });
});
