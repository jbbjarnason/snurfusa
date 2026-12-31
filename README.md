# Snurfusa

Skeiðklukka fyrir tiltekt heimilisins: two people, one stopwatch each, a few
one-tap "bonus" chores, and graphs of who tidied how much. Icelandic UI,
phone-first PWA (iPhone: Share → Add to Home Screen).

- **Klukka**: your clock (big) and the other person's (compact). A running clock
  lives on the server, so it survives closing the page and shows on both phones.
  Bonus grid: +5 min per tap. Every entry gets a 10 s **Afturkalla** toast
  (undo of a stop puts the clock back to running from its original start).
- **Saga**: history by day, filter per person, edit (who, day, start, length)
  or delete with an in-page confirm.
- **Tölfræði**: this week / this month comparison, per day (14 days) and per
  week (12 weeks) grouped bar charts, tap a bar for its numbers, table view.

Days and weeks are bucketed in Atlantic/Reykjavik (UTC, no DST); weeks start
Monday. An entry counts on the day it started.

## Architecture

Cloudflare Pages + Pages Functions + D1. No build step.

| Path | What |
|---|---|
| `public/` | Static PWA (Pages output dir): `index.html`, `app.js`, `style.css`, `sw.js` (app shell only), manifest, icons |
| `functions/api/[[path]].js` | Pages Function for `/api/*`; binds D1 as `DB` |
| `src/api.js` | Router + validation, fetch-style `(Request, store) → Response` (web APIs only) |
| `src/store.js` | All storage behind one module over a one-method SQL adapter `db.all(sql, params)` |
| `src/stats.js`, `src/time.js` | Day/week/month aggregation (pure) |
| `src/config.js` | Time zone, bonus chore list (add chores here), chart ranges |
| `migrations/` | D1 schema (`wrangler d1 migrations`), seeds people 1 "Jón" and 2 "Maki" |
| `test/` | `node:test` tests against the handler with `node:sqlite` in memory and the real migrations |

Sync between phones: the page polls `/api/state` (which includes the stats)
every 5 s while visible, and at once when it becomes visible again; Saga also
reloads its list. The page is only redrawn when the data changed. After three
failed polls while the phone is online it reloads once (an expired Access
session then shows the Cloudflare login).

## Who is who (Cloudflare Access login)

The app has no login of its own. Cloudflare Access sits in front of **both**
hostnames (snurfusa.vikan.app and snurfusa.pages.dev). Pages Functions don't
get Access's `Cf-Access-Authenticated-User-Email` header, so the API reads the
signed Access JWT (`Cf-Access-Jwt-Assertion` header, else the
`CF_Authorization` cookie) and verifies it (`src/access.js`, WebCrypto RS256)
against the team keys at
`https://square-breeze-cb87.cloudflareaccess.com/cdn-cgi/access/certs`
(cached per isolate): signature, `exp`, `iss`, and `aud` when the optional
env var `ACCESS_AUD` (the Access application's AUD tag) is set. A token that
fails is `401 {"error":"bad_token"}` (the page reloads so Access can log in
again). If the email header is present it is used as is.

- The first login the app hasn't seen takes person 1, the second person 2
  (lowest unlinked id; one atomic UPDATE). The person is named from the
  Google first name, which the page reads once from
  `/cdn-cgi/access/get-identity` and sends as `X-Snurfusa-Name`
  (URI-encoded); without it, the part of the email before `@`, capitalised.
  Names stay editable. Existing entries stay on their person ids.
- After that "me" is the person linked to the login: no picker, no switching.
- Once both are linked, any other login gets `403 {"error":"not_member"}` on
  every `/api` route except `/api/healthz`, and the page shows "Þessi aðgangur
  er ekki skráður í Snurfusa" with no data.
- Each login may start/stop/cancel only its own clock and add, edit or delete
  only its own entries (`403 {"error":"not_yours"}`); both can read everything
  and rename both people.
- To fix a mix-up: Saga → Breyta nöfnum → Aftengja aðgang. The next new
  login takes that person.
- Emails are stored in `people.email` and never sent to the page (only `linked`).

With no Access header and no token at all (local `wrangler pages dev`, tests)
there is no identity: everything is allowed and each device picks "me" once
(stored in localStorage). The page only accepts that mode on localhost; on any
other host `identity: false` shows an error instead.

All input is validated server-side; the UI renders names and notes as text only.

## API

JSON in and out. Times are ISO-8601 UTC strings. Errors: `{ "error": "..." }`
with 400 (validation), 401 (`bad_token`), 403 (`not_member`, `not_yours`; only behind Access), 404 (unknown person/entry/path, including `/api` itself), 409 (stop when not running), 413.

| Method & path | Body | Returns |
|---|---|---|
| `GET /api/state` | | `{ me, identity, people: [{id,name,linked}], running: [{personId,startedAt}], chores: [{id,name,minutes}], stats, serverTime }` (stats as `GET /api/stats`; `me` = the logged-in person's id, `null` and `identity: false` without Access) |
| `GET /api/people` | | `[{id,name,linked}]` |
| `PUT /api/people/:id` | `{ name }` (1–40 chars) | `{id,name,linked}` |
| `DELETE /api/people/:id/email` | | `{id,name,linked:false}`: unlink the login; the next new login takes this person |
| `POST /api/sessions/:personId/start` | | `{personId, startedAt, alreadyRunning}` (idempotent: an already running clock is returned as is) |
| `POST /api/sessions/:personId/stop` | | `201 { entry, tooShort: false }`; `200 { entry: null, tooShort: true }` for a run under 1 min (nothing saved); `409` if not running. Atomic (one D1 batch). |
| `DELETE /api/sessions/:personId` | | `{cancelled: bool}`: throw a running clock away without an entry |
| `GET /api/entries?limit=50&before=<iso>&personId=<id>` | | `[Entry]`, newest first (limit ≤ 200) |
| `POST /api/entries` | bonus: `{ personId, chore }` | `201` Entry (chore's fixed minutes, now) |
| `POST /api/entries` | manual: `{ personId, minutes, start?, note?, chore?, kind?, seconds? }` | `201` Entry. `kind` + `seconds` (instead of minutes, up to 7 days) let undo re-create a deleted entry exactly |
| `GET /api/entries/:id` | | Entry |
| `PATCH /api/entries/:id` | any of `{ personId, minutes, start, chore, note }` | Entry (behind Access only your own entries, and `personId` only to yourself) |
| `DELETE /api/entries/:id[?resume=1]` | | `{ deleted: Entry, resumed: Session\|null }`. With `resume=1` a stopwatch entry restarts its clock from the entry's start; if the clock was started again meanwhile, its start is moved back to the entry's start (no time lost). Atomic. |
| `GET /api/stats` | | see below |
| `GET /api/healthz` | | `{ok:true}` |

Entry: `{ id, personId, kind: "timer"|"bonus"|"manual", chore, choreName, note, start, end, minutes, seconds }`
(`minutes` to one decimal, `end = start + seconds`; typed minutes 0–1440, notes ≤ 200 chars).

Stats: `{ today, people, thisWeek: {from, minutes: {1: n, 2: n}}, thisMonth: {month, minutes}, days: [{date, minutes}] (14, oldest first), weeks: [{week (Monday), minutes}] (12, oldest first), streak: {days, longest, loggedToday} }`.

`streak` counts days in a row on which anyone logged at least one minute (Reykjavik days). `days` ends today, or yesterday when nothing is logged yet today (`loggedToday: false`); `longest` is the best run within the last 400 days (the streak query only looks that far back, so polls stay cheap).

## Run locally

Needs Node ≥ 22.13.

```sh
npm install
npm test                       # API + aggregation tests (node:test, node:sqlite)
npm run db:migrate:local       # wrangler d1 migrations apply snurfusa --local
npm run dev                    # wrangler pages dev → http://localhost:8788
```

Local D1 data lives in `.wrangler/` (git-ignored). No Cloudflare login is needed
for local dev.

## Deploy (Jón does these himself)

1. `npx wrangler login`
2. Create the database in the EU jurisdiction:
   `npx wrangler d1 create snurfusa --jurisdiction eu`
3. Put the printed `database_id` into `wrangler.toml` (replace the zeros) and
   **commit and push it before the first Git build**: the Pages build reads the
   D1 binding `DB` from `wrangler.toml`, so no binding is set in the dashboard.
4. Apply the schema: `npm run db:migrate:remote`
   (`wrangler d1 migrations apply snurfusa --remote`)
5. Create the Pages project, either
   - **Git**: Cloudflare dashboard → Workers & Pages → Create → Pages → connect
     `jbbjarnason/snurfusa`, production branch `master`, no build command,
     output directory `public`, or
   - **CLI**: `npm run deploy` (`wrangler pages deploy`).
6. Custom domain: Pages project → Custom domains → `snurfusa.vikan.app`.
7. Cloudflare Zero Trust → Access → Applications → Add → Self-hosted, with
   **both** hostnames on the same application:
   - `snurfusa.vikan.app`
   - `snurfusa.pages.dev` (required: otherwise the app and its API are open
     to anyone on the pages.dev address)

   Attach the existing **Fjölskyldan** policy (email one-time code). Set the
   application's session duration to the longest available (e.g. 1 month),
   so the phones rarely have to log in again.
8. Check in a private browser window that both `https://snurfusa.vikan.app`
   and `https://snurfusa.pages.dev` (and `/api/state` on each) ask for the
   Access login before showing anything.

New migrations later: add `migrations/000N_*.sql`, run step 4 again.
