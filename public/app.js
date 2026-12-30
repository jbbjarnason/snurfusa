// Snurfusa phone app (design.md). No framework, no build step.
// All user text goes through el()/textContent, never innerHTML.

// Atlantic/Reykjavik is UTC all year, so day keys and <input type=date/time>
// values are plain UTC. (src/config.js holds the same zone for the server.)
const TZ = "Atlantic/Reykjavik";
const POLL_MS = 5000;
const UNDO_MS = 10_000;
const LONG_CLOCK_MIN = 180;

const $top = document.getElementById("top");
const $view = document.getElementById("view");
const $toast = document.getElementById("toast");
const $banner = document.getElementById("banner");
const $sheet = document.getElementById("sheet-root");

const S = {
  loaded: false,
  people: [],
  running: [],
  chores: [],
  offset: 0, // server clock minus device clock
  me: Number(localStorage.getItem("snurfusa.me")) || null,
  stats: null,
  entries: [],
  more: false,
  filter: 0, // Saga: 0 = everyone, else person id
  period: "week", // Tölfræði headline
  sel: { day: null, week: null }, // selected chart slots
  open: { day: false, week: false }, // "Sýna tölur" open state survives re-renders
  busy: new Set(), // in-flight actions ("clock:1", "bonus:ryksuga"): repeat taps are ignored
  sig: "", // last fetched data; render is skipped when nothing changed
};

// ---------- DOM helpers ----------
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  setAttrs(n, attrs);
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) n.append(k instanceof Node ? k : String(k));
  return n;
}
function svg(tag, attrs = {}, ...kids) {
  const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
  setAttrs(n, attrs);
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) n.append(k instanceof Node ? k : String(k));
  return n;
}
function setAttrs(n, attrs) {
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : v);
  }
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
async function api(method, path, body) {
  const res = await fetch(`/api/${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  // An expired Cloudflare Access session answers with a redirect/HTML login page.
  if (res.redirected || !(res.headers.get("content-type") || "").includes("json")) throw new ApiError(0, "not the API");
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error || `HTTP ${res.status}`);
  return data;
}

// ---------- formatting ----------
const WD = ["sun.", "mán.", "þri.", "mið.", "fim.", "fös.", "lau."];
const WL = ["S", "M", "Þ", "M", "F", "F", "L"];
const MON = ["jan.", "feb.", "mar.", "apr.", "maí", "jún.", "júl.", "ágú.", "sep.", "okt.", "nóv.", "des."];
const hhmmFmt = new Intl.DateTimeFormat("is-IS", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });

const now = () => Date.now() + S.offset;
const dayKey = (t) => dayFmt.format(new Date(t));
const keyDate = (k) => new Date(`${k}T00:00:00Z`);
const addDays = (k, n) => new Date(keyDate(k).getTime() + n * 864e5).toISOString().slice(0, 10);
const hhmm = (t) => hhmmFmt.format(new Date(t));
const dayLong = (k) => {
  const d = keyDate(k);
  return `${WD[d.getUTCDay()]} ${d.getUTCDate()}. ${MON[d.getUTCMonth()]}`;
};
function dayHeader(k) {
  const today = dayKey(now());
  if (k === today) return "Í dag";
  if (k === addDays(today, -1)) return "Í gær";
  return dayLong(k);
}
function isoWeek(mondayKey) {
  const thu = keyDate(addDays(mondayKey, 3));
  const jan1 = Date.UTC(thu.getUTCFullYear(), 0, 1);
  return 1 + Math.floor((thu - jan1) / 864e5 / 7);
}
function fmtDur(min) {
  const t = Math.max(0, Math.round(min));
  if (t < 60) return `${t} mín`;
  const h = Math.floor(t / 60);
  return t % 60 ? `${h} klst ${t % 60} mín` : `${h} klst`;
}
function fmtTimer(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

const person = (id) => S.people.find((p) => p.id === id) || { id, name: "?" };
const pc = (id) => (id === 2 ? "p2" : "p1");
const other = () => S.people.find((p) => p.id !== S.me)?.id ?? 2;
const runOf = (id) => S.running.find((r) => r.personId === id);
const dot = (id) => el("span", { class: `dot ${pc(id)}` });

// Minutes a running clock adds since the day `fromKey` began.
function runFrom(id, fromKey) {
  const r = runOf(id);
  return r ? Math.max(Date.parse(r.startedAt), keyDate(fromKey).getTime()) : null;
}
const runningSince = (id, fromKey) => {
  const f = runFrom(id, fromKey);
  return f == null ? 0 : Math.max(0, (now() - f) / 60000);
};
// A live total: stored minutes + the running clock since `fromKey`; tick() keeps it fresh.
function liveTotal(id, base, fromKey, attrs = {}) {
  const f = runFrom(id, fromKey);
  return el("span", { ...attrs, "data-base": base, "data-from": f == null ? null : new Date(f).toISOString() }, fmtDur(base + runningSince(id, fromKey)));
}
function lead(a, b, end = "") {
  const d = Math.round(a.min) - Math.round(b.min);
  if (d === 0) return `Jafnt hjá ykkur${end}`;
  const [w, diff] = d > 0 ? [a, d] : [b, -d];
  return `${w.name} er ${fmtDur(diff)} á undan${end}`;
}

// ---------- toast ----------
let toastTimer;
let toastMeta = null; // { undo: true, stopOf: personId } while an undo toast is up
function toast(text, { label = "Afturkalla", action, ms, soft = false, meta = {} } = {}) {
  // Info messages ("already stopped") must not knock an undo toast away.
  if (soft && toastMeta?.undo) return;
  clearTimeout(toastTimer);
  toastMeta = action ? { undo: true, ...meta } : null;
  const dur = ms ?? (action ? UNDO_MS : 3000);
  const kids = [
    el("span", {}, text),
    action &&
      el("button", {
        onclick: () => {
          hideToast();
          action();
        },
      }, label),
    action && el("i", { style: `animation-duration:${dur}ms` }),
  ];
  $toast.replaceChildren(...kids.filter(Boolean));
  $toast.hidden = false;
  document.body.classList.add("toasting");
  toastTimer = setTimeout(hideToast, dur);
}
function hideToast() {
  toastMeta = null;
  $toast.hidden = true;
  document.body.classList.remove("toasting");
}

// One action per key at a time; the key stays busy at least minMs (bonus: 600 ms dim).
async function guarded(key, fn, minMs = 0) {
  if (S.busy.has(key)) return;
  S.busy.add(key);
  render();
  const t0 = Date.now();
  try {
    await fn();
  } finally {
    setTimeout(() => (S.busy.delete(key), render()), Math.max(0, minMs - (Date.now() - t0)));
  }
}

// Run a write; on failure offer "Reyna aftur". Always refreshes afterwards.
async function write(fn) {
  try {
    return await fn();
  } catch (e) {
    console.warn(e);
    toast("Tókst ekki að vista.", { label: "Reyna aftur", action: () => write(fn) });
  } finally {
    refresh(true);
  }
}

// ---------- data ----------
async function loadState() {
  const t0 = Date.now();
  const s = await api("GET", "state");
  S.offset = Date.parse(s.serverTime) - (t0 + Date.now()) / 2;
  S.people = s.people;
  S.running = s.running;
  S.chores = s.chores;
  S.stats = s.stats;
  return s;
}
async function loadEntries(limit = Math.min(200, Math.max(50, S.entries.length))) {
  const q = new URLSearchParams({ limit });
  if (S.filter) q.set("personId", S.filter);
  S.entries = await api("GET", `entries?${q}`);
  S.more = S.entries.length === limit;
  return S.entries;
}
async function loadOlder() {
  const q = new URLSearchParams({ limit: 50, before: S.entries.at(-1).start });
  if (S.filter) q.set("personId", S.filter);
  const page = await api("GET", `entries?${q}`);
  S.entries = S.entries.concat(page);
  S.more = page.length === 50;
  render();
}

const tab = () => ({ "#saga": "saga", "#tolfraedi": "tolfraedi" })[location.hash] || "klukka";

let failedPolls = 0;
// After a few failed polls while the phone is online, the Access session has
// most likely expired: reload so Cloudflare can show its login (at most once a minute).
function reloadForLogin() {
  const last = Number(sessionStorage.getItem("snurfusa.reloadAt") || 0);
  if (Date.now() - last < 60_000) return;
  sessionStorage.setItem("snurfusa.reloadAt", String(Date.now()));
  location.reload();
}

async function refresh(force = false) {
  try {
    const [s, entries] = await Promise.all([loadState(), tab() === "saga" ? loadEntries() : null]);
    failedPolls = 0;
    $banner.hidden = true;
    S.loaded = true;
    if (!S.me || !S.people.some((p) => p.id === S.me)) pickMe();
    const sig = JSON.stringify([s.people, s.running, s.chores, s.stats, entries]);
    if (!force && sig === S.sig) return; // nothing new: timers keep ticking via tick()
    S.sig = sig;
  } catch (e) {
    console.warn(e);
    $banner.hidden = false;
    if (++failedPolls >= 3 && navigator.onLine) reloadForLogin();
    if (!force) return;
  }
  render();
}

// ---------- shell ----------
function render() {
  const t = tab();
  document.querySelectorAll(".tabs a").forEach((a) => (a.dataset.tab === t ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current")));
  document.body.classList.toggle("on-saga", t === "saga");
  renderHeader(t);
  $view.replaceChildren(...[S.loaded ? { klukka: viewClock, saga: viewHistory, tolfraedi: viewStats }[t]() : skeleton()].flat());
}

function renderHeader(t) {
  if (t !== "klukka") return $top.replaceChildren(el("h1", { class: "title" }, t === "saga" ? "Saga" : "Tölfræði"));
  $top.replaceChildren(
    el("div", { class: "brand" }, el("img", { src: "/icon.svg", alt: "", width: 32, height: 32 }), "Snurfusa"),
    S.people.length ? meSwitch() : null,
  );
}
function meSwitch() {
  return el(
    "div",
    { class: "seg", role: "group", "aria-label": "Hver ert þú?" },
    S.people.map((p) => el("button", { "aria-pressed": String(S.me === p.id), onclick: () => setMe(p.id) }, dot(p.id), p.name)),
  );
}
function setMe(id) {
  S.me = id;
  localStorage.setItem("snurfusa.me", String(id));
  render();
}
const skeleton = () => [el("div", { class: "skel", style: "height:230px" }), el("div", { class: "skel", style: "height:68px" }), el("div", { class: "skel", style: "height:204px" })];

// ---------- sheets ----------
const closeSheet = () => $sheet.replaceChildren();
function openSheet(children, { dismiss = true } = {}) {
  $sheet.replaceChildren(
    el("div", { class: "backdrop", onclick: dismiss ? closeSheet : null }),
    el("div", { class: "sheet", role: "dialog", "aria-modal": "true" }, el("div", { class: "handle" }), children),
  );
}
function pickMe() {
  if ($sheet.querySelector(".pick")) return;
  openSheet(
    [el("h3", {}, "Hver ert þú?"), S.people.map((p) => el("button", { class: `pick ${pc(p.id)}`, onclick: () => (setMe(p.id), closeSheet()) }, p.name))],
    { dismiss: false },
  );
}

// ---------- Klukka ----------
function viewClock() {
  const me = S.me || 1;
  const today = S.stats.today;
  const todayMin = (id) => S.stats.days.at(-1)?.minutes[id] ?? 0;
  const mins = [...new Set(S.chores.map((c) => c.minutes))];
  return [
    bigCard(me, todayMin(me), today),
    smallCard(other(), todayMin(other()), today),
    el("h2", {}, el("span", {}, "Bónus fyrir ", el("b", {}, person(me).name)), el("span", {}, mins.length === 1 ? `+${mins[0]} mín hver` : "")),
    el(
      "div",
      { class: `bonus ${pc(me)}` },
      S.chores.map((c) =>
        el("button", { disabled: S.busy.has(`bonus:${c.id}`), onclick: () => guarded(`bonus:${c.id}`, () => addBonus(c), 600) }, c.name, el("span", { class: "plus" }, `+${c.minutes}`)),
      ),
    ),
    ...weekStrip(),
  ];
}

function clockButton(id, running) {
  const busy = S.busy.has(`clock:${id}`);
  const go = () => guarded(`clock:${id}`, () => (running ? stop(id) : start(id)));
  return el("button", { class: `btn ${running ? "btn-stop" : "btn-start"}`, disabled: busy, onclick: go }, running ? "Stoppa" : "Byrja");
}

function bigCard(id, todayBase, today) {
  const r = runOf(id);
  return el(
    "section",
    { class: `card me ${pc(id)} ${r ? "running" : "idle"}` },
    el("div", { class: "row" }, el("div", { class: "who" }, dot(id), person(id).name), r && el("div", { class: "status" }, el("span", { class: "pulse" }), `Í gangi síðan ${hhmm(r.startedAt)}`)),
    el("div", { class: "timer", "data-start": r?.startedAt }, r ? fmtTimer(now() - Date.parse(r.startedAt)) : "0:00"),
    clockButton(id, r),
    el("div", { class: "row cap" }, el("span", {}, "Í dag"), liveTotal(id, todayBase, today, { class: "num" })),
  );
}

function smallCard(id, todayBase, today) {
  const r = runOf(id);
  return el(
    "section",
    { class: `card other ${pc(id)} ${r ? "running" : "idle"}` },
    el("div", { class: "grow" }, el("div", { class: "who" }, dot(id), person(id).name), el("div", { class: "cap num" }, "Í dag ", liveTotal(id, todayBase, today))),
    el("div", { class: "t", "data-start": r?.startedAt }, r ? fmtTimer(now() - Date.parse(r.startedAt)) : "0:00"),
    clockButton(id, r),
  );
}

function weekStrip() {
  const from = S.stats.thisWeek.from;
  const rows = S.people.map((p) => ({ id: p.id, name: p.name, base: S.stats.thisWeek.minutes[p.id] ?? 0 }));
  rows.forEach((r) => (r.min = r.base + runningSince(r.id, from)));
  const max = Math.max(...rows.map((r) => r.min));
  const head = el("h2", {}, el("span", {}, "Þessi vika"), el("span", {}, max > 0 && rows.length === 2 ? lead(rows[0], rows[1]) : ""));
  const go = () => (location.hash = "#tolfraedi");
  if (!(max > 0)) return [head, el("button", { class: "card week", onclick: go }, el("span", { class: "note" }, "Ekkert skráð í þessari viku."))];
  return [
    head,
    el(
      "button",
      { class: "card week", onclick: go, "aria-label": `Þessi vika: ${rows.map((r) => `${r.name} ${fmtDur(r.min)}`).join(", ")}` },
      rows.map((r) => [
        el("span", {}, r.name),
        el("div", { class: pc(r.id) }, r.min > 0 && el("div", { class: "bar", style: `width:${(r.min / max) * 100}%` })),
        liveTotal(r.id, r.base, from, { class: "v" }),
      ]),
    ),
  ];
}

// ---------- actions ----------
const start = (id) =>
  write(async () => {
    // Starting again makes an earlier "undo stop" for this clock meaningless.
    if (toastMeta?.stopOf === id) hideToast();
    const r = await api("POST", `sessions/${id}/start`);
    if (r.alreadyRunning) toast("Klukkan er þegar í gangi.", { soft: true });
  });

const stop = (id) =>
  write(async () => {
    let r;
    try {
      r = await api("POST", `sessions/${id}/stop`);
    } catch (err) {
      if (err.status === 409) return toast("Klukkan var þegar stöðvuð.", { soft: true });
      throw err;
    }
    if (r.tooShort) return toast("Of stutt, ekki skráð");
    const e = r.entry;
    // Undo deletes the entry and restarts the clock from its original start.
    toast(`Skráð: ${fmtDur(e.minutes)} · ${person(id).name}`, {
      meta: { stopOf: id },
      action: () => write(async () => (await api("DELETE", `entries/${e.id}?resume=1`), toast("Afturkallað"))),
    });
    if (e.minutes > LONG_CLOCK_MIN) editSheet(e, `Klukkan gekk í ${fmtDur(e.minutes)}. Stemmir það?`);
  });

function addBonus(c) {
  const id = S.me || 1;
  return write(async () => {
    const e = await api("POST", "entries", { personId: id, chore: c.id });
    toast(`+${c.minutes} mín · ${c.name} · ${person(id).name}`, {
      action: () => write(async () => (await api("DELETE", `entries/${e.id}`), toast("Afturkallað"))),
    });
  });
}

// ---------- Saga ----------
function viewHistory() {
  const out = [
    el(
      "div",
      { class: "chips", role: "group", "aria-label": "Sía" },
      [{ id: 0, name: "Allir" }, ...S.people].map((p) =>
        el("button", { "aria-pressed": String(S.filter === p.id), onclick: () => setFilter(p.id) }, p.id ? dot(p.id) : null, p.name),
      ),
    ),
  ];
  if (!S.entries.length) {
    out.push(
      S.filter
        ? el("p", { class: "empty muted" }, "Engar færslur.")
        : el("div", { class: "empty" }, el("p", {}, "Engar færslur enn."), el("p", { class: "cap" }, "Byrjaðu klukkuna eða ýttu á bónus.")),
    );
  }
  const days = new Map();
  for (const e of S.entries) {
    const k = dayKey(e.start);
    if (!days.has(k)) days.set(k, []);
    days.get(k).push(e);
  }
  for (const [k, list] of days) {
    const who = S.filter ? [person(S.filter)] : S.people;
    const totals = who.map((p) => `${p.name} ${fmtDur(list.filter((e) => e.personId === p.id).reduce((n, e) => n + e.minutes, 0))}`).join(" · ");
    out.push(el("div", { class: "day-h" }, el("span", {}, dayHeader(k)), el("span", { class: "num" }, totals)));
    out.push(el("ul", { class: "list" }, list.map(entryRow)));
  }
  if (S.more) out.push(el("button", { class: "btn-secondary", onclick: () => loadOlder().catch(() => ($banner.hidden = false)) }, "Sýna eldri"));
  out.push(el("div", { style: "text-align:center" }, el("button", { class: "link", onclick: namesSheet }, "Breyta nöfnum")));
  return out;
}
async function setFilter(id) {
  S.filter = id;
  S.entries = [];
  await loadEntries(50).catch(() => ($banner.hidden = false));
  render();
}
const kindName = (e) => (e.kind === "timer" ? "Skeiðklukka" : e.kind === "bonus" ? "Bónus" : "Handvirk færsla");
const entryTitle = (e) => e.choreName || (e.kind === "timer" ? "Skeiðklukka" : e.note || kindName(e));
function entryRow(e) {
  const when = e.kind === "bonus" ? hhmm(e.start) : `${hhmm(e.start)}–${hhmm(e.end)}`;
  const sub = [person(e.personId).name, when, e.note && e.note !== entryTitle(e) ? e.note : null].filter(Boolean).join(" · ");
  return el(
    "li",
    {},
    el(
      "button",
      { class: `entry ${pc(e.personId)}`, onclick: () => editSheet(e) },
      dot(e.personId),
      el("div", { class: "grow" }, el("div", { class: "tt" }, entryTitle(e)), el("div", { class: "cap" }, sub)),
      el("span", { class: "d" }, fmtDur(e.minutes)),
    ),
  );
}

function editSheet(e, hint) {
  let who = e.personId;
  const date = el("input", { type: "date", value: e.start.slice(0, 10), "aria-label": "Dagur" });
  const time = el("input", { type: "time", value: e.start.slice(11, 16), "aria-label": "Byrjaði kl." });
  const mins = el("input", { type: "text", inputmode: "numeric", value: Math.round(e.minutes), "aria-label": "Lengd í mínútum" });
  const err = el("p", { class: "err", role: "alert" });
  const step = (d) => (mins.value = Math.min(600, Math.max(1, (parseInt(mins.value, 10) || 0) + d)));
  const whoSeg = el("div", { class: "seg", role: "group", "aria-label": "Hver" });
  const drawWho = () =>
    whoSeg.replaceChildren(...S.people.map((p) => el("button", { "aria-pressed": String(who === p.id), onclick: () => ((who = p.id), drawWho()) }, dot(p.id), p.name)));
  drawWho();

  const save = () => {
    const raw = mins.value.trim();
    const lengthChanged = raw !== String(Math.round(e.minutes));
    const m = Number(raw);
    if (lengthChanged && (!Number.isInteger(m) || m < 1 || m > 600)) return (err.textContent = "Lengd verður að vera 1–600 mín.");
    const t = Date.parse(`${date.value}T${time.value}:00Z`);
    if (Number.isNaN(t)) return;
    const startIso = new Date(t).toISOString();
    const patch = {};
    if (who !== e.personId) patch.personId = who;
    if (lengthChanged) patch.minutes = m;
    if (startIso.slice(0, 16) !== e.start.slice(0, 16)) patch.start = startIso;
    closeSheet();
    return write(async () => {
      if (Object.keys(patch).length) await api("PATCH", `entries/${e.id}`, patch);
      toast("Vistað");
    });
  };
  const del = () => {
    closeSheet();
    return write(async () => {
      await api("DELETE", `entries/${e.id}`);
      const again = { personId: e.personId, seconds: e.seconds, start: e.start, note: e.note, chore: e.chore, kind: e.kind };
      toast("Færslu eytt", { action: () => write(async () => (await api("POST", "entries", again), toast("Afturkallað"))) });
    });
  };
  const actions = el("div", { class: "stack" });
  const drawActions = () =>
    actions.replaceChildren(
      el("button", { class: "btn-save", onclick: save }, "Vista"),
      el("button", { class: "btn-text", onclick: closeSheet }, "Hætta við"),
      el("button", { class: "btn-text btn-danger-text", onclick: confirmDel }, "Eyða færslu"),
    );
  const confirmDel = () =>
    actions.replaceChildren(
      el("p", { class: "confirm-q" }, "Eyða þessari færslu?"),
      el("div", { class: "pair" }, el("button", { class: "btn-secondary", onclick: drawActions }, "Hætta við"), el("button", { class: "btn-danger", onclick: del }, "Eyða")),
    );
  drawActions();

  openSheet([
    el("h3", {}, "Breyta færslu"),
    hint && el("p", { class: "hint" }, hint),
    el("div", { class: "field" }, el("span", {}, "Hver"), whoSeg),
    el("div", { class: "field" }, el("span", {}, "Tegund"), el("span", {}, e.choreName ? `${kindName(e)}: ${e.choreName}` : kindName(e))),
    el("label", { class: "field" }, el("span", {}, "Dagur"), date),
    el("label", { class: "field" }, el("span", {}, "Byrjaði kl."), time),
    el(
      "div",
      { class: "field" },
      el("span", {}, "Lengd"),
      el(
        "div",
        { class: "stepper" },
        el("button", { onclick: () => step(-5), "aria-label": "5 mínútum minna" }, "−5"),
        mins,
        el("span", { class: "cap" }, "mín"),
        el("button", { onclick: () => step(5), "aria-label": "5 mínútum meira" }, "+5"),
      ),
    ),
    err,
    actions,
  ]);
}

function namesSheet() {
  const inputs = S.people.map((p) => el("input", { type: "text", maxlength: 12, value: p.name, "aria-label": `Nafn ${p.id}` }));
  const err = el("p", { class: "err", role: "alert" });
  const save = () => {
    const names = inputs.map((i) => i.value.trim());
    if (names.some((n) => !n)) return (err.textContent = "Nafn má ekki vera tómt.");
    closeSheet();
    return write(async () => {
      for (const [i, p] of S.people.entries()) if (names[i] !== p.name) await api("PUT", `people/${p.id}`, { name: names[i] });
      toast("Vistað");
    });
  };
  openSheet([
    el("h3", {}, "Breyta nöfnum"),
    S.people.map((p, i) => el("label", { class: "field" }, el("span", {}, `Nafn ${i + 1}`), inputs[i])),
    err,
    el("button", { class: "btn-save", onclick: save }, "Vista"),
    el("button", { class: "btn-text", onclick: closeSheet }, "Hætta við"),
  ]);
}

// ---------- Tölfræði ----------
function viewStats() {
  const s = S.stats;
  const src = S.period === "week" ? s.thisWeek.minutes : s.thisMonth.minutes;
  const rows = S.people.map((p) => ({ id: p.id, name: p.name, min: src[p.id] ?? 0 }));
  const max = Math.max(1, ...rows.map((r) => r.min));
  const total = rows.reduce((n, r) => n + r.min, 0);
  return [
    el(
      "div",
      { class: "seg", role: "group", "aria-label": "Tímabil" },
      [["week", "Þessi vika"], ["month", "Þessi mánuður"]].map(([k, label]) => el("button", { "aria-pressed": String(S.period === k), onclick: () => ((S.period = k), render()) }, label)),
    ),
    el(
      "section",
      { class: "card" },
      el(
        "div",
        { class: "hl" },
        rows.map((r) => [
          el("div", { class: "who" }, dot(r.id), r.name),
          el("div", { class: pc(r.id) }, r.min > 0 && el("div", { class: "bar", style: `width:${(r.min / max) * 100}%` })),
          el("div", { class: "v" }, fmtDur(r.min)),
        ]),
      ),
      rows.length === 2 && el("p", { class: "lead" }, lead(rows[0], rows[1], ".")),
      el("p", { class: "cap" }, `Samtals ${fmtDur(total)}`),
    ),
    el("h2", {}, el("span", {}, "Á dag, síðustu 14 dagar")),
    chartCard("day"),
    el("h2", {}, el("span", {}, "Á viku, síðustu 12 vikur")),
    chartCard("week"),
  ];
}

// Grouped bars per slot: person 1 left, person 2 right (design.md §6).
function chartCard(kind) {
  const s = S.stats;
  const daily = kind === "day";
  const data = daily ? s.days.map((d) => ({ key: d.date, m: d.minutes })) : s.weeks.map((w) => ({ key: w.week, m: w.minutes }));
  const slot = daily ? 23 : 27;
  const bw = daily ? 9 : 11;
  const W = data.length * slot;
  const PT = 14; // room for the top gridline label
  const PH = 160;
  const base = PT + PH;
  const H = base + 30;
  const sel = S.sel[kind] ?? data.length - 1;
  const label = (d) => (daily ? dayLong(d.key) : `Vika ${isoWeek(d.key)}`);
  const line = (d) => `${label(d)}: ${S.people.map((p) => `${p.name} ${fmtDur(d.m[p.id] ?? 0)}`).join(" · ")}`;

  const maxMin = Math.max(0, ...data.flatMap((d) => S.people.map((p) => d.m[p.id] ?? 0)));
  let topH = Math.max(1, Math.ceil(maxMin / 60));
  const step = topH > 4 ? 2 : 1;
  topH = Math.ceil(topH / step) * step;
  const y = (min) => base - (min / (topH * 60)) * PH;

  const totals = S.people.map((p) => `${p.name} ${fmtDur(data.reduce((n, d) => n + (d.m[p.id] ?? 0), 0))}`).join(", ");
  const title = daily ? "Á dag, síðustu 14 dagar" : "Á viku, síðustu 12 vikur";
  const root = svg("svg", { class: "chart", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `${title}. Samtals: ${totals}` });
  root.append(svg("rect", { class: "sel", x: sel * slot, y: PT, width: slot, height: PH }));
  for (let h = step; h <= topH; h += step) {
    root.append(svg("line", { class: "grid", x1: 0, x2: W, y1: y(h * 60), y2: y(h * 60) }), svg("text", { x: 0, y: y(h * 60) - 3 }, `${h} klst`));
  }
  const current = daily ? s.today : s.thisWeek.from;
  data.forEach((d, i) => {
    const x0 = i * slot + (slot - (2 * bw + 2)) / 2;
    S.people.forEach((p, j) => {
      const v = d.m[p.id] ?? 0;
      if (v <= 0) return;
      const x = x0 + j * (bw + 2);
      const top = y(v);
      const r = Math.min(3, (base - top) / 2, bw / 2);
      root.append(svg("path", { class: `b ${pc(p.id)}`, d: `M${x} ${base}V${top + r}Q${x} ${top} ${x + r} ${top}H${x + bw - r}Q${x + bw} ${top} ${x + bw} ${top + r}V${base}Z` }));
    });
    const cx = i * slot + slot / 2;
    const dt = keyDate(d.key);
    root.append(svg("text", { x: cx, y: base + 13, "text-anchor": "middle", class: d.key === current ? "now" : null }, daily ? WL[dt.getUTCDay()] : String(isoWeek(d.key))));
    if (daily && dt.getUTCDay() === 1) root.append(svg("text", { x: cx, y: base + 26, "text-anchor": "middle" }, `${dt.getUTCDate()}.${dt.getUTCMonth() + 1}.`));
  });
  if (!daily) root.append(svg("text", { x: 0, y: base + 26 }, "Vika"));
  root.append(svg("line", { class: "base", x1: 0, x2: W, y1: base, y2: base }));
  if (maxMin === 0) root.append(svg("text", { x: W / 2, y: PT + PH / 2, "text-anchor": "middle" }, "Ekkert að sýna enn."));
  data.forEach((d, i) =>
    root.append(svg("rect", { class: "hit", x: i * slot, y: 0, width: slot, height: H, onclick: () => ((S.sel[kind] = i), render()) }, svg("title", {}, line(d)))),
  );

  return el(
    "section",
    { class: "card" },
    el("div", { class: "legend" }, S.people.map((p) => el("span", {}, dot(p.id), p.name))),
    el("p", { class: "readout", "aria-live": "polite" }, line(data[sel])),
    root,
    el(
      "details",
      { open: S.open[kind], ontoggle: (ev) => (S.open[kind] = ev.currentTarget.open) },
      el("summary", {}, "Sýna tölur"),
      el(
        "table",
        {},
        el("thead", {}, el("tr", {}, el("th", {}, daily ? "Dagur" : "Vika"), S.people.map((p) => el("th", {}, p.name)))),
        el(
          "tbody",
          {},
          data
            .slice()
            .reverse()
            .map((d) => el("tr", {}, el("td", {}, daily ? dayLong(d.key) : `${isoWeek(d.key)} (${dayLong(d.key)})`), S.people.map((p) => el("td", {}, fmtDur(d.m[p.id] ?? 0))))),
        ),
      ),
    ),
  );
}

// ---------- loop ----------
function tick() {
  const t = now();
  document.querySelectorAll("[data-start]").forEach((n) => (n.textContent = fmtTimer(t - Date.parse(n.dataset.start))));
  document.querySelectorAll("[data-from]").forEach((n) => (n.textContent = fmtDur(Number(n.dataset.base) + (t - Date.parse(n.dataset.from)) / 60000)));
}
let poll;
function startPolling() {
  clearInterval(poll);
  if (document.visibilityState === "visible") poll = setInterval(refresh, POLL_MS);
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refresh(true);
  startPolling();
});
window.addEventListener("hashchange", () => {
  window.scrollTo(0, 0);
  render();
  refresh(true);
});
render();
setInterval(tick, 1000);
refresh(true).then(startPolling);
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js");
