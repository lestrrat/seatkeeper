# Design: Slack workflows and Google Sheets

## Status and scope

This design is implemented in `src/` and tested against fakes. It replaces the Google Form version in
[Seatkeeper v1](seatkeeper.md). One deployment serves one event. Registration and status requests start in Slack;
Google Sheets stores requests, reservations, and check-ins. A personal Google account owns the Sheet and Apps Script
project. A Slack workspace with Workflow Builder and its Google Sheets connector is required.

The v1 document still describes the promotion, cancellation, check-in, column mapping, Slack error classification, and
one-notice-at-a-time sender rules. Its Google Form, email identity, staff roles, ingest throttle, settle window, and
signed-in web app no longer exist; check-in now uses personal links.

## Request workflows

Create two Slack workflows, each using the owner's connected Google account and a separate, pre-created Sheet tab.
Restrict who can run each workflow to the intended Slack workspace members. Do not grant attendees access to the
Sheet. Slack documents form-to-Sheet steps and use of the workflow owner's connected account:
[form workflow](https://slack.com/help/articles/24720245025555),
[connector authentication](https://slack.com/help/articles/17500102024339).

### Registration

1. Collect the attendee's full name in a Slack form.
2. Append the form value, the workflow runner's identity, and the workflow start time to `Registration requests`.
   The identity must come from Slack's runner variable, not a user-supplied form field.
3. After the append succeeds, send the runner a private acknowledgment that the request was received and that a
   separate message will report the result. An acknowledgment is not a reservation.

### Cancellation

1. Ask the runner to confirm in a form with one required question.
2. Append the runner's identity and workflow start time to `Cancellation requests`.
3. Privately acknowledge the request. The timer sends the result in a separate Slack DM.

A cancellation applies to the runner's `CONFIRMED` or `WAITLISTED` reservation made no later than the request, records
the member ID in `cancelled_by` and the request ID in `cancel_request_id`, and promotes from the waitlist. A checked-in
runner gets a refusal. With nothing to cancel, the runner gets a status reply.

### Status

1. Append the workflow runner's identity and workflow start time to `Status requests`. Do not ask the runner to
   select an attendee.
2. After the append succeeds, privately acknowledge the request. The timer sends the result in a separate Slack DM.

The connector documentation does not specify how a person variable is serialized into a Sheet cell. Accept only a
verified, unambiguous mapping to the runner's Slack user ID. Reject an unknown or ambiguous value; never resolve a
display name to a user by guessing. If the connector cannot supply a trustworthy identity, use a custom Slack
integration that verifies Slack requests; do not accept an attendee-entered identity as a substitute.

A real registration run on 2026-12-03 wrote the runner as `<@USERID>` when the person variable was set to that form,
and as `@username` otherwise. Configure the former: the variable display option **@user ID**. It wrote the time as `Dec 3, 2026, 3:10:42 AM`, in UTC.
Configure the date format **UTC compact**; **Local compact** looks the same and would be misread as UTC. The user's
cancellation workflow takes the time from **Time when step ended**.
The cell type, other users' locale settings, and the status workflow are unverified.

The first three registration columns are `slack_user`, `started_at`, and `name`, and the first two status columns are
`slack_user` and `started_at`. Accept a Slack user ID or `<@USERID>` for `slack_user`. Accept the connector's time
text, a Sheets date, or an ISO 8601 timestamp with an explicit time zone for `started_at`. Reject all other formats.
Request IDs use the tab kind and original row number.

Each workflow's acknowledgment states that the result usually arrives within 6 minutes. Workflow Builder sends it;
Seatkeeper sends nothing before its next timer run.

## Sheet ownership and processing

The connector alone appends to `Registration requests`, `Cancellation requests`, and `Status requests`. Setup creates each tab with its header
row and no formatting, and Seatkeeper only reads them afterwards. Slack appends after the last formatted cell, so keep
empty request rows unformatted. Do not sort, delete, insert, or edit request rows during an event. See
[Slack's connector documentation](https://slack.com/help/articles/11086384874259).

| tab | written by | contents |
|---|---|---|
| `Config` | organizer | event name, date, venue, capacity |
| `Registration requests` | connector | `slack_user`, `started_at`, `name` |
| `Cancellation requests` | connector | `slack_user`, `started_at` |
| `Status requests` | connector | `slack_user`, `started_at` |
| `Requests` | Seatkeeper | one ledger row per processed request, with its outcome and the row's contents (`source`) |
| `Reservations` | Seatkeeper | one row per reservation, with its notice state |
| `Replies` | Seatkeeper | one status reply per request, with its notice state |
| `Log` | Seatkeeper | actions and errors |

A request ID is the tab kind and row number, such as `registration:000000000002`. A request counts as processed when
the ledger holds the same row contents, so a row that moves is not processed again. When different contents appear
under a used ID, the new request gets a suffix such as `~2`. Two rows with identical contents count as one request.

An unusable row gets one `REJECTED` ledger row and one `Log` row that names the fault without repeating cell contents.
Correcting the row changes its contents, so the next run processes it.

A time-driven trigger runs every five minutes, because API writes do not fire a Sheets edit trigger; see
[Google's trigger documentation](https://developers.google.com/apps-script/guides/triggers/installable). Under the
script lock, a run reads the status, cancellation, and registration tabs in that order. It processes promotions, then
registrations and cancellations together by start time, then status requests, and writes `Reservations`, `Replies`, and the ledger in that order with a flush between them. A rerun
after an interruption finds the reservation or reply by request ID and does not create a second one. Slack calls
happen after the lock is released.

A duplicate registration by a user with an active reservation keeps that reservation and sends a status reply. After
cancellation, a new request creates a new reservation.

## Ordering and capacity

Requests visible in one run are ordered by workflow start time, then request ID. A request that arrives late can be
processed after a later one and is logged as `LATE_ORDER`; assigned seats are not revoked. Ordering is best effort.
Confirmed and checked-in reservations count against capacity. Cancelling a confirmed reservation promotes the oldest
waitlisted one under the same lock.

## Status and notifications

A status reply reports the requester's active reservation (`CONFIRMED`, `WAITLISTED`, or `CHECKED_IN`), otherwise
`CANCELLED` when the requester cancelled before, otherwise `NO_REGISTRATION`. Registrations are processed before
status requests in the same run, so no pending state is reported. A registration that the connector has not yet written
is invisible to the reply.

A Slack app bot posts each notice to the recorded member ID with `chat.postMessage`. Bot scopes are `chat:write` and
`im:write`. Reservation notices live in the reservation row, and status replies in `Replies`. One sender serves both.
A failed notice stays `FAILED` until the owner retries it, and never changes the reservation. A retry can duplicate a
message that Slack had already delivered.

## Check-in and organizer operations

The owner checks in, cancels, and retries from the Sheet's **Seatkeeper** menu, through the locked service functions.
Staff check in on a web page (`doGet`, `CheckIn.html`). The web app runs as the owner and admits anonymous visitors,
because a personal account cannot reliably identify another visitor. Each staff member has a link with a random key.
The owner's browser creates the key with `crypto.getRandomValues` in the `AddLink.html` dialog. The dialog shows a QR code of the link, made by
`src/Qr.js` so that no outside service sees the key.
`scripts/deploy-checkin.js` records the page address in the gitignored `src/DeployedUrl.js`, because
`ScriptApp.getService().getUrl()` returned an address that matched no deployment. Script Property
`STAFF_KEYS` stores only each key's hash. `staffSearch` returns names, statuses, and times, never Slack member IDs.
`staffCheckIn` records `staff:<name>` as the actor. Anyone who holds a link has that staff member's access until the
owner removes it. The page works only while Script Property `CHECKIN_OPEN` is `true`, which **Open check-in** sets and
**Close check-in** clears. It starts closed, and an invalid key is not told whether check-in is open.

## Public functions

| function | guard |
|---|---|
| `onOpen` | none; it only adds the menu |
| `onTimerTrigger` | `isTrustedTriggerCall_` |
| `menuCheckInSelected`, `menuCancelSelected`, `menuRetryFailed`, `menuCheckSlack` | `requireOwner_` |
| `doGet`, `staffSearch`, `staffCheckIn` | `staffNameForKey_` |
| `menuAddStaffLink`, `menuRemoveStaffLink`, `addStaffLink` | `requireOwner_` |
| `menuOpenCheckin`, `menuCloseCheckin` | `requireOwner_` |
| `setup` | the first run records the active user as owner; later runs require that owner |

## Verification against real services

On 2026-12-03 a user received a "Confirmed" DM from a deployment on a personal Google account, after registering
through a real workflow. The user also reported that the cancellation workflow had been tested. These points are still unverified:

- The cell type of `started_at` is unknown, and the stored `submitted_at` has not been compared with the real time.
- Registration rows have been observed from one user only. Other users' locale or time zone settings are untested.
- No status workflow row has been observed.
- No menu action, promotion, or retry has been observed.
- The user reported that scanning a staff QR code opened a working check-in page on a real deployment. The check-in
  page check in the runbook has not been completed step by step.

`docs/verification.md` is the runbook that checks these.
