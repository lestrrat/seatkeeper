# Seatkeeper

Seatkeeper runs registration for one internal event with a hard seat limit. Employees register through a Google Form
link shared in Slack. An Apps Script project bound to a Google Sheet gives each registration a seat (`CONFIRMED`) or a
waitlist place (`WAITLISTED`) in submission-time order. A Slack app bot then sends the attendee a direct message with
the outcome. Staff check attendees in from their phones on a web page that searches by name or work email.

One deployment serves one event. For the next event, create a new deployment (a new Sheet and script project).

The design, including every rule summarized here, is in `docs/design/seatkeeper.md`. The manual acceptance runbook is
in `docs/verification.md`.

## How it works

The diagrams use Mermaid, which GitHub renders in place.

Registration and notices. Seats are awarded in submission-time order, and a seat is saved before any message is sent:

```mermaid
flowchart TD
    A[Employee opens the Form link from Slack] --> B[Form records the submission and verified work email]
    B --> C[Form trigger or 5-minute timer starts a run]
    C --> D[Under the script lock: read new responses at least 3 s old]
    D --> E[Sort by submission time, then response ID]
    E --> F{Email already holds an active reservation?}
    F -- yes --> G[Keep the existing reservation and its position]
    F -- no --> H{Confirmed plus checked-in below capacity?}
    H -- yes --> I[Save CONFIRMED]
    H -- no --> J[Save WAITLISTED]
    I --> K[Notice pending]
    J --> K
    K --> L[Sender takes one notice at a time, outside the lock]
    L --> M[Slack: look up the user by work email, then send the DM]
    M --> N{Delivered?}
    N -- yes --> O[Record sent]
    N -- no --> P[Record FAILED, row turns red]
    P --> Q[Organizer menu: Retry failed Slack messages]
    Q --> K
```

Cancellation and waitlist promotion. Both run under the same script lock, so a new registration cannot take the seat:

```mermaid
flowchart TD
    A[Organizer selects a row and picks Cancel selected reservation in the Seatkeeper menu] --> B{Status}
    B -- CHECKED_IN --> C[Refused: a checked-in attendee cannot be cancelled]
    B -- CONFIRMED or WAITLISTED --> D[Save CANCELLED and send a cancellation notice]
    D --> E{Was the cancelled reservation CONFIRMED?}
    E -- no --> F[Done]
    E -- yes --> G[Promote the oldest WAITLISTED attendee to CONFIRMED]
    G --> H[Send the promotion notice]
```

Day-of check-in. The server checks the staff role on every call:

```mermaid
flowchart TD
    A[Staff opens the check-in web page on a phone] --> B{Account listed on the Staff tab?}
    B -- no --> C[Not authorized: no roster data is returned]
    B -- yes --> D[Search by name or work email]
    D --> E[Select an attendee and tap Check in]
    E --> F{Status}
    F -- CONFIRMED --> G[Save CHECKED_IN with the time and the staff email]
    F -- CHECKED_IN --> H[Return the original time and staff email, no new record]
    F -- WAITLISTED or CANCELLED --> I[Rejected]
```

## Deployment

You need Node.js 22 or newer, `git`, and the Google Workspace account that will own the deployment (the "owner").
The owner's account runs every trigger, so use an account that stays active for the life of the event.

1. Sign in to <https://script.google.com/home/usersettings> as the owner and turn on "Google Apps Script API".
2. Log clasp in as the owner. clasp is run with `npx` and is not installed into this repository:

   ```
   npx --yes @google/clasp@3 login
   ```

   clasp stores its credentials in your home directory, outside the repository.

3. From the root of a clean clone, create a new Sheet with a bound script project:

   ```
   npx --yes @google/clasp@3 create-script --type sheets --title Seatkeeper --rootDir src
   ```

   This command name was checked against clasp 3.4.1 (`create` is an alias). If a later clasp release renames it,
   run `npx --yes @google/clasp@3 --help` and use the command whose description is "Create a script". The command
   writes `.clasp.json` with the new script ID. That file is listed in `.gitignore`. Never commit it. The tracked
   `.clasp.json.example` shows its shape.

4. `create-script` overwrites the manifest with a default one. Restore the repository's manifest:

   ```
   git checkout -- src/appsscript.json
   ```

5. Upload the code. `--force` replaces the remote manifest with `src/appsscript.json`:

   ```
   npx --yes @google/clasp@3 push --force
   ```

6. Open the new Sheet from Google Drive, where step 3 created it under the name "Seatkeeper". Do this before you
   share the Sheet with anyone. Open Extensions → Apps Script, choose the `setup` function in the toolbar,
   and click Run. Approve the authorization prompt. The first successful run records your account as the owner
   (Script Property `OWNER_EMAIL`), so no other account can run setup afterwards.

   Setup creates the `Config`, `Reservations`, `Responses`, `Staff`, and `Log` tabs, a Google Form with a required
   "Full name" question, the form-submit trigger, and a 5-minute timer trigger. The execution log prints the form
   URL, a short form URL, and the Sheet URL. Running setup again adds missing tabs, headers, Config keys, and the
   owner's Staff row, replaces the two triggers, and applies the current Config values to the Form title and
   description. It keeps existing rows and the existing Form.

7. Create and connect the Slack app as described in "Slack app" below.
8. Create the staff web app deployment:

   ```
   npx --yes @google/clasp@3 create-deployment --description "Seatkeeper"
   ```

   Note the deployment ID it prints. In the Apps Script editor, open Deploy → Manage deployments to copy the web app
   URL. The manifest makes the web app run as the owner and lets anyone in your Workspace domain open it (see
   "Permissions").

9. Reload the Sheet. A **Seatkeeper** menu appears.
10. Fill in `Config` and `Staff` (see "Event configuration" and "Permissions"), run Seatkeeper → Run setup (owner only)
    so the Form shows the event details, then share the short form URL in Slack.

To ship a code change later, run `git pull`, `npx --yes @google/clasp@3 push --force`, and then
`npx --yes @google/clasp@3 update-deployment <DEPLOYMENT_ID>`. Updating the same deployment ID keeps the staff URL
unchanged.

If the first run reports a missing OAuth scope, add exactly the scope named in the error to `oauthScopes` in
`src/appsscript.json`, push again, and record the change in this README.

### Manual copy-paste fallback

Use this when your Workspace blocks the Apps Script API and clasp cannot create or push projects.

1. Create a new Google Sheet as the owner and open Extensions → Apps Script.
2. In Project Settings, turn on "Show 'appsscript.json' manifest file in editor". Replace the manifest's contents
   with `src/appsscript.json`.
3. For each `src/*.js` file, add a script file with the same base name (`Core`, `Store`, `Auth`, `Slack`, `Service`,
   `Setup`, `Entry`) and paste the file's contents. File order does not matter.
4. Add an HTML file named `CheckIn` and paste `src/CheckIn.html`.
5. Save, then continue from step 6 above. Create the web app deployment with Deploy → New deployment → Web app. In
   that dialog, check that "Execute as" is "Me" and "Who has access" is "Anyone within" your domain, and pick those
   values if they differ.

## Slack app

Seatkeeper sends every attendee notice as a direct message from a Slack app bot. It finds each attendee by their
verified Workspace email, so the company's Slack accounts must use the same work email. Confirm this with your Slack
admin before the event; attendees without a matching Slack account get a `lookup: users_not_found` failure.

1. In the Slack app console (<https://api.slack.com/apps>), create an app "from scratch" in the company workspace and
   name it `Seatkeeper`.
2. Under OAuth & Permissions → Bot Token Scopes, add `users:read.email`, `chat:write`, and `im:write`. If the
   console asks for `users:read` together with `users:read.email`, add `users:read` too.
3. Under App Home, turn on the Messages tab so attendees can see the bot's messages.
4. Install the app to the workspace. A workspace admin may need to approve it.
5. Copy the Bot User OAuth Token (it starts with `xoxb-…`). In the Apps Script editor, open Project Settings →
   Script properties and add the property `SLACK_BOT_TOKEN` with that value. Never paste the token anywhere else:
   not in the Sheet, the repository, chat, or tickets.
6. In the Sheet, run Seatkeeper → Check Slack connection (owner only). It shows "Slack connection OK (bot: …)" when
   the token works, and the Slack error otherwise.

To rotate the token, replace the `SLACK_BOT_TOKEN` value in Script properties, then run step 6 again. The same Slack
app and token can serve the next event's deployment.

Seatkeeper reads the token only in owner-run executions: the triggers, the Check Slack connection menu item, and
`setup` (which only checks whether the token is set). It sends the token only in the `Authorization` header of Slack
Web API calls and removes it from every stored or logged error message.

## Permissions

- **Sheet:** share it only with organizers, as editors. An editor can open the bound script project and read its
  Script Properties, including `SLACK_BOT_TOKEN`. No storage location hides the token from Sheet editors, so give
  edit access only to people you trust with the bot token.
- **Form:** setup turns on "Restrict to users in your organization" and verified email collection. After setup, open
  the Form's Settings → Responses and confirm both are on. Respondents are identified only by the verified email the
  Form records.
- **Staff tab:** each row has `email`, `role`, and `note`. `role` is `STAFF` (check-in page only) or `ORGANIZER`
  (check-in page plus the Sheet menu's cancel and retry actions). Rows with any other role are ignored. Setup adds the
  owner as `ORGANIZER`. The owner is always an organizer, even without a row.
- **Web app:** it runs as the owner ("Execute as: Me") and anyone in the Workspace domain can open it. Staff therefore
  need no Sheet access. Every server call checks the visitor's email against the `Staff` tab. Anyone else gets a
  "Not authorized." page, and direct calls return `NOT_AUTHORIZED`. "Execute as user accessing" is not used because
  every staff member would then need edit access to the Sheet.
- **Menu actions:** each organizer approves an authorization prompt the first time they use the Seatkeeper menu.
  "Cancel selected reservation" and "Retry failed Slack messages" are for organizers. "Check Slack connection" and
  "Run setup" work only for the owner.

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
- The Form's title and description change only when the owner runs Seatkeeper → Run setup again.

## Day-of operation

- **Staff page:** share the web app URL with staff. A staff member searches with at least 2 characters of a name or
  work email, then taps "Check in" next to a confirmed attendee. The page shows "Checked in" on success. If someone
  already checked that attendee in, it shows "Already checked in at <time> by <email>" with the original time and
  staff email. Waitlisted and cancelled attendees show "Not admitted (<status>)" and have no button. "Busy, try again"
  means another operation held the lock; tap again.
- **Cancellations:** an organizer selects one row in `Reservations` and runs Seatkeeper → Cancel selected
  reservation. After confirmation, the oldest waitlisted attendee is promoted when a seat frees up. Checked-in
  attendees cannot be cancelled. Cancellation and promotion messages usually go out within 5 minutes.
- **Failed Slack messages:** a `notify_status` cell that shows `FAILED` turns red. `notify_error` says why:

  | `notify_error` | meaning | what to do |
  |---|---|---|
  | `token_missing` | `SLACK_BOT_TOKEN` is not set | the owner sets it ("Slack app", step 5), then an organizer retries |
  | `lookup: users_not_found` | no Slack account has this work email | contact the attendee by hand; a retry fails again until their Slack email matches |
  | `lookup: ratelimited retry_after=30s` (any text containing `ratelimited`) | Slack asked Seatkeeper to slow down; sending paused for the stated time | retry after a few minutes |
  | a token error, e.g. `lookup: invalid_auth` or `missing_scope` | the token or its scopes are wrong; every pending message failed at once | the owner fixes them and runs Check Slack connection, then an organizer retries |
  | other text, for example `post: channel_not_found`, `post: http_500`, `post: fetch_error …` | another Slack or network error | retry; if it repeats, check the Slack app |

  To send failed messages again, an organizer runs Seatkeeper → Retry failed Slack messages. Retry changes only the
  `notify_*` columns; the reservation itself stays as it is.
- **Message timing:** a registration is usually recorded and messaged within a minute, occasionally up to 6 minutes.
  The longer delay happens most often when the registration came within about 40 seconds of another one, or when
  the lock was busy. After a very large burst of registrations, the last Slack messages can take up to about an hour,
  because Seatkeeper sends about one message every 2-3 seconds.
- **Possible duplicate messages:** a row stuck in `SENDING` for more than 10 minutes is sent again automatically, so
  that one attendee may get the message twice. Retrying a `post: fetch_error` or `post: http_5xx` row can also send a
  second message if Slack had already delivered the first.
- **Quota:** if Google's daily trigger-runtime quota runs out, all automatic processing pauses until the daily reset.
  Recorded reservations are safe, and pending messages go out after the reset.
- **Do not edit or sort `Reservations` by hand.** Each run writes a reservation back to the row number where it read
  it, and hand edits are not covered by the script lock. Use filter views to look at subsets. Columns you add to the
  right of or between Seatkeeper's columns are never written by the script.
- **Tab size:** when a new row would land below a tab's last row, Seatkeeper first adds rows at the bottom of that
  tab, so `Reservations`, `Responses`, and `Log` can grow past their starting size. `docs/verification.md` "Sheet grid
  growth check" confirms this on a real Sheet.

## Known limitations

- **A hand-edited `notify_kind` cell stalls sending.** Only Seatkeeper writes that column. If someone types an unknown
  value into it, the sender's run fails on that row and retries it every 10 minutes. The row never turns `FAILED`.
- **A wrong account running `setup` is told which account must run it.** When `OWNER_EMAIL` is unset, the error reads
  `NOT_AUTHORIZED: setup must be run by <effective user email>`.

## Tests

The tests use Node's built-in test runner and need no npm packages. Run them under the resource cap this repository
uses for every test run:

```
systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test
```

The tests load `src/*.js` into a Node `vm` context with in-memory fakes of the Apps Script services and the Slack Web
API. The acceptance cases that need real Google and Slack accounts are in `docs/verification.md`.
