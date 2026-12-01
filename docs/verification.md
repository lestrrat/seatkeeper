# Seatkeeper verification runbook

This runbook checks the six acceptance tests on a real Google Workspace and Slack workspace. The automated Node tests
(`npm test`, see `README.md` "Tests") cover the same cases with fakes; this runbook is the check against the real
services. Run it on a test deployment, never on the real event's Sheet.

## Prerequisites

- A test deployment set up by following `README.md` "Deployment", with the Slack app installed and `SLACK_BOT_TOKEN`
  set ("Slack app").
- Four accounts in the same Workspace:
  - **Owner:** the account that ran setup.
  - **Staff:** listed in the `Staff` tab with role `STAFF`, with a Slack account whose email is the same work email
    (AT3 and AT6 expect its messages).
  - **Tester A** and **Tester B:** ordinary employees, not in the `Staff` tab. Each has a Slack account whose email is
    the same work email.
- The staff web app URL and the short form URL from setup's execution log.
- An organizer for the menu steps. The owner is always an organizer and can play that part.

Timing: a submission usually appears in `Reservations` and gets its Slack message within a minute, occasionally up to
6 minutes. The longer delay happens most often when the submission came within about 40 seconds of another
submission. When a step says to wait, wait up to 6 minutes before treating a missing result as a failure.

## Deployment smoke check

1. As the owner, run Seatkeeper → Check Slack connection (owner only). Expect "Slack connection OK (bot: …)".
2. Wait at least 1 minute after any earlier submission.
3. As Tester A, open the short form URL and submit once with a non-ASCII full name, such as a Japanese name.
4. Expect a new `Reservations` row with that name shown correctly, `status` `CONFIRMED` (or `WAITLISTED` if the event
   is full), and `notify_status` `SENT`. Expect Tester A to get a Slack message from the Seatkeeper app within
   1 minute, with the name shown correctly. If no message arrives after 1 minute, wait up to 6 minutes before treating
   it as a failure.
5. As an organizer, cancel this reservation (Seatkeeper → Cancel selected reservation) before starting AT1, so that
   Tester A's AT1 submission creates a new reservation instead of a `DUPLICATE`. Tester A gets a "Cancelled: <event
   name>" message for it.

## AT1

One seat left, two near-simultaneous submissions: exactly one is confirmed, and the earlier submission gets the seat.

1. In `Config`, set `capacity` to the number of `CONFIRMED` plus `CHECKED_IN` rows in `Reservations`, plus 1.
2. Tester A and Tester B submit the form within about 2 seconds of each other.
3. Wait up to 6 minutes.
4. Sort a filter view of `Reservations` by `submitted_ms`. Expect the row with the smaller `submitted_ms` to be
   `CONFIRMED` and the other to be `WAITLISTED`.
5. Expect the confirmed tester to get a "Confirmed: <event name>" Slack message and the other to get a
   "Waitlisted: <event name>" message.

## AT2

Reprocessing or submitting twice from one account leaves the seat count and waitlist position unchanged.

1. Note the number of `CONFIRMED` rows and the order of `WAITLISTED` rows by `submitted_ms`.
2. Tester A (who already has a reservation from AT1) submits the form again.
3. Wait up to 6 minutes.
4. Expect no new `Reservations` row for Tester A, and the same seat count and waitlist order as in step 1.
5. Expect a `Responses` row for the new submission with `outcome` `DUPLICATE` and the `reservation_id` of Tester A's
   existing reservation.
6. Expect Tester A to get no new Slack message for this submission.

## AT3

Cancelling a confirmed reservation promotes the oldest waitlisted attendee, even when a new registration arrives at the
same time.

1. Make sure the event is full and at least one tester is `WAITLISTED` (repeat AT1 if needed).
2. As an organizer, select the confirmed tester's `CONFIRMED` row and run Seatkeeper → Cancel selected reservation.
   At the same moment, have the Staff account submit the form (it has no reservation yet).
3. Expect the alert to name the promoted attendee: the `WAITLISTED` row with the smallest `submitted_ms`.
4. Wait up to 6 minutes.
5. Expect the promoted tester's row to be `CONFIRMED` with `notify_kind` `PROMOTED`, and the promoted tester to get a
   "Confirmed from waitlist: <event name>" Slack message within 6 minutes of the cancellation.
6. Expect the Staff account's new registration to be `WAITLISTED`, and the cancelled tester to get a "Cancelled:
   <event name>" message.

## AT4

Two staff phones checking in the same attendee produce one check-in record and show the same original time.

1. Write down the `capacity` value and the number of rows whose `status` is `CONFIRMED` or `CHECKED_IN` (AT5 uses
   both numbers).
2. Open the staff web app URL on two phones, both signed in as staff accounts (the Staff account and an organizer).
3. On both phones, search for the same `CONFIRMED` attendee (the tester promoted in AT3).
4. Tap "Check in" on both phones at about the same time.
5. Expect one phone to show "Checked in" and the other to show "Already checked in at <time> by <email>". After the
   automatic refresh, both phones show the same check-in time and staff email.
6. In `Reservations`, expect `checked_in_at` to show that same time and `checked_in_by` that staff email. This confirms
   that date cells keep the right time even though the script runs in `Etc/UTC` and the Sheet may use another time
   zone.
7. In `Log`, expect exactly one `CHECK_IN` row for that `reservation_id`.

## AT5

A checked-in attendee still counts toward capacity. Waitlisted and cancelled attendees are rejected at check-in. This
section continues from AT4.

1. Expect the number of rows whose `status` is `CONFIRMED` or `CHECKED_IN` to equal the number written down in AT4
   step 1: the check-in changed the attendee's status but not the seat count.
2. If that number is below `capacity`, set `capacity` in `Config` to that number. Lowering capacity removes no one.
3. Have the tester cancelled in AT3 submit the form again. Wait up to 6 minutes.
4. Expect that tester's new row to be `WAITLISTED`, because the checked-in attendee still holds a seat.
5. On the staff page, search for that tester by work email. Expect every result to show "Not admitted (…)" with no
   "Check in" button: the new reservation shows `WAITLISTED`, and each earlier one shows `CANCELLED`. (If this tester
   is Tester A, the smoke-check reservation is one more `CANCELLED` result.)

## AT6

A failed Slack message can be retried without changing the reservation. An ordinary employee cannot read the roster or
use staff actions.

Part (a), failed message and retry:

1. Check that no `Reservations` row has `notify_status` `PENDING` or `SENDING`; wait up to 6 minutes if one does. As
   the owner, delete the `SLACK_BOT_TOKEN` Script Property (Apps Script editor → Project Settings → Script
   properties).
2. As an organizer, cancel the `WAITLISTED` reservation that the tester created in AT5, with Seatkeeper → Cancel
   selected reservation. Cancelling a waitlisted row promotes no one, so exactly one message is affected.
3. Wait up to 6 minutes for the timer run.
4. Expect the row's `notify_status` cell to turn red and show `FAILED`, with `notify_error` `token_missing`.
5. Write down the row's `status`, `submitted_ms`, `confirmed_at`, `cancelled_at`, and `cancelled_by`.
6. As the owner, add `SLACK_BOT_TOKEN` back with the same token.
7. As an organizer, run Seatkeeper → Retry failed Slack messages. Expect "1 Slack message(s) queued; they usually go
   out within 5 minutes."
8. Wait up to 6 minutes.
9. Expect `notify_status` `SENT`, the tester to have the "Cancelled: <event name>" message, and the five values from
   step 5 to be unchanged.

Part (b), ordinary employee:

1. As Tester B, open the staff web app URL. Expect a page that says "Not authorized." and shows no names.
2. Open the browser developer tools on that page. In the console's context menu, switch the context to the
   `userHtmlFrame` iframe, then run:

   ```
   google.script.run.withSuccessHandler(console.log).withFailureHandler(console.log).apiSearch('a')
   ```

   Expect `{ok: false, reason: 'NOT_AUTHORIZED'}`.
3. Get a `CONFIRMED` row: as an organizer, raise `capacity` in `Config` by 1 and wait up to 6 minutes. The Staff
   account's `WAITLISTED` reservation from AT3 becomes `CONFIRMED`, and the Staff account gets a "Confirmed from
   waitlist: <event name>" message. Note that row's `reservation_id`.
4. Run the same line with `apiCheckIn('<reservation_id from step 3>')` in place of `apiSearch('a')`. Expect
   `{ok: false, reason: 'NOT_AUTHORIZED'}`, and expect that row to stay `CONFIRMED` with an empty `checked_in_at`.
5. Run the same line with `menuRetryFailed()` and then with `menuCheckSlack()`. Expect the failure handler to print an
   error whose message is `NOT_AUTHORIZED`.

## Sheet grid growth check

Seatkeeper adds rows at the bottom of a tab before writing past its last row. Google's documentation does not say
what a write outside a sheet's grid does, so this check confirms the behavior on a real Sheet.

1. As the owner, open the `Log` tab. Select every empty row below the last `Log` entry, right-click, and choose
   "Delete rows", so the last entry is now the tab's last row. `Log` has a warning-only protection, so Sheets asks
   for confirmation; accept it.
2. Run Seatkeeper → Run setup (owner only). Setup appends one `SETUP` row to `Log`.
3. Expect the new `SETUP` row directly below the previous last entry, one more row in the tab, and no error in the
   Apps Script execution log for that run.
