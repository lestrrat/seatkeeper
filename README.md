# Seatkeeper

Seatkeeper runs registration for one event with a hard seat limit. Attendees register with a Slack workflow that
appends a row to a Google Sheet. A five-minute Apps Script timer gives each registration a seat (`CONFIRMED`) or a
waitlist place (`WAITLISTED`), and a Slack app bot sends the outcome as a direct message. Two more workflows let
attendees cancel and ask for their status. Staff check attendees in on a phone web page with
personal links, and the Sheet owner cancels from a Sheet menu.

One deployment serves one event. For the next event, create a new Sheet and script project.

The design is in `docs/design/seatkeeper-slack-workflows.md`. The runbook for real accounts is in
`docs/verification.md`.

## How it works

```mermaid
flowchart TD
    A[Attendee runs a Slack workflow] --> B[Slack appends a row to a request tab]
    B --> C[5-minute timer starts a run]
    C --> D[Under the script lock: read rows not yet in the ledger]
    D --> E{Request kind}
    E -- registration --> F{Seat free?}
    F -- yes --> G[Save CONFIRMED]
    F -- no --> H[Save WAITLISTED]
    E -- cancellation --> N[Save CANCELLED, promote the oldest waitlisted]
    E -- status --> I[Save a reply for that user]
    N --> J
    G --> J[Outside the lock: send one DM at a time]
    H --> J
    I --> J
    J --> K{Delivered?}
    K -- yes --> L[Record SENT]
    K -- no --> M[Record FAILED, cell turns red]
```

## Deployment

Follow [`docs/HOWTO.md`](docs/HOWTO.md). It covers the Google Sheet, the code upload, setup, the Slack app, the three
Slack workflows and their acknowledgment messages, and code updates.

## Slack app

The app needs the bot scopes `chat:write` and `im:write`, and its token goes in the Script Property `SLACK_BOT_TOKEN`.
See [`docs/HOWTO.md`](docs/HOWTO.md#5-create-the-slack-app).

## Permissions

- Do not give attendees access to the Sheet.
- Anyone who can edit the Sheet can open the script project and read `SLACK_BOT_TOKEN`.
- Every menu action works only for the owner.
- The check-in web page admits anyone who holds a staff link, without a Google sign-in. A link can search attendee
  names and check people in, nothing else. The owner creates and removes links from the menu.

## Event configuration

Edit the `Config` tab. Each row is a `key` and a `value`. Unknown keys are ignored. The script reads the values as
they are displayed, so a date-looking value is used exactly as shown.

| key | rule | setup default |
|---|---|---|
| `event_name` | must not be empty | `Example event` |
| `event_date` | must not be empty; free text, shown as written | `YYYY-MM-DD HH:MM` |
| `event_venue` | must not be empty | `Example venue` |
| `capacity` | whole number, 0 or more | `10` |

When a value breaks a rule, processing stops, the `Log` tab gets an `ERROR` row naming every problem, and new
registrations wait unprocessed until you fix the value. Nothing is lost.

- **Raising capacity** promotes waitlisted attendees in submission order on the next processing run (within about
  5 minutes), and each one gets a "Confirmed from waitlist" message.
- **Lowering capacity** below the number of confirmed and checked-in attendees removes no one. New registrations go
  to the waitlist until enough seats free up.

## Day-of operation

- **Self-service cancellation:** the cancellation workflow cancels the runner's confirmed or waitlisted reservation.
  A checked-in attendee gets a refusal message.
- **Check-in at the door:** staff open their personal link, search a name, and tap **Check in**. See
  [`docs/HOWTO.md`](docs/HOWTO.md#8-set-up-the-check-in-page).
- **After the event:** remove the staff links and
  [close the check-in page](docs/HOWTO.md#close-the-check-in-page).
- **Check-in and cancellation from the Sheet:** select one row in `Reservations` and run Seatkeeper → Check in
  selected reservation or Cancel selected reservation. Cancelling a confirmed attendee promotes the oldest waitlisted one. Checked-in
  attendees cannot be cancelled.
- **Message timing:** the timer runs every 5 minutes. A large burst takes longer, at about one message every 2 seconds.
- **Rejected requests:** a request row that cannot be read gets a `REJECTED` row in `Requests` and `Log`, and no
  message.
- **Failed messages:** `notify_status` turns red in `Reservations` or `Replies`. Run Seatkeeper → Retry failed Slack
  messages after fixing the cause.

  | `notify_error` | what to do |
  |---|---|
  | `token_missing` | set `SLACK_BOT_TOKEN`, then retry |
  | `post: invalid_auth` or `post: missing_scope` | fix the token or scopes, then retry |
  | any text containing `ratelimited` | wait a few minutes, then retry |
  | other text | retry; if it repeats, check the Slack app |

- **Duplicate messages:** a row left in `SENDING` for more than 10 minutes is sent again. Retrying after
  `post: fetch_error` can also send a second copy.
- **Request tabs:** do not format, sort, delete, insert, or edit rows during an event.
- **Seatkeeper tabs:** do not edit or sort `Reservations`, `Replies`, or `Requests` by hand.

## Tests

The tests use Node's built-in test runner and need no npm packages. Run them under the resource cap this repository
uses for every test run:

```
systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test
```

The tests load `src/*.js` into a Node `vm` context with in-memory fakes of the Apps Script services and the Slack Web
API. The acceptance cases that need real Google and Slack accounts are in `docs/verification.md`.
