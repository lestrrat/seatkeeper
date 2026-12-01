'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSandbox, seedDeployment } = require('./helpers/sandbox.js');
const { assertSecretAbsent } = require('./helpers/fakes.js');

const API = 'https://slack.com/api/';

function setup() {
  const { ctx, state } = loadSandbox();
  seedDeployment(state);
  const ss = ctx.SpreadsheetApp.openById(state.properties.SPREADSHEET_ID);
  const sheet = ss.getSheetByName('Log');
  const lock = ctx.LockService.getScriptLock();
  return { ctx, state, ss, sheet, lock };
}

function post(ctx, method, payload, token) {
  return ctx.UrlFetchApp.fetch(API + method, {
    method: 'post', payload, headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true,
  });
}

test('src/*.js load without error and SeatCore is defined in the context', () => {
  const { ctx } = loadSandbox();
  assert.equal(typeof ctx.SeatCore, 'object');
  assert.equal(typeof ctx.SeatCore.normalizeEmail, 'function');
  for (const name of ['SpreadsheetApp', 'FormApp', 'UrlFetchApp', 'Session', 'LockService', 'PropertiesService',
    'Utilities', 'HtmlService', 'ScriptApp', 'Logger', 'console']) {
    assert.equal(typeof ctx[name], 'object', name + ' is an object global');
  }
  assert.equal(typeof ctx.MailApp, 'undefined');
});

test('a value write without the script lock throws', () => {
  const { sheet } = setup();
  assert.throws(() => sheet.getRange(2, 1, 1, 1).setValues([['x']]), /write without script lock/);
  assert.throws(() => sheet.getRange(2, 1).setValue('x'), /write without script lock/);
});

test('formatting calls are not lock-checked', () => {
  const { sheet, state } = setup();
  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, 10, 1).setNumberFormat('0');
  assert.equal(state.lock.held, false);
});

test('releasing the lock with unflushed writes throws; flushing first is fine', () => {
  const { ctx, sheet, lock } = setup();
  assert.equal(lock.tryLock(1000), true);
  sheet.getRange(2, 1, 1, 2).setValues([["'a", "'b"]]);
  assert.throws(() => lock.releaseLock(), /released lock with unflushed writes/);
  assert.equal(lock.tryLock(1000), true);
  sheet.getRange(3, 1, 1, 1).setValues([["'c"]]);
  ctx.SpreadsheetApp.flush();
  lock.releaseLock();
});

test('a string starting with = throws; a leading quote is stripped on store', () => {
  const { ctx, state, sheet, lock } = setup();
  lock.tryLock(1000);
  assert.throws(() => sheet.getRange(2, 2).setValue('=SUM(1)'), /formula injection/);
  assert.throws(() => sheet.getRange(2, 2, 1, 2).setValues([['ok', '=1+1']]), /formula injection/);
  sheet.getRange(2, 2, 1, 2).setValues([["'=SUM(1)", "'plain"]]);
  ctx.SpreadsheetApp.flush();
  lock.releaseLock();
  assert.deepEqual(state.sheetData('Log')[1].slice(1, 3), ['=SUM(1)', 'plain']);
  assert.deepEqual(sheet.getRange(2, 2, 1, 2).getValues(), [['=SUM(1)', 'plain']]);
});

test('a new tab has a 1000-row grid; ranges past it throw until insertRowsAfter grows it', () => {
  const { ctx, state, ss, lock } = setup();
  const sheet = ss.insertSheet('Scratch');
  assert.equal(sheet.getMaxRows(), 1000);
  lock.tryLock(1000);
  sheet.getRange(1000, 1).setValue("'last");
  assert.throws(() => sheet.getRange(1001, 1).setValue("'past"), /outside the 1000-row grid/);
  assert.throws(() => sheet.getRange(999, 1, 3, 1).setValues([["'a"], ["'b"], ["'c"]]), /outside the 1000-row grid/);
  sheet.insertRowsAfter(sheet.getMaxRows(), 2);
  assert.equal(sheet.getMaxRows(), 1002);
  sheet.getRange(1001, 1, 2, 1).setValues([["'a"], ["'b"]]);
  ctx.SpreadsheetApp.flush();
  lock.releaseLock();
  assert.deepEqual(state.sheetData('Scratch').slice(999).map((r) => r[0]), ['last', 'a', 'b']);
  const seeded = state.seedSheet('Big', Array.from({ length: 1200 }, (_, i) => ['r' + i]));
  assert.equal(seeded.maxRows, 1200, 'seeding more rows than the default grid enlarges it');
});

test('insertRowsAfter in the middle shifts later rows down', () => {
  const { state, ss } = setup();
  state.seedSheet('Mid', [['h'], ['a'], ['b']]);
  const sheet = ss.getSheetByName('Mid');
  sheet.insertRowsAfter(2, 1);
  assert.deepEqual(state.sheetData('Mid').map((r) => r[0]), ['h', 'a', undefined, 'b']);
  assert.equal(sheet.getMaxRows(), 1001);
});

test('calling an unimplemented fake method throws a fake error', () => {
  const { ctx, ss } = setup();
  assert.throws(() => ctx.SpreadsheetApp.create('x'), /fake: SpreadsheetApp.create not implemented/);
  assert.throws(() => ss.deleteSheet(), /fake: Spreadsheet.deleteSheet not implemented/);
  assert.throws(() => ctx.Utilities.formatDate(), /fake: Utilities.formatDate not implemented/);
  assert.throws(() => ctx.console.debug('x'), /fake: console.debug not implemented/);
});

test('lock attempts and holds are recorded, with the writes made during each hold', () => {
  const { ctx, state, sheet, lock } = setup();
  lock.tryLock(30000);
  sheet.getRange(2, 1, 2, 3).setValues([["'a", "'b", "'c"], ["'d", "'e", "'f"]]);
  ctx.SpreadsheetApp.flush();
  lock.releaseLock();
  state.lock.busy = true;
  assert.equal(lock.tryLock(2000), false);
  state.lock.busy = false;
  lock.tryLock(15000);
  ctx.SpreadsheetApp.flush();
  lock.releaseLock();
  assert.deepEqual(state.lock.attempts, [
    { timeoutMs: 30000, ok: true }, { timeoutMs: 2000, ok: false }, { timeoutMs: 15000, ok: true },
  ]);
  assert.deepEqual(state.lock.holds, [
    { writes: [{ sheet: 'Log', row: 2, col: 1, numRows: 2, numCols: 3 }] },
    { writes: [] },
  ]);
});

test('busyQueue entries are consumed one per tryLock before falling back to busy', () => {
  const { state, lock } = setup();
  state.lock.busyQueue = [true, false];
  state.lock.busy = true;
  assert.equal(lock.tryLock(1), false, 'first queued entry: busy');
  assert.equal(lock.tryLock(2), true, 'second queued entry: free');
  lock.releaseLock();
  assert.equal(state.lock.busyQueue.length, 0);
  assert.equal(lock.tryLock(3), false, 'queue empty: falls back to busy');
  state.lock.busy = false;
  assert.equal(lock.tryLock(4), true);
  lock.releaseLock();
  assert.deepEqual(state.lock.attempts.map((a) => a.ok), [false, true, false, true]);
});

test('onGetResponses runs after the responses snapshot is taken', () => {
  const { ctx, state } = setup();
  state.seedResponse({ id: 'r1', ms: 1000, email: 'a@example.com', name: 'A' });
  state.onGetResponses = () => state.seedResponse({ id: 'r2', ms: 2000, email: 'b@example.com', name: 'B' });
  const form = ctx.FormApp.openById(state.properties.FORM_ID);
  const first = form.getResponses();
  assert.deepEqual(first.map((r) => r.getId()), ['r1']);
  state.onGetResponses = null;
  const second = form.getResponses();
  assert.deepEqual(second.map((r) => r.getId()), ['r1', 'r2']);
  const r = second[0];
  assert.equal(r.getTimestamp().getTime(), 1000);
  assert.equal(r.getRespondentEmail(), 'a@example.com');
  const items = r.getItemResponses();
  assert.equal(String(items[0].getItem().getId()), state.properties.NAME_ITEM_ID);
  assert.equal(items[0].getResponse(), 'A');
  assert.equal(state.slack.users['a@example.com'], 'Ur1');
  state.seedResponse({ id: 'r3', ms: 3000, email: 'c@example.com', name: 'C', slack: false });
  assert.equal(state.slack.users['c@example.com'], undefined);
});

test('fake Slack default behavior: lookup, post, auth.test, invalid_auth, unknown method', () => {
  const { ctx, state } = setup();
  state.slack.users['a@example.com'] = 'U1';
  const token = state.properties.SLACK_BOT_TOKEN;
  const parse = (resp) => JSON.parse(resp.getContentText());

  const found = post(ctx, 'users.lookupByEmail', { email: 'A@example.com' }, token);
  assert.equal(found.getResponseCode(), 200);
  assert.deepEqual(found.getHeaders(), {});
  assert.deepEqual(parse(found), { ok: true, user: { id: 'U1' } });
  assert.deepEqual(parse(post(ctx, 'users.lookupByEmail', { email: 'x@example.com' }, token)),
    { ok: false, error: 'users_not_found' });
  assert.deepEqual(parse(post(ctx, 'chat.postMessage', { channel: 'U1', text: 'hi' }, token)),
    { ok: true, channel: 'U1', ts: '1.0' });
  assert.deepEqual(state.slack.dms, [{ channel: 'U1', text: 'hi' }]);
  assert.deepEqual(parse(post(ctx, 'auth.test', {}, token)), { ok: true, user: 'seatkeeper' });
  assert.deepEqual(parse(post(ctx, 'chat.postMessage', { channel: 'U1', text: 'x' }, 'wrong-token')),
    { ok: false, error: 'invalid_auth' });
  assert.equal(state.slack.dms.length, 1, 'rejected post is not recorded');
  assert.deepEqual(parse(post(ctx, 'conversations.open', {}, token)), { ok: false, error: 'unknown_method' });

  const call = state.slack.calls[0];
  assert.equal(call.url, API + 'users.lookupByEmail');
  assert.equal(call.apiMethod, 'users.lookupByEmail');
  assert.equal(call.httpMethod, 'post');
  assert.deepEqual(call.payload, { email: 'A@example.com' });
  assert.equal(call.headers.Authorization, 'Bearer ' + token);
  assert.equal(call.lockHeld, false);
});

test('override queue: default, object body, string body, and throw', () => {
  const { ctx, state } = setup();
  const token = state.properties.SLACK_BOT_TOKEN;
  state.slack.overrides = [
    { default: true },
    { code: 429, headers: { 'Retry-After': '30' }, body: { ok: false, error: 'ratelimited' } },
    { code: 500, headers: {}, body: '<html>oops</html>' },
    { throw: 'network down' },
  ];
  const r1 = post(ctx, 'chat.postMessage', { channel: 'U9', text: 'a' }, token);
  assert.equal(JSON.parse(r1.getContentText()).ok, true);
  assert.equal(state.slack.dms.length, 1);
  const r2 = post(ctx, 'chat.postMessage', { channel: 'U9', text: 'b' }, token);
  assert.equal(r2.getResponseCode(), 429);
  assert.deepEqual(r2.getHeaders(), { 'Retry-After': '30' });
  assert.equal(r2.getContentText(), JSON.stringify({ ok: false, error: 'ratelimited' }));
  const r3 = post(ctx, 'chat.postMessage', { channel: 'U9', text: 'c' }, token);
  assert.equal(r3.getResponseCode(), 500);
  assert.equal(r3.getContentText(), '<html>oops</html>');
  assert.throws(() => post(ctx, 'chat.postMessage', { channel: 'U9', text: 'd' }, token), /network down/);
  assert.equal(state.slack.overrides.length, 0);
  assert.equal(state.slack.dms.length, 1, 'override-answered posts are not recorded as DMs');
  assert.equal(state.slack.calls.length, 4);
  const r5 = post(ctx, 'chat.postMessage', { channel: 'U9', text: 'e' }, token);
  assert.equal(JSON.parse(r5.getContentText()).ok, true, 'empty queue falls back to default');
});

test('UrlFetchApp.fetch under the lock throws and records lockHeld per call', () => {
  const { ctx, state, lock } = setup();
  const token = state.properties.SLACK_BOT_TOKEN;
  post(ctx, 'auth.test', {}, token);
  lock.tryLock(1000);
  assert.throws(() => post(ctx, 'auth.test', {}, token), /slack call under lock/);
  lock.releaseLock();
  post(ctx, 'auth.test', {}, token);
  assert.deepEqual(state.slack.calls.map((c) => c.lockHeld), [false, true, false]);
});

test('onFetch runs once per fetch after the call is recorded', () => {
  const { ctx, state } = setup();
  const seen = [];
  state.slack.onFetch = (call) => seen.push([call.apiMethod, state.slack.calls.length]);
  const token = state.properties.SLACK_BOT_TOKEN;
  post(ctx, 'auth.test', {}, token);
  post(ctx, 'users.lookupByEmail', { email: 'x@example.com' }, token);
  assert.deepEqual(seen, [['auth.test', 1], ['users.lookupByEmail', 2]]);
});

test('sheetsDown makes Sheets calls throw while properties and Slack keep working', () => {
  const { ctx, state, ss, sheet } = setup();
  const range = sheet.getRange(1, 1);
  state.sheetsDown = true;
  assert.throws(() => range.getValues(), /fake: Sheets unavailable/);
  assert.throws(() => range.getDisplayValues(), /fake: Sheets unavailable/);
  assert.throws(() => ctx.SpreadsheetApp.getUi(), /fake: Sheets unavailable/);
  assert.throws(() => ctx.SpreadsheetApp.openById(state.properties.SPREADSHEET_ID), /fake: Sheets unavailable/);
  assert.throws(() => ctx.SpreadsheetApp.flush(), /fake: Sheets unavailable/);
  assert.throws(() => ss.getSheetByName('Log'), /fake: Sheets unavailable/);
  assert.throws(() => sheet.getLastRow(), /fake: Sheets unavailable/);
  assert.throws(() => sheet.getDataRange(), /fake: Sheets unavailable/);
  const props = ctx.PropertiesService.getScriptProperties();
  props.setProperty('X', 5);
  assert.equal(props.getProperty('X'), '5');
  assert.equal(props.getProperty('MISSING'), null);
  const resp = post(ctx, 'auth.test', {}, state.properties.SLACK_BOT_TOKEN);
  assert.equal(JSON.parse(resp.getContentText()).ok, true);
  state.sheetsDown = false;
  assert.equal(sheet.getLastRow(), 1);
});

test('console, Logger, and Utilities.sleep are recorded', () => {
  const { ctx, state } = setup();
  ctx.console.log('a', 1);
  ctx.console.warn('w');
  ctx.console.error(new Error('boom'));
  ctx.Logger.log('l');
  ctx.Utilities.sleep(1800);
  assert.deepEqual(state.consoleLines, ['a 1', 'w', 'boom', 'l']);
  assert.deepEqual(state.sleeps, [1800]);
});

test('assertSecretAbsent fails when the secret is in a cell, a console line, a URL, or a payload', () => {
  const secret = 'test-secret-value';
  const make = () => setup();

  const clean = make();
  assertSecretAbsent(clean.state, secret);

  const inCell = make();
  inCell.state.sheetData('Log').push([new Date(0), 'system', 'X', '', 'has ' + secret]);
  assert.throws(() => assertSecretAbsent(inCell.state, secret), /secret found in cell Log/);

  const inConsole = make();
  inConsole.ctx.console.log('token=' + secret);
  assert.throws(() => assertSecretAbsent(inConsole.state, secret), /console line/);

  const inUrl = make();
  inUrl.ctx.UrlFetchApp.fetch(API + 'auth.test?token=' + secret, { method: 'post', headers: {} });
  assert.throws(() => assertSecretAbsent(inUrl.state, secret), /url/);

  const inPayload = make();
  inPayload.ctx.UrlFetchApp.fetch(API + 'auth.test', { method: 'post', payload: { token: secret }, headers: {} });
  assert.throws(() => assertSecretAbsent(inPayload.state, secret), /payload/);

  const inHeader = make();
  inHeader.ctx.UrlFetchApp.fetch(API + 'auth.test', { method: 'post', headers: { Authorization: 'Bearer ' + secret } });
  assertSecretAbsent(inHeader.state, secret);
});
