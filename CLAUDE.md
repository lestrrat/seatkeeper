# Seatkeeper agent rules

Event admission system on Slack workflows + Sheets + Apps Script, notices as Slack DMs. Design owner:
`docs/design/seatkeeper-slack-workflows.md` (wins over this file on design details).

## Command cap

**Wrap every test or script run in this prefix:**

```
systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 <cmd>
```

- Non-zero exit from the cap (timeout 124, OOM kill) = failure → stop and report.
- NEVER run tests without the cap.

## Tests

- Run suite: `systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test`.
- Node >= 22, built-in `node:test` + `node:assert/strict`. NEVER add npm dependencies.
- clasp → `npx --yes @google/clasp@3`. NEVER add it to `package.json`.
- Test emails use `example.com` (or `example.org`) only. Repo hygiene test fails on any other email domain.
- Build long test strings with `'x'.repeat(n)`. NEVER write them as literals → hygiene test rejects 50+ char tokens.
- Test tokens NEVER start with `xox`. Use e.g. `test-bot-token`.
- Mention the Slack token prefix in text as `xoxb-…` (`…` directly after the hyphen) → hygiene test does not match it.
- NEVER commit `.clasp.json`, script IDs, real Google IDs, company identifiers, real emails, or Slack tokens. Use
  `.clasp.json.example` + placeholders.

## Global rules (all `src/*.js`)

- Only `src/Entry.js` may define top-level functions without `_` suffix → Apps Script exposes every such function to
  `google.script.run`. Each one MUST apply its guard from design "Public functions".
- Top-level declarations: `var` or `function` only.
- NEVER reference another file's globals at top level. Reference them inside function bodies only → Apps Script file
  load order is not guaranteed.
- `src/Core.js` NEVER references `SpreadsheetApp`, `FormApp`, `UrlFetchApp`, `Session`, `LockService`,
  `PropertiesService`, `Utilities`, `HtmlService`, `ScriptApp`, `Logger`, or `Date.now()`. Pass time as `nowMs`.
- Detect dates with `Object.prototype.toString.call(v) === '[object Date]'`. NEVER `instanceof Date` → Node sandbox
  passes Dates across `vm` realms.
- Core functions NEVER mutate inputs. Return new arrays/objects + `dirtyIds`.
- Every Sheet write MUST happen inside `withScriptLock_`.
- Every Slack call (`UrlFetchApp.fetch`) MUST happen outside `withScriptLock_`.

## Slack token rules

- Token lives only in Script Property `SLACK_BOT_TOKEN`, set by the owner by hand.
- Read it only in `getSlackToken_()`. Use it only in the `Authorization: Bearer` header.
- NEVER put it in a Sheet cell, `console`/`Logger` output, thrown error message, URL, or request payload.
- Pass every error string derived from a Slack call through `SeatCore.redactSecret(text, token)` before storing or
  logging it.
