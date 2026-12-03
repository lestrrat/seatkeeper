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
  env.ledger = () => plain(ctx.readTable_(env.ss(), 'Requests').records);
  env.replies = () => plain(ctx.readTable_(env.ss(), 'Replies').records);
  // Appends connector rows the way Slack writes them, `ago` ms before T.
  env.register = (user, ago, name) => state.appendRequest('registration',
    ['<@' + user + '>', new Date(T - ago).toISOString(), name === undefined ? 'Name ' + user : name]);
  env.status = (user, ago) => state.appendRequest('status', ['<@' + user + '>', new Date(T - ago).toISOString()]);
  env.intake = () => plain([state.sheetData('Registration requests'), state.sheetData('Status requests')]);
  env.log = () => plain(ctx.readTable_(env.ss(), 'Log').records);
  return env;
}

function reservation(id, i, extra) {
  return {
    reservationId: id, slackUser: 'U' + id, name: 'Name ' + id, status: 'CONFIRMED', submittedMs: T - 100_000 + i,
    createdMs: T - 50_000, confirmedMs: T - 50_000, cancelledMs: null, cancelledBy: '', checkedInMs: null,
    checkedInBy: '', notifyKind: 'CONFIRMED', notifyStatus: 'PENDING', notifyAttempts: 0, notifyClaimedMs: null,
    notifyLastAttemptMs: null, notifyError: '', ...extra,
  };
}

// Seeds Reservations, bypassing enforcement.
function seedReservations(state, records) {
  state.seedSheet('Reservations', [RES_HEADERS, ...records.map((r) =>
    SeatCore.recordToRow(SeatCore.COLUMNS.Reservations, RES_HEADERS, r)
      .map((v) => (typeof v === 'string' && v.startsWith("'") ? v.slice(1) : v)))]);
}

function pendingRows(n) {
  return Array.from({ length: n }, (_, i) => reservation('r' + String(i + 1).padStart(2, '0'), i));
}

function checkSend(state) {
  assert.ok(state.slack.calls.every((c) => !c.lockHeld), 'no Slack call under the lock');
  assertSecretAbsent(state, TOKEN);
}

function sendingCountInSheet(state) {
  return ['Reservations', 'Replies'].reduce((n, tab) => {
    const data = state.sheetData(tab);
    const col = data[0].indexOf('notify_status');
    return n + data.slice(1).filter((row) => row[col] === 'SENDING').length;
  }, 0);
}

function postCount(state) {
  return state.slack.calls.filter((c) => c.apiMethod === 'chat.postMessage').length;
}

function dmsTo(state, id) {
  return state.slack.dms.filter((d) => d.channel === 'U' + id).length;
}

const R2 = 'registration:000000000002';
const R3 = 'registration:000000000003';
const R4 = 'registration:000000000004';
const S2 = 'status:000000000002';

// ---- Processing ----

test('AT1 service: one seat left, earlier start time confirmed even though its row is second', () => {
  const env = setup({ capacity: 2 });
  seedReservations(env.state, [reservation('r0', 0, { notifyStatus: 'SENT' })]);
  env.register('UB', 5000);
  env.register('UA', 6000);
  const counts = env.ctx.processPending_('system');
  assert.deepEqual(plain(counts), { created: 2, duplicates: 0, cancelled: 0, answered: 0, rejected: 0 });
  const res = env.byId();
  assert.equal(res[R3].status, 'CONFIRMED');
  assert.equal(res[R2].status, 'WAITLISTED');
  assert.equal(res[R3].notifyStatus, 'PENDING');
  assert.equal(env.state.lock.holds.length, 1, 'read, allocate and write under one lock hold');
});

test('AT2 service: processPending_ twice leaves records identical, one ledger row per request, intake unchanged', () => {
  const env = setup({ capacity: 1 });
  env.register('UA', 9000);
  env.register('UB', 8000);
  env.register('UA', 7000, 'A again');
  const intake = env.intake();
  env.ctx.processPending_('system');
  const first = env.reservations();
  const replies = env.replies();
  env.clock += 60_000;
  env.ctx.processPending_('system');
  assert.deepEqual(env.reservations(), first);
  assert.deepEqual(env.replies(), replies);
  assert.deepEqual(env.ledger().map((e) => [e.requestId, e.outcome, e.reservationId]),
    [[R2, 'CREATED', R2], [R3, 'CREATED', R3], [R4, 'DUPLICATE', R2]]);
  assert.deepEqual(first.map((r) => [r.reservationId, r.status]), [[R2, 'CONFIRMED'], [R3, 'WAITLISTED']]);
  assert.deepEqual(replies.map((r) => [r.reservationId, r.slackUser, r.notifyKind]), [[R4, 'UA', 'STATUS_CONFIRMED']]);
  assert.deepEqual(env.intake(), intake);
});

test('AT2 service: runScheduled_ twice gives identical records and one DM per notice', () => {
  const env = setup({ capacity: 1 });
  env.register('UA', 9000);
  env.register('UB', 8000);
  env.ctx.runScheduled_(env.clock);
  const first = env.reservations();
  env.ctx.runScheduled_(env.clock);
  assert.deepEqual(env.reservations(), first);
  assert.deepEqual(first.map((r) => r.notifyStatus), ['SENT', 'SENT']);
  assert.deepEqual(env.state.slack.dms.map((d) => [d.channel, d.text.split('\n')[0]]),
    [['UA', '*Confirmed: Example event*'], ['UB', '*Waitlisted: Example event*']]);
  checkSend(env.state);
});

test('a status reply goes only to the requester and names nobody else', () => {
  const env = setup({ capacity: 1 });
  seedReservations(env.state, [reservation('a', 0, { notifyStatus: 'SENT' }),
    reservation('b', 1, { slackUser: 'UB', status: 'WAITLISTED', notifyStatus: 'SENT' })]);
  env.status('UB', 1000);
  env.status('UZ', 900);
  env.ctx.runScheduled_(env.clock);
  assert.deepEqual(env.state.slack.dms.map((d) => d.channel), ['UB', 'UZ']);
  const [mine, nobody] = env.state.slack.dms.map((d) => d.text);
  assert.match(mine, /Your status is WAITLISTED/);
  assert.match(mine, /Hi Name b,/);
  assert.match(nobody, /We have no registration for you\./);
  assert.ok(!/Name a\b/.test(mine) && !/Name [ab]\b/.test(nobody), 'no other record in a reply');
  assert.deepEqual(env.replies().map((r) => r.notifyStatus), ['SENT', 'SENT']);
  checkSend(env.state);
});

test('a status request in the same run as its registration reports the new seat', () => {
  const env = setup({ capacity: 1 });
  env.register('UA', 1000);
  env.status('UA', 500);
  env.ctx.runScheduled_(env.clock);
  assert.deepEqual(env.replies().map((r) => r.notifyKind), ['STATUS_CONFIRMED']);
  assert.equal(env.state.slack.dms.length, 2);
  checkSend(env.state);
});

test('status and cancellation rows are read before registration rows', () => {
  const env = setup();
  const reads = [];
  const orig = env.ctx.readRequests_;
  env.ctx.readRequests_ = (ss, kind) => { reads.push(kind); return orig(ss, kind); };
  env.ctx.processPending_('system');
  assert.deepEqual(reads, ['status', 'cancel', 'registration']);
});

test('a cancellation row cancels, promotes, and DMs both attendees once', () => {
  const env = setup({ capacity: 1 });
  env.register('UA', 9000);
  env.register('UB', 8000);
  env.ctx.runScheduled_(env.clock);
  env.state.appendRequest('cancel', ['<@UA>', new Date(T - 1000).toISOString()]);
  const counts = env.ctx.processPending_('system');
  assert.equal(counts.cancelled, 1);
  assert.deepEqual(env.reservations().map((r) => [r.slackUser, r.status, r.notifyKind, r.notifyStatus]),
    [['UA', 'CANCELLED', 'CANCELLED', 'PENDING'], ['UB', 'CONFIRMED', 'PROMOTED', 'PENDING']]);
  env.clock += 300_000;
  assert.equal(env.ctx.sendPendingNotifications_(env.clock).sent, 2);
  assert.equal(env.ctx.processPending_('system').cancelled, 0);
});

test('a late row is processed on discovery, logged, and takes no seat already assigned', () => {
  const env = setup({ capacity: 1 });
  env.register('UA', 1000);
  env.ctx.processPending_('system');
  env.register('UB', 50_000);
  env.clock += 300_000;
  env.ctx.processPending_('system');
  assert.deepEqual(env.reservations().map((r) => [r.slackUser, r.status]), [['UA', 'CONFIRMED'], ['UB', 'WAITLISTED']]);
  assert.equal(env.ledger()[1].note, 'LATE');
  assert.deepEqual(env.log().filter((e) => e.action === 'LATE_ORDER').map((e) => e.reservationId), [R3]);
});

test('a rejected row is logged once without its contents, and processed after it is corrected', () => {
  const env = setup();
  env.state.appendRequest('registration', ['@someone', new Date(T - 1000).toISOString(), 'Sam']);
  env.ctx.processPending_('system');
  env.ctx.processPending_('system');
  assert.deepEqual(env.reservations(), []);
  assert.deepEqual(env.ledger().map((e) => [e.requestId, e.outcome, e.note]),
    [[R2, 'REJECTED', 'slack_user is not a member ID']]);
  const logged = env.log().filter((e) => e.action === 'REJECTED');
  assert.deepEqual(logged.map((e) => e.detail), [R2 + ': slack_user is not a member ID']);
  env.state.sheetData('Registration requests')[1][0] = '<@UA>';
  env.ctx.processPending_('system');
  assert.deepEqual(env.reservations().map((r) => [r.reservationId, r.slackUser]), [[R2 + '~2', 'UA']]);
});

test('deleting a processed row neither repeats moved rows nor loses a new row on a reused number', () => {
  const env = setup();
  env.register('UA', 9000);
  env.register('UB', 8000);
  env.ctx.processPending_('system');
  env.state.sheetData('Registration requests').splice(1, 1);
  env.register('UC', 1000);
  env.ctx.processPending_('system');
  env.ctx.processPending_('system');
  assert.deepEqual(env.reservations().map((r) => [r.reservationId, r.slackUser]),
    [[R2, 'UA'], [R3, 'UB'], [R3 + '~2', 'UC']]);
  assert.equal(env.ledger().length, 3);
});

// Runs processPending_ with the first write to `tab` failing, then again with Sheets healthy.
function interruptedAt(env, tab) {
  const orig = env.ctx.writeBlock_;
  env.ctx.writeBlock_ = (sheet, ...rest) => {
    if (sheet.getName() === tab) throw new Error('interrupted');
    return orig(sheet, ...rest);
  };
  assert.throws(() => env.ctx.processPending_('system'), { message: 'interrupted' });
  env.ctx.writeBlock_ = orig;
  env.clock += 1000;
  env.ctx.processPending_('system');
}

test('recovery: interrupted before the replies write, nothing is allocated twice and the duplicate is answered', () => {
  const env = setup({ capacity: 1 });
  env.register('UA', 9000);
  env.register('UA', 8000);
  env.register('UB', 7000);
  interruptedAt(env, 'Replies');
  assert.deepEqual(env.reservations().map((r) => [r.reservationId, r.status]), [[R2, 'CONFIRMED'], [R4, 'WAITLISTED']]);
  assert.deepEqual(env.replies().map((r) => r.reservationId), [R3]);
  assert.deepEqual(env.ledger().map((e) => [e.requestId, e.outcome, e.note]),
    [[R2, 'CREATED', 'RECOVERED'], [R3, 'DUPLICATE', ''], [R4, 'CREATED', 'RECOVERED']]);
});

test('recovery: interrupted before the ledger write, reservations and replies are reconciled', () => {
  const env = setup({ capacity: 1 });
  env.register('UA', 9000);
  env.register('UA', 8000);
  env.status('UA', 7000);
  interruptedAt(env, 'Requests');
  assert.deepEqual(env.reservations().map((r) => r.reservationId), [R2]);
  assert.deepEqual(env.replies().map((r) => r.reservationId), [R3, S2]);
  assert.deepEqual(env.ledger().map((e) => [e.requestId, e.note]), [[R2, 'RECOVERED'], [R3, 'RECOVERED'], [S2, 'RECOVERED']]);
});

test('AT4 service: two checkIn_ calls give one CHECK_IN log row and the same checkedInAt', () => {
  const env = setup();
  seedReservations(env.state, [reservation('a', 0, { notifyStatus: 'SENT' })]);
  const first = plain(env.ctx.checkIn_('a', 'Owner@example.com'));
  env.clock += 7000;
  const second = plain(env.ctx.checkIn_('a', 'other@example.com'));
  assert.equal(first.ok, true);
  assert.equal(first.alreadyCheckedIn, false);
  assert.equal(second.alreadyCheckedIn, true);
  assert.equal(second.attendee.checkedInAt, first.attendee.checkedInAt);
  assert.equal(second.attendee.checkedInBy, 'owner@example.com');
  assert.equal(first.attendee.checkedInAt, new Date(T).toISOString());
  const checkins = env.log().filter((e) => e.action === 'CHECK_IN');
  assert.equal(checkins.length, 1);
  assert.equal(checkins[0].actor, 'owner@example.com');
  assert.equal(env.byId().a.checkedInMs, T);
});

test('checkIn_ throws LOCK_BUSY when the lock is busy', () => {
  const env = setup();
  seedReservations(env.state, [reservation('a', 0)]);
  env.state.lock.busy = true;
  assert.throws(() => env.ctx.checkIn_('a', 'staff@example.com'), { message: 'LOCK_BUSY' });
  assert.deepEqual(env.state.lock.attempts, [{ timeoutMs: 15000, ok: false }]);
});

test('a Config error leaves requests unprocessed, logs ERROR, and runScheduled_ rethrows', () => {
  const env = setup();
  env.state.seedSheet('Config', [['key', 'value'], ['event_name', 'X'], ['event_date', 'D'], ['event_venue', 'V'],
    ['capacity', 'abc']]);
  env.register('UA', 9000);
  assert.throws(() => env.ctx.runScheduled_(env.clock), /^Error: Config: capacity must be a whole number/);
  assert.deepEqual(env.ledger(), []);
  assert.deepEqual(env.reservations(), []);
  // Both steps read Config (processing, then the sender's step A.7), and each logs its own ERROR.
  const errors = env.log().filter((e) => e.action === 'ERROR');
  assert.equal(errors.length, 2);
  for (const e of errors) assert.match(e.detail, /Config: capacity/);
  assert.ok(env.state.consoleLines.some((l) => l.includes('Config: capacity')));
  checkSend(env.state);
});

test('a scheduled error message containing the token is redacted in the console and the ERROR log row', () => {
  const env = setup();
  env.ctx.processPending_ = () => { throw new Error('boom ' + TOKEN); };
  assert.throws(() => env.ctx.runScheduled_(env.clock), /boom/);
  assert.equal(env.log().filter((e) => e.action === 'ERROR')[0].detail, 'boom [redacted]');
  assert.ok(env.state.consoleLines.some((l) => l.includes('boom [redacted]')));
  checkSend(env.state);
});

test('a token read failure while logging does not hide the original scheduled error', () => {
  const env = setup();
  env.ctx.processPending_ = () => { throw new Error('original failure'); };
  env.ctx.sendPendingNotifications_ = () => ({ sent: 0, failed: 0 });
  env.ctx.getSlackToken_ = () => { throw new Error('properties down'); };
  assert.throws(() => env.ctx.runScheduled_(env.clock), { message: 'original failure' });
  assert.equal(env.log().filter((e) => e.action === 'ERROR')[0].detail, 'original failure');
});

test('write order: Reservations, flush, Replies, flush, then the Requests ledger', () => {
  const env = setup();
  env.register('UA', 9000);
  env.register('UA', 8000);
  env.state.writeLog.length = 0;
  env.ctx.processPending_('system');
  const log = env.state.writeLog;
  const first = (tab) => log.findIndex((e) => e.sheet === tab);
  const flushBetween = (a, b) => log.slice(a + 1, b).some((e) => e.type === 'flush');
  assert.ok(first('Reservations') >= 0);
  assert.ok(first('Replies') > first('Reservations') && flushBetween(first('Reservations'), first('Replies')));
  assert.ok(first('Requests') > first('Replies') && flushBetween(first('Replies'), first('Requests')));
});

test('cancel_ promotes the oldest waitlisted and writes both rows', () => {
  const env = setup({ capacity: 1 });
  seedReservations(env.state, [
    reservation('c1', 0, { notifyStatus: 'SENT' }),
    reservation('w2', 2, { status: 'WAITLISTED', confirmedMs: null, notifyKind: 'WAITLISTED', notifyStatus: 'SENT' }),
    reservation('w1', 1, { status: 'WAITLISTED', confirmedMs: null, notifyKind: 'WAITLISTED', notifyStatus: 'SENT' }),
  ]);
  const result = plain(env.ctx.cancel_('c1', 'owner@example.com'));
  assert.deepEqual(result, { ok: true, promoted: ['w1'] });
  const res = env.byId();
  assert.equal(res.c1.status, 'CANCELLED');
  assert.equal(res.c1.cancelledBy, 'owner@example.com');
  assert.equal(res.c1.notifyKind, 'CANCELLED');
  assert.equal(res.c1.notifyStatus, 'PENDING');
  assert.equal(res.w1.status, 'CONFIRMED');
  assert.equal(res.w1.notifyKind, 'PROMOTED');
  assert.equal(res.w2.status, 'WAITLISTED');
  assert.deepEqual(env.log().map((e) => [e.actor, e.action, e.reservationId]),
    [['owner@example.com', 'CANCEL', 'c1'], ['owner@example.com', 'PROMOTE', 'w1']]);
  const rows = env.state.lock.holds.at(-1).writes.filter((w) => w.sheet === 'Reservations').map((w) => w.row);
  assert.deepEqual(rows.sort(), [2, 4]);
});

test('requeueFailed_ moves FAILED rows to PENDING and logs NOTIFY_REQUEUED', () => {
  const env = setup();
  seedReservations(env.state, [reservation('a', 0, { notifyStatus: 'FAILED', notifyError: 'token_missing' }),
    reservation('b', 1, { notifyStatus: 'SENT' })]);
  assert.equal(env.ctx.requeueFailed_('owner@example.com'), 1);
  assert.deepEqual(env.reservations().map((r) => r.notifyStatus), ['PENDING', 'SENT']);
  assert.deepEqual(env.log().map((e) => e.action), ['NOTIFY_REQUEUED']);
});

// ---- Send basics ----

test('AT6 service: each failure kind becomes FAILED with the specified error', () => {
  const cases = [
    ['missing token', (env) => { delete env.state.properties.SLACK_BOT_TOKEN; }, 'token_missing'],
    ['Slack error', (env) => { env.state.slack.overrides = [
      { code: 200, headers: {}, body: { ok: false, error: 'channel_not_found' } }]; }, 'post: channel_not_found'],
    ['429', (env) => { env.state.slack.overrides = [{ code: 429, headers: { 'Retry-After': '30' }, body: '' }]; },
      'post: ratelimited retry_after=30s'],
    ['fetch throw', (env) => { env.state.slack.overrides = [{ throw: 'socket hang up' }]; },
      'post: fetch_error socket hang up'],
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

test('failed reservation notices and status replies are both retried without changing the reservation', () => {
  const env = setup({ capacity: 1 });
  delete env.state.properties.SLACK_BOT_TOKEN;
  env.register('UA', 9000);
  env.status('UA', 8000);
  env.ctx.runScheduled_(env.clock);
  const before = env.reservations()[0];
  assert.deepEqual([before.notifyStatus, env.replies()[0].notifyStatus], ['FAILED', 'FAILED']);
  env.state.properties.SLACK_BOT_TOKEN = TOKEN;
  assert.equal(env.ctx.requeueFailed_('owner@example.com'), 2);
  env.ctx.sendPendingNotifications_(env.clock);
  const after = env.reservations()[0];
  assert.deepEqual([after.notifyStatus, env.replies()[0].notifyStatus], ['SENT', 'SENT']);
  for (const k of ['status', 'submittedMs', 'confirmedMs', 'slackUser']) assert.equal(after[k], before[k], k);
  assert.deepEqual(env.state.slack.dms.map((d) => d.channel), ['UA', 'UA']);
  checkSend(env.state);
});

test('a token-level error on a reservation notice also fails pending replies', () => {
  const env = setup();
  env.register('UA', 9000);
  env.status('UA', 8000);
  env.state.slack.overrides = [{ code: 200, headers: {}, body: { ok: false, error: 'invalid_auth' } }];
  env.ctx.runScheduled_(env.clock);
  assert.equal(env.state.slack.calls.length, 1);
  assert.deepEqual([env.reservations()[0].notifyError, env.replies()[0].notifyError],
    ['post: invalid_auth', 'post: invalid_auth']);
  checkSend(env.state);
});

test('30 PENDING rows with a fixed clock: all SENT in one run, 30 calls, 29 pacing sleeps', () => {
  const env = setup();
  seedReservations(env.state, pendingRows(30));
  const totals = plain(env.ctx.sendPendingNotifications_(env.clock));
  assert.deepEqual(totals, { sent: 30, failed: 0 });
  assert.ok(env.reservations().every((r) => r.notifyStatus === 'SENT' && r.notifyAttempts === 1));
  assert.equal(env.state.slack.dms.length, 30);
  assert.equal(env.state.slack.calls.length, 30);
  assert.deepEqual(env.state.sleeps, Array(29).fill(1800));
  assert.equal(env.state.properties.SLACK_SENDER_UNTIL_MS, '0');
  checkSend(env.state);
});

test('pacing: no sleep when each notice already takes longer than the minimum interval', () => {
  const env = setup();
  seedReservations(env.state, pendingRows(5));
  env.state.slack.onFetch = () => { env.clock += 2000; };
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

test('fatal invalid_auth on the first post fails all rows with one Slack call and no sleeps', () => {
  const env = setup();
  seedReservations(env.state, pendingRows(3));
  env.state.slack.overrides = [{ code: 200, headers: {}, body: { ok: false, error: 'invalid_auth' } }];
  env.ctx.sendPendingNotifications_(env.clock);
  assert.ok(env.reservations().every((r) => r.notifyStatus === 'FAILED' && r.notifyError === 'post: invalid_auth'));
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
  assert.equal(seen.length, 30);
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
  env.state.slack.overrides = [{ default: true }, { code: 429, headers: { 'Retry-After': '30' }, body: '' }];
  env.ctx.sendPendingNotifications_(env.clock);
  let res = env.byId();
  assert.equal(res.r01.notifyStatus, 'SENT');
  assert.equal(res.r02.notifyStatus, 'FAILED');
  assert.equal(res.r02.notifyError, 'post: ratelimited retry_after=30s');
  assert.equal(res.r03.notifyStatus, 'PENDING');
  assert.equal(res.r03.notifyAttempts, 0);
  assert.equal(env.state.slack.calls.length, 2);
  assert.deepEqual(env.state.sleeps, [1800], 'no sleep for the third row');
  assert.equal(env.state.properties.SLACK_RETRY_AFTER_MS, String(T + 30_000));
  assert.equal(env.state.properties.SLACK_SENDER_UNTIL_MS, '0');

  env.clock = T + 29_000;
  env.ctx.sendPendingNotifications_(env.clock);
  assert.equal(env.state.slack.calls.length, 2, 'no Slack call during backoff');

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
  assert.equal(env.state.slack.calls.length, 3);
  assert.equal(env.state.properties.SLACK_SENDER_UNTIL_MS, '0');
  checkSend(env.state);
});

// ---- Lock waits ----

test('scheduled runs use a 30 s wait for every lock attempt and do not sleep before processing', () => {
  const env = setup();
  env.register('UA', 5000);
  env.ctx.runScheduled_(env.clock);
  assert.deepEqual(env.state.lock.attempts.map((a) => a.timeoutMs), [30000, 30000, 30000]);
  assert.deepEqual(env.state.sleeps, []);
  checkSend(env.state);
});

test('a busy lock makes a scheduled run return quietly after two attempts', () => {
  const env = setup();
  env.register('UA', 5000);
  env.state.lock.busy = true;
  env.ctx.runScheduled_(env.clock);
  assert.deepEqual(env.state.lock.attempts, [{ timeoutMs: 30000, ok: false }, { timeoutMs: 30000, ok: false }]);
  assert.equal(env.state.slack.calls.length, 0);
  env.state.lock.busy = false;
  assert.deepEqual(env.ledger(), []);
  checkSend(env.state);
});
