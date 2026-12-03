# Seatkeeper verification runbook

This runbook checks the deployment against real Slack, Google Sheets, and Apps Script. `npm test` covers the same
rules with fakes only. Use a test deployment. A timer run happens every 5 minutes, so wait up to 6 minutes when a step
says to wait. "Tester A" and "Tester B" are two members of the Slack workspace.

## Deployment smoke check

1. Run Seatkeeper → Check Slack connection. Expect "Slack connection OK (bot: …)".
2. As Tester A, run the registration workflow. Expect a `Registration requests` row whose `slack_user` looks like
   `<@U…>`, and a private acknowledgment.
3. Wait. Expect a `Reservations` row, `notify_status` `SENT`, and a DM to Tester A only.
4. Compare `submitted_at` in `Reservations` with the UTC time of step 2. Expect them to match to the second.
5. Run the status workflow as Tester A. Wait. Expect a DM with Tester A's status and a `Replies` row.
6. Ask Tester B, preferably with another Slack language or time zone, to register. Repeat steps 3 and 4.
7. Cancel both reservations from the menu before AT1.

## AT1

1. Set `capacity` to the number of confirmed and checked-in reservations plus 1.
2. Tester A and Tester B register within a few seconds of each other. Wait.
3. Expect the earlier `started_at` to be `CONFIRMED` and the other `WAITLISTED`, unless the two rows were picked up by
   different runs.

## AT2

1. Tester A registers again. Wait.
2. Expect no new reservation, a `DUPLICATE` row in `Requests`, and a status DM to Tester A.

## AT3

First run the cancellation workflow as a waitlisted tester, and register that tester again afterwards. Expect the old
row to be `CANCELLED` with the tester's member ID in `cancelled_by`, and a cancellation DM. Then:

1. Cancel the confirmed reservation from the menu. Wait.
2. Expect the oldest waitlisted reservation to become `CONFIRMED`, a promotion DM to that user, and a cancellation DM
   to the cancelled user.

## AT4

1. Run Seatkeeper → Check in selected reservation on the confirmed row. Expect "Checked in <name>."
2. Run it again on the same row. Expect "Already checked in at <time> by <email>." with the first time, and one
   `CHECK_IN` row in `Log`.

## AT5

1. Set `capacity` to the number of confirmed and checked-in reservations.
2. The cancelled tester registers again. Wait. Expect `WAITLISTED`.
3. Run check-in on that row. Expect "Not checked in. The reservation is WAITLISTED."

## AT6

1. Delete the `SLACK_BOT_TOKEN` Script Property, then have a tester run the status workflow. Wait.
2. Expect the `Replies` row to be `FAILED` with `token_missing`, and no reservation changed.
3. Restore the property and run Seatkeeper → Retry failed Slack messages. Wait. Expect `SENT` and the DM.
4. Confirm that testers cannot open the Sheet.

## Check-in page check

1. Add a check-in link, and open it on a phone that is not signed in as the owner. Expect "Check-in is not open".
   Run Seatkeeper → Open check-in and reload. Expect the event name.
2. Search a confirmed tester and tap **Check in**. Expect "Checked in: <name>", and `staff:<name>` in `checked_in_by`.
3. Run Seatkeeper → Close check-in and search. Expect "Check-in is closed."
4. Open check-in, remove the link, and search. Expect "This check-in link is no longer valid."
5. Wait for a timer run. Expect no `ERROR` row, which confirms the timer still passes the trigger check.

## Sheet grid growth check

1. Delete every empty row below the last `Log` entry.
2. Run Seatkeeper → Run setup. Expect a new `SETUP` row directly below, and no error.
