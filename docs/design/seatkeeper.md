# Design: Seatkeeper v1

This document describes the earlier Google Form version. The current design is
[seatkeeper-slack-workflows.md](seatkeeper-slack-workflows.md), which says which rules here still apply.

Source of truth for requirements: `/home/lestrrat/dev/src/github.com/lestrrat/seatkeeper/.tmp/brief.md` (main
checkout, untracked), as amended by the owner's scope change: attendee notices go out as **Slack DMs from a Slack app
bot, not email**, and the brief's "no custom Slack app" rule is lifted. This doc wins on design choices; the brief
plus that amendment win on requirements.

## Problem

Internal events need registration with a hard seat limit. Employees register via a Google Form link shared in Slack,
get a confirmation or waitlist notice as a Slack DM, and staff check attendees in from phones. Repo is empty;
everything is new.

Success criteria:

- All six acceptance tests in the brief pass, each mapped to an automated Node test or a manual runbook step
  (see "Acceptance test mapping"). Acceptance test 6's "failed email" reads as "failed Slack notice".
- `npm test` passes with zero npm dependencies installed.
- No company identifiers, script IDs, Slack tokens, or other credentials are tracked in git (enforced by a
  repo-hygiene test).
- One owner account can deploy from a clean clone by following `README.md` only.

**Out of scope:** email notices (no email fallback), multiple events per deployment, self-service cancellation, QR
codes, guest tickets, assigned seating, Slack slash commands or interactive Slack features, data retention/deletion
tooling, demotion when capacity is lowered, archive/reset of an event (new event = new deployment).

## Assumptions

- Web app is deployed **execute as me** (`USER_DEPLOYING`) with access **anyone in the domain** (`DOMAIN`). Staff need
  no Sheet access; the script reads the Sheet with owner rights and authorizes every call server-side. "Execute as
  user accessing" was rejected because staff would need edit access to the Sheet, breaking "Sheet access is
  organizers only" and letting staff bypass the lock by editing cells.
- Staff and organizers are listed in a `Staff` tab with a `role` column (`STAFF` | `ORGANIZER`). The deployment owner
  (Script Property `OWNER_EMAIL`) is implicitly `ORGANIZER`. Organizers are implicitly staff. Identity =
  `Session.getActiveUser().getEmail()`, lower-cased; empty → no access. Sheet editor lists (`getEditors()`) are not
  used, to keep authorization explicit, testable in Node, and free of extra OAuth scopes.
- Organizers trigger cancellation and notice retry from a custom **Seatkeeper menu** on the Sheet, not by editing a
  status column. Cancel and retry menu actions write only the Sheet; they never read the Form or call Slack. "Run
  setup" and "Check Slack connection" are owner-only exceptions.
- `OWNER_EMAIL` is set by the first successful `setup()` run. README tells the owner to run `setup` immediately after
  `clasp create`, before sharing the Sheet with anyone.
- Slack notices are sent only from executions that run as the owner: the form-submit trigger and a 5-minute
  time-driven trigger (both created by the owner's `setup`). The Slack bot is the visible sender. Notices caused by
  menu actions (promotion, cancellation, retry) go out on the next timer run, within ~5 minutes. Reason: the bot
  token is read only in owner-run executions, and organizers' menu runs never make outbound requests.
- Attendees are found in Slack by their verified Google Workspace email via `users.lookupByEmail`. Assumption: the
  company's Slack accounts use the same work email.
- The DM is sent by `chat.postMessage` with `channel` = the Slack user ID, which opens the bot's DM with that user.
  Bot scopes: `users:read.email`, `chat:write`, `im:write`. If the Slack console requires `users:read` alongside
  `users:read.email`, the README tells the owner to add it.
- The bot token is stored only in the Script Property `SLACK_BOT_TOKEN`, set by the owner by hand in the Apps Script
  editor (Project Settings → Script properties). No code reads a token from user input, writes it to the Sheet, logs
  it, or puts it in a URL or request body; it appears only in the `Authorization: Bearer` header.
- One sender at a time: every run may process responses, but only the run holding the **send lease** (Script
  Property `SLACK_SENDER_UNTIL_MS`, taken and renewed under the script lock) calls Slack. Other runs skip sending.
  The holder releases the lease on every exit, including a throw, best-effort and without needing the lock.
- **One notice in flight.** The sender claims exactly one row, sends it, then in a single lock hold records that
  row's result and claims the next row. So at any moment at most one row is `SENDING` per sender, and with the lease
  there is one sender. A crash, kill, or record-step lock failure therefore leaves at most one `SENDING` row, which
  is the only notice that may be sent twice (see the notification-model bullet). The cost is one lock acquisition and
  one Reservations reload per notice (see Performance).
- The sender starts each lookup at least `SLACK_MIN_INTERVAL_MS = 1800` after the previous one and starts no new
  notice after `SEND_HARD_STOP_MS = 240000` from execution start. With one sender and the minimum interval, lookups
  stay ≈ 34/minute or fewer at any call latency (the extra one comes from a lease handover), under
  `users.lookupByEmail`'s ~50/minute tier, even when every form submission starts its own trigger run. A killed
  sender's lease expires after `SENDING_STALE_MS` (10 min).
- Slack rate limits: HTTP 429 (or `ok:false` with `error: 'ratelimited'`) marks that notice `FAILED`, stores a backoff
  time in the Script Property `SLACK_RETRY_AFTER_MS` = max(existing value, now + `Retry-After` seconds; default 60 s
  if the header is missing or invalid), and ends the send run. No run claims or sends before that time; the other
  rows stay `PENDING`.
- Run-wide failures: a token-level Slack error (`invalid_auth`, `not_authed`, `token_revoked`, `token_expired`,
  `account_inactive`, `missing_scope`) records the current notice as `FAILED`, then marks every `PENDING` row and
  every stale `SENDING` row `FAILED` with the same error in one lock hold, with no further Slack calls, and ends the
  send run. A missing token does the same before any row is claimed (error `token_missing`). This makes the problem
  visible on every affected row at once. Organizers retry after the owner fixes the token or scopes.
- Form-trigger runs are cheap, so a 1000-registration burst neither exhausts the daily trigger-runtime quota nor
  crowds the lock (see "Burst load"):
  - **Ingest throttle:** a form run skips ingestion (and its settle sleep) when the Script Property
    `LAST_INGEST_MS` is less than `INGEST_THROTTLE_MS = 30000` old. Only form runs set it, as soon as their
    `processPending_` holds the lock, after re-checking it under the lock (a form run that finds it fresh there
    returns without ingesting). So form runs ingest at most once per 30 s, and a lone registration (no form ingest in
    the previous 30 s) is normally ingested by its own run (unless its 2 s lock wait finds the lock busy, in which
    case it is ingested by a later run, at worst the next timer run). Timer ingests neither read nor set it. The 30 s window is
    measured from the earlier run's lock time, about 3-5 s after that earlier submission, so a registration needs to
    come about 35 s or more after the previous one to be ingested by its own run.
  - **Short lock wait:** a form run waits at most `LOCK_MS_.FORM_TRIGGER = 2000` for the lock in `processPending_`
    and in the sender's first lock attempt, and returns quietly when it is busy.
  - Both are safe because every later run ingests all unprocessed responses and sends all pending notices. A
    registration waits at most until the next run that ingests, at worst the next timer run (≤ 5 min). Timer runs
    never skip ingestion and keep the 30 s wait. The sender's record step always uses the 30 s wait with one retry,
    because giving up there would cost a duplicate DM.
- Organizers are trusted with the bot token. Anyone who can edit the Sheet can open and edit the bound script, so no
  storage location (Script Properties or the owner's User Properties) hides the token from them. Script Properties
  is used as directed, and README says organizers can see it.
- No email fallback, as directed. Attendees whose work email does not match a Slack account get a `FAILED` notice
  with `lookup: users_not_found` and are contacted by hand. Rollout includes confirming with the Slack admin that
  Slack accounts use the Workspace email.
- Script project is **container-bound** to the Sheet, created and pushed with **clasp 3.x** (primary path). README also
  documents a manual copy-paste fallback for Workspaces where the Apps Script API is disabled.
- `.clasp.json` (contains the script ID) is gitignored; `.clasp.json.example` is tracked. clasp credentials live in
  the user's home directory, never in the repo.
- Form is not linked to a Sheet destination. Responses are read with `FormApp` because only `FormResponse.getId()`
  gives a stable per-response ID for tie-breaking and idempotency.
- Ordering key = (`submittedMs` from `FormResponse.getTimestamp()`, then `responseId` by code-unit string comparison).
- Settle window `SETTLE_MS = 3000`: a run only processes responses with `submittedMs <= runNow - SETTLE_MS`, and the
  form-submit path sleeps `SETTLE_MS` before taking the lock to ingest (skipped together with the ingest when
  throttled). Assumption: a response is visible in `getResponses()` within 3 s of its timestamp. A response
  discovered after a later response was already processed is processed on discovery and logged as `LATE_ORDER`.
- `reservationId` = the creating response's `responseId` (deterministic → crash-safe reprocessing).
- A cancelled attendee who submits again gets a new reservation at the back of the line (new submission time).
  A submission while the email holds an active reservation (`CONFIRMED`, `WAITLISTED`, `CHECKED_IN`) is `DUPLICATE`
  and sends no notice.
- Check-in is a distinct status `CHECKED_IN`. Capacity counts `CONFIRMED` + `CHECKED_IN`. `CHECKED_IN` cannot be
  cancelled.
- Lowering capacity below the occupied count never demotes anyone; new registrations are waitlisted. Raising capacity
  promotes from the waitlist on the next processing run.
- Notification model: one notification slot per reservation (`notifyKind`, `notifyStatus`). Every status change
  except check-in sets a new kind with `PENDING`. `PENDING` is sent automatically. `FAILED` (user not found, Slack
  API error, rate limit, missing token, network error) is sent again only after an organizer runs "Retry failed Slack
  messages". Retry changes only `notify_*` columns. Delivery is at-least-once with at most **one** duplicate DM per
  failure event. There are two such events:
  - A crash, kill, Sheets error, or record-step lock failure (both tries) after a successful send leaves that one row
    `SENDING`. It is reclaimed and sent again after `SENDING_STALE_MS` (10 min).
  - A `post: fetch_error` or `post: http_5xx` can happen after Slack already delivered the message. The row is
    `FAILED`, and an organizer's Retry sends it again.
  At any moment a live sender has at most one `SENDING` row of its own. Each earlier failure of the first kind can
  add one orphaned `SENDING` row until it goes stale and is reclaimed.
- Cancelled attendees receive a `CANCELLED` notice.
- Scale target: ≤ 1000 responses per event. Every run reads whole tabs and all form responses.
- Timestamps in date-typed Sheet columns have whole-second precision (`nowMs_()` truncates to seconds; reads round to
  the nearest second) so a re-read check-in time equals the first returned value. `submitted_ms` is a number column
  with full millisecond precision.
- Node ≥ 22 runs tests with the built-in `node:test` and `node:assert/strict`. No npm dependencies. clasp is invoked
  with `npx --yes @google/clasp@3`, not installed as a dependency.
- Every test or script run, by the implementer or anyone following this doc, uses the resource cap in
  "Command cap". This was a coordinator rule for this task.
- Apps Script and Slack facts that cannot be checked without real accounts (exact clasp 3 command names,
  `Form.setEmailCollectionType`, Slack console scope requirements) are feature-detected or verified with `--help` /
  the Slack console at implementation or deploy time as stated in the relevant task. The first human deploy (see
  "Rollout") is the first real end-to-end check.

## Approach

One container-bound Apps Script project with three layers:

1. `src/Core.js`: pure JavaScript namespace `SeatCore` (no Apps Script globals). Holds all allocation, ordering,
   promotion, cancellation, check-in, search, notification-state, Slack message text, Slack response classification,
   config, authorization, and row-mapping logic. It ends with
   `if (typeof module !== 'undefined') module.exports = SeatCore;` so Node tests `require` it.
2. Thin adapters (`Store.js`, `Auth.js`, `Slack.js`, `Service.js`, `Setup.js`) that talk to Sheets, Forms,
   `UrlFetchApp` (Slack Web API), Session, and Properties, and wrap every Sheet read-modify-write in
   `withScriptLock_`.
3. Public entry points (`Entry.js`) and the staff page (`CheckIn.html`).

Every processing run (form-submit trigger or timer) ingests **all** unprocessed, settled responses in ordering-key
order under the script lock, so trigger arrival order does not matter. Notices use claim → send → record one row at
a time: one row is claimed under the lock, Slack is called with no lock held, and that row's result is recorded under
the lock in the same hold that claims the next row. Reservation state is always persisted before any Slack call, and
at most one row is ever in flight.

Adapters are tested in Node by loading every `src/*.js` into one `vm` context with in-memory fakes of the Apps Script
services and of the Slack Web API behind a fake `UrlFetchApp`. The fakes throw on any Sheet write outside the lock,
on any lock release with unflushed writes, and on any Slack call while the lock is held.

**Alternatives considered:**

- Execute web app as user accessing → staff need Sheet edit access; rejected (see Assumptions).
- Organizer = `Spreadsheet.getEditors()` → scope uncertainty and untestable in Node; rejected.
- Cancel via status-column edit + `onEdit` → edits bypass the lock; rejected.
- Process only the response in the trigger event → violates submission-time ordering; rejected.
- Call Slack inside the allocation lock → HTTP latency and rate-limit waits block check-in and other triggers;
  rejected.
- Sleep through `Retry-After` inside the run → can exceed the 6-minute execution limit; rejected for
  release-and-backoff.
- Per-run pacing without a send lease → every form submission starts a run, so concurrent runs multiply the call rate
  during the launch burst; rejected for one lease-holding sender.
- Claim a batch of 25, record each result right after its call → also ≤ 1 duplicate, but a crash leaves the batch's
  unsent rows `SENDING` and delays them 10 minutes; rejected for claiming one row at a time (same lock count).
- Before re-sending a stale `SENDING` row, search the DM's history (`conversations.history`) for a per-reservation
  marker → would turn the ≤ 1 duplicate into ~0, but needs the `im:history` scope (bot reads DM history), the DM
  channel ID, and an extra call per stale row, for a case that already affects at most one attendee per failure;
  rejected.
- Slack incoming webhook → posts only to one fixed channel, cannot DM individuals; rejected.
- `conversations.open` then `chat.postMessage` → one extra call per notice; posting to the user ID opens the DM
  directly; rejected.
- Cache email → Slack user ID → adds a cache store for a small saving; rejected (pacing handles the call rate).
- TypeScript/bundler build → extra toolchain for a small project; rejected for namespace + `module.exports`.
- Standalone script project → custom Sheet menu needs container binding; rejected.
- Form linked to a Sheet destination → duplicate data and no response ID; rejected.

## Command cap

**Wrap every test or script run in this prefix:**

```
systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 <cmd>
```

Example: `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test`.
Every "Done when" command below already includes it. Non-zero exit from the cap (timeout 124, OOM kill) = failure;
stop and report.

## Design

### Repo layout

```
.gitignore              .clasp.json, node_modules/, .tmp/
.clasp.json.example     {"scriptId": "<SCRIPT_ID>", "rootDir": "src"}
CLAUDE.md               agent rules for this repo
README.md               deployment, Slack app, permissions, configuration, day-of operation
package.json            private, engines node>=22, scripts.test
docs/verification.md    manual runbook (acceptance tests needing real Google/Slack accounts)
src/appsscript.json     manifest
src/Core.js             SeatCore (pure)
src/Store.js            Sheet/Form/Properties adapters
src/Auth.js             identity + role checks
src/Slack.js            Slack Web API calls over UrlFetchApp
src/Service.js          locked operations
src/Setup.js            setup implementation
src/Entry.js            every public (non-underscore) function
src/CheckIn.html        staff check-in page
test/*.test.js          Node tests
test/helpers/fakes.js   Apps Script + Slack fakes
test/helpers/sandbox.js loads src/*.js into a vm context with fakes
```

### Global rules (all `src/*.js`)

- Apps Script exposes every top-level function whose name does not end in `_` to `google.script.run` callers (any
  domain user who can load the web app). → Only functions in `Entry.js` may lack the `_` suffix. Each one MUST apply
  the guard listed in "Public functions".
- Top-level declarations use `var` or `function` only. NEVER reference another file's globals at top level; reference
  them only inside function bodies. Apps Script file load order is not guaranteed.
- `Core.js` NEVER references `SpreadsheetApp`, `FormApp`, `UrlFetchApp`, `Session`, `LockService`,
  `PropertiesService`, `Utilities`, `HtmlService`, `ScriptApp`, `Logger`, or `Date.now()`. Time arrives as a `nowMs`
  parameter.
- Detect dates with `Object.prototype.toString.call(v) === '[object Date]'`. NEVER `instanceof Date`: the Node
  sandbox passes Dates across `vm` realms.
- Core functions NEVER mutate their inputs. They return new arrays/objects plus `dirtyIds`.
- Every Sheet write happens inside `withScriptLock_`.
- Every Slack call (`UrlFetchApp.fetch`) happens outside `withScriptLock_`.
- The Slack token NEVER appears in a Sheet cell, `console`/`Logger` output, thrown error message, URL, or request
  payload. It is read only by `getSlackToken_()` and used only in the `Authorization` header. Every error string
  derived from a Slack call passes through `SeatCore.redactSecret(text, token)` before it is stored or logged.

### Component: Data model (Sheet tabs)

Tab names: `Config`, `Reservations`, `Responses`, `Staff`, `Log`. Row 1 = headers. Columns are located by header name;
column order in the sheet is free; extra columns are preserved (never written; see `writeDirty_`). Missing expected
header → throw `Error('Sheet "<tab>" is missing columns: a, b. Run setup.')`.

Column spec type semantics (used by `rowToRecord` / `recordToRow`):

| type | Sheet value → record | record → Sheet value |
|---|---|---|
| `string` | `''`/null → `''`, else `String(v)` | `sheetSafeString(v)` |
| `number` | `''` → `null` (or `default` if set), else `Number(v)` | `null` → `''`, else number |
| `date` | `''` → `null`; Date → `Math.round(getTime()/1000)*1000` | `null` → `''`, else `new Date(ms)` |
| `date` + `readOnly: true` | ignored | `new Date(record[field])` or `''` |

`sheetSafeString(v)`: `s = String(v ?? '')`; empty → `''`; else `"'" + s`. Every non-empty string written by the
script gets the `'` prefix: Sheets then stores it as literal text (no formula evaluation, no auto-conversion of names
like `April 5` or `TRUE`) and strips the `'` on read.

Partial writes: Apps Script buffers value writes until `SpreadsheetApp.flush()` (called at the end of
`withScriptLock_`, plus once mid-lock in `processPending_`), so a killed execution normally loses the whole batch,
not part of it. The residual risk of a partially applied batch is accepted. If the cancel row lands without the
promotion row, the next locked run's `promoteWaitlist` repairs it. If the promotion row lands without the cancel row,
the event is one seat over capacity until an organizer re-runs the cancel (which then promotes nobody). No extra
write ordering is required.

Config is read with `getDisplayValues()` (strings exactly as the organizer sees them), so a date-like `event_date`
stays as displayed text and `capacity` is parsed from a string.

**Config** (columns `key`, `value`; one row per key; unknown keys ignored):

| key | rule | setup default |
|---|---|---|
| `event_name` | non-empty | `Example event` |
| `event_date` | non-empty free text | `YYYY-MM-DD HH:MM` |
| `event_venue` | non-empty | `Example venue` |
| `capacity` | integer ≥ 0 | `10` |

**Reservations** (key `reservation_id`):

| header | field | type |
|---|---|---|
| `reservation_id` | `reservationId` | string |
| `email` | `email` | string |
| `name` | `name` | string |
| `status` | `status` | string |
| `submitted_ms` | `submittedMs` | number |
| `submitted_at` | `submittedMs` | date, readOnly |
| `created_at` | `createdMs` | date |
| `confirmed_at` | `confirmedMs` | date |
| `cancelled_at` | `cancelledMs` | date |
| `cancelled_by` | `cancelledBy` | string |
| `checked_in_at` | `checkedInMs` | date |
| `checked_in_by` | `checkedInBy` | string |
| `notify_kind` | `notifyKind` | string |
| `notify_status` | `notifyStatus` | string |
| `notify_attempts` | `notifyAttempts` | number, default 0 |
| `notify_claimed_at` | `notifyClaimedMs` | date |
| `notify_last_attempt_at` | `notifyLastAttemptMs` | date |
| `notify_error` | `notifyError` | string (format in "Slack error strings") |

**Responses** (ingestion ledger, append-only):

| header | field | type |
|---|---|---|
| `response_id` | `responseId` | string |
| `submitted_ms` | `submittedMs` | number |
| `submitted_at` | `submittedMs` | date, readOnly |
| `email` | `email` | string |
| `name` | `name` | string |
| `processed_at` | `processedMs` | date |
| `outcome` | `outcome` | string (`CREATED` \| `DUPLICATE` \| `REJECTED`) |
| `reservation_id` | `reservationId` | string |
| `note` | `note` | string (`LATE`, rejection reason, or `RECOVERED`) |

**Staff**: `email` (string), `role` (string), `note` (string).

**Log** (append-only): `at` (`atMs`, date), `actor` (string), `action` (string), `reservation_id` (string),
`detail` (string).

Script Properties:

| key | set by | meaning |
|---|---|---|
| `SPREADSHEET_ID`, `FORM_ID`, `NAME_ITEM_ID`, `OWNER_EMAIL` | `setup` | deployment wiring |
| `SLACK_BOT_TOKEN` | owner, by hand in the Apps Script editor | Slack bot token (`xoxb-…`) |
| `SLACK_RETRY_AFTER_MS` | `sendPendingNotifications_` | epoch ms before which no run sends |
| `LAST_INGEST_MS` | form-run `processPending_`, right after taking the lock and re-checking it | epoch ms of the latest form-run ingest start; form runs skip ingestion while it is < `INGEST_THROTTLE_MS` old; timer runs ignore it |
| `SLACK_SENDER_UNTIL_MS` | `sendPendingNotifications_`: taken/renewed under the script lock; released by the holder, possibly without the lock | send lease expiry; `0`/absent = free |

### Component: `SeatCore` (src/Core.js)

Responsibility: all decision logic. Pure. Interface (every member is exported on `SeatCore`):

Constants:

```
STATUS        = { CONFIRMED, WAITLISTED, CANCELLED, CHECKED_IN }          // values equal keys
NOTIFY_KIND   = { CONFIRMED, WAITLISTED, PROMOTED, CANCELLED }
NOTIFY_STATUS = { PENDING, SENDING, SENT, FAILED }
OUTCOME       = { CREATED, DUPLICATE, REJECTED }
ROLE          = { STAFF, ORGANIZER }
TABS          = { CONFIG:'Config', RESERVATIONS:'Reservations', RESPONSES:'Responses', STAFF:'Staff', LOG:'Log' }
COLUMNS       = { Config:[...], Reservations:[...], Responses:[...], Staff:[...], Log:[...] }
                // each spec: { header, field, type, readOnly?, default? } per "Data model"
LIMITS        = { SETTLE_MS:3000, SENDING_STALE_MS:600000, SLACK_MIN_INTERVAL_MS:1800,
                  SEND_HARD_STOP_MS:240000, INGEST_THROTTLE_MS:30000, SLACK_DEFAULT_RETRY_AFTER_SEC:60,
                  SEARCH_MIN_LEN:2, SEARCH_LIMIT:20, NAME_MAX_LEN:200, ERROR_MAX_LEN:500 }
                // SEND_HARD_STOP_MS: no new notice is claimed after this much time since execution start.
SLACK_FATAL_ERRORS = ['invalid_auth','not_authed','token_revoked','token_expired','account_inactive','missing_scope']
```

Record shapes:

```
Reservation = { reservationId, email, name, status, submittedMs, createdMs, confirmedMs, cancelledMs, cancelledBy,
                checkedInMs, checkedInBy, notifyKind, notifyStatus, notifyAttempts, notifyClaimedMs,
                notifyLastAttemptMs, notifyError }          // absent times = null, absent strings = ''
ResponseRecord = { responseId, submittedMs, email, name }   // from the Form
LedgerEntry = { responseId, submittedMs, email, name, processedMs, outcome, reservationId, note }
LogEvent = { action, reservationId, detail }                // adapter adds atMs and actor
Claim = { reservationId, email, name, kind }
SendResult = { reservationId, kind, ok, error? }
SlackResult = { ok, error?, rateLimited?, retryAfterSec?, fatal?, data? }   // data = parsed JSON body when ok
```

Functions:

| Signature | Behavior |
|---|---|
| `normalizeEmail(v) → string` | `String(v ?? '').trim().toLowerCase()` |
| `sheetSafeString(v) → string` | see "Data model" |
| `validateHeaders(columns, headerRow) → string[]` | missing headers (empty = valid) |
| `rowToRecord(columns, headerRow, row) → object` | per type table |
| `recordToRow(columns, headerRow, record) → any[]` | length = `headerRow.length`; spec column positions hold Sheet values per type table; every other position is `undefined` (callers write only spec-column runs) |
| `columnRuns(columns, headerRow) → [{start, end}]` | 0-based inclusive index ranges of maximal adjacent runs of spec columns in `headerRow` |
| `parseConfig(rows) → {eventName, eventDate, eventVenue, capacity}` | `rows` = Config tab display values (strings) incl. header; every cell trimmed via `String(v ?? '').trim()`; `capacity` must match `/^\d+$/` then `Number(...)`; throws `Error('Config: ' + problems.join('; '))` listing every problem |
| `parseStaff(records) → {staff:string[], organizers:string[]}` | normalizes email and upper-cases role; skips empty email; unknown role ignored |
| `resolveRole(email, staffInfo, ownerEmail) → 'ORGANIZER'\|'STAFF'\|null` | empty email → null; owner or in `organizers` → ORGANIZER; in `staff` → STAFF |
| `compareSubmissions(a, b) → number` | by `submittedMs` asc, then id asc where id = `a.responseId ?? a.reservationId`, compared with `<`/`>` (not `localeCompare`) |
| `occupiedCount(reservations) → number` | count of `CONFIRMED` + `CHECKED_IN` |
| `promoteWaitlist(reservations, capacity, nowMs) → {reservations, dirtyIds, events}` | while occupied < capacity and any `WAITLISTED`: promote the minimum by `compareSubmissions` → `CONFIRMED`, `confirmedMs=nowMs`, notify slot reset to `PROMOTED`; event `PROMOTE` |
| `selectReadyResponses(responses, ledger, cutoffMs) → ResponseRecord[]` | drop ids in `ledger`, drop `submittedMs > cutoffMs`, sort by `compareSubmissions` |
| `ingestResponses(state, responses, nowMs) → {reservations, dirtyIds, ledgerEntries, events}` | `state = {reservations, ledger, capacity}`; algorithm below |
| `cancelReservation(reservations, capacity, reservationId, actorEmail, nowMs) → {result, reservations, dirtyIds, events}` | algorithm below |
| `checkIn(reservations, reservationId, staffEmail, nowMs) → {result, reservations, dirtyIds, events}` | algorithm below |
| `toAttendeeView(r) → {reservationId, name, email, status, checkedInAt, checkedInBy}` | `checkedInAt` = ISO string or null |
| `searchRoster(reservations, query, limit) → AttendeeView[]` | trimmed lower-case query; length < `SEARCH_MIN_LEN` → `[]`; substring match on lower-cased name or email; all statuses; sort by lower-cased name then email; first `limit` |
| `claimNotifications(reservations, nowMs, opts) → {claims, reservations, dirtyIds}` | `opts = {staleMs, limit}`; eligible = `PENDING`, or `SENDING` with `notifyClaimedMs <= nowMs - staleMs`; sort by `compareSubmissions`; take `limit`; set `SENDING`, `notifyClaimedMs=nowMs`; returns `Claim[]` |
| `recordNotificationResults(reservations, results, nowMs) → {reservations, dirtyIds, events}` | `results: SendResult[]` (the sender passes one element); apply only when row is `SENDING` and `notifyKind === kind` (else ignore: state changed meanwhile). `ok` → `SENT`, `notifyError=''`. Else → `FAILED`, `notifyError` = error truncated to `ERROR_MAX_LEN`, event `NOTIFY_FAILED` with the error as detail. `ok` and failed both: `notifyAttempts+1`, `notifyLastAttemptMs=nowMs`, `notifyClaimedMs=null` |
| `failPendingNotifications(reservations, error, nowMs, staleMs) → {reservations, dirtyIds, count, events}` | every `PENDING` row, and every `SENDING` row with `notifyClaimedMs <= nowMs - staleMs`, → `FAILED`, `notifyClaimedMs=null`, `notifyError` = error truncated to `ERROR_MAX_LEN`, `notifyAttempts+1`, `notifyLastAttemptMs=nowMs`; one `NOTIFY_FAILED` event per row; fresh `SENDING`, `SENT`, and `FAILED` rows untouched |
| `requeueFailedNotifications(reservations) → {reservations, dirtyIds, count, events}` | every `FAILED` → `PENDING`; nothing else changes; one `NOTIFY_REQUEUED` event per row |
| `slackEscape(s) → string` | replace `&` → `&amp;`, `<` → `&lt;`, `>` → `&gt;` (Slack's required escapes) |
| `buildSlackMessage(claim, config) → {text}` | templates below; every interpolated value passes through `slackEscape` |
| `classifySlackResponse(step, httpCode, headers, bodyText) → SlackResult` | rules in "Slack error strings"; `headers` = object, header names matched case-insensitively |
| `redactSecret(text, secret) → string` | `String(text ?? '')` with every occurrence of `secret` replaced by `[redacted]`; empty/absent `secret` → text unchanged |

"Notify slot reset to K" means: `notifyKind=K`, `notifyStatus='PENDING'`, `notifyAttempts=0`, `notifyError=''`,
`notifyClaimedMs=null`, `notifyLastAttemptMs=null`.

`ingestResponses` algorithm:

1. Run `promoteWaitlist` first (handles raised capacity and keeps "no free seat while waitlist non-empty").
2. `maxLedgerMs` = max `submittedMs` in `state.ledger` (or `-Infinity`).
3. For each response in `compareSubmissions` order, skipping ids already in ledger:
   - `email = normalizeEmail(response.email)`; empty → ledger `REJECTED`, note `missing email`.
   - A reservation with `reservationId === responseId` exists → ledger `CREATED`, note `RECOVERED`, no change
     (crash between reservation write and ledger write).
   - An active reservation (`CONFIRMED`/`WAITLISTED`/`CHECKED_IN`) has this email → ledger `DUPLICATE`,
     `reservationId` = that reservation's id, no change.
   - Else create a reservation: `reservationId = responseId`, `name` trimmed and cut to `NAME_MAX_LEN`,
     `status = occupied < capacity ? CONFIRMED : WAITLISTED`, `createdMs = nowMs`, `confirmedMs = nowMs` if
     confirmed, notify slot reset to the status as kind. Ledger `CREATED`.
   - If `response.submittedMs < maxLedgerMs` → ledger note `LATE` (append to any other note) and event `LATE_ORDER`.
   - Every ledger entry gets `processedMs = nowMs`.

`cancelReservation` algorithm: not found → `result {ok:false, reason:'NOT_FOUND'}`; `CANCELLED` →
`{ok:false, reason:'ALREADY_CANCELLED'}`; `CHECKED_IN` → `{ok:false, reason:'CHECKED_IN'}`; else set `CANCELLED`,
`cancelledMs`, `cancelledBy = normalizeEmail(actorEmail)`, notify slot reset to `CANCELLED`, event `CANCEL`, then
`promoteWaitlist`. Success result: `{ok:true, promoted: [reservationId...]}`. No-ops return no dirty ids.

`checkIn` algorithm: not found → `{ok:false, reason:'NOT_FOUND'}`; `WAITLISTED` or `CANCELLED` →
`{ok:false, reason:<status>, attendee}`; `CHECKED_IN` → `{ok:true, alreadyCheckedIn:true, attendee}` with stored
values, no dirty ids; `CONFIRMED` → set `CHECKED_IN`, `checkedInMs=nowMs`, `checkedInBy=normalizeEmail(staffEmail)`,
event `CHECK_IN`, `{ok:true, alreadyCheckedIn:false, attendee}`. `attendee` = `toAttendeeView`. Notify slot untouched.

Slack message templates (plain text, lines joined with `\n`). Every message is: first line `*<title>*`, then
`Hi <name>,`, then the kind-specific lines, then `Event: <eventName>`, `Date: <eventDate>`, `Venue: <eventVenue>`,
then `Questions? Contact the event organizers.` `<name>` and event fields are `slackEscape`d.

| kind | title | kind-specific lines |
|---|---|---|
| `CONFIRMED` | `Confirmed: <eventName>` | `Your seat is confirmed. At the door, give your name or work email.` / `If you cannot attend, contact the organizers so your seat can go to someone on the waitlist.` |
| `WAITLISTED` | `Waitlisted: <eventName>` | `The event is full and you are on the waitlist. Being on the waitlist does not guarantee admission. We will message you here if a seat opens.` |
| `PROMOTED` | `Confirmed from waitlist: <eventName>` | `A seat opened and it is now yours. Your seat is confirmed. At the door, give your name or work email.` |
| `CANCELLED` | `Cancelled: <eventName>` | `Your reservation has been cancelled by the organizers.` |

#### Slack error strings

`classifySlackResponse(step, httpCode, headers, bodyText)` with `step` ∈ `lookup` | `post` | `auth`:

| condition (first match wins) | result |
|---|---|
| `httpCode === 429` | `{ok:false, rateLimited:true, retryAfterSec, error:'<step>: ratelimited retry_after=<n>s'}`; `retryAfterSec` = `Retry-After` header parsed as a positive integer, else `SLACK_DEFAULT_RETRY_AFTER_SEC` |
| `httpCode !== 200` | `{ok:false, error:'<step>: http_<code>'}` |
| body is not JSON | `{ok:false, error:'<step>: bad_response'}` |
| `json.ok !== true` and `json.error === 'ratelimited'` | as the 429 row |
| `json.ok !== true` | `{ok:false, error:'<step>: ' + (json.error \|\| 'unknown_error')}` (e.g. `lookup: users_not_found`, `post: channel_not_found`, `auth: invalid_auth`); add `fatal:true` when `json.error` is in `SLACK_FATAL_ERRORS` |
| else | `{ok:true, data: json}` |

Adapter-generated errors (not from `classifySlackResponse`): missing token → `token_missing`; `UrlFetchApp.fetch`
throws → `<step>: fetch_error <message>`; lookup ok without `data.user.id` → `lookup: bad_response`. All are redacted
with `redactSecret` and truncated by `recordNotificationResults`.

### Component: Store (src/Store.js)

Responsibility: Sheet/Form/Properties I/O, mapping via `SeatCore` column functions. All functions private.

```
getProp_(key) → string|null           // PropertiesService.getScriptProperties()
setProp_(key, value)
openSpreadsheet_() → Spreadsheet      // openById(SPREADSHEET_ID); unset → Error('Seatkeeper is not set up. Run setup.')
readTable_(ss, tabName) → { sheet, headerRow, records, rowNumberById }
                                       // rowNumberById only for Reservations (key reservationId), 1-based sheet rows
writeDirty_(table, records, dirtyIds) // writes ONLY spec columns. Column runs = maximal sets of adjacent sheet
                                       // columns that are all spec columns (from headerRow), readOnly ones
                                       // included (readOnly only affects reads).
                                       // Existing dirty rows: group into blocks of contiguous sheet rows; one
                                       // setValues per (row block × column run). New ids: one block at
                                       // nextRow_, one setValues per column run. Extra (non-spec) columns
                                       // are never read back or written, so formulas/text there are untouched.
appendRecords_(ss, tabName, records)  // block at nextRow_, one setValues per column run; no-op on empty
nextRow_ (internal to the two above)   // 1 + last sheet row in which any spec column is non-empty (min 2), so
                                       // helper formulas filled down an extra column do not push new rows away.
                                       // readTable_ skips data rows whose spec columns are all empty.
appendLog_(ss, actor, events, nowMs)  // LogEvent[] → Log rows
readConfig_(ss) → config              // SeatCore.parseConfig(Config getDataRange().getDisplayValues())
readStaff_(ss) → staffInfo            // SeatCore.parseStaff(readTable_(ss,'Staff').records)
readFormResponses_() → ResponseRecord[]
                                       // FormApp.openById(FORM_ID).getResponses(); per response:
                                       // responseId=getId(), submittedMs=getTimestamp().getTime(),
                                       // email=getRespondentEmail(), name = response of item whose
                                       // String(getItem().getId()) === NAME_ITEM_ID, else ''
nowMs_() → number                     // Math.floor(clockMs_()/1000)*1000; used for every stored time
clockMs_() → number                   // Date.now(); used for the settle cutoff and Slack backoff. Tests override both.
```

Failure: header mismatch or unset properties throw with the messages above; callers let them propagate.

Grid growth (added during implementation): before each block write, `writeDirty_` and `appendRecords_` compare the
block's last row with `sheet.getMaxRows()` and, when it is larger, call
`sheet.insertRowsAfter(sheet.getMaxRows(), lastRow - getMaxRows())`. Google's Apps Script reference documents
`getMaxRows()` ("Returns the current number of rows in the sheet, regardless of content.") and
`insertRowsAfter(afterPosition, howMany)` ("Inserts a number of rows after the given row position."), but it does not
state what happens when `getRange`/`setValues` targets rows outside the grid, nor the row count of a new sheet. So the
out-of-grid failure is undocumented and unconfirmed. The growth step is defensive and harmless either way: rows are
added only after the last row, so no data moves. It matters at the scale target because Reservations and Responses
need 1001 rows for 1000 registrations, and Log fills sooner. The Node fake models a new tab as 1000 rows and throws on
ranges past `getMaxRows()`. `docs/verification.md` "Sheet grid growth check" is the live check.

### Component: Auth (src/Auth.js)

```
activeEmail_() → string               // SeatCore.normalizeEmail(Session.getActiveUser().getEmail())
currentRole_(ss) → role|null          // SeatCore.resolveRole(activeEmail_(), readStaff_(ss), getProp_('OWNER_EMAIL'))
requireStaff_(ss) → email             // role null → throw Error('NOT_AUTHORIZED')
requireOrganizer_(ss) → email         // role !== ORGANIZER → throw Error('NOT_AUTHORIZED')
requireOwner_() → email               // OWNER_EMAIL unset or activeEmail_() !== OWNER_EMAIL → throw Error('NOT_AUTHORIZED')
isTrustedTriggerCall_(e) → boolean    // true if (e && typeof e.triggerUid === 'string' &&
                                       //   ScriptApp.getProjectTriggers().some(t => t.getUniqueId() === e.triggerUid))
                                       // or activeEmail_() is '' or equals OWNER_EMAIL
```

Rationale for `isTrustedTriggerCall_`: trigger handlers are public names, so a domain user could call them via
`google.script.run`; such a caller always has a non-empty, non-owner active email and cannot know trigger IDs.

### Component: Slack (src/Slack.js)

Responsibility: the only code that calls `UrlFetchApp`. All functions private.

```
SLACK_API_ = 'https://slack.com/api/'
getSlackToken_() → string|null        // trimmed getProp_('SLACK_BOT_TOKEN'); '' → null
slackCall_(method, params, token) → SlackResult
    // UrlFetchApp.fetch(SLACK_API_ + method, { method: 'post', payload: params (plain object; UrlFetchApp
    //   form-encodes it), headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true })
    // → SeatCore.classifySlackResponse(stepFor(method), resp.getResponseCode(), resp.getHeaders(), resp.getContentText())
    // fetch throws → {ok:false, error:'<step>: fetch_error ' + message}
    // every error string → SeatCore.redactSecret(error, token)
    // step: users.lookupByEmail → 'lookup', chat.postMessage → 'post', auth.test → 'auth'
sendSlackDm_(token, email, text) → SlackResult
    // 1. slackCall_('users.lookupByEmail', {email}, token); not ok → return it
    // 2. userId = data.user && data.user.id; missing → {ok:false, error:'lookup: bad_response'}
    // 3. slackCall_('chat.postMessage', {channel: userId, text, unfurl_links: 'false', unfurl_media: 'false'}, token)
slackAuthTest_(token) → SlackResult   // slackCall_('auth.test', {}, token)
```

The email goes in the POST body, not the URL, so it does not appear in URL-bearing error messages. Failure: never
throws; every failure is a `SlackResult` with `ok:false`.

### Component: Service (src/Service.js)

Locked operations. All private. `actor` strings: `'system'` for triggers, else the user's email.

```
withScriptLock_(timeoutMs, fn) → fn()
    lock = LockService.getScriptLock(); if (!lock.tryLock(timeoutMs)) throw Error('LOCK_BUSY');
    try { return fn(); } finally { try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); } }
LOCK_MS_ = { TRIGGER: 30000, FORM_TRIGGER: 2000, INTERACTIVE: 15000 }

processPending_(actor, lockMs, isFormRun)
                                 // lock lockMs (LOCK_MS_.FORM_TRIGGER from form-trigger runs, LOCK_MS_.TRIGGER from
                                 // timer runs; default LOCK_MS_.TRIGGER; isFormRun default false). Inside, first,
                                 // only when isFormRun: clockMs_() - Number(getProp_('LAST_INGEST_MS') || 0) <
                                 // INGEST_THROTTLE_MS → return {skipped: true} (no ingest); else
                                 // setProp_('LAST_INGEST_MS', String(clockMs_())). Then: ss, config, Reservations, Responses ledger;
                                 // nowMs=nowMs_(); cutoffMs = clockMs_() - SETTLE_MS, read immediately BEFORE
                                 //   readFormResponses_() (the snapshot happens at or after this instant, so every
                                 //   response with submittedMs <= cutoffMs is visible in it);
                                 // responses=readFormResponses_();
                                 // ready=selectReadyResponses(responses, ledger, cutoffMs);
                                 // ingestResponses; writeDirty_ (Reservations); SpreadsheetApp.flush();
                                 // then appendRecords_ (Responses); appendLog_. The intermediate flush makes the
                                 // reservation rows durable before ledger rows (see RECOVERED).
                                 // Returns {created, duplicates, rejected} counts.
sendPendingNotifications_(execStartMs, firstLockMs)
                                 // execStartMs = clockMs_() captured at trigger entry (default clockMs_() if absent);
                                 // firstLockMs defaults to LOCK_MS_.TRIGGER.
                                 // Pre-check (no lock): lease = Number(getProp_('SLACK_SENDER_UNTIL_MS') || 0);
                                 //   clockMs_() < lease → another run is sending → return {sent: 0, failed: 0}
                                 //   without locking. A.3 below stays the authoritative check: another run can take
                                 //   the lease between this read and this run's first step A.
                                 // token = getSlackToken_() (read once); holdsLease = false;
                                 // lastLookupStartMs = null; pending = null (SendResult not yet recorded);
                                 // fatalError = null.
                                 // try { loop over notices (one row in flight at most):
                                 // step A lock: pending === null → one tryLock(firstLockMs on the first step A,
                                 //   LOCK_MS_.TRIGGER later); busy → LOCK_BUSY (nothing is in flight).
                                 //   pending !== null → tryLock(LOCK_MS_.TRIGGER), on busy one more
                                 //   tryLock(LOCK_MS_.TRIGGER), then rethrow LOCK_BUSY.
                                 // step A, inside one lock hold, in this order (nowMs = nowMs_() at the start):
                                 //   1. reload Reservations. If pending: recordNotificationResults(reservations,
                                 //      [pending], nowMs); write; appendLog_; pending = null.
                                 //   2. fatalError → failPendingNotifications(reservations, fatalError, nowMs,
                                 //      SENDING_STALE_MS); write; appendLog_ → END.
                                 //   3. lease = Number(getProp_('SLACK_SENDER_UNTIL_MS') || 0); !holdsLease and
                                 //      clockMs_() < lease → another run is sending; do not touch the lease → END.
                                 //   4. token null → failPendingNotifications(reservations, 'token_missing', nowMs,
                                 //      SENDING_STALE_MS); write; appendLog_ → END.
                                 //   5. clockMs_() - execStartMs >= SEND_HARD_STOP_MS → END.
                                 //   6. clockMs_() < Number(getProp_('SLACK_RETRY_AFTER_MS') || 0)
                                 //      → console.warn('Slack backoff active') → END.
                                 //   7. config = readConfig_ (Config error → throw; step 1's write is already
                                 //      issued and is flushed by withScriptLock_).
                                 //   8. claimNotifications(reservations, nowMs, {staleMs: SENDING_STALE_MS, limit: 1});
                                 //      no claim → END. Else write the claimed row;
                                 //      setProp_('SLACK_SENDER_UNTIL_MS', String(clockMs_() + SENDING_STALE_MS));
                                 //      holdsLease = true.
                                 // step B (no lock), for the one claim:
                                 //   if lastLookupStartMs !== null: wait = SLACK_MIN_INTERVAL_MS -
                                 //     (clockMs_() - lastLookupStartMs); if wait > 0, Utilities.sleep(wait).
                                 //   lastLookupStartMs = clockMs_();
                                 //   r = sendSlackDm_(token, claim.email, buildSlackMessage(claim, config).text);
                                 //   pending = {reservationId, kind, ok: r.ok, error: r.error};
                                 //   r.rateLimited → setProp_('SLACK_RETRY_AFTER_MS', String(max(Number(getProp_(...)
                                 //     || 0), clockMs_() + r.retryAfterSec*1000))) (step A.6 then ends the run);
                                 //   r.fatal → fatalError = r.error (step A.2 then fails the rest).
                                 //   Loop to step A.
                                 // } finally { if holdsLease: try { setProp_('SLACK_SENDER_UNTIL_MS', '0') } catch {}
                                 //   — best-effort, WITHOUT the script lock; runs on END and on any throw. }
                                 // END: leave the loop; return {sent, failed} totals.
                                 // Releasing without the lock is safe: only the lease holder writes an unexpired
                                 //   lease value; other runs end at A.3 before any lease write.
                                 // Failure between step B and step A's record (throw, step-A lock busy twice, or
                                 //   Apps Script killing the run): `pending` is lost, that ONE row stays SENDING and
                                 //   is reclaimed after SENDING_STALE_MS (at most one duplicate DM). If the run is
                                 //   killed, `finally` does not run and the lease also expires after SENDING_STALE_MS.
runScheduled_(execStartMs, source)
                                 // source = 'form' | 'timer'. lockMs = source === 'form' ? LOCK_MS_.FORM_TRIGGER
                                 //   : LOCK_MS_.TRIGGER.
                                 // Ingest step: source 'form' and clockMs_() - Number(getProp_('LAST_INGEST_MS') || 0)
                                 //   < INGEST_THROTTLE_MS → skip (no sleep, no lock). Else, for 'form' only,
                                 //   Utilities.sleep(SETTLE_MS); then processPending_('system', lockMs,
                                 //   source === 'form').
                                 // Send step: sendPendingNotifications_(execStartMs, lockMs). Each step in its own
                                 // try/catch. LOCK_BUSY from either: console.warn, not an error (next run retries).
                                 // Other error: console.error, best-effort appendLog_ action ERROR with the message
                                 // under withScriptLock_(INTERACTIVE) (swallow failures of this log write), then
                                 // after both steps ran, rethrow the first non-LOCK_BUSY error.
cancel_(reservationId, actor) → result   // lock INTERACTIVE; config.capacity; cancelReservation; write; log
requeueFailed_(actor) → count            // lock INTERACTIVE; requeueFailedNotifications; write; log
checkIn_(reservationId, staffEmail) → result   // lock INTERACTIVE; checkIn; write; log. Does not read Config.
search_(query) → AttendeeView[]          // no lock (read-only); searchRoster(records, query, SEARCH_LIMIT)
```

Failure: Config errors from `parseConfig` propagate (responses stay unprocessed and are retried after the fix);
`runScheduled_` logs them. Write order Reservations → Responses → Log makes reprocessing after a crash safe (see
`RECOVERED`). Slack failures never throw; they become `FAILED` rows.

### Component: Public functions (src/Entry.js)

Every top-level function without `_` lives here. Complete list:

| Function | Caller | Guard | Behavior |
|---|---|---|---|
| `onOpen(e)` | simple trigger | none (only builds a menu; wrapped in try/catch so web-app calls are harmless) | menu `Seatkeeper`: `Cancel selected reservation` → `menuCancelSelected`; `Retry failed Slack messages` → `menuRetryFailed`; separator; `Check Slack connection (owner only)` → `menuCheckSlack`; `Run setup (owner only)` → `setup` |
| `onFormSubmitTrigger(e)` | installable form trigger | `isTrustedTriggerCall_(e)` false → `console.warn` + return | `runScheduled_(clockMs_(), 'form')` (the settle sleep happens inside `runScheduled_`) |
| `onTimerTrigger(e)` | 5-minute time trigger | same | `runScheduled_(clockMs_(), 'timer')` |
| `doGet(e)` | web app | role null → `HtmlService.createHtmlOutput('<p>Not authorized.</p>').setTitle('Seatkeeper')`; no roster data | staff → `HtmlService.createTemplateFromFile('CheckIn')`, set `eventName` (from Config; on Config error use `'Seatkeeper'`), `.evaluate().setTitle('Seatkeeper check-in').addMetaTag('viewport','width=device-width, initial-scale=1')` |
| `apiSearch(query)` | CheckIn.html | `requireStaff_`; on `NOT_AUTHORIZED` return `{ok:false, reason:'NOT_AUTHORIZED'}` | `{ok:true, results: search_(String(query))}` |
| `apiCheckIn(reservationId)` | CheckIn.html | `requireStaff_` as above | returns the `checkIn_` result object unchanged (it already has `ok`, `reason`, `alreadyCheckedIn`, `attendee`); `LOCK_BUSY` → `{ok:false, reason:'BUSY'}` |
| `menuCancelSelected()` | Sheet menu | `requireOrganizer_` (throws) | active sheet must be `Reservations` and exactly one data row selected, else `ui.alert` explaining; read `reservation_id`, `name`, `email`, `status` of that row; `ui.alert` YES_NO confirm; `cancel_(id, actorEmail)`; alert result incl. promoted names and "Slack messages usually go out within 5 minutes." `LOCK_BUSY` → alert "Busy, try again." |
| `menuRetryFailed()` | Sheet menu | `requireOrganizer_` (throws) | `requeueFailed_`; alert `<n> Slack message(s) queued; they usually go out within 5 minutes.` `LOCK_BUSY` → alert "Busy, try again." |
| `menuCheckSlack()` | Sheet menu | `requireOwner_` (throws) | token = `getSlackToken_()`; null → alert "SLACK_BOT_TOKEN is not set. See README, Slack app." Else `slackAuthTest_` → ok: alert `Slack connection OK (bot: <data.user>).`; not ok: alert `Slack check failed: <error>` (already redacted). Never shows the token. |
| `setup()` | owner, from script editor or menu | owner check, see Setup | `setupImpl_()`; `console.log` form published URL, short URL, sheet URL, and `SLACK_BOT_TOKEN is not set; see README, Slack app.` when `getSlackToken_()` is null |

API responses contain only strings, numbers, booleans, null, arrays, and plain objects (no Dates).

### Component: Setup (src/Setup.js)

`setup()` guard: `OWNER_EMAIL` unset → require `activeEmail_()` non-empty and equal to
`normalizeEmail(Session.getEffectiveUser().getEmail())`, then set `OWNER_EMAIL`. Set → require `activeEmail_()` equal
to it. Else throw `Error('NOT_AUTHORIZED: setup must be run by <OWNER_EMAIL>')`. Reason: triggers belong to the user
who creates them; a second account running setup would create a second trigger set running as itself.

`setupImpl_()` steps, idempotent. Setup never reads, writes, or logs `SLACK_BOT_TOKEN` beyond the null check in
`setup()`.

1. `ss` = `SPREADSHEET_ID` set ? `openById` : `SpreadsheetApp.getActiveSpreadsheet()`; store `SPREADSHEET_ID`.
2. Under `withScriptLock_(30000)`: for each tab in `TABS`, `ensureTab_(ss, tabName)`: insert if missing; empty
   header row → write headers in `COLUMNS` order; else append any missing headers after the last column;
   `setFrozenRows(1)`; number format `0` on `submitted_ms` columns; `yyyy-mm-dd hh:mm:ss` on date columns.
3. Config: append rows for missing keys with setup defaults. Staff: append `{email: OWNER_EMAIL, role: ORGANIZER,
   note: 'owner'}` if no row has that email.
4. Warning-only sheet protection (`protect().setWarningOnly(true)`) on Reservations, Responses, Log if the sheet has no
   existing `SHEET` protection.
5. Conditional format rule on Reservations `notify_status` column: text equals `FAILED` → background `#f4cccc`. Add
   only if no rule with that exact condition exists.
6. `ensureForm_(config)`: `FORM_ID` set and `FormApp.openById` succeeds → reuse; else `FormApp.create(eventName)`,
   `addTextItem().setTitle('Full name').setRequired(true)`, store `FORM_ID`, `NAME_ITEM_ID`. Stored `NAME_ITEM_ID`
   not found among `getItems()` → throw. Every run applies: `setTitle(eventName)`, `setDescription` (date, venue,
   "Submitting this form does not guarantee a seat. You will get a Slack message from the Seatkeeper app. Only a
   confirmation message guarantees admission."), `setRequireLogin(true)`, verified email
   (`setEmailCollectionType(FormApp.EmailCollectionType.VERIFIED)` when
   `typeof form.setEmailCollectionType === 'function'`, else `setCollectEmail(true)`), `setAllowResponseEdits(false)`,
   `setLimitOneResponsePerUser(false)`, `setShowLinkToRespondAgain(false)`, `setPublishingSummary(false)`,
   `setConfirmationMessage('Thanks, we received your registration. You will get a Slack message saying whether you
   have a seat or are on the waitlist. Only a confirmation message guarantees admission.')`.
7. `ensureTriggers_(formId)`: delete current user's project triggers whose handler is `onFormSubmitTrigger` or
   `onTimerTrigger`; create `newTrigger('onFormSubmitTrigger').forForm(formId).onFormSubmit().create()` and
   `newTrigger('onTimerTrigger').timeBased().everyMinutes(5).create()`.
8. `appendLog_` action `SETUP`. Return `{formUrl: form.getPublishedUrl(), shortFormUrl: form.shortenFormUrl(url),
   sheetUrl: ss.getUrl()}`.

Form/trigger calls (steps 6-7) run outside the lock; Sheet writes (2-5, 8) inside it. Step 3 needs config read for
step 6, so read Config after step 3.

### Component: Manifest (src/appsscript.json)

```json
{
  "timeZone": "Etc/UTC",
  "runtimeVersion": "V8",
  "exceptionLogging": "STACKDRIVER",
  "dependencies": {},
  "oauthScopes": [
    "https://www.googleapis.com/auth/spreadsheets",
    "https://www.googleapis.com/auth/forms",
    "https://www.googleapis.com/auth/script.external_request",
    "https://www.googleapis.com/auth/script.scriptapp",
    "https://www.googleapis.com/auth/script.container.ui",
    "https://www.googleapis.com/auth/userinfo.email"
  ],
  "webapp": { "executeAs": "USER_DEPLOYING", "access": "DOMAIN" }
}
```

`script.send_mail` is not present (no email). If the first deploy reports a missing scope, add exactly the scope
named in the error and record it in README.

### Component: Slack app (manual, documented in README "Slack app")

Owner steps, in order:

1. In the Slack app console, create an app "from scratch" in the company workspace, named `Seatkeeper`.
2. OAuth & Permissions → Bot Token Scopes: `users:read.email`, `chat:write`, `im:write` (plus `users:read` if the
   console requires it for `users:read.email`).
3. App Home → enable the Messages tab so attendees can see the bot's DMs.
4. Install the app to the workspace (a workspace admin may need to approve it).
5. Copy the Bot User OAuth Token. In the Apps Script editor → Project Settings → Script properties, add
   `SLACK_BOT_TOKEN` with that value. Never paste it anywhere else (Sheet, repo, chat, tickets).
6. In the Sheet, run Seatkeeper → Check Slack connection (owner only) → expect "Slack connection OK".

Token rotation: replace the Script Property value, then re-run step 6.

### Component: Staff page (src/CheckIn.html)

- Template variable `eventName` rendered with `<?= eventName ?>` (auto-escaped). NEVER `<?!= ?>`.
- Search input + button (Enter submits). Calls `google.script.run.withSuccessHandler(..).withFailureHandler(..)
  .apiSearch(q)`. Query shorter than 2 chars → inline hint, no call.
- Results list: name, email, status. `CONFIRMED` → "Check in" button calling `apiCheckIn(reservationId)`.
  `CHECKED_IN` → "Checked in at <local time> by <email>". `WAITLISTED`/`CANCELLED` → "Not admitted (<status>)".
- Check-in response: `alreadyCheckedIn` → banner "Already checked in at <time> by <email>"; success → "Checked in";
  `BUSY` → "Busy, try again"; `NOT_AUTHORIZED` → "Not authorized"; other reasons shown verbatim. Then re-run search.
- Failure handler (thrown server error or network failure) for both calls → banner `Error: <error.message>`.
- All dynamic text via `textContent` / `createElement`. NEVER `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or
  `document.write`.
- Mobile: single column, inputs and buttons ≥ 44px tall, font-size ≥ 16px. Inline CSS only, no external resources.
- Times: `new Date(iso).toLocaleTimeString()`.

### Component: Node test harness (test/helpers)

`fakes.js` exports `createFakeEnv(opts)` returning `{ globals, state }`:

- `globals`: `SpreadsheetApp`, `FormApp`, `UrlFetchApp`, `Session`, `LockService`, `PropertiesService`, `Utilities`,
  `HtmlService`, `ScriptApp`, `Logger`, `console`. There is no `MailApp` global; any reference to it fails.
- `state`: `spreadsheets` (in-memory sheets as 2-D arrays), `forms`, `properties`, `activeEmail`, `effectiveEmail`,
  `lock {held, busy, busyQueue, attempts[], holds[]}` (`attempts[]`: every `tryLock` as `{timeoutMs, ok}`;
  `holds[]`: one entry per successful acquisition, `{writes: [{sheet, row, col, numRows, numCols}]}` listing the
  value writes made during that hold), `triggers[]`, `htmlOutputs[]`, `ui {alerts[], responses[]}`,
  `active {sheetName, rowStart, numRows}`, `consoleLines[]` (every `console.*`/`Logger.log` call, joined args),
  `sleeps[]` (every `Utilities.sleep` ms; no real sleep), and `slack`:
  - `slack.users`: map of lower-cased email → Slack user ID.
  - `slack.calls[]`: every fetch as `{url, apiMethod, httpMethod, payload, headers, lockHeld}`; `apiMethod` = URL
    path after `/api/`; `lockHeld` = `state.lock.held` at call time.
  - `slack.dms[]`: every `chat.postMessage` answered by the default behavior with `ok:true`, as `{channel, text}`.
    Override-answered posts are not recorded.
  - `slack.overrides[]`: queue consumed one per fetch; each entry is `{default:true}` (use default behavior),
    `{code, headers, body}` (`body` object → `JSON.stringify`, string → as-is), or `{throw: 'message'}` (fetch
    throws). Empty queue → default behavior.
  - `slack.onFetch(call)`: optional hook run at the start of every fetch, after recording the call (tests use it to
    change properties or the clock mid-run).
- Default fake Slack behavior (when no override): `Authorization` header must equal
  `'Bearer ' + properties.SLACK_BOT_TOKEN`, else 200 `{ok:false, error:'invalid_auth'}`. `users.lookupByEmail` →
  200 `{ok:true, user:{id}}` if `payload.email` is in `slack.users`, else 200 `{ok:false, error:'users_not_found'}`.
  `chat.postMessage` → 200 `{ok:true, channel, ts:'1.0'}` and records a DM. `auth.test` → 200
  `{ok:true, user:'seatkeeper'}`. Unknown method → 200 `{ok:false, error:'unknown_method'}`. Responses implement
  `getResponseCode()`, `getHeaders()`, `getContentText()`.
- Fakes implement exactly the methods the adapters call. Calling an unimplemented method throws
  `Error('fake: <name> not implemented')` (use a Proxy or explicit stubs).
- Enforcement, all throwing: `Range.setValues`/`Range.setValue` while `!lock.held` → `'write without script lock'`
  (formatting and structure calls such as `insertSheet`, `setFrozenRows`, `setNumberFormat` are not checked);
  `releaseLock` with value writes since last `flush` → `'released lock with unflushed writes'`; string value
  starting with `=` written → `'formula injection'`; `UrlFetchApp.fetch` while `lock.held` →
  `'slack call under lock'`. Because `slackCall_` turns fetch throws into `fetch_error`, every test that sends also
  asserts `slack.calls.every(c => !c.lockHeld)`. Strings starting with `'` are stored without the `'`.
  Grid (added during implementation): a new tab has a 1000-row grid, a range ending past `getMaxRows()` throws
  `fake: range rows … are outside the …-row grid`, `insertRowsAfter` grows the grid, and `seedSheet` enlarges it to fit
  the seeded rows.
- `state.sheetsDown = true` makes every `SpreadsheetApp` (incl. `openById` and `flush`), Spreadsheet, Sheet, and Range
  method throw `Error('fake: Sheets unavailable')`
  (models a service failure or crash between a Slack call and its record step; tests set it from `slack.onFetch`).
- `tryLock`: if `state.lock.busyQueue` is non-empty, shift its first entry and return `!entry` (`true` = busy for
  that attempt); else return `!state.lock.busy`. Tests set `busyQueue` from `slack.onFetch` or `onGetResponses` to
  make a specific later lock attempt fail. Date values stored as-is (outer realm).
- Seed helpers (`seedSheet(name, rows)`, `seedResponse({id, ms, email, name, slack})`) bypass enforcement.
- Helper `assertSecretAbsent(state, secret)`: fails if `secret` occurs in any Sheet cell, any `consoleLines` entry,
  any `slack.calls[].url`, or any `slack.calls[].payload` value.

`sandbox.js` exports `loadSandbox(opts) → { ctx, state }`: creates the fake env, `vm.createContext(globals)`, runs
every `src/*.js` (sorted by filename) via `vm.runInContext(code, ctx, {filename})`. Tests override time by assigning
`ctx.nowMs_` and `ctx.clockMs_`. Fake `Form.getResponses()` calls optional hook `state.onGetResponses()` after taking
its snapshot (tests use it to advance the clock). All fake globals are objects (no functions), so the
public-function check in the Entry task can list `ctx` own properties whose value is a function and whose name does
not end in `_`. `sandbox.js` also exports `seedDeployment(state, opts)` (`opts.capacity`, default 10), which creates
all tabs with headers, a Config with capacity from `opts.capacity`, properties `SPREADSHEET_ID`, `FORM_ID`,
`NAME_ITEM_ID`, `OWNER_EMAIL='owner@example.com'`, `SLACK_BOT_TOKEN='test-bot-token'`, Staff rows
`staff@example.com` (STAFF), and `org@example.com` (ORGANIZER). The fake's `seedResponse({id, ms, email, name,
slack})` also adds `email → 'U' + id` to `slack.users` unless `slack === false` (tests use `slack:false` to get
`users_not_found`).

All test emails use `example.com`. Test tokens never start with `xox` (the hygiene test rejects that shape).

### Acceptance test mapping

| # | Automated (Node) | Manual (docs/verification.md) |
|---|---|---|
| 1 | `core.ingest.test.js`: responses passed later-first → earlier gets last seat; `selectReadyResponses` cutoff. `service.test.js`: one seat left, two seeded responses, single `processPending_` run → earlier `CONFIRMED`, later `WAITLISTED`. | "AT1": two accounts submit within ~2 s with one seat left; check Reservations by `submitted_ms`; each tester gets the matching Slack DM. |
| 2 | `core.ingest.test.js`: re-ingest same responses → no dirty ids; second response from same email → `DUPLICATE`, positions unchanged. `service.test.js`: `processPending_` twice → identical Reservations, ledger rows = response count; `runScheduled_(t, 'timer')` twice (timer source, so the throttle never skips the second ingest) → identical Reservations and exactly one DM per reservation. | "AT2": submit twice from one account; seat count and order unchanged; only one Slack DM. |
| 3 | `core.cancel.test.js`: cancel then ingest, and ingest then cancel → oldest waitlisted promoted in both orders, new registrant waitlisted. | "AT3": organizer cancels while a tester submits; promoted tester gets a `Confirmed from waitlist` DM within 6 minutes. |
| 4 | `core.checkin.test.js`: two check-ins, different staff → second `alreadyCheckedIn` with first time/staff. `service.test.js`: two `checkIn_` calls → one `CHECK_IN` Log row, equal `checkedInAt`. | "AT4": two phones tap Check in for the same attendee; both show the same check-in time and staff email; the sheet's `checked_in_at` shows the same time (confirms date cells survive the `Etc/UTC` script vs Sheet time-zone difference); Log has one `CHECK_IN` row. |
| 5 | `core.checkin.test.js`: `CHECKED_IN` counted by `occupiedCount` and blocks a new confirmation; `WAITLISTED`/`CANCELLED` rejected. | "AT5": check in, confirm capacity unchanged; try waitlisted/cancelled. |
| 6 | `core.notify.test.js`: fail → `FAILED`; requeue + success → `SENT`; `failPendingNotifications` fails `PENDING` and stale `SENDING` only; non-notify fields deep-equal before/after; `classifySlackResponse` rows. `slack.test.js`: users_not_found, http 500, 429 with/without `Retry-After`, fetch throw, missing user id, token redaction. `service.test.js`: each failure kind (missing token, users_not_found, Slack error, 429, fetch throw) → `FAILED` with the specified error; 429 ends the run, sets `SLACK_RETRY_AFTER_MS`, other rows stay `PENDING`, next run before that time claims nothing; a live sender never has more than one `SENDING` row of its own; a failure between send and record leaves exactly that one row `SENDING` and it is the only DM sent twice; `assertSecretAbsent` after every scenario. `entry.test.js`: missing token → `FAILED`, then token set + `menuRetryFailed` as organizer + `onTimerTrigger` → `SENT`, five reservation columns unchanged; ordinary employee: `doGet` denied page, `apiSearch`/`apiCheckIn` → `NOT_AUTHORIZED`, menu functions and `setup` throw, trigger functions no-op. | "AT6" (test deployment): (a) owner deletes the `SLACK_BOT_TOKEN` Script Property; organizer cancels a test reservation via the menu; wait for the timer → row shows `FAILED`, `notify_error` = `token_missing`; note `status`, `submitted_ms`, `confirmed_at`, `cancelled_at`, `cancelled_by`; owner restores the token; organizer runs "Retry failed Slack messages"; wait → `SENT`, tester has the `Cancelled` DM, and those five columns are unchanged. (b) Ordinary account opens the web app → denied page; in devtools, switch the console context to the `userHtmlFrame` iframe and run `google.script.run.withSuccessHandler(console.log).withFailureHandler(console.log).apiSearch('a')` → `{ok:false, reason:'NOT_AUTHORIZED'}`; repeat with `apiCheckIn('<a real reservation_id>')` → `NOT_AUTHORIZED` and the row is not checked in; `menuRetryFailed()` and `menuCheckSlack()` → failure `NOT_AUTHORIZED`. |

## Security

- Authorization is server-side in every public function (see "Public functions"); the web app runs with owner rights,
  so these guards are the only gate.
- Ordinary employees can submit the Form and load the web app URL; they get the denied page and `NOT_AUTHORIZED`.
- Form: domain-restricted, verified email; email identity comes only from `getRespondentEmail()`.
- XSS: template auto-escaping + `textContent` only. Formula injection: `sheetSafeString` on every string write.
  Slack text: `slackEscape` on every interpolated value, so names cannot inject mentions or links.
- Slack token: Script Property only, read only by `getSlackToken_()`, sent only in the `Authorization` header,
  redacted from every error string, never logged or written (enforced by `assertSecretAbsent` in tests). Organizers
  (Sheet editors) can read it, as stated in Assumptions; README says so.
- Bot scopes are the minimum for lookup + DM. The bot cannot read messages.
- Repo hygiene test fails on any email outside `example.com`/`example.org`, on ID-like tokens of 50+ characters, on
  Slack token shapes (`xox?-…`, `xapp-…`), and on a tracked `.clasp.json`.

## Performance

≤ 1000 responses. Each locked operation reads ≤ 3 tabs fully and writes only dirty rows (contiguous rows coalesced).
`processPending_` also reads every form response inside the lock (estimated low seconds at 1000 responses;
unmeasured). During a registration burst this can make `checkIn_`/menu actions return `BUSY` after 15 s; check-in
happens on the event day when registrations have stopped, so this is accepted. If the first deploy measures more than
10 s per `processPending_` at expected volume, revisit with `form.getResponses(sinceDate)`. Lock hold excludes Slack
calls.

### Send throughput (one notice in flight)

All figures are estimates for 1000 reservations; none are measured. The first deploy should time one step A and one
step B.

| part of one notice cycle | estimate |
|---|---|
| step A lock acquire, uncontended | ≈ 0.1 s |
| step A hold: reload Reservations (1000 rows × 18 columns), `readConfig_`, 2-3 property reads, write ≤ 2 rows, append Log, set lease, flush | ≈ 1.2-2.0 s |
| step B: `users.lookupByEmail` + `chat.postMessage` | ≈ 0.6-1.2 s |
| cycle total | ≈ 1.9-3.3 s; the 1.8 s minimum lookup interval is a floor (≤ 33 notices/minute) |

- **Per run:** no new notice is claimed after 240 s from trigger entry; a form run spends ≈ 5-10 s of that on the
  settle sleep and `processPending_` → ≈ 70-120 notices per send run.
- **Rate:** ≈ 18-33 notices per minute with one sender. Lookups stay ≤ ≈ 34/minute, under the ~50/minute tier.
- **1000 notices:** ≈ 30-55 minutes of sending in total, over ≈ 9-15 send runs. During a registration burst the
  next form-trigger run takes the lease as soon as the previous sender ends. After submissions stop, only the
  5-minute timer starts send runs, and each runs ≈ 4 minutes, so the last notice of a 1000-registration burst arrives
  ≈ 40-70 minutes after the burst. A faster timer would not help much: sending capacity, not timer frequency, is the
  limit.
- **Compared with batching:** batches of 25 needed 2 lock acquisitions per 25 notices; one-in-flight needs one per
  notice (≈ 1000 holds of ≈ 1.5 s for 1000 notices). The extra cost is the per-notice Reservations reload, ≈ 15-25
  more minutes of total sending for 1000 notices. That is the price of limiting a failure to one duplicate DM. If the
  first deploy shows the reload is the slow part, read only the claimed and recorded rows plus the `notify_status`
  column instead of the whole tab.
- **Lock contention:** while sending, the sender holds the lock ≈ 50-65% of the time in holds of ≈ 1.2-2 s. A
  timer `processPending_` (30 s wait) or a check-in (15 s wait) still gets the lock between holds; check-in on event
  day overlaps only with the few notices caused by cancellations. Form-trigger runs ingest at most once per
  30 s, wait only 2 s, and give up (see "Burst load").
- **Worst-case execution time**, from trigger entry: settle sleep 3 s and `processPending_` (≤ 30 s wait for timer
  runs, ≤ 2 s for form runs, + a few seconds) fall inside the 240 s hard-stop window. A notice claimed just before
  240 s then adds its pacing sleep (≤ 1.8 s), two Slack calls (assumed ≤ 30 s even when slow; `UrlFetchApp` has no
  timeout setting), the final step A (≤ 2 × 30 s lock wait + ≈ 2 s hold), and, after a non-`LOCK_BUSY` error,
  `runScheduled_`'s ERROR log write (≤ 15 s wait) ≈ 350 s, against the 360 s limit. Normally ≈ 245 s. A run killed
  at the limit leaves at most one `SENDING` row and the lease; both expire after `SENDING_STALE_MS`.

### Burst load (1000 registrations)

Every form submission starts a form-trigger run. Estimates below are unmeasured; quota figures are Google's published
Workspace quotas (6 h/day total trigger runtime, 30 simultaneous executions per user per script) and should be
confirmed at deploy time. Two cases bound the cost: a dense burst (1000 submissions in 10 minutes) and sparse
submissions (≥ ~35 s apart, so every form run ingests). The under-lock re-check of `LAST_INGEST_MS` makes "at most
one form ingest per 30 s" exact: runs that passed the lock-free check together find it fresh once they hold the lock
and return after a short hold (≈ 0.3 s), but they have already paid the 3 s settle sleep (row "re-checked form run").

| run type | cost per run | dense burst total | sparse total |
|---|---|---|---|
| throttled form run (skips ingest; lease pre-check finds a sender, or one ≈ 2 s lock attempt) | ≈ 0.5-3.5 s | ≤ 1000 runs ≈ ≤ 1 h | — |
| ingesting form run | 3 s settle + ≤ 2 s wait + `processPending_` 2-5 s ≈ 5-10 s | ≈ 20 runs (1 per 30 s) ≈ ≤ 4 min | 1000 runs ≈ 1.4-2.8 h |
| re-checked form run (passed the lock-free check in the ≈ 3-5 s before the ingesting run set `LAST_INGEST_MS`; sent home by the under-lock re-check) | 3 s settle + ≤ 2 s wait + ≈ 0.3 s hold ≈ 5-8 s | ≈ 5-8 per 30 s window × 20 windows ≈ 0.2 h | — |
| send time (lease holder) | ≈ 2-3.3 s per notice | ≈ 0.5-0.9 h | ≈ 0.5-0.9 h |
| timer runs (288/day) | `processPending_` 3-5 s + idle send hold ≈ 1.5-2 s ≈ 4.5-7 s | ≈ 0.4-0.6 h | ≈ 0.4-0.6 h |
| **total** | | **≈ 1.2-2.8 h/day** | **≈ 2.3-4.3 h/day** |

Both are under the 6 h quota. Without the throttle and the 2 s wait, a dense burst could cost up to 1000 × 35 s ≈
10 h.

- **Quota exhaustion:** if the quota were exhausted anyway, every trigger (form and timer) stops until the daily
  reset; reservations already recorded are safe, and pending notices go out after the reset. README "Day-of
  operation" says so.
- **Lock demand during a dense burst:** ingesting form runs ≈ 2-5 s per 30 s (≈ 0.07-0.17 of the time), timer ≈
  0.02, sender ≈ 0.5-0.65, throttled form runs ≈ 0 (they lock only when no sender holds the lease). Total ≈ 0.6-0.85
  of lock capacity, so queues stay short and the send rate in "Send throughput" holds during the burst.
- **Step A double failure (one duplicate DM each):** a record step waits up to 2 × 30 s, while competing holds are
  ≤ 5 s and usually there is at most one competitor. Losing about 12 handoffs in a row is needed to fail twice; under
  these (unmeasured) assumptions the expected count for 1000 notices is well below one. The first deploy checks the
  console for `LOCK_BUSY` from step A during a test burst.
- **Concurrency:** throttled runs last ≈ 0.5-3.5 s, so 1000 submissions in 10 minutes ≈ 1.7/s → ≈ 1-6 runs at once,
  plus up to ≈ 8 re-checked runs (5-8 s each) around each ingest, under 30. 1000 in 2 minutes ≈ 8/s → ≈ 4-29 at
  once, more around each ingest; this can exceed the limit, and denser bursts certainly do. Google then fails the
  extra trigger runs. No registration is lost: the Form keeps every response and any later run ingests it.
- **Ingest delay:** during a burst a response is ingested by the next ingesting run, ≤ ≈ 35-40 s later. Responses
  whose form runs were throttled at the very end of a burst wait for the next timer run (≤ 5 min; README and the
  runbook round this up to 6 minutes from submission).
- **Quotas, other:** ≈ 2000 UrlFetch calls/day for 1000 notices, far under the daily UrlFetch quota.

## Rollout

1. Implementer finishes all tasks; `npm test` green. The implementer cannot deploy (no Google or Slack account).
2. Owner deploys a test copy per README, creates and installs the Slack app ("Slack app" section), sets the token,
   runs "Check Slack connection", and runs `docs/verification.md` end to end with: owner, one staff account that
   also has a Slack account (it registers in AT3 and receives messages in AT6), two ordinary test employees who have
   Slack accounts. This is the first real end-to-end run; any Apps Script or Slack
   API mismatch found here is fixed before the real event. Before the real event, the owner confirms with the Slack
   admin that Slack accounts use the Workspace email (otherwise many notices fail with `users_not_found`).
3. Real event: new deployment (fresh `clasp create`, then `setup`), set `SLACK_BOT_TOKEN` in the new script
   project's Script Properties (the same Slack app token can be reused), run "Check Slack connection", configure
   Config and Staff, share the short form URL in Slack.

## Tasks

All "Done when" commands run from the worktree root
`/home/lestrrat/dev/src/github.com/lestrrat/seatkeeper/.worktrees/feat-seatkeeper-v1`. Each one first runs the task's
own test files by explicit path (`node --test` fails on a missing path, so an unwritten test file fails the check),
then the full suite.

### Task 1: Scaffold, manifest, repo hygiene

- **Files**: `package.json`, `.gitignore`, `.clasp.json.example`, `src/appsscript.json`, `CLAUDE.md`,
  `test/manifest.test.js`, `test/repo-hygiene.test.js`
- **What**: `package.json` = `{"name":"seatkeeper","private":true,"engines":{"node":">=22"},"scripts":{"test":"node
  --test \"test/**/*.test.js\""}}`. Manifest per "Manifest". `CLAUDE.md` (agent-doc style per
  `~/.claude/docs/agent-instructions.md`) restates "Global rules" (incl. the Slack token rules), "Command cap", the
  `npm test` command, the `example.com`-only rule, and: build long test strings with `'x'.repeat(n)`, never as
  literals; test tokens never start with `xox`.
- **Depends on**: none
- **Tests**: `manifest.test.js` asserts runtime V8, `webapp.executeAs === 'USER_DEPLOYING'`, `webapp.access ===
  'DOMAIN'`, the exact scope set (includes `script.external_request`, excludes `script.send_mail`).
  `repo-hygiene.test.js` walks `src/`, `test/`, `docs/`, `README.md`, `CLAUDE.md` (skip missing) and fails on:
  any match of `/[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g` whose domain is not `example.com`/`example.org`
  (the dot requirement keeps `@google/clasp@3` from matching); any token matching `/[A-Za-z0-9_-]{50,}/` (Apps Script
  IDs are ~57 such chars); any match of `/xox[a-z]-[A-Za-z0-9-]+/` or `/xapp-[A-Za-z0-9-]+/` (Slack tokens). Text
  mentions of the token prefix must be written as `xoxb-…` with the `…` character directly after the hyphen so they
  do not match. The long-token and Slack-token checks skip `test/repo-hygiene.test.js` itself; its negative fixtures
  (a non-example email, a long token, an `xoxb-` token) are built by string concatenation. Also asserts `.gitignore`
  lists `.clasp.json` and `.clasp.json` is not tracked (`git ls-files .clasp.json` empty).
- **Done when**: both exit 0:
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 node --test
  test/manifest.test.js test/repo-hygiene.test.js`, then
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test`.

### Task 2: Core records, config, access

- **Files**: `src/Core.js`, `test/core.records.test.js`, `test/core.access.test.js`
- **What**: `SeatCore` IIFE with constants, `COLUMNS`, `LIMITS`, `normalizeEmail`, `sheetSafeString`,
  `validateHeaders`, `rowToRecord`, `recordToRow`, `columnRuns`, `parseConfig`, `parseStaff`, `resolveRole`;
  `module.exports` line.
- **Depends on**: 1
- **Tests**: round-trip each column type incl. readOnly and second rounding; `recordToRow` leaves non-spec positions
  `undefined`; `columnRuns` with an extra column between spec columns and at the end;
  `sheetSafeString` prefixes `'` on non-empty strings (incl. `=1+1`, `TRUE`, `April 5`) and returns `''` for
  empty/null; `parseConfig` valid, each invalid field, multiple problems in one message, `event_date` display string
  `2026-12-15 18:00` kept verbatim, `capacity` `' 12 '` → 12, `capacity` `12.5`/`-1`/`abc` rejected, an extra
  `reply_to` row ignored; `parseStaff` role normalization/unknown role; `resolveRole` owner, organizer, staff,
  unknown, empty.
- **Done when**: both exit 0:
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 node --test
  test/core.records.test.js test/core.access.test.js`, then
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test`.

### Task 3: Core ordering, ingestion, promotion

- **Files**: `src/Core.js`, `test/core.ingest.test.js`
- **What**: `compareSubmissions`, `occupiedCount`, `promoteWaitlist`, `selectReadyResponses`, `ingestResponses` per
  algorithms.
- **Depends on**: 2
- **Tests**: AT1 and AT2 rows of "Acceptance test mapping"; tie on `submittedMs` broken by id; missing email
  `REJECTED`; `RECOVERED`; `LATE` note + event; re-registration after `CANCELLED` creates new reservation; raised
  capacity promotes in order; inputs not mutated (deep-copy before, deep-equal after).
- **Done when**: both exit 0:
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 node --test
  test/core.ingest.test.js`, then
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test`.

### Task 4: Core cancellation, check-in, search

- **Files**: `src/Core.js`, `test/core.cancel.test.js`, `test/core.checkin.test.js`
- **What**: `cancelReservation`, `checkIn`, `toAttendeeView`, `searchRoster`.
- **Depends on**: 3
- **Tests**: AT3, AT4, AT5 rows; every `reason` value; search min length, limit, name/email match, sort.
- **Done when**: both exit 0:
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 node --test
  test/core.cancel.test.js test/core.checkin.test.js`, then
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test`.

### Task 5: Core notifications, Slack text, Slack response classification

- **Files**: `src/Core.js`, `test/core.notify.test.js`
- **What**: `claimNotifications`, `recordNotificationResults`, `failPendingNotifications`, `requeueFailedNotifications`,
  `slackEscape`, `buildSlackMessage`, `classifySlackResponse`, `redactSecret`.
- **Depends on**: 3
- **Tests**: AT6 core row; stale `SENDING` reclaimed, fresh not; `limit: 1` claims only the oldest eligible row;
  result ignored when kind changed; `failPendingNotifications` marks `PENDING` and stale `SENDING` rows `FAILED` with
  the error and leaves fresh `SENDING`, `SENT`, `FAILED` rows untouched; error truncation; each template title and
  required lines; a name `<!channel> & <@U1>` is escaped to `&lt;!channel&gt; &amp; &lt;@U1&gt;`; every
  `classifySlackResponse` table row incl. lower-case `retry-after` header, non-numeric `Retry-After` → 60, body
  `ok:false error:'ratelimited'`, `fatal:true` for each `SLACK_FATAL_ERRORS` entry and absent for
  `users_not_found`; `redactSecret` with secret present, absent, and empty.
- **Done when**: both exit 0:
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 node --test
  test/core.notify.test.js`, then
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test`.

### Task 6: Node sandbox and fakes

- **Files**: `test/helpers/fakes.js`, `test/helpers/sandbox.js`, `test/sandbox.test.js`
- **What**: per "Node test harness", including the fake `UrlFetchApp`/Slack and `assertSecretAbsent`. Later tasks
  extend the fakes as needed (listed in their Files).
- **Depends on**: 2
- **Tests**: write without lock throws; release with unflushed writes throws; `=` string throws; `'` stripped;
  `src/*.js` load without error and `ctx.SeatCore` exists; unimplemented method throws; `UrlFetchApp.fetch` under
  lock throws; `onGetResponses` hook runs after the snapshot; fake Slack default lookup/post/auth/invalid_auth
  behavior; override queue (`{default:true}`, code/headers/body with object and string body, throw); `lockHeld`
  recorded per call; `onFetch` hook runs per fetch; `busyQueue` entries are consumed one per `tryLock` before
  falling back to `busy`; `lock.attempts` and `lock.holds` record attempts and per-hold writes; `sheetsDown` makes
  Sheets calls (incl. `flush`) throw while properties and fake Slack keep working; `assertSecretAbsent` fails when
  the secret is put in a cell, a console line, a URL, or a payload.
- **Done when**: both exit 0:
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 node --test
  test/sandbox.test.js`, then
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test`.

### Task 7: Store and Auth adapters

- **Files**: `src/Store.js`, `src/Auth.js`, `test/store.test.js`, `test/auth.test.js`, `test/helpers/fakes.js`
- **What**: functions per "Store" and "Auth".
- **Depends on**: 2, 6
- **Tests**: `writeDirty_` updates in place, appends new block, coalesces rows; fake records every written range, and
  with an extra column placed between spec columns (holding text `=SUM(1)` seeded via seed helper) and one at the
  end, no write touches either extra column and their values are unchanged; the same range check for
  `appendRecords_` on Log with an extra column; an extra column filled with values down to row 50 below 3 data rows
  → new row lands at row 5 (`nextRow_`) and blank rows are skipped by `readTable_`; missing header error text;
  `readConfig_` uses display values; `readFormResponses_` mapping incl. missing name item;
  `requireStaff_`/`requireOrganizer_`/`requireOwner_` matrix; `isTrustedTriggerCall_` with matching `triggerUid`,
  unknown uid + visitor email (false), empty email (true).
- **Done when**: both exit 0:
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 node --test
  test/store.test.js test/auth.test.js`, then
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test`.

### Task 8: Slack adapter

- **Files**: `src/Slack.js`, `test/slack.test.js`, `test/helpers/fakes.js`
- **What**: `getSlackToken_`, `slackCall_`, `sendSlackDm_`, `slackAuthTest_` per "Slack".
- **Depends on**: 5, 7
- **Tests**: happy path → one lookup + one post, post `channel` = looked-up user ID, `text` as given; both calls are
  POST to `https://slack.com/api/<method>` with the email in the payload and none in the URL; `Authorization` header
  = `Bearer <token>`; `users_not_found` → no post, error `lookup: users_not_found`; post `ok:false` → `post: <error>`;
  http 500 → `<step>: http_500`; 429 with `Retry-After: 30` → `rateLimited`, `retryAfterSec` 30; fetch throw whose
  message contains the token → error contains `[redacted]` and not the token; lookup ok without user id →
  `lookup: bad_response`; `getSlackToken_` trims and maps `''` to null; `assertSecretAbsent` after each case.
- **Done when**: both exit 0:
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 node --test
  test/slack.test.js`, then
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test`.

### Task 9: Service operations

- **Files**: `src/Service.js`, `test/service.test.js`, `test/helpers/fakes.js`, `test/helpers/sandbox.js`
- **What**: functions per "Service".
- **Depends on**: 4, 5, 8
- **Tests**: unless a test says otherwise, `ctx.clockMs_` is fixed and `execStartMs` equals it. Cases:
  - Processing: AT1, AT2, AT4 service rows; cutoff leaves a too-recent response unprocessed; cutoff taken before the
    read (`state.onGetResponses` advances `ctx.clockMs_` by 10 s; a response stamped between the before-read and
    after-read cutoffs stays unprocessed); Config error leaves responses unprocessed, writes a Log `ERROR`, and
    `runScheduled_` rethrows; write/flush order: the last Reservations write precedes a `flush` that precedes the
    first Responses write; `cancel_` promotes and writes both rows; `LOCK_BUSY` on busy lock for `checkIn_`.
  - Send basics: AT6 service row; 30 `PENDING` rows with a fixed clock → all `SENT` in one run, 30 DMs, 60 Slack
    calls, exactly 29 `Utilities.sleep(1800)` entries; with `onFetch` advancing the clock 1000 ms per fetch (2 per
    notice) → no sleeps; missing token → every `PENDING` row `FAILED` `token_missing` in one run, no Slack call;
    fatal: `invalid_auth` on the 1st lookup with 3 `PENDING` rows → all 3 `FAILED` `lookup: invalid_auth`, exactly
    one Slack call, no sleeps.
  - One in flight (calling `sendPendingNotifications_` directly, not `runScheduled_`, with no earlier orphans):
    `onFetch` counts `SENDING` rows in the fake Reservations sheet at every fetch → always exactly 1;
    `state.lock.holds.length` = 31 for 30 rows (one per notice plus one final); each hold after the first contains
    writes to both the previous notice's row (its result) and the next notice's row (its claim), except the last,
    which writes only the 30th row's result.
  - Failure between send and record (each case starts with 5 `PENDING` rows; the failure is armed by `onFetch` on the
    3rd notice's `chat.postMessage` call; the fake still answers that call normally and records the DM):
    (a) `onFetch` sets `state.sheetsDown = true` → run throws; then clear `sheetsDown` and inspect: rows 1-2 `SENT`,
    row 3 `SENDING`, rows 4-5 `PENDING`, lease `0`, exactly one `SENDING` row;
    (b) `onFetch` sets `busyQueue = [true, true]` → run throws `LOCK_BUSY`; same expected state as (a);
    (c) `busyQueue = [true]` (busy once, then free) → retry succeeds, all 5 `SENT`, no `SENDING` row.
    After (a): a second run at the same clock sends rows 4-5 and leaves row 3 `SENDING`; a third run with the clock
    advanced past `SENDING_STALE_MS` re-sends row 3 → total DMs for row 3 = 2, every other row = 1.
  - Rate limit: 429 on the 2nd of 3 rows (overrides `{default:true}`, `{default:true}`, then a 429 for the 2nd
    lookup) → 1st `SENT`, 2nd `FAILED`, 3rd `PENDING` with attempts 0 and no Slack call or sleep for it,
    `SLACK_RETRY_AFTER_MS` = clock + Retry-After, lease `0`; a run before that time makes no Slack call; a run after
    it sends the 3rd; an existing later `SLACK_RETRY_AFTER_MS` is not shortened by a smaller Retry-After.
  - Lease: with `SLACK_SENDER_UNTIL_MS` in the future, a run claims nothing, makes no Slack call, and leaves the
    lease unchanged; an expired lease is taken over; lease is `0` after a normal run; Config broken via `onFetch`
    during notice 2 → run throws in the step A after notice 2, row 2's result is recorded, row 3 stays `PENDING`,
    lease `0`.
  - Hard stop: on the 3rd notice's post call `onFetch` sets the clock to `execStartMs + SEND_HARD_STOP_MS` → rows 1-3
    `SENT`, rows 4+ `PENDING` with attempts 0 and no Slack call, lease `0`.
  - Lock waits by source (no `LAST_INGEST_MS` set, so the form run ingests): `runScheduled_(t, 'form')` →
    `processPending_` and the sender's first step A call
    `tryLock(2000)`; record steps call `tryLock(30000)`; `runScheduled_(t, 'timer')` → every attempt uses 30000.
    With `state.lock.busy = true`, `runScheduled_(t, 'form')` returns without throwing, ingests nothing, makes no
    Slack call, records exactly two `attempts` (both 2000, both `ok:false`), and `LAST_INGEST_MS` stays absent.
  - Lease pre-check: with `SLACK_SENDER_UNTIL_MS` in the future, `sendPendingNotifications_` makes no `tryLock` call
    and returns `{sent: 0, failed: 0}`.
  - Lease check inside the lock (A.3): wrap `ctx.getProp_` so the first `SLACK_SENDER_UNTIL_MS` read returns `'0'`
    (the pre-check) and later reads return `String(clock + 60000)` (another run took the lease) →
    `sendPendingNotifications_` makes exactly one `tryLock`, claims nothing (all rows stay `PENDING`), makes no Slack
    call, and never calls `setProp_('SLACK_SENDER_UNTIL_MS', …)`.
  - Ingest throttle (no lease set; no `PENDING` rows; one seeded form response with `ms: t - 5000`, at most
    `t - 3000` because the fake `Utilities.sleep` does not advance `ctx.clockMs_`, so an ingest processes it):
    - `runScheduled_(t, 'form')` with `LAST_INGEST_MS` = `t - 10000` → no `Utilities.sleep(3000)`, no ingest (the
      seeded response stays unprocessed); the sender still takes the lock once at step A and claims nothing, so
      `state.lock.attempts` deep-equals `[{timeoutMs: 2000, ok: true}]`.
    - `runScheduled_(t, 'form')` with `LAST_INGEST_MS` = `t - 31000` → one `Utilities.sleep(3000)`, ingest runs (the
      response becomes a reservation with a `PENDING` notice), `LAST_INGEST_MS` updated to the clock; the sender
      then takes the lock again to claim, send, and record that notice.
    - `runScheduled_(t, 'timer')` ingests even with `LAST_INGEST_MS` = `t - 1000` and leaves `LAST_INGEST_MS`
      unchanged.
  - Throttle re-check under the lock: wrap `ctx.getProp_` so the first `LAST_INGEST_MS` read returns `'0'` (the
    pre-check in `runScheduled_`) and later reads return `String(clock)` (another form run just ingested), then call
    `runScheduled_(clock, 'form')` → exactly one `Utilities.sleep(3000)`, the first `attempts` entry is
    `{timeoutMs: 2000, ok: true}` (`processPending_` took the lock), the seeded response stays unprocessed (no
    Responses row), and `setProp_('LAST_INGEST_MS', …)` is never called. (Observe only these effects;
    `runScheduled_` drops `processPending_`'s `{skipped: true}` return value.)
  - Every send scenario asserts `slack.calls.every(c => !c.lockHeld)` and `assertSecretAbsent`.
- **Done when**: both exit 0:
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 node --test
  test/service.test.js`, then
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test`.

### Task 10: Entry points and staff page

- **Files**: `src/Entry.js`, `src/CheckIn.html`, `test/entry.test.js`, `test/checkin-html.test.js`,
  `test/helpers/fakes.js`
- **What**: every function in "Public functions"; page per "Staff page". `setup()` in this task only applies its
  guard, calls `setupImpl_`, and logs (`setupImpl_` is defined in Task 11; the test stubs it via
  `ctx.setupImpl_ = ...`).
- **Depends on**: 9
- **Tests**: AT6 entry row; with `ctx.runScheduled_` stubbed, a trusted `onFormSubmitTrigger` call passes
  `(clock, 'form')` and makes no `Utilities.sleep` itself, and `onTimerTrigger` passes `(clock, 'timer')`;
  `entry.test.js` also asserts the set of top-level non-underscore functions across all
  `src/*.js` (found by iterating `ctx` own function properties) equals exactly the "Public functions" list;
  `menuCancelSelected` happy path with fake UI (YES) and wrong-sheet alert; `menuCheckSlack` as owner: OK alert,
  token-missing alert, `invalid_auth` alert, and no alert text contains the token; `menuCheckSlack` as organizer
  throws; `setup()` logs the token-missing hint when unset and never logs the token when set; `doGet` staff path uses
  template and viewport meta. `checkin-html.test.js` asserts the file contains none of `innerHTML`, `outerHTML`,
  `insertAdjacentHTML`, `document.write`, `<?!=`, and contains `apiSearch` and `apiCheckIn`.
- **Done when**: both exit 0:
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 node --test
  test/entry.test.js test/checkin-html.test.js`, then
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test`.

### Task 11: Setup

- **Files**: `src/Setup.js`, `test/setup.test.js`, `test/helpers/fakes.js`
- **What**: `setupImpl_`, `ensureTab_`, `ensureForm_`, `ensureTriggers_` per "Setup".
- **Depends on**: 10
- **Tests**: first run on empty spreadsheet creates 5 tabs with headers, Config defaults (no `reply_to` key), owner
  Staff row, form with required name item and all settings (description and confirmation message mention Slack, not
  email), 2 triggers, properties set; second run → no duplicate tabs/headers/rows/protections/rules/forms, still
  exactly 2 triggers; missing header appended without touching data; fallback to `setCollectEmail(true)` when
  `setEmailCollectionType` absent; non-owner `setup()` throws; setup never writes `SLACK_BOT_TOKEN`.
- **Done when**: both exit 0:
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 node --test
  test/setup.test.js`, then
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test`.

### Task 12: README and verification runbook

- **Files**: `README.md`, `docs/verification.md`, `test/docs.test.js`
- **What**: README (human prose; follow `~/.claude/docs/prose.md`) with these sections:
  - `## Deployment`: Apps Script API user setting; `npx --yes @google/clasp@3 login`; `clasp create` with
    `--type sheets --title Seatkeeper --rootDir src`, verifying the exact clasp 3 command name with
    `npx --yes @google/clasp@3 --help`; `git checkout -- src/appsscript.json` because create overwrites it;
    `push --force`; run `setup` in the editor immediately, before sharing the Sheet, and authorize; create a
    deployment and note its ID; redeploy to the same ID to keep the URL; manual copy-paste fallback.
  - `## Slack app`: the steps in "Slack app", token rotation, and "never paste the token anywhere else".
  - `## Permissions`: Sheet shared with organizers only; organizers can see and edit the bound script and its
    Script Properties (incl. the token), so only trusted people get edit access; Form restriction check in Form
    settings; Staff tab roles; web app execute-as-owner/domain and why; each organizer authorizes once on first menu
    use.
  - `## Event configuration`: table of Config keys with rules, matching "Data model"; capacity raise/lower behavior;
    Form text updates only when the owner reruns setup.
  - `## Day-of operation`: staff URL, check-in flow, cancellations, failed Slack messages = red rows + what each
    `notify_error` means (`token_missing`, `lookup: users_not_found`, `…ratelimited…`, other Slack errors) + Retry;
    attendees not found in Slack must be contacted by hand; after a very large registration burst the last Slack
    messages can take up to about an hour (see "Send throughput"); a row stuck in `SENDING` for more than 10 minutes
    is re-sent automatically and that one attendee may get the message twice; retrying a `post: fetch_error` or
    `post: http_5xx` row may also send a second message if Slack had already delivered the first; if Google's daily
    trigger-runtime quota runs out, all automatic processing pauses until the daily reset and recorded reservations
    are safe; a registration is usually recorded and messaged within a minute, occasionally up to 6 minutes
    (most often when it came within about 40 s of another one, or when the lock was busy); do not edit/sort
    Reservations, use filter views.
  - `## Tests`: command cap + `npm test`.

  `docs/verification.md`: prerequisites (test deployment, Slack app installed with token set, owner, staff, two
  ordinary test accounts with Slack accounts on the same work email; a timing note: any submission usually appears
  within a minute, occasionally up to 6 minutes, most often when it came within about 40 s of another submission),
  `## Deployment smoke check` first (Check Slack connection → OK; wait at least 1 minute after any earlier submission;
  submit once with a non-ASCII full name such as a Japanese name → Reservations row + Slack DM within 1 minute showing
  the name correctly; if no DM after 1 minute, wait up to 6 minutes before treating it as a failure), then one
  `## AT<n>` section per acceptance test with numbered steps and expected results per "Acceptance test mapping";
  AT1, AT2, and AT3 steps say to wait up to 6 minutes before checking results.
- **Depends on**: 11
- **Tests**: `docs.test.js` asserts README has the six `##` headings above and mentions `SLACK_BOT_TOKEN`,
  `users:read.email`, `chat:write`, `im:write`, `token_missing`, and `users_not_found`; `docs/verification.md` has
  `## Deployment smoke check` and `## AT1` … `## AT6`.
- **Done when**: both exit 0:
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 node --test
  test/docs.test.js test/repo-hygiene.test.js`, then
  `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test`.

### Task 13: Final verification

- **Files**: none (fix files from earlier tasks only if a check fails, listing them in the report)
- **What**: run the full suite and a syntax load of all sources; confirm no stray public functions, identifiers, or
  tokens, and no `MailApp` reference in `src/`.
- **Depends on**: 12
- **Tests**: none new.
- **Done when**: all four hold:
  1. `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 node --test
     test/manifest.test.js test/repo-hygiene.test.js test/core.records.test.js test/core.access.test.js
     test/core.ingest.test.js test/core.cancel.test.js test/core.checkin.test.js test/core.notify.test.js
     test/sandbox.test.js test/store.test.js test/auth.test.js test/slack.test.js test/service.test.js
     test/entry.test.js test/checkin-html.test.js test/setup.test.js test/docs.test.js` exits 0.
  2. `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test` exits 0.
  3. `git -C /home/lestrrat/dev/src/github.com/lestrrat/seatkeeper/.worktrees/feat-seatkeeper-v1 ls-files --cached
     --others --exclude-standard` lists only files named in the Files lines of Tasks 1-12 (works whether or not
     tasks were committed; `.tmp/` is excluded by `.gitignore`).
  4. `grep -rn MailApp /home/lestrrat/dev/src/github.com/lestrrat/seatkeeper/.worktrees/feat-seatkeeper-v1/src`
     prints nothing (exit 1).
