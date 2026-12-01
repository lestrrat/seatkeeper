'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSandbox, seedDeployment } = require('./helpers/sandbox.js');
const { assertSecretAbsent } = require('./helpers/fakes.js');
const SeatCore = require('../src/Core.js');

const T = 1_700_000_000_000;
const TOKEN = 'test-bot-token';
const L = SeatCore.LIMITS;
const RES_HEADERS = SeatCore.COLUMNS.Reservations.map((c) => c.header);
const plain = (x) => JSON.parse(JSON.stringify(x));

function setup(opts) {
  const { ctx, state } = loadSandbox();
  seedDeployment(state, opts);
  const env = { ctx, state, clock: T };
  ctx.clockMs_ = () => env.clock;
  env.ss = () => ctx.SpreadsheetApp.openById(state.properties.SPREADSHEET_ID);
  env.reservations = () => plain(ctx.readTable_(env.ss(), 'Reservations').records);
  env.byId = () => Object.fromEntries(env.reservations().map((r) => [r.reservationId, r]));
  env.ledger = () => plain(ctx.readTable_(env.ss(), 'Responses').records);
  env.log = () => plain(ctx.readTable_(env.ss(), 'Log').records);
  return env;
}

function reservation(id, i, extra) {
  return {
    reservationId: id, email: id + '@example.com', name: 'Name ' + id, status: 'CONFIRMED', submittedMs: T - 100_000 + i,
    createdMs: T - 50_000, confirmedMs: T - 50_000, cancelledMs: null, cancelledBy: '', checkedInMs: null,
    checkedInBy: '', notifyKind: 'CONFIRMED', notifyStatus: 'PENDING', notifyAttempts: 0, notifyClaimedMs: null,
    notifyLastAttemptMs: null, notifyError: '', ...extra,
  };
}

// Seeds Reservations (bypassing enforcement) and registers each email with fake Slack as 'U' + id.
function seedReservations(state, records) {
  state.seedSheet('Reservations', [RES_HEADERS, ...records.map((r) =>
    SeatCore.recordToRow(SeatCore.COLUMNS.Reservations, RES_HEADERS, r)
      .map((v) => (typeof v === 'string' && v.startsWith("'") ? v.slice(1) : v)))]);
  for (const r of records) state.slack.users[r.email] = 'U' + r.reservationId;
}

function pendingRows(n) {
  return Array.from({ length: n }, (_, i) => reservation('r' + String(i + 1).padStart(2, '0'), i));
}

function checkSend(state) {
  assert.ok(state.slack.calls.every((c) => !c.lockHeld), 'no Slack call under the lock');
  assertSecretAbsent(state, TOKEN);
}

function sendingCountInSheet(state) {
  const data = state.sheetData('Reservations');
  const col = data[0].indexOf('notify_status');
  return data.slice(1).filter((row) => row[col] === 'SENDING').length;
}

function postCount(state) {
  return state.slack.calls.filter((c) => c.apiMethod === 'chat.postMessage').length;
}

function dmsTo(state, id) {
  return state.slack.dms.filter((d) => d.channel === 'U' + id).length;
}

// ---- Processing ----

test('AT1 service: one seat left, earlier submission confirmed even though seeded second', () => {
  const env = setup({ capacity: 2 });
  seedReservations(env.state, [reservation('r0', 0, { notifyStatus: 'SENT' })]);
  env.state.seedResponse({ id: 'late', ms: T - 5000, email: 'b@example.com', name: 'B' });
  env.state.seedResponse({ id: 'early', ms: T - 6000, email: 'a@example.com', name: 'A' });
  const counts = env.ctx.processPending_('system');
  assert.deepEqual(plain(counts), { created: 2, duplicates: 0, rejected: 0 });
  const res = env.byId();
  assert.equal(res.early.status, 'CONFIRMED');
  assert.equal(res.late.status, 'WAITLISTED');
  assert.equal(res.early.notifyStatus, 'PENDING');
});

test('AT2 service: processPending_ twice leaves Reservations identical and one ledger row per response', () => {
  const env = setup({ capacity: 1 });
  env.state.seedResponse({ id: 'a1', ms: T - 9000, email: 'a@example.com', name: 'A' });
  env.state.seedResponse({ id: 'b1', ms: T - 8000, email: 'b@example.com', name: 'B' });
  env.state.seedResponse({ id: 'a2', ms: T - 7000, email: 'A@example.com', name: 'A again' });
  env.ctx.processPending_('system');
  const first = env.reservations();
  env.clock += 60_000;
  env.ctx.processPending_('system');
  assert.deepEqual(env.reservations(), first);
  const ledger = env.ledger();
  assert.equal(ledger.length, 3);
  assert.deepEqual(ledger.map((e) => [e.responseId, e.outcome, e.reservationId]),
    [['a1', 'CREATED', 'a1'], ['b1', 'CREATED', 'b1'], ['a2', 'DUPLICATE', 'a1']]);
  assert.deepEqual(first.map((r) => [r.reservationId, r.status]), [['a1', 'CONFIRMED'], ['b1', 'WAITLISTED']]);
});

test('AT2 service: runScheduled_ timer twice gives identical Reservations and one DM per reservation', () => {
  const env = setup({ capacity: 1 });
  env.state.seedResponse({ id: 'a1', ms: T - 9000, email: 'a@example.com', name: 'A' });
  env.state.seedResponse({ id: 'b1', ms: T - 8000, email: 'b@example.com', name: 'B' });
  env.ctx.runScheduled_(env.clock, 'timer');
  const first = env.reservations();
  env.ctx.runScheduled_(env.clock, 'timer');
  assert.deepEqual(env.reservations(), first);
  assert.deepEqual(first.map((r) => r.notifyStatus), ['SENT', 'SENT']);
  assert.equal(env.state.slack.dms.length, 2);
  assert.equal(dmsTo(env.state, 'a1'), 1);
  assert.equal(dmsTo(env.state, 'b1'), 1);
  assert.ok(env.state.slack.dms.find((d) => d.channel === 'Ua1').text.startsWith('*Confirmed: Example event*'));
  assert.ok(env.state.slack.dms.find((d) => d.channel === 'Ub1').text.startsWith('*Waitlisted: Example event*'));
  checkSend(env.state);
});

test('AT4 service: two checkIn_ calls give one CHECK_IN log row and the same checkedInAt', () => {
  const env = setup();
  seedReservations(env.state, [reservation('a', 0, { notifyStatus: 'SENT' })]);
  const first = plain(env.ctx.checkIn_('a', 'Staff@example.com'));
  env.clock += 7000;
  const second = plain(env.ctx.checkIn_('a', 'org@example.com'));
  assert.equal(first.ok, true);
  assert.equal(first.alreadyCheckedIn, false);
  assert.equal(second.alreadyCheckedIn, true);
  assert.equal(second.attendee.checkedInAt, first.attendee.checkedInAt);
  assert.equal(second.attendee.checkedInBy, 'staff@example.com');
  assert.equal(first.attendee.checkedInAt, new Date(T).toISOString());
  const checkins = env.log().filter((e) => e.action === 'CHECK_IN');
  assert.equal(checkins.length, 1);
  assert.equal(checkins[0].actor, 'staff@example.com');
  assert.equal(env.byId().a.checkedInMs, T);
});

test('checkIn_ throws LOCK_BUSY when the lock is busy', () => {
  const env = setup();
  seedReservations(env.state, [reservation('a', 0)]);
  env.state.lock.busy = true;
  assert.throws(() => env.ctx.checkIn_('a', 'staff@example.com'), { message: 'LOCK_BUSY' });
  assert.deepEqual(env.state.lock.attempts, [{ timeoutMs: 15000, ok: false }]);
});

test('settle cutoff leaves a too-recent response unprocessed', () => {
  const env = setup();
  env.state.seedResponse({ id: 'ok', ms: T - L.SETTLE_MS, email: 'a@example.com', name: 'A' });
  env.state.seedResponse({ id: 'recent', ms: T - L.SETTLE_MS + 1, email: 'b@example.com', name: 'B' });
  env.ctx.processPending_('system');
  assert.deepEqual(env.ledger().map((e) => e.responseId), ['ok']);
  assert.deepEqual(env.reservations().map((r) => r.reservationId), ['ok']);
});

test('the cutoff is taken before the responses are read', () => {
  const env = setup();
  // Stamped between the before-read cutoff (T - 3000) and the after-read cutoff (T + 7000).
  env.state.seedResponse({ id: 'between', ms: T - 2000, email: 'a@example.com', name: 'A' });
  env.state.onGetResponses = () => { env.clock += 10_000; };
  env.ctx.processPending_('system');
  assert.deepEqual(env.ledger(), []);
  assert.deepEqual(env.reservations(), []);
});

test('a Config error leaves responses unprocessed, logs ERROR, and runScheduled_ rethrows', () => {
  const env = setup();
  env.state.seedSheet('Config', [['key', 'value'], ['event_name', 'X'], ['event_date', 'D'], ['event_venue', 'V'],
    ['capacity', 'abc']]);
  env.state.seedResponse({ id: 'a1', ms: T - 9000, email: 'a@example.com', name: 'A' });
  assert.throws(() => env.ctx.runScheduled_(env.clock, 'timer'), /^Error: Config: capacity must be a whole number/);
  assert.deepEqual(env.ledger(), []);
  assert.deepEqual(env.reservations(), []);
  // Both steps read Config (ingest, then the sender's step A.7), and each logs its own ERROR.
  const errors = env.log().filter((e) => e.action === 'ERROR');
  assert.equal(errors.length, 2);
  for (const e of errors) assert.match(e.detail, /Config: capacity/);
  assert.ok(env.state.consoleLines.some((l) => l.includes('Config: capacity')));
  checkSend(env.state);
});

test('a scheduled error message containing the token is redacted in the console and the ERROR log row', () => {
  const env = setup();
  env.ctx.processPending_ = () => { throw new Error('boom ' + TOKEN); };
  assert.throws(() => env.ctx.runScheduled_(env.clock, 'timer'), /boom/);
  assert.equal(env.log().filter((e) => e.action === 'ERROR')[0].detail, 'boom [redacted]');
  assert.ok(env.state.consoleLines.some((l) => l.includes('boom [redacted]')));
  checkSend(env.state);
});

test('a token read failure while logging does not hide the original scheduled error', () => {
  const env = setup();
  env.ctx.processPending_ = () => { throw new Error('original failure'); };
  env.ctx.sendPendingNotifications_ = () => ({ sent: 0, failed: 0 });
  env.ctx.getSlackToken_ = () => { throw new Error('properties down'); };
  assert.throws(() => env.ctx.runScheduled_(env.clock, 'timer'), { message: 'original failure' });
  assert.equal(env.log().filter((e) => e.action === 'ERROR')[0].detail, 'original failure');
});

test('write order: last Reservations write, then a flush, then the first Responses write', () => {
  const env = setup();
  env.state.seedResponse({ id: 'a1', ms: T - 9000, email: 'a@example.com', name: 'A' });
  env.state.seedResponse({ id: 'b1', ms: T - 8000, email: 'b@example.com', name: 'B' });
  env.state.writeLog.length = 0;
  env.ctx.processPending_('system');
  const log = env.state.writeLog;
  const lastRes = log.map((e, i) => (e.sheet === 'Reservations' ? i : -1)).filter((i) => i >= 0).at(-1);
  const firstResp = log.findIndex((e) => e.sheet === 'Responses');
  assert.ok(lastRes >= 0 && firstResp > lastRes);
  assert.ok(log.slice(lastRes + 1, firstResp).some((e) => e.type === 'flush'), 'flush between the two');
});

test('cancel_ promotes the oldest waitlisted and writes both rows', () => {
  const env = setup({ capacity: 1 });
  seedReservations(env.state, [
    reservation('c1', 0, { notifyStatus: 'SENT' }),
    reservation('w2', 2, { status: 'WAITLISTED', confirmedMs: null, notifyKind: 'WAITLISTED', notifyStatus: 'SENT' }),
    reservation('w1', 1, { status: 'WAITLISTED', confirmedMs: null, notifyKind: 'WAITLISTED', notifyStatus: 'SENT' }),
  ]);
  const result = plain(env.ctx.cancel_('c1', 'org@example.com'));
  assert.deepEqual(result, { ok: true, promoted: ['w1'] });
  const res = env.byId();
  assert.equal(res.c1.status, 'CANCELLED');
  assert.equal(res.c1.cancelledBy, 'org@example.com');
  assert.equal(res.c1.notifyKind, 'CANCELLED');
  assert.equal(res.c1.notifyStatus, 'PENDING');
  assert.equal(res.w1.status, 'CONFIRMED');
  assert.equal(res.w1.notifyKind, 'PROMOTED');
  assert.equal(res.w2.status, 'WAITLISTED');
  assert.deepEqual(env.log().map((e) => [e.actor, e.action, e.reservationId]),
    [['org@example.com', 'CANCEL', 'c1'], ['org@example.com', 'PROMOTE', 'w1']]);
  const rows = env.state.lock.holds.at(-1).writes.filter((w) => w.sheet === 'Reservations').map((w) => w.row);
  assert.deepEqual(rows.sort(), [2, 4]);
});

test('requeueFailed_ moves FAILED rows to PENDING and logs NOTIFY_REQUEUED', () => {
  const env = setup();
  seedReservations(env.state, [reservation('a', 0, { notifyStatus: 'FAILED', notifyError: 'token_missing' }),
    reservation('b', 1, { notifyStatus: 'SENT' })]);
  assert.equal(env.ctx.requeueFailed_('org@example.com'), 1);
  assert.deepEqual(env.reservations().map((r) => r.notifyStatus), ['PENDING', 'SENT']);
  assert.deepEqual(env.log().map((e) => e.action), ['NOTIFY_REQUEUED']);
});

test('search_ returns attendee views without taking the lock', () => {
  const env = setup();
  seedReservations(env.state, [reservation('alice', 0), reservation('bob', 1)]);
  const out = plain(env.ctx.search_('ali'));
  assert.deepEqual(out.map((v) => v.reservationId), ['alice']);
  assert.deepEqual(env.state.lock.attempts, []);
});

// ---- Send basics ----

test('AT6 service: each failure kind becomes FAILED with the specified error', () => {
  const cases = [
    ['missing token', (env) => { delete env.state.properties.SLACK_BOT_TOKEN; }, 'token_missing'],
    ['users_not_found', (env) => { delete env.state.slack.users['r01@example.com']; }, 'lookup: users_not_found'],
    ['Slack error', (env) => { env.state.slack.overrides = [{ default: true },
      { code: 200, headers: {}, body: { ok: false, error: 'channel_not_found' } }]; }, 'post: channel_not_found'],
    ['429', (env) => { env.state.slack.overrides = [{ code: 429, headers: { 'Retry-After': '30' }, body: '' }]; },
      'lookup: ratelimited retry_after=30s'],
    ['fetch throw', (env) => { env.state.slack.overrides = [{ throw: 'socket hang up' }]; },
      'lookup: fetch_error socket hang up'],
  ];
  for (const [name, arm, error] of cases) {
    const env = setup();
    seedReservations(env.state, pendingRows(1));
    arm(env);
    env.ctx.sendPendingNotifications_(env.clock);
    const r = env.byId().r01;
    assert.equal(r.notifyStatus, 'FAILED', name);
    assert.equal(r.notifyError, error, name);
    assert.equal(r.notifyAttempts, 1, name);
    assert.equal(r.status, 'CONFIRMED', name);
    assert.equal(env.state.slack.dms.length, 0, name);
    checkSend(env.state);
  }
});

test('30 PENDING rows with a fixed clock: all SENT in one run, 60 calls, 29 pacing sleeps', () => {
  const env = setup();
  seedReservations(env.state, pendingRows(30));
  const totals = plain(env.ctx.sendPendingNotifications_(env.clock));
  assert.deepEqual(totals, { sent: 30, failed: 0 });
  assert.ok(env.reservations().every((r) => r.notifyStatus === 'SENT' && r.notifyAttempts === 1));
  assert.equal(env.state.slack.dms.length, 30);
  assert.equal(env.state.slack.calls.length, 60);
  assert.deepEqual(env.state.sleeps, Array(29).fill(1800));
  assert.equal(env.state.properties.SLACK_SENDER_UNTIL_MS, '0');
  checkSend(env.state);
});

test('pacing: no sleep when each notice already takes longer than the minimum interval', () => {
  const env = setup();
  seedReservations(env.state, pendingRows(5));
  env.state.slack.onFetch = () => { env.clock += 1000; };
  env.ctx.sendPendingNotifications_(env.clock);
  assert.deepEqual(env.state.sleeps, []);
  assert.equal(env.state.slack.dms.length, 5);
  checkSend(env.state);
});

test('missing token: every PENDING row FAILED token_missing in one run, no Slack call', () => {
  const env = setup();
  seedReservations(env.state, [...pendingRows(3), reservation('sent', 9, { notifyStatus: 'SENT' })]);
  env.state.properties.SLACK_BOT_TOKEN = '  ';
  const totals = plain(env.ctx.sendPendingNotifications_(env.clock));
  assert.deepEqual(totals, { sent: 0, failed: 3 });
  const res = env.byId();
  for (const id of ['r01', 'r02', 'r03']) {
    assert.equal(res[id].notifyStatus, 'FAILED');
    assert.equal(res[id].notifyError, 'token_missing');
  }
  assert.equal(res.sent.notifyStatus, 'SENT');
  assert.equal(env.state.slack.calls.length, 0);
  assert.equal(env.state.lock.holds.length, 1);
  assert.equal(env.log().filter((e) => e.action === 'NOTIFY_FAILED').length, 3);
  assert.equal(env.state.properties.SLACK_SENDER_UNTIL_MS, undefined, 'no lease taken');
  checkSend(env.state);
});

test('fatal invalid_auth on the first lookup fails all rows with one Slack call and no sleeps', () => {
  const env = setup();
  seedReservations(env.state, pendingRows(3));
  env.state.slack.overrides = [{ code: 200, headers: {}, body: { ok: false, error: 'invalid_auth' } }];
  env.ctx.sendPendingNotifications_(env.clock);
  assert.ok(env.reservations().every((r) => r.notifyStatus === 'FAILED' && r.notifyError === 'lookup: invalid_auth'));
  assert.equal(env.state.slack.calls.length, 1);
  assert.deepEqual(env.state.sleeps, []);
  assert.equal(env.state.properties.SLACK_SENDER_UNTIL_MS, '0');
  checkSend(env.state);
});

// ---- One notice in flight ----

test('one in flight: exactly one SENDING row at every fetch; one hold per notice plus one', () => {
  const env = setup();
  const rows = pendingRows(30);
  seedReservations(env.state, rows);
  const seen = [];
  env.state.slack.onFetch = () => seen.push(sendingCountInSheet(env.state));
  env.ctx.sendPendingNotifications_(env.clock);
  assert.equal(seen.length, 60);
  assert.ok(seen.every((n) => n === 1), 'always exactly one SENDING row');
  const holds = env.state.lock.holds;
  assert.equal(holds.length, 31);
  const rowsOf = (h) => h.writes.filter((w) => w.sheet === 'Reservations').map((w) => w.row);
  assert.deepEqual(rowsOf(holds[0]), [2]);
  for (let i = 1; i < 30; i++) assert.deepEqual(rowsOf(holds[i]), [i + 1, i + 2], 'hold ' + i);
  assert.deepEqual(rowsOf(holds[30]), [31]);
  checkSend(env.state);
});

// ---- Failure between send and record ----

function armOnThirdPost(env, fn) {
  env.state.slack.onFetch = (call) => {
    if (call.apiMethod === 'chat.postMessage' && postCount(env.state) === 3) fn();
  };
}

function assertThirdOrphaned(env) {
  const res = env.byId();
  assert.deepEqual(['r01', 'r02', 'r03', 'r04', 'r05'].map((id) => res[id].notifyStatus),
    ['SENT', 'SENT', 'SENDING', 'PENDING', 'PENDING']);
  assert.equal(sendingCountInSheet(env.state), 1);
  assert.equal(env.state.properties.SLACK_SENDER_UNTIL_MS, '0');
  assert.equal(dmsTo(env.state, 'r03'), 1, 'the third DM was delivered');
}

test('failure (a): Sheets down after the third post leaves only that row SENDING; it is re-sent once after going stale', () => {
  const env = setup();
  seedReservations(env.state, pendingRows(5));
  armOnThirdPost(env, () => { env.state.sheetsDown = true; });
  assert.throws(() => env.ctx.sendPendingNotifications_(env.clock), /fake: Sheets unavailable/);
  env.state.sheetsDown = false;
  env.state.slack.onFetch = null;
  assertThirdOrphaned(env);

  env.ctx.sendPendingNotifications_(env.clock);
  const res = env.byId();
  assert.deepEqual(['r03', 'r04', 'r05'].map((id) => res[id].notifyStatus), ['SENDING', 'SENT', 'SENT']);
  assert.equal(dmsTo(env.state, 'r03'), 1);

  env.clock += L.SENDING_STALE_MS;
  env.ctx.sendPendingNotifications_(env.clock);
  assert.ok(env.reservations().every((r) => r.notifyStatus === 'SENT'));
  assert.equal(dmsTo(env.state, 'r03'), 2, 'only the orphaned row is sent twice');
  for (const id of ['r01', 'r02', 'r04', 'r05']) assert.equal(dmsTo(env.state, id), 1, id);
  checkSend(env.state);
});

test('failure (b): record step lock busy twice throws LOCK_BUSY and leaves only that row SENDING', () => {
  const env = setup();
  seedReservations(env.state, pendingRows(5));
  armOnThirdPost(env, () => { env.state.lock.busyQueue = [true, true]; });
  assert.throws(() => env.ctx.sendPendingNotifications_(env.clock), { message: 'LOCK_BUSY' });
  assertThirdOrphaned(env);
  assert.deepEqual(env.state.lock.attempts.slice(-2), [{ timeoutMs: 30000, ok: false }, { timeoutMs: 30000, ok: false }]);
  checkSend(env.state);
});

test('failure (c): record step lock busy once is retried and every row is SENT', () => {
  const env = setup();
  seedReservations(env.state, pendingRows(5));
  armOnThirdPost(env, () => { env.state.lock.busyQueue = [true]; });
  env.ctx.sendPendingNotifications_(env.clock);
  assert.ok(env.reservations().every((r) => r.notifyStatus === 'SENT'));
  assert.equal(sendingCountInSheet(env.state), 0);
  assert.equal(env.state.slack.dms.length, 5);
  checkSend(env.state);
});

// ---- Rate limit ----

test('429 on the second row: first SENT, second FAILED, third untouched; backoff blocks until it expires', () => {
  const env = setup();
  seedReservations(env.state, pendingRows(3));
  env.state.slack.overrides = [{ default: true }, { default: true },
    { code: 429, headers: { 'Retry-After': '30' }, body: '' }];
  env.ctx.sendPendingNotifications_(env.clock);
  let res = env.byId();
  assert.equal(res.r01.notifyStatus, 'SENT');
  assert.equal(res.r02.notifyStatus, 'FAILED');
  assert.equal(res.r02.notifyError, 'lookup: ratelimited retry_after=30s');
  assert.equal(res.r03.notifyStatus, 'PENDING');
  assert.equal(res.r03.notifyAttempts, 0);
  assert.equal(env.state.slack.calls.length, 3);
  assert.deepEqual(env.state.sleeps, [1800], 'no sleep for the third row');
  assert.equal(env.state.properties.SLACK_RETRY_AFTER_MS, String(T + 30_000));
  assert.equal(env.state.properties.SLACK_SENDER_UNTIL_MS, '0');

  env.clock = T + 29_000;
  env.ctx.sendPendingNotifications_(env.clock);
  assert.equal(env.state.slack.calls.length, 3, 'no Slack call during backoff');

  env.clock = T + 30_000;
  env.ctx.sendPendingNotifications_(env.clock);
  res = env.byId();
  assert.equal(res.r03.notifyStatus, 'SENT');
  assert.equal(res.r02.notifyStatus, 'FAILED', 'FAILED is sent again only after a retry');
  checkSend(env.state);
});

test('a smaller Retry-After never shortens an existing later backoff', () => {
  const env = setup();
  seedReservations(env.state, pendingRows(2));
  env.state.slack.overrides = [{ code: 429, headers: { 'Retry-After': '5' }, body: '' }];
  env.state.slack.onFetch = () => { env.state.properties.SLACK_RETRY_AFTER_MS = String(T + 100_000); };
  env.ctx.sendPendingNotifications_(env.clock);
  assert.equal(env.state.properties.SLACK_RETRY_AFTER_MS, String(T + 100_000));
  checkSend(env.state);
});

// ---- Lease ----

test('a live lease held by another run: no claim, no Slack call, lease unchanged, no lock taken', () => {
  const env = setup();
  seedReservations(env.state, pendingRows(2));
  env.state.properties.SLACK_SENDER_UNTIL_MS = String(T + 60_000);
  const totals = plain(env.ctx.sendPendingNotifications_(env.clock));
  assert.deepEqual(totals, { sent: 0, failed: 0 });
  assert.deepEqual(env.state.lock.attempts, [], 'pre-check makes no tryLock call');
  assert.equal(env.state.slack.calls.length, 0);
  assert.equal(env.state.properties.SLACK_SENDER_UNTIL_MS, String(T + 60_000));
  assert.ok(env.reservations().every((r) => r.notifyStatus === 'PENDING'));
  checkSend(env.state);
});

test('an expired lease is taken over and released after the run', () => {
  const env = setup();
  seedReservations(env.state, pendingRows(2));
  env.state.properties.SLACK_SENDER_UNTIL_MS = String(T - 1);
  const leaseWrites = [];
  const orig = env.ctx.setProp_;
  env.ctx.setProp_ = (k, v) => { if (k === 'SLACK_SENDER_UNTIL_MS') leaseWrites.push(v); return orig(k, v); };
  env.ctx.sendPendingNotifications_(env.clock);
  assert.ok(env.reservations().every((r) => r.notifyStatus === 'SENT'));
  assert.deepEqual(leaseWrites, [String(T + L.SENDING_STALE_MS), String(T + L.SENDING_STALE_MS), '0']);
  assert.equal(env.state.properties.SLACK_SENDER_UNTIL_MS, '0');
  checkSend(env.state);
});

test('lease check inside the lock (A.3): another run took the lease after the pre-check', () => {
  const env = setup();
  seedReservations(env.state, pendingRows(2));
  const orig = env.ctx.getProp_;
  let reads = 0;
  env.ctx.getProp_ = (k) => {
    if (k === 'SLACK_SENDER_UNTIL_MS') {
      reads++;
      return reads === 1 ? '0' : String(env.clock + 60_000);
    }
    return orig(k);
  };
  const leaseWrites = [];
  const origSet = env.ctx.setProp_;
  env.ctx.setProp_ = (k, v) => { if (k === 'SLACK_SENDER_UNTIL_MS') leaseWrites.push(v); return origSet(k, v); };
  env.ctx.sendPendingNotifications_(env.clock);
  assert.equal(env.state.lock.attempts.length, 1);
  assert.ok(env.reservations().every((r) => r.notifyStatus === 'PENDING'));
  assert.equal(env.state.slack.calls.length, 0);
  assert.deepEqual(leaseWrites, []);
  checkSend(env.state);
});

test('Config broken during notice 2: the run throws after recording row 2; row 3 stays PENDING; lease released', () => {
  const env = setup();
  seedReservations(env.state, pendingRows(3));
  env.state.slack.onFetch = (call) => {
    if (call.apiMethod === 'chat.postMessage' && postCount(env.state) === 2) {
      env.state.seedSheet('Config', [['key', 'value'], ['capacity', 'broken']]);
    }
  };
  assert.throws(() => env.ctx.sendPendingNotifications_(env.clock), /Config: /);
  const res = env.byId();
  assert.deepEqual(['r01', 'r02', 'r03'].map((id) => res[id].notifyStatus), ['SENT', 'SENT', 'PENDING']);
  assert.equal(env.state.properties.SLACK_SENDER_UNTIL_MS, '0');
  checkSend(env.state);
});

// ---- Hard stop ----

test('hard stop: no new notice is claimed once SEND_HARD_STOP_MS has passed since execution start', () => {
  const env = setup();
  seedReservations(env.state, pendingRows(5));
  const execStart = env.clock;
  env.state.slack.onFetch = (call) => {
    if (call.apiMethod === 'chat.postMessage' && postCount(env.state) === 3) env.clock = execStart + L.SEND_HARD_STOP_MS;
  };
  env.ctx.sendPendingNotifications_(execStart);
  const res = env.byId();
  assert.deepEqual(['r01', 'r02', 'r03', 'r04', 'r05'].map((id) => res[id].notifyStatus),
    ['SENT', 'SENT', 'SENT', 'PENDING', 'PENDING']);
  assert.equal(res.r04.notifyAttempts, 0);
  assert.equal(env.state.slack.calls.length, 6);
  assert.equal(env.state.properties.SLACK_SENDER_UNTIL_MS, '0');
  checkSend(env.state);
});

// ---- Lock waits by source ----

test('form runs wait 2 s for processPending_ and the first step A; record steps wait 30 s', () => {
  const env = setup();
  env.state.seedResponse({ id: 'a1', ms: T - 5000, email: 'a@example.com', name: 'A' });
  env.ctx.runScheduled_(env.clock, 'form');
  assert.deepEqual(env.state.lock.attempts.map((a) => a.timeoutMs), [2000, 2000, 30000]);
  assert.equal(env.byId().a1.notifyStatus, 'SENT');
  checkSend(env.state);
});

test('timer runs use a 30 s wait for every lock attempt', () => {
  const env = setup();
  env.state.seedResponse({ id: 'a1', ms: T - 5000, email: 'a@example.com', name: 'A' });
  env.ctx.runScheduled_(env.clock, 'timer');
  assert.deepEqual(env.state.lock.attempts.map((a) => a.timeoutMs), [30000, 30000, 30000]);
  assert.deepEqual(env.state.sleeps, [], 'timer runs do not settle-sleep');
  checkSend(env.state);
});

test('a busy lock makes a form run return quietly after two 2 s attempts', () => {
  const env = setup();
  env.state.seedResponse({ id: 'a1', ms: T - 5000, email: 'a@example.com', name: 'A' });
  env.state.lock.busy = true;
  env.ctx.runScheduled_(env.clock, 'form');
  assert.deepEqual(env.state.lock.attempts, [{ timeoutMs: 2000, ok: false }, { timeoutMs: 2000, ok: false }]);
  assert.equal(env.state.slack.calls.length, 0);
  assert.equal(env.state.properties.LAST_INGEST_MS, undefined);
  env.state.lock.busy = false;
  assert.deepEqual(env.ledger(), []);
  checkSend(env.state);
});

// ---- Ingest throttle ----

function throttleEnv(lastIngestMs) {
  const env = setup();
  env.state.seedResponse({ id: 'a1', ms: T - 5000, email: 'a@example.com', name: 'A' });
  if (lastIngestMs !== undefined) env.state.properties.LAST_INGEST_MS = String(lastIngestMs);
  return env;
}

test('throttle: a form run within 30 s of the last form ingest skips the settle sleep and the ingest', () => {
  const env = throttleEnv(T - 10_000);
  env.ctx.runScheduled_(env.clock, 'form');
  assert.ok(!env.state.sleeps.includes(3000));
  assert.deepEqual(env.ledger(), []);
  assert.deepEqual(env.state.lock.attempts, [{ timeoutMs: 2000, ok: true }]);
  assert.equal(env.state.properties.LAST_INGEST_MS, String(T - 10_000));
  checkSend(env.state);
});

test('throttle: a form run after 30 s sleeps, ingests, updates LAST_INGEST_MS, then sends', () => {
  const env = throttleEnv(T - 31_000);
  env.ctx.runScheduled_(env.clock, 'form');
  assert.equal(env.state.sleeps.filter((s) => s === 3000).length, 1);
  assert.deepEqual(env.ledger().map((e) => e.responseId), ['a1']);
  assert.equal(env.state.properties.LAST_INGEST_MS, String(T));
  assert.deepEqual(env.state.lock.attempts.map((a) => a.timeoutMs), [2000, 2000, 30000]);
  assert.equal(env.byId().a1.notifyStatus, 'SENT');
  checkSend(env.state);
});

test('throttle: timer runs ingest regardless and leave LAST_INGEST_MS unchanged', () => {
  const env = throttleEnv(T - 1000);
  env.ctx.runScheduled_(env.clock, 'timer');
  assert.deepEqual(env.ledger().map((e) => e.responseId), ['a1']);
  assert.equal(env.state.properties.LAST_INGEST_MS, String(T - 1000));
  checkSend(env.state);
});

test('throttle re-check under the lock: another form run ingested after the lock-free check', () => {
  const env = throttleEnv();
  const orig = env.ctx.getProp_;
  let reads = 0;
  env.ctx.getProp_ = (k) => {
    if (k === 'LAST_INGEST_MS') {
      reads++;
      return reads === 1 ? '0' : String(env.clock);
    }
    return orig(k);
  };
  const ingestWrites = [];
  const origSet = env.ctx.setProp_;
  env.ctx.setProp_ = (k, v) => { if (k === 'LAST_INGEST_MS') ingestWrites.push(v); return origSet(k, v); };
  env.ctx.runScheduled_(env.clock, 'form');
  assert.equal(env.state.sleeps.filter((s) => s === 3000).length, 1);
  assert.deepEqual(env.state.lock.attempts[0], { timeoutMs: 2000, ok: true });
  assert.deepEqual(env.ledger(), []);
  assert.deepEqual(ingestWrites, []);
  checkSend(env.state);
});
