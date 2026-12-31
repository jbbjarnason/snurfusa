// Snurfusa phone app, design A "Einvígið" (design.md). No framework, no build step.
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
  pop: null, // { chore, at } while the "+5 mín!" pop shows
  identity: false, // true behind Cloudflare Access: "me" comes from the login
  blocked: false, // this login isn't one of the two people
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
// First name from the Cloudflare Access login (Google given_name). The server
// names a person with it when it links a new login; fetched once per device.
let givenName = localStorage.getItem("snurfusa.given");
async function loadGivenName() {
  if (givenName !== null) return;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 3000);
    const res = await fetch("/cdn-cgi/access/get-identity", { credentials: "include", signal: ctl.signal });
    clearTimeout(t);
    const id = res.ok ? await res.json() : {};
    givenName = String(id.given_name || (id.name || "").split(" ")[0] || "").slice(0, 40);
  } catch {
    givenName = "";
  }
  localStorage.setItem("snurfusa.given", givenName);
}
async function api(method, path, body) {
  const res = await fetch(`/api/${path}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(givenName ? { "x-snurfusa-name": encodeURIComponent(givenName) } : {}) },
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
    // Await it so a guarded button stays disabled until the new state is drawn.
    await refresh(true);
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
  S.identity = !!s.identity;
  if (s.identity) S.me = s.me;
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
    // On the real site the server must know who this is; never fall back to the
    // no-login mode there (it would let anyone act for both people).
    if (!S.identity && !LOCAL) return showBlocked("Innskráning fannst ekki", "Snurfusa sá ekki hver er skráður inn. Lokaðu appinu og opnaðu aftur; ef það dugar ekki, skráðu þig út og inn aftur.");
    S.loaded = true;
    // Local dev (no Access): ask once on this device. Behind Access the login decides.
    if (!S.identity && (!S.me || !S.people.some((p) => p.id === S.me))) pickMe();
    const sig = JSON.stringify([s.people, s.running, s.chores, s.stats, entries]);
    if (!force && sig === S.sig) return; // nothing new: timers keep ticking via tick()
    S.sig = sig;
  } catch (e) {
    console.warn(e);
    if (e.status === 403 && e.message === "not_member") return showBlocked();
    // The Access login token was rejected (expired or invalid): reload so Access can log in again.
    if (e.status === 401) {
      reloadForLogin();
      return showBlocked("Innskráning rann út", "Endurhlaða síðuna til að skrá þig inn aftur.");
    }
    $banner.hidden = false;
    if (++failedPolls >= 3 && navigator.onLine) reloadForLogin();
    if (!force) return;
  }
  render();
}

// ---------- shell ----------
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const CHORE_ICON = { ryksuga: "i-robot", "uppthvottur-inn": "i-dish", "uppthvottur-ut": "i-plate", "thvottavel-inn": "i-wash", "thurrkari-inn": "i-dry", "thurrkari-ut": "i-shirt" };
const icon = (id, cls = "ico") => svg("svg", { class: cls, "aria-hidden": "true" }, svg("use", { href: `#${id}` }));

// "4 klst 10 mín" as nodes with the units in <small> (display-font numbers).
function durNodes(min) {
  const t = Math.max(0, Math.round(min));
  if (t < 60) return [String(t), el("small", {}, "mín")];
  const h = Math.floor(t / 60);
  return t % 60 ? [String(h), el("small", {}, "klst"), String(t % 60), el("small", {}, "mín")] : [String(h), el("small", {}, "klst")];
}
// Live total in display style; tick() refreshes it while a clock runs.
function liveDur(id, base, fromKey, tag = "span", attrs = {}) {
  const f = runFrom(id, fromKey);
  return el(tag, { ...attrs, "data-base": base, "data-from": f == null ? null : new Date(f).toISOString(), "data-fmt": "parts" }, durNodes(base + runningSince(id, fromKey)));
}

function render() {
  if (S.blocked) return;
  const t = tab();
  document.querySelectorAll(".tabs a").forEach((a) => (a.dataset.tab === t ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current")));
  document.body.classList.toggle("on-saga", t === "saga");
  renderHeader(t);
  $view.replaceChildren(...[S.loaded ? { klukka: viewClock, saga: viewHistory, tolfraedi: viewStats }[t]() : skeleton()].flat());
  tick();
}

function renderHeader(t) {
  const days = S.stats?.streak?.days ?? 0;
  const streakChip = days > 0 && el("span", { class: "streak" }, icon("i-flame"), days === 1 ? "1 dags röð" : `${days} daga röð`);
  if (t !== "klukka") return $top.replaceChildren(el("h1", { class: "title" }, t === "saga" ? "Saga" : "Tölfræði"), streakChip || "");
  $top.replaceChildren(el("img", { class: "mark", src: "/icon.svg", alt: "" }), el("b", {}, "Snurfusa"), streakChip || "");
}
// A login that isn't one of the two people: a friendly page, no data, no polling.
const LOCAL = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
function showBlocked(title = "Þessi aðgangur er ekki skráður í Snurfusa", text = "Snurfusa er fyrir tvo, og báðir eru þegar skráðir. Ef þú átt að vera hér, biddu hinn að aftengja aðganginn sinn í Saga → Breyta nöfnum.") {
  S.blocked = true;
  clearInterval(poll);
  closeSheet();
  document.body.classList.add("blocked");
  $top.replaceChildren(el("img", { class: "mark", src: "/icon.svg", alt: "" }), el("b", {}, "Snurfusa"));
  $view.replaceChildren(
    el("section", { class: "blocked-msg" }, el("h2", {}, title), el("p", {}, text), el("button", { class: "sec", onclick: () => location.reload() }, "Endurhlaða")),
  );
}
function setMe(id) {
  S.me = id;
  localStorage.setItem("snurfusa.me", String(id));
  render();
}
const skeleton = () => [el("div", { class: "skel", style: "height:150px" }), el("div", { class: "skel", style: "height:252px" }), el("div", { class: "skel", style: "height:208px" })];

// ---------- sheets ----------
const closeSheet = () => $sheet.replaceChildren();
function openSheet(children, { dismiss = true } = {}) {
  $sheet.replaceChildren(
    el("div", { class: "scrim", onclick: dismiss ? closeSheet : null }),
    el("div", { class: "sheet", role: "dialog", "aria-modal": "true" }, el("div", { class: "handle" }), children),
  );
}
function pickMe() {
  if ($sheet.querySelector(".pick")) return;
  openSheet([el("h3", {}, "Hver ert þú?"), S.people.map((p) => el("button", { class: `pick ${pc(p.id)}`, onclick: () => (setMe(p.id), closeSheet()) }, p.name))], { dismiss: false });
}

// ---------- shared: totals, scoreboard, lead line ----------
const daysBetween = (a, b) => Math.round((keyDate(b) - keyDate(a)) / 864e5);
function totals(period) {
  const s = S.stats;
  const src = period === "month" ? s.thisMonth.minutes : s.thisWeek.minutes;
  const from = period === "month" ? `${s.thisMonth.month}-01` : s.thisWeek.from;
  return S.people.map((p) => ({ id: p.id, name: p.name, base: src[p.id] ?? 0, from, min: (src[p.id] ?? 0) + runningSince(p.id, from) }));
}
function leaderOf(rows) {
  if (rows.length < 2) return null;
  const d = Math.round(rows[0].min) - Math.round(rows[1].min);
  return d === 0 ? null : d > 0 ? rows[0] : rows[1];
}
function leadLine(rows, period) {
  const lead = leaderOf(rows);
  const diff = rows.length === 2 ? Math.abs(Math.round(rows[0].min) - Math.round(rows[1].min)) : 0;
  if (period === "month") {
    return el("p", { class: "lead" }, lead ? [el("b", {}, lead.name), " leiðir mánuðinn með ", el("b", {}, fmtDur(diff))] : "Jafnt í mánuðinum");
  }
  const left = 6 - daysBetween(S.stats.thisWeek.from, S.stats.today);
  const tail = left <= 0 ? "síðasti dagurinn" : left === 1 ? "1 dagur eftir" : `${left} dagar eftir`;
  const total = rows.reduce((n, r) => n + r.min, 0);
  if (Math.round(total) === 0) return el("p", { class: "lead" }, `Vikan er rétt að byrja · ${tail}`);
  if (!lead) return el("p", { class: "lead" }, `Jafnt í vikunni · ${tail}`);
  return el("p", { class: "lead" }, el("b", {}, lead.name), " leiðir vikuna með ", el("b", {}, fmtDur(diff)), ` · ${tail}`);
}

let prevLeader;
function board(period, { small = false } = {}) {
  const rows = totals(period);
  const [a, b] = [rows[0]?.min ?? 0, rows[1]?.min ?? 0];
  const share = a + b > 0 ? Math.min(0.6, Math.max(0.4, a / (a + b))) : 0.5;
  const w1 = +(share * 100).toFixed(2);
  const lead = leaderOf(rows);
  const me = S.me || 1;
  // Crown hops when the lead changes (Klukka board only).
  const hop = !small && prevLeader !== undefined && lead && prevLeader !== lead.id;
  if (!small) prevLeader = lead?.id ?? null;
  const halves = rows.map((r, i) => {
    const mine = r.id === me;
    const run = runOf(r.id);
    const kids = [
      el("div", { class: "name" }, lead?.id === r.id && icon("i-crown", `crown${hop ? " hop" : ""}`), el("span", {}, r.name)),
      liveDur(r.id, r.base, r.from, "div", { class: "score num" }),
    ];
    if (!small) {
      // Status only: each person runs their own clock (the partner's shows its time read-only).
      const r2 = run
        ? el("span", { class: "st" }, el("span", { class: "live" }), mine ? "í gangi" : el("span", { class: "num", "data-start": run.startedAt }, fmtTimer(now() - Date.parse(run.startedAt))))
        : el("span", { class: "st" }, "í pásu");
      kids.push(el("div", { class: "r2" }, r2));
    }
    return el("div", { class: `half ${pc(r.id)}${i === 0 ? "" : ""}` }, kids);
  });
  const notch = me === rows[0]?.id ? w1 / 2 : w1 + (100 - w1) / 2;
  return el(
    "section",
    { class: `board${small ? " sm" : ""}`, "aria-label": "Staðan þessa viku", style: `--w1:${w1}fr;--w2:${100 - w1}fr;--w1p:${w1}%;--notch:${notch}%` },
    el("div", { class: "halves" }, halves),
    el("div", { class: "vs" }, "vs"),
    el("span", { class: "mid", title: "jafnt" }),
    !small && el("span", { class: `notch ${pc(me)}` }),
  );
}

// ---------- Klukka ----------
function viewClock() {
  const me = S.me || 1;
  const rows = totals("week");
  const mins = [...new Set(S.chores.map((c) => c.minutes))];
  return [
    board("week"),
    leadLine(rows, "week"),
    stage(me),
    el("h2", {}, el("span", {}, `Bónus fyrir ${person(me).name}`), el("span", {}, mins.length === 1 ? `+${mins[0]} mín hver` : "")),
    el("div", { class: `bonus ${pc(me)}` }, S.chores.map(bonusTile)),
  ];
}

const C = 578.05; // ring circumference (r = 92)
function ringSvg(run) {
  const secs = run ? Math.max(0, (now() - Date.parse(run.startedAt)) / 1000) : 0;
  const delay = `animation-delay:-${(secs % 60).toFixed(2)}s`;
  const sparkle = svg(
    "g",
    { class: "tick" },
    svg("path", { d: "M106 -7.85Q110.37 9.63 127.85 14Q110.37 18.37 106 35.85Q101.63 18.37 84.15 14Q101.63 9.63 106 -7.85Z", fill: "var(--tint)" }),
    svg("path", { d: "M106 -2.15Q108.58 11.42 122.15 14Q108.58 16.58 106 30.15Q103.42 16.58 89.85 14Q103.42 11.42 106 -2.15Z", fill: "#ffc233" }),
  );
  return svg(
    "svg",
    { viewBox: "0 0 212 212", width: 212, height: 212, "aria-hidden": "true", overflow: "visible" },
    svg("circle", { cx: 106, cy: 106, r: 92, fill: "none", stroke: "var(--surface)", "stroke-width": 19 }),
    svg("circle", { cx: 106, cy: 106, r: 75.5, fill: "none", stroke: "var(--line)", "stroke-width": 5, "stroke-dasharray": "2 5.906", transform: "rotate(-90.6 106 106)" }),
    run && svg("circle", { class: "arc", cx: 106, cy: 106, r: 92, fill: "none", stroke: "var(--ring)", "stroke-width": 19, "stroke-linecap": "round", "stroke-dasharray": C, "stroke-dashoffset": C, transform: "rotate(-90 106 106)", style: delay, "data-lap": run.startedAt }),
    run ? svg("g", { class: "spin", style: delay, "data-spin": run.startedAt }, sparkle) : sparkle,
  );
}

function stage(id) {
  const run = runOf(id);
  const ms = run ? now() - Date.parse(run.startedAt) : 0;
  const busy = S.busy.has(`clock:${id}`);
  const go = () => clockTap(id, !!run);
  return el(
    "section",
    { class: `stage ${pc(id)}` },
    el(
      "div",
      { class: "dial" },
      ringSvg(run),
      el(
        "div",
        { class: "in" },
        el("div", { class: `t num${run ? "" : " idle"}${ms >= 3600e3 ? " long" : ""}`, "data-start": run?.startedAt }, run ? fmtTimer(ms) : "0:00"),
        el("div", { class: "c" }, run && [el("span", { class: "live" }), `síðan ${hhmm(run.startedAt)}`]),
      ),
    ),
    el(
      "div",
      { class: "side" },
      el("div", { class: "who" }, person(id).name),
      el("div", { class: "cap" }, "Í dag", liveDur(id, S.stats.days.at(-1)?.minutes[id] ?? 0, S.stats.today, "b", { class: "num" })),
      el("button", { class: `main-btn ${run ? "halt" : "go"}`, disabled: busy, onclick: go }, run ? "Stoppa" : "Byrja"),
    ),
  );
}

function twoLines(label) {
  const w = label.split(" ");
  return w.length < 2 ? label : [w.slice(0, -1).join(" "), el("br"), w.at(-1)];
}
function bonusTile(c) {
  const popping = S.pop?.chore === c.id;
  // Re-renders rebuild the tile: a negative delay resumes the pop instead of replaying it.
  const pe = popping ? `-${Date.now() - S.pop.at}ms` : "0ms";
  const burst = [
    [-16, -14, 18],
    [16, -18, 14],
    [18, 12, 20],
    [-14, 16, 12],
  ].map(([dx, dy, size], i) => {
    const s = icon("i-spark");
    s.setAttribute("style", `left:${50 + dx}%;top:${50 + dy}%;width:${size}px;height:${size}px;--dx:${dx}px;--dy:${dy}px;animation-delay:calc(${i * 60}ms + var(--pe))`);
    return s;
  });
  return el(
    "button",
    { class: popping ? "hit" : null, style: `--pe:${pe}`, disabled: S.busy.has(`bonus:${c.id}`), onclick: () => guarded(`bonus:${c.id}`, () => addBonus(c), 600) },
    icon(CHORE_ICON[c.id] || "i-spark"),
    el("span", {}, twoLines(c.name)),
    el("span", { class: "p5" }, `+${c.minutes}`),
    popping && el("span", { class: "burst" }, burst),
    popping && el("span", { class: "fly" }, `+${c.minutes} mín!`),
  );
}

// ---------- actions ----------
// A Stoppa this soon after our own Byrja is a double tap, not a stop.
const CLOCK_MIN_MS = 800;
const STOP_GRACE_MS = 2000;
const startedHere = new Map(); // personId -> Date.now() of this phone's last Byrja
const tooSoon = (id) => Date.now() - (startedHere.get(id) ?? 0) < STOP_GRACE_MS;
const clockTap = (id, running) => {
  if (running && tooSoon(id)) return;
  guarded(`clock:${id}`, () => (running ? stop(id) : start(id)), CLOCK_MIN_MS);
};

const start = (id) =>
  write(async () => {
    startedHere.set(id, Date.now());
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
    if (r.tooShort) return toast("Of stutt til að skrá.");
    const e = r.entry;
    // Undo deletes the entry and restarts the clock from its original start.
    toast(`Skráð: ${fmtDur(e.minutes)} · ${person(id).name}`, {
      meta: { stopOf: id },
      action: () => write(async () => (await api("DELETE", `entries/${e.id}?resume=1`), toast("Afturkallað"))),
    });
    if (e.minutes > LONG_CLOCK_MIN) editSheet(e, `Klukkan gekk í ${fmtDur(e.minutes)}. Stemmir það?`);
  });

let popTimer;
function addBonus(c) {
  const id = S.me || 1;
  return write(async () => {
    const e = await api("POST", "entries", { personId: id, chore: c.id });
    clearTimeout(popTimer);
    S.pop = { chore: c.id, at: Date.now() };
    popTimer = setTimeout(() => ((S.pop = null), render()), 900);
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
      { class: "fil", role: "group", "aria-label": "Sía" },
      [{ id: 0, name: "Allir" }, ...S.people].map((p) => el("button", { class: p.id ? pc(p.id) : null, "aria-pressed": String(S.filter === p.id), onclick: () => setFilter(p.id) }, p.id ? dot(p.id) : null, p.name)),
    ),
  ];
  const today = S.stats.today;
  let days = new Map();
  for (const e of S.entries) {
    const k = dayKey(e.start);
    if (!days.has(k)) days.set(k, []);
    days.get(k).push(e);
  }
  // Running clocks go first in "Í dag".
  const running = S.running.filter((r) => !S.filter || r.personId === S.filter);
  if (running.length && !days.has(today)) days = new Map([[today, []], ...days]);
  if (!days.size) {
    out.push(
      S.filter ? el("div", { class: "empty" }, el("p", {}, "Engar færslur.")) : el("div", { class: "empty" }, el("p", {}, "Engar færslur enn."), el("p", {}, "Byrjaðu klukkuna eða ýttu á bónus.")),
    );
  }
  for (const [k, list] of days) {
    const who = S.filter ? [person(S.filter)] : S.people;
    const totalsText = who
      .map((p) => {
        let m = list.filter((e) => e.personId === p.id).reduce((n, e) => n + e.minutes, 0);
        if (k === today) m += runningSince(p.id, today);
        return `${p.name} ${fmtDur(m)}`;
      })
      .join(" · ");
    out.push(el("div", { class: "day" }, el("b", {}, dayHeader(k).toUpperCase()), el("span", { class: "num" }, totalsText)));
    const rows = [...(k === today ? running.map(runningRow) : []), ...list.map(entryRow)];
    out.push(el("ul", { class: "list" }, rows));
  }
  out.push(
    el(
      "div",
      { class: "foot" },
      S.more ? el("button", { class: "more", onclick: () => loadOlder().catch(() => ($banner.hidden = false)) }, "Sýna eldri") : el("span"),
      el("button", { class: "more", onclick: namesSheet }, "Breyta nöfnum"),
    ),
  );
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
const badge = (e) => icon(e.chore ? CHORE_ICON[e.chore] || "i-spark" : "i-clock");

function runningRow(r) {
  return el(
    "li",
    {},
    el(
      "button",
      { class: `rowi run ${pc(r.personId)}`, onclick: () => (location.hash = "#klukka") },
      el("span", { class: "bdg" }, icon("i-clock")),
      el("div", { class: "grow" }, el("div", { class: "tt" }, "Skeiðklukka"), el("div", { class: "sub" }, dot(r.personId), `${person(r.personId).name} · í gangi síðan ${hhmm(r.startedAt)}`)),
      el("span", { class: "dur" }, el("span", { class: "live" }), el("span", { "data-start": r.startedAt }, fmtTimer(now() - Date.parse(r.startedAt)))),
    ),
  );
}
// Behind Access each login edits only its own entries (the server enforces it too).
const canEdit = (personId) => !S.identity || personId === S.me;
function entryRow(e) {
  const when = e.kind === "bonus" ? hhmm(e.start) : `${hhmm(e.start)}–${hhmm(e.end)}`;
  const sub = [person(e.personId).name, when, e.note && e.note !== entryTitle(e) ? e.note : null].filter(Boolean).join(" · ");
  return el(
    "li",
    {},
    el(
      canEdit(e.personId) ? "button" : "div",
      { class: `rowi ${pc(e.personId)}`, onclick: canEdit(e.personId) ? () => editSheet(e) : null },
      el("span", { class: "bdg" }, badge(e)),
      el("div", { class: "grow" }, el("div", { class: "tt" }, entryTitle(e)), el("div", { class: "sub" }, dot(e.personId), sub)),
      el("span", { class: "dur" }, durNodes(e.minutes)),
    ),
  );
}

function editSheet(e, hint) {
  const dateText = (k) => `${dayLong(k)} ${k.slice(0, 4)}`;
  const dateShown = el("span", {}, dateText(e.start.slice(0, 10)));
  const timeShown = el("span", { class: "num" }, e.start.slice(11, 16));
  const date = el("input", { type: "date", value: e.start.slice(0, 10), "aria-label": "Dagur", onchange: () => date.value && (dateShown.textContent = dateText(date.value)) });
  const time = el("input", { type: "time", value: e.start.slice(11, 16), "aria-label": "Byrjaði kl.", onchange: () => (timeShown.textContent = time.value) });
  const mins = el("input", { type: "text", inputmode: "numeric", value: Math.round(e.minutes), "aria-label": "Lengd í mínútum" });
  const err = el("p", { class: "err", role: "alert" });
  const step = (d) => (mins.value = Math.min(600, Math.max(1, (parseInt(mins.value, 10) || 0) + d)));

  const save = () => {
    const raw = mins.value.trim();
    const lengthChanged = raw !== String(Math.round(e.minutes));
    const m = Number(raw);
    if (lengthChanged && (!Number.isInteger(m) || m < 1 || m > 600)) return (err.textContent = "Lengd verður að vera 1–600 mín.");
    const t = Date.parse(`${date.value}T${time.value}:00Z`);
    if (Number.isNaN(t)) return;
    const startIso = new Date(t).toISOString();
    const patch = {};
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
  const acts = el("div", { class: "acts" });
  const drawActs = () =>
    acts.replaceChildren(
      el("button", { class: "pri", onclick: save }, "Vista"),
      el("div", { class: "two" }, el("button", { class: "sec", onclick: closeSheet }, "Hætta við"), el("button", { class: "sec", onclick: confirmDel }, icon("i-trash"), "Eyða færslu")),
    );
  const confirmDel = () =>
    acts.replaceChildren(el("p", { class: "ask" }, "Eyða þessari færslu?"), el("div", { class: "two" }, el("button", { class: "sec", onclick: drawActs }, "Hætta við"), el("button", { class: "kill", onclick: del }, "Eyða")));
  drawActs();

  openSheet([
    el("h3", {}, "Breyta færslu"),
    hint && el("p", { class: "hint" }, hint),
    el("div", { class: "f" }, el("span", { class: "lb" }, "Hver"), el("span", { class: "ro" }, dot(e.personId), " ", person(e.personId).name)),
    el("div", { class: "f" }, el("span", { class: "lb" }, "Tegund"), el("span", { class: "ro" }, e.choreName || kindName(e))),
    el("div", { class: "f" }, el("span", { class: "lb" }, "Dagur"), el("label", { class: "val" }, dateShown, date)),
    el("div", { class: "f" }, el("span", { class: "lb" }, "Byrjaði kl."), el("label", { class: "val" }, timeShown, time)),
    el(
      "div",
      { class: "f" },
      el("span", { class: "lb" }, "Lengd"),
      el(
        "div",
        { class: "stp" },
        el("button", { onclick: () => step(-5), "aria-label": "Mínus 5 mínútur" }, "−5"),
        el("label", {}, mins, el("small", {}, "mín")),
        el("button", { onclick: () => step(5), "aria-label": "Plús 5 mínútur" }, "+5"),
      ),
    ),
    err,
    acts,
  ]);
}

function namesSheet() {
  const inputs = S.people.map((p) => el("input", { class: "txt", type: "text", maxlength: 12, value: p.name, "aria-label": `Nafn ${p.id}` }));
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
  // Behind Access: unlink a login so the next new login takes this person (to fix a mix-up).
  const linkRow = (p) => {
    const box = el("div", { class: "f link" });
    const draw = () =>
      box.replaceChildren(
        el("span", { class: "lb" }, p.id === S.me ? `${p.name} (þú)` : p.name),
        p.linked ? el("button", { class: "sec sm", onclick: ask }, "Aftengja aðgang") : el("span", { class: "ro" }, "Bíður eftir innskráningu"),
      );
    const ask = () =>
      box.replaceChildren(
        el("p", { class: "ask" }, `Aftengja ${p.name}? Næsti nýi aðgangur sem opnar Snurfusa tekur þetta sæti. Færslurnar haldast.`),
        el("div", { class: "two" }, el("button", { class: "sec", onclick: draw }, "Hætta við"), el("button", { class: "kill", onclick: unlink }, "Aftengja")),
      );
    const unlink = () => {
      closeSheet();
      return write(async () => (await api("DELETE", `people/${p.id}/email`), toast(`${p.name} aftengd(ur)`)));
    };
    draw();
    return box;
  };
  openSheet([
    el("h3", {}, "Breyta nöfnum"),
    S.people.map((p, i) => el("label", { class: "f" }, el("span", { class: "lb" }, `Nafn ${i + 1}`), inputs[i])),
    err,
    S.identity && [el("h3", { class: "sub-h" }, "Aðgangar"), S.people.map(linkRow)],
    el("div", { class: "acts" }, el("button", { class: "pri", onclick: save }, "Vista"), el("button", { class: "sec", onclick: closeSheet }, "Hætta við")),
  ]);
}

// ---------- Tölfræði ----------
function viewStats() {
  const s = S.stats;
  const period = S.period;
  const rows = totals(period);
  const total = rows.reduce((n, r) => n + r.min, 0);
  // Completed weeks: all but the current one.
  const done = s.weeks.slice(0, -1);
  const winner = (w) => {
    const [a, b] = S.people.map((p) => Math.round(w.minutes[p.id] ?? 0));
    return a === b ? null : a > b ? S.people[0] : S.people[1];
  };
  const last = done.at(-1) && winner(done.at(-1));
  const wins = S.people.map((p) => `${p.name} ${done.filter((w) => winner(w)?.id === p.id).length}`).join(" · ");
  const longest = s.streak?.longest ?? 0;
  return [
    el(
      "div",
      { class: "seg2", role: "group", "aria-label": "Tímabil" },
      [["week", "Þessi vika"], ["month", "Þessi mánuður"]].map(([k, label]) => el("button", { "aria-pressed": String(period === k), onclick: () => ((S.period = k), render()) }, label)),
    ),
    board(period, { small: true }),
    leadLine(rows, period),
    el(
      "div",
      { class: "meta" },
      el("div", {}, period === "week" ? "Samtals í vikunni" : "Samtals í mánuðinum", el("b", { class: "num" }, fmtDur(total))),
      el("div", {}, "Snurfumeistari síðustu viku", el("b", {}, last ? [icon("i-crown", "crown"), last.name] : "Jafntefli")),
      el("div", {}, `Vikur unnar (síðustu ${done.length})`, el("b", { class: "num" }, wins)),
      el("div", {}, "Lengsta röð", el("b", {}, icon("i-flame"), longest === 1 ? "1 dagur" : `${longest} dagar`)),
    ),
    chartCard("day"),
    chartCard("week"),
  ];
}

// Grouped bars, person 1 left, person 2 right (design §5). Running time counts in.
function chartCard(kind) {
  const s = S.stats;
  const daily = kind === "day";
  const src = daily ? s.days.map((d) => ({ key: d.date, m: { ...d.minutes } })) : s.weeks.map((w) => ({ key: w.week, m: { ...w.minutes } }));
  for (const p of S.people) src.at(-1).m[p.id] = (src.at(-1).m[p.id] ?? 0) + runningSince(p.id, daily ? s.today : s.thisWeek.from);
  const n = src.length;
  const W = 330, G = 34, PW = W - G, PT = 10, PH = 150, base = PT + PH, H = base + 34;
  const slot = PW / n;
  const bw = daily ? 7 : 9;
  const sel = S.sel[kind] ?? n - 1;
  const val = (d, p) => d.m[p.id] ?? 0;
  const line = (d) => `${daily ? dayLong(d.key) : `Vika ${isoWeek(d.key)}`} · ${S.people.map((p) => `${p.name} ${fmtDur(val(d, p))}`).join(" · ")}`;

  const maxMin = Math.max(0, ...src.flatMap((d) => S.people.map((p) => val(d, p))));
  // 1 h a line per day and 2 h per week, coarser when a big day would crowd the axis (at most 5 lines).
  const step = [daily ? 1 : 2, 2, 4, 6, 12, 24, 48].find((s) => maxMin / 60 / s <= 5) ?? Math.ceil(maxMin / 60 / 5 / 24) * 24;
  const topH = Math.max(step, Math.ceil(maxMin / 60 / step) * step);
  const y = (min) => base - (min / (topH * 60)) * PH;

  const totalsText = S.people.map((p) => `${p.name} ${fmtDur(src.reduce((t, d) => t + val(d, p), 0))}`).join(", ");
  const title = daily ? "Á dag, síðustu 14 dagar" : "Á viku, síðustu 12 vikur";
  const root = svg("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `${title}. Samtals: ${totalsText}` });
  root.append(svg("rect", { class: "band", x: G + sel * slot, y: PT, width: slot, height: PH }));
  for (let h = step; h <= topH; h += step) {
    root.append(svg("line", { class: "grid", x1: G, x2: W, y1: y(h * 60), y2: y(h * 60) }), svg("text", { x: G - 4, y: y(h * 60) + 3.5, "text-anchor": "end" }, `${h} klst`));
  }
  const current = daily ? s.today : s.thisWeek.from;
  src.forEach((d, i) => {
    const x0 = G + i * slot + (slot - (2 * bw + 2)) / 2;
    S.people.forEach((p, j) => {
      const v = val(d, p);
      if (v <= 0) return;
      const x = x0 + j * (bw + 2);
      const top = y(v);
      const r = Math.min(3, (base - top) / 2, bw / 2);
      root.append(svg("path", { class: `b ${pc(p.id)}`, d: `M${x} ${base}V${top + r}Q${x} ${top} ${x + r} ${top}H${x + bw - r}Q${x + bw} ${top} ${x + bw} ${top + r}V${base}Z` }));
    });
    const cx = G + i * slot + slot / 2;
    const dt = keyDate(d.key);
    root.append(svg("text", { class: `x${d.key === current ? " now" : ""}`, x: cx, y: base + 14, "text-anchor": "middle" }, daily ? WL[dt.getUTCDay()] : String(isoWeek(d.key))));
    if (daily && dt.getUTCDay() === 1) root.append(svg("text", { x: cx, y: base + 28, "text-anchor": "middle" }, `${dt.getUTCDate()}.${dt.getUTCMonth() + 1}.`));
    if (!daily && i === 0) root.append(svg("text", { x: cx, y: base + 28, "text-anchor": "middle" }, "vika"));
  });
  root.append(svg("line", { class: "base", x1: G, x2: W, y1: base, y2: base }));
  if (maxMin === 0) root.append(svg("text", { x: G + PW / 2, y: PT + PH / 2, "text-anchor": "middle" }, "Ekkert að sýna enn."));
  src.forEach((d, i) => root.append(svg("rect", { class: "hit", x: G + i * slot, y: 0, width: slot, height: H, onclick: () => ((S.sel[kind] = i), render()) }, svg("title", {}, line(d)))));

  return el(
    "section",
    { class: "chart" },
    el("h2", {}, el("span", {}, daily ? "Á dag" : "Á viku"), el("span", {}, daily ? "síðustu 14 dagar" : "síðustu 12 vikur")),
    el("div", { class: "lg" }, S.people.map((p) => el("span", {}, dot(p.id), p.name))),
    el("p", { class: "ro", "aria-live": "polite" }, line(src[sel])),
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
          src
            .slice()
            .reverse()
            .map((d) => el("tr", {}, el("td", {}, daily ? dayLong(d.key) : `${isoWeek(d.key)} (${dayLong(d.key)})`), S.people.map((p) => el("td", {}, fmtDur(val(d, p)))))),
        ),
      ),
    ),
  );
}

// ---------- loop ----------
function tick() {
  const t = now();
  document.querySelectorAll("[data-start]").forEach((n) => {
    const ms = t - Date.parse(n.dataset.start);
    n.textContent = fmtTimer(ms);
    if (n.classList.contains("t")) n.classList.toggle("long", ms >= 3600e3);
  });
  document.querySelectorAll("[data-from]").forEach((n) => {
    const v = Number(n.dataset.base) + (t - Date.parse(n.dataset.from)) / 60000;
    if (n.dataset.fmt === "parts") n.replaceChildren(...durNodes(v));
    else n.textContent = fmtDur(v);
  });
  // Reduced motion: no lap animation; the arc and sparkle step once a second.
  if (reduced.matches) {
    document.querySelectorAll("[data-lap]").forEach((n) => {
      const f = (((t - Date.parse(n.dataset.lap)) / 1000) % 60) / 60;
      n.style.strokeDashoffset = String(C * (1 - f));
    });
    document.querySelectorAll("[data-spin]").forEach((n) => {
      const f = (((t - Date.parse(n.dataset.spin)) / 1000) % 60) / 60;
      n.style.transform = `rotate(${f * 360}deg)`;
    });
  }
  fitScores();
}
// A narrow half (down to 40 %) can't hold "31 klst 19 mín" at full size: shrink until it fits.
function fitScores() {
  document.querySelectorAll(".half .score").forEach((n) => {
    n.style.fontSize = "";
    const cs = getComputedStyle(n);
    const room = n.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const r = document.createRange();
    r.selectNodeContents(n);
    for (let i = 0; i < 3; i++) {
      const used = r.getBoundingClientRect().width;
      if (used <= room) break;
      n.style.fontSize = `${Math.max(22, Math.floor((parseFloat(getComputedStyle(n).fontSize) * room) / used))}px`;
    }
  });
}
let poll;
function startPolling() {
  clearInterval(poll);
  if (S.blocked) return;
  if (document.visibilityState === "visible") poll = setInterval(refresh, POLL_MS);
}
document.addEventListener("visibilitychange", () => {
  // Re-render on return so the ring laps re-sync to the clock.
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
loadGivenName().then(() => refresh(true)).then(startPolling);
if ("serviceWorker" in navigator) {
  // An installed app can stay open for days: check for a new version on return,
  // and reload once when it takes over. Not on first install (no controller yet),
  // and at most once a minute in case something keeps swapping workers.
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    const last = Number(sessionStorage.getItem("snurfusa.swReload") || 0);
    if (!hadController || Date.now() - last < 60e3) return;
    sessionStorage.setItem("snurfusa.swReload", String(Date.now()));
    location.reload();
  });
  navigator.serviceWorker.register("/sw.js").then((reg) => {
    document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && reg.update().catch(() => {}));
  });
}
