# HOWTO: set up Seatkeeper

Follow the steps in order. At the end, attendees can register, cancel, and ask for their status from Slack, and you
manage the event from a Google Sheet.

## 1. What you need

- A Google account that will own the Sheet and run the timer. A personal account works.
- A paid Slack workspace, for Workflow Builder and its Google Sheets step. Slack charges per user; see
  <https://slack.com/pricing>.
- Permission in that workspace to create workflows and install an app.
- Node.js 22 or newer and `git`.

## 2. Create the Sheet and upload the code

1. Open <https://script.google.com/home/usersettings> as the owner and turn on "Google Apps Script API".
2. Log `clasp` in as the owner. `clasp` is Google's command-line tool for Apps Script:

   ```
   npx --yes @google/clasp@3 login
   ```

3. From the root of a clean clone, create a Sheet with an attached script project:

   ```
   npx --yes @google/clasp@3 create-script --type sheets --title Seatkeeper --rootDir src
   ```

   The command writes `.clasp.json`, which holds the script ID. Never commit that file.

4. `create-script` overwrites the manifest. Restore it, then upload the code:

   ```
   git checkout -- src/appsscript.json
   npx --yes @google/clasp@3 push --force
   ```

To copy the code by hand instead, create a Sheet, open Extensions → Apps Script, copy `src/appsscript.json` into the
manifest, and create one script file per `src/*.js` file.

## 3. Run setup

1. Open the Sheet, then Extensions → Apps Script.
2. Choose `setup` in the toolbar and click **Run**.
3. Approve the permissions. For a personal account, Google may warn that the app is unverified.

The first successful run records your account as the owner. Setup switches the Sheet's time zone to `Etc/UTC`, creates
the tabs, and starts a timer that runs every 5 minutes. Running it again keeps existing rows.

## 4. Fill in the event

In the `Config` tab, replace the example values of `event_name`, `event_date`, and `event_venue`, and set `capacity`.
Messages use these values as written.

## 5. Create the Slack app

The app sends the result messages.

1. At <https://api.slack.com/apps>, create an app "from scratch" in your workspace.
2. Under **OAuth & Permissions → Bot Token Scopes**, add `chat:write` and `im:write`.
3. Under **App Home**, turn on the **Messages** tab.
4. Install the app to the workspace.
5. Copy the **Bot User OAuth Token**, which starts with `xoxb-…`.
6. In the Apps Script editor, open **Project Settings → Script properties** and add `SLACK_BOT_TOKEN` with the token
   as its value. Do not paste the token anywhere else.

Then test the token:

1. Go to the browser tab with the Google Sheet, not the script editor, and refresh it.
2. Wait a few seconds for the **Seatkeeper** menu to appear in the menu bar.
3. Click **Seatkeeper → Check Slack connection**. If Google asks for permission, approve it and click the item again.

The popup must say "Slack connection OK (bot: …)".

## 6. Create the three Slack workflows

Build all three in Slack's Workflow Builder. Finish section 3 first, because setup creates the request tabs that the
workflows write to. Button and variable names on your screen may differ slightly from the ones below.

| | workflow | writes to tab | columns | form | link |
|---|---|---|---|---|---|
| 6.1 | Registration | `Registration requests` | `slack_user`, `started_at`, `name` | full name | share with attendees |
| 6.2 | Cancellation | `Cancellation requests` | `slack_user`, `started_at` | confirmation | share with attendees |
| 6.3 | Status | `Status requests` | `slack_user`, `started_at` | none | share with attendees |

Rules for all three:

- Take `slack_user` from the **Person who used this workflow** variable. Never ask the attendee to type who they are.
- Do not format, sort, delete, insert, or edit rows in the request tabs. Slack adds each row after the last formatted
  cell.
- Keep the column names in row 1 exactly as setup wrote them.
- Write `started_at` in the **UTC compact** format.

### 6.1 Registration workflow

1. **Create the workflow.** In Workflow Builder, create a new workflow, name it "Registration", and choose to start it
   from a link.
2. **Add a form.** Add one required short-text question labelled "Full name".
3. **Add the Sheet step.** Add the Google Sheets step that adds a spreadsheet row. Its window is titled
   **Add to spreadsheet**. Check that **Google account used for this step** shows the account that owns the Sheet
   (**Edit** changes it). Under **Spreadsheet**, select the Seatkeeper Sheet. A **Sheet** list then appears
   below it. Select `Registration requests` there, then click **Next**.
4. **Fill in every column.** The next window shows **Connection** with the chosen tab, then **Columns** and
   **Values**. For each column, click the **{ }** button beside its **Add a value...** box and pick the variable
   from this table. Do not type the values.

   | column | insert | the cell must look like |
   |---|---|---|
   | `slack_user` | **Person who used this workflow** | `<@U123ABC>` |
   | `started_at` | a time variable, such as **Time when step ended** | `Dec 3, 2026, 3:10:42 AM` |
   | `name` | the answer to "Full name" | `Ada Example` |
5. **Set the person format.** In the `slack_user` box, click the inserted **Person who used this workflow**
   variable. Under **Select variable display option**, choose **@user ID** (shown as `<@123>`). The default,
   **@display name**, writes a name that Seatkeeper rejects.
6. **Set the time format.** Click the time variable in the `started_at` box. Under **Date and time format**,
   choose **UTC compact** (shown as `Jan 1, 1990, 1:30:22 PM`). Never choose **Local compact**: it looks the
   same, but Seatkeeper would read your local time as UTC. Then click **Save**.
7. **Add the reply.** Add **Send a message to a person**, choose the person who started the workflow as the
   recipient, and paste:

   > We received your registration. The result will arrive by DM, usually within 6 minutes. This message does not confirm a seat.
8. **Publish.** Limit who can use the workflow to the intended members, publish it, and copy its link.
9. **Test it.** Open the link and run the workflow once. The reply arrives at once. A new row appears in `Registration requests`. Within
   6 minutes a "Confirmed" or "Waitlisted" DM arrives.

### 6.2 Cancellation workflow

1. **Create the workflow.** In Workflow Builder, create a new workflow, name it "Cancellation", and choose to start it
   from a link.
2. **Add a form.** Add one required dropdown question, "Do you want to cancel your registration?", whose only choice
   is "Yes, cancel my registration". Closing the form then cancels nothing. Do not map the answer to a column.
3. **Add the Sheet step.** Add the Google Sheets step that adds a spreadsheet row. Its window is titled
   **Add to spreadsheet**. Check that **Google account used for this step** shows the account that owns the Sheet
   (**Edit** changes it). Under **Spreadsheet**, select the Seatkeeper Sheet. A **Sheet** list then appears
   below it. Select `Cancellation requests` there, then click **Next**.
4. **Fill in every column.** The next window shows **Connection** with the chosen tab, then **Columns** and
   **Values**. For each column, click the **{ }** button beside its **Add a value...** box and pick the variable
   from this table. Do not type the values.

   | column | insert | the cell must look like |
   |---|---|---|
   | `slack_user` | **Person who used this workflow** | `<@U123ABC>` |
   | `started_at` | a time variable, such as **Time when step ended** | `Dec 3, 2026, 3:10:42 AM` |
5. **Set the person format.** In the `slack_user` box, click the inserted **Person who used this workflow**
   variable. Under **Select variable display option**, choose **@user ID** (shown as `<@123>`). The default,
   **@display name**, writes a name that Seatkeeper rejects.
6. **Set the time format.** Click the time variable in the `started_at` box. Under **Date and time format**,
   choose **UTC compact** (shown as `Jan 1, 1990, 1:30:22 PM`). Never choose **Local compact**: it looks the
   same, but Seatkeeper would read your local time as UTC. Then click **Save**.
7. **Add the reply.** Add **Send a message to a person**, choose the person who started the workflow as the
   recipient, and paste:

   > We received your cancellation request. The result will arrive by DM, usually within 6 minutes.
8. **Publish.** Limit who can use the workflow to the intended members, publish it, and copy its link.
9. **Test it.** Open the link and run the workflow once. Run it with a registered account. The reply arrives at once. Within 6 minutes a
   "Cancelled" DM arrives, and the row in `Reservations` shows `CANCELLED`.

### 6.3 Status workflow

1. **Create the workflow.** In Workflow Builder, create a new workflow, name it "Status", and choose to start it
   from a link.
2. **Add the Sheet step.** Add the Google Sheets step that adds a spreadsheet row. Its window is titled
   **Add to spreadsheet**. Check that **Google account used for this step** shows the account that owns the Sheet
   (**Edit** changes it). Under **Spreadsheet**, select the Seatkeeper Sheet. A **Sheet** list then appears
   below it. Select `Status requests` there, then click **Next**.
3. **Fill in every column.** The next window shows **Connection** with the chosen tab, then **Columns** and
   **Values**. For each column, click the **{ }** button beside its **Add a value...** box and pick the variable
   from this table. Do not type the values.

   | column | insert | the cell must look like |
   |---|---|---|
   | `slack_user` | **Person who used this workflow** | `<@U123ABC>` |
   | `started_at` | a time variable, such as **Time when step ended** | `Dec 3, 2026, 3:10:42 AM` |
4. **Set the person format.** In the `slack_user` box, click the inserted **Person who used this workflow**
   variable. Under **Select variable display option**, choose **@user ID** (shown as `<@123>`). The default,
   **@display name**, writes a name that Seatkeeper rejects.
5. **Set the time format.** Click the time variable in the `started_at` box. Under **Date and time format**,
   choose **UTC compact** (shown as `Jan 1, 1990, 1:30:22 PM`). Never choose **Local compact**: it looks the
   same, but Seatkeeper would read your local time as UTC. Then click **Save**.
6. **Add the reply.** Add **Send a message to a person**, choose the person who started the workflow as the
   recipient, and paste:

   > We received your status request. The answer will arrive by DM, usually within 6 minutes.
7. **Publish.** Limit who can use the workflow to the intended members, publish it, and copy its link.
8. **Test it.** Open the link and run the workflow once. The reply arrives at once. Within 6 minutes a "Status" DM arrives.

## 7. Check the times

Compare `submitted_at` in `Reservations` with the UTC time at which you ran the registration workflow. They must match.
`docs/verification.md` lists the full set of checks.

## 8. Set up the check-in page

Staff check attendees in from a web page on their phones. They need no Google or Slack sign-in, only their own link.

1. Publish the page from the project root:

   ```
   node scripts/deploy-checkin.js
   ```

   The script uploads the code, creates the "check-in" deployment or updates it, and records the page's address in
   `src/DeployedUrl.js`. Git ignores that file.
2. In the Sheet, refresh, then run **Seatkeeper → Add check-in link**. The address box is filled in. Enter the staff
   member's name and click **Create link**. If the box is blank, run step 1 from this checkout first.
3. Let that person scan the QR code with their phone camera, or click **Copy** and send them the link. Neither is
   shown again. Your browser creates the random key in the link.

Anyone who has a link can search attendee names and check people in. Run **Seatkeeper → Remove check-in link** to
cancel one at once, and remove all of them after the event.

Check-in starts closed. Run **Seatkeeper → Open check-in** when the doors open, and **Seatkeeper → Close check-in**
when you are done. While it is closed, a valid link shows only "Check-in is not open", and no redeploy is needed to
switch. Links stay valid.

At the door, staff open their link, type at least 2 characters of a name, and tap **Check in**. Only confirmed
reservations have that button.

### Close the check-in page

Removing a staff link blocks that person only. To take the page itself offline:

1. In the Sheet, open **Extensions → Apps Script**.
2. Click **Deploy → Manage deployments**.
3. Select the "check-in" deployment and click the archive button.
4. Click **Done**.

You can also run `npx --yes @google/clasp@3 list-deployments` to find the deployment ID, then
`npx --yes @google/clasp@3 delete-deployment <deployment ID>`. The Sheet, the workflows, and the timer keep working.

To open the page again, run `node scripts/deploy-checkin.js`. The page gets a new address, so remove the old staff
links and add new ones.

## 9. Run the event

`Reservations` is the master list. The three request tabs are incoming queues, and `Requests` records what happened to
each incoming row.

- To check someone in, select their row in `Reservations` and run **Seatkeeper → Check in selected reservation**.
- To cancel for someone, select their row and run **Seatkeeper → Cancel selected reservation**.
- Only the owner can use the menu. Staff use the check-in page.

## 10. Update the code

```
git pull
npx --yes @google/clasp@3 push --force
```

Then run **Seatkeeper → Run setup**, which adds any new tabs and columns. A timer run between the two steps can log an
error. The check-in page keeps serving the old code until you also run `node scripts/deploy-checkin.js`. That keeps
the page's address, so staff links keep working.

## Troubleshooting

| what you see | what to do |
|---|---|
| no **Seatkeeper** menu | run `setup`, refresh the Sheet, and wait a few seconds |
| `REJECTED` in `Requests` with `slack_user is not a member ID` | fix the person variable's format (section 6, "Set the person format") |
| `ERROR` in `Log` naming `Config` | fix the named value; waiting requests are processed on the next run |
| `notify_status` `FAILED` with `token_missing` | add `SLACK_BOT_TOKEN`, then run **Seatkeeper → Retry failed Slack messages** |
| `FAILED` with `invalid_auth` or `missing_scope` | fix the token or scopes, reinstall the app if you changed scopes, then retry |
| `REJECTED` with `started_at is not a recognised time` | set the time variable's format to **UTC compact** |
| a phone shows a Google error instead of the check-in page | open the link in a private browser window; being signed in to several Google accounts can cause this |
| a check-in link opens a Google sign-in or error page | its address is wrong: run `node scripts/deploy-checkin.js`, remove the link, and add it again |
| no immediate reply from a workflow | check the **Send a message to a person** step and publish again |
| no DM and no `FAILED` row | check that the request tab has the row and read the newest `Log` rows |
