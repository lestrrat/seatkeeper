'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSandbox, seedDeployment } = require('./helpers/sandbox.js');
const { assertSecretAbsent } = require('./helpers/fakes.js');
const SeatCore = require('../src/Core.js');

const T = 1_700_000_000_000;
const TOKEN = 'test-bot-token';
const RES_HEADERS = SeatCore.COLUMNS.Reservations.map((c) => c.header);
const plain = (x) => JSON.parse(JSON.stringify(x));

const PUBLIC_FUNCTIONS = ['onOpen', 'onFormSubmitTrigger', 'onTimerTrigger', 'doGet', 'apiSearch', 'apiCheckIn',
  'menuCancelSelected', 'menuRetryFailed', 'menuCheckSlack', 'setup'];

function setup(opts) {
  const { ctx, state } = loadSandbox();
  seedDeployment(state, opts);
  const env = { ctx, state, clock: T };
  ctx.clockMs_ = () => env.clock;
  env.ss = () => ctx.SpreadsheetApp.openById(state.properties.SPREADSHEET_ID);
  env.byId = () => Object.fromEntries(plain(ctx.readTable_(env.ss(), 'Reservations').records)
    .map((r) => [r.reservationId, r]));
  env.as = (email) => { state.activeEmail = email; };
  return env;
}

function reservation(id, i, extra) {
  return {
    reservationId: id, email: id + '@example.com', name: 'Name ' + id, status: 'CONFIRMED', submittedMs: T - 100_000 + i,
    createdMs: T - 50_000, confirmedMs: T - 50_000, cancelledMs: null, cancelledBy: '', checkedInMs: null,
    checkedInBy: '', notifyKind: 'CONFIRMED', notifyStatus: 'SENT', notifyAttempts: 1, notifyClaimedMs: null,
    notifyLastAttemptMs: T - 40_000, notifyError: '', ...extra,
  };
}

function seedReservations(state, records) {
  state.seedSheet('Reservations', [RES_HEADERS, ...records.map((r) =>
    SeatCore.recordToRow(SeatCore.COLUMNS.Reservations, RES_HEADERS, r)
      .map((v) => (typeof v === 'string' && v.startsWith("'") ? v.slice(1) : v)))]);
  for (const r of records) state.slack.users[r.email] = 'U' + r.reservationId;
}

function lastAlert(state) {
  return state.ui.alerts.at(-1).text;
}

test('the only top-level non-underscore functions are the public entry points', () => {
  const { ctx } = loadSandbox();
  const names = Object.getOwnPropertyNames(ctx)
    .filter((n) => typeof ctx[n] === 'function' && !n.endsWith('_'))
    .sort();
  assert.deepEqual(names, [...PUBLIC_FUNCTIONS].sort());
});

test('onOpen builds the Seatkeeper menu', () => {
  const env = setup();
  env.ctx.onOpen({});
  const menu = env.state.ui.menus[0];
  assert.equal(menu.name, 'Seatkeeper');
  assert.equal(menu.added, true);
  assert.deepEqual(menu.items.map((i) => (i.separator ? '---' : i.caption + ' → ' + i.fn)), [
    'Cancel selected reservation → menuCancelSelected',
    'Retry failed Slack messages → menuRetryFailed',
    '---',
    'Check Slack connection (owner only) → menuCheckSlack',
    'Run setup (owner only) → setup',
  ]);
  env.state.sheetsDown = true;
  env.ctx.onOpen({});
  env.state.sheetsDown = false;
});

test('trusted trigger calls pass (clock, source) to runScheduled_ and sleep nothing themselves', () => {
  const env = setup();
  const calls = [];
  env.ctx.runScheduled_ = (start, source) => calls.push([start, source]);
  const trig = env.state.addTrigger({ handler: 'onFormSubmitTrigger' });
  env.as('visitor@example.com');
  env.ctx.onFormSubmitTrigger({ triggerUid: trig.uid });
  env.as('');
  env.ctx.onTimerTrigger({});
  assert.deepEqual(calls, [[T, 'form'], [T, 'timer']]);
  assert.deepEqual(env.state.sleeps, []);
});

test('AT6 entry: token_missing failure, then retry after the token is restored, leaves the reservation unchanged', () => {
  const env = setup({ capacity: 5 });
  seedReservations(env.state, [reservation('a', 0)]);
  delete env.state.properties.SLACK_BOT_TOKEN;

  env.as('org@example.com');
  env.state.active = { sheetName: 'Reservations', rowStart: 2, numRows: 1 };
  env.state.ui.responses = ['YES'];
  env.ctx.menuCancelSelected();
  assert.match(lastAlert(env.state), /^Cancelled Name a\. No one was promoted/);

  env.as('');
  env.ctx.onTimerTrigger({});
  const failed = env.byId().a;
  assert.equal(failed.notifyStatus, 'FAILED');
  assert.equal(failed.notifyError, 'token_missing');
  const five = (r) => [r.status, r.submittedMs, r.confirmedMs, r.cancelledMs, r.cancelledBy];
  const before = five(failed);
  assert.deepEqual(before, ['CANCELLED', T - 100_000, T - 50_000, T, 'org@example.com']);

  env.state.properties.SLACK_BOT_TOKEN = TOKEN;
  env.as('org@example.com');
  env.ctx.menuRetryFailed();
  assert.equal(lastAlert(env.state), '1 Slack message(s) queued; they usually go out within 5 minutes.');
  env.clock += 300_000;
  env.as('');
  env.ctx.onTimerTrigger({});
  const sent = env.byId().a;
  assert.equal(sent.notifyStatus, 'SENT');
  assert.deepEqual(five(sent), before);
  assert.equal(env.state.slack.dms.length, 1);
  assert.ok(env.state.slack.dms[0].text.startsWith('*Cancelled: Example event*'));
  assert.ok(env.state.slack.calls.every((c) => !c.lockHeld));
  assertSecretAbsent(env.state, TOKEN);
});

test('AT6 entry: an ordinary employee is denied everywhere', () => {
  const env = setup();
  seedReservations(env.state, [reservation('a', 0)]);
  env.state.seedResponse({ id: 'resp1', ms: T - 10_000, email: 'x@example.com', name: 'X' });
  env.as('visitor@example.com');

  env.ctx.doGet({});
  const page = env.state.htmlOutputs.at(-1);
  assert.equal(page.content, '<p>Not authorized.</p>');
  assert.equal(page.title, 'Seatkeeper');
  assert.equal(page.template, undefined);

  assert.deepEqual(plain(env.ctx.apiSearch('name')), { ok: false, reason: 'NOT_AUTHORIZED' });
  assert.deepEqual(plain(env.ctx.apiCheckIn('a')), { ok: false, reason: 'NOT_AUTHORIZED' });
  assert.equal(env.byId().a.status, 'CONFIRMED', 'not checked in');

  for (const fn of ['menuCancelSelected', 'menuRetryFailed', 'menuCheckSlack']) {
    assert.throws(() => env.ctx[fn](), { message: 'NOT_AUTHORIZED' }, fn);
  }
  assert.throws(() => env.ctx.setup(), /^Error: NOT_AUTHORIZED/);
  env.ctx.setupImpl_ = () => { throw new Error('must not run'); };
  assert.throws(() => env.ctx.setup(), /^Error: NOT_AUTHORIZED/);

  env.ctx.onFormSubmitTrigger({ triggerUid: 'guessed' });
  env.ctx.onTimerTrigger({});
  assert.deepEqual(env.state.lock.attempts, [], 'trigger functions do nothing for an untrusted caller');
  assert.equal(env.state.slack.calls.length, 0);
  assert.equal(env.state.ui.alerts.length, 0);
  assert.equal(env.state.properties.OWNER_EMAIL, 'owner@example.com');
});

test('staff: doGet renders the template with the event name and viewport meta; Config errors fall back', () => {
  const env = setup();
  env.as('staff@example.com');
  env.ctx.doGet({});
  const page = env.state.htmlOutputs.at(-1);
  assert.equal(page.template, 'CheckIn');
  assert.deepEqual(page.vars, { eventName: 'Example event' });
  assert.equal(page.title, 'Seatkeeper check-in');
  assert.deepEqual(page.metaTags, [{ name: 'viewport', value: 'width=device-width, initial-scale=1' }]);

  env.state.seedSheet('Config', [['key', 'value'], ['capacity', 'x']]);
  env.ctx.doGet({});
  assert.deepEqual(env.state.htmlOutputs.at(-1).vars, { eventName: 'Seatkeeper' });
});

test('staff: apiSearch returns results and apiCheckIn checks in, or reports BUSY on a busy lock', () => {
  const env = setup();
  seedReservations(env.state, [reservation('alice', 0), reservation('bob', 1)]);
  env.as('staff@example.com');
  const found = plain(env.ctx.apiSearch('ali'));
  assert.equal(found.ok, true);
  assert.deepEqual(found.results.map((r) => r.reservationId), ['alice']);
  const res = plain(env.ctx.apiCheckIn('alice'));
  assert.equal(res.ok, true);
  assert.equal(res.alreadyCheckedIn, false);
  assert.equal(res.attendee.checkedInBy, 'staff@example.com');
  env.state.lock.busy = true;
  assert.deepEqual(plain(env.ctx.apiCheckIn('bob')), { ok: false, reason: 'BUSY' });
});

test('menuCancelSelected: confirmed with YES cancels, promotes, and reports promoted names', () => {
  const env = setup({ capacity: 1 });
  seedReservations(env.state, [
    reservation('c1', 0),
    reservation('w1', 1, { status: 'WAITLISTED', confirmedMs: null, notifyKind: 'WAITLISTED', name: 'Wendy' }),
  ]);
  env.as('org@example.com');
  env.state.active = { sheetName: 'Reservations', rowStart: 2, numRows: 1 };
  env.state.ui.responses = ['YES'];
  env.ctx.menuCancelSelected();
  const confirm = env.state.ui.alerts[0];
  assert.equal(confirm.buttons, 'BUTTONSET_YES_NO');
  assert.match(confirm.text, /Name c1/);
  assert.match(confirm.text, /c1@example\.com/);
  assert.match(confirm.text, /CONFIRMED/);
  assert.equal(lastAlert(env.state),
    'Cancelled Name c1. Promoted from the waitlist: Wendy. Slack messages usually go out within 5 minutes.');
  const res = env.byId();
  assert.equal(res.c1.status, 'CANCELLED');
  assert.equal(res.w1.status, 'CONFIRMED');
});

test('menuCancelSelected: NO, wrong sheet, multi-row selection, and busy lock', () => {
  const env = setup();
  seedReservations(env.state, [reservation('c1', 0), reservation('c2', 1)]);
  env.as('org@example.com');

  env.state.active = { sheetName: 'Reservations', rowStart: 2, numRows: 1 };
  env.state.ui.responses = ['NO'];
  env.ctx.menuCancelSelected();
  assert.equal(env.byId().c1.status, 'CONFIRMED');

  env.state.active = { sheetName: 'Log', rowStart: 2, numRows: 1 };
  env.ctx.menuCancelSelected();
  assert.match(lastAlert(env.state), /Open the Reservations sheet/);

  env.state.active = { sheetName: 'Reservations', rowStart: 2, numRows: 2 };
  env.ctx.menuCancelSelected();
  assert.match(lastAlert(env.state), /Select exactly one reservation row/);

  env.state.active = { sheetName: 'Reservations', rowStart: 1, numRows: 1 };
  env.ctx.menuCancelSelected();
  assert.match(lastAlert(env.state), /Select exactly one reservation row/);

  env.state.active = { sheetName: 'Reservations', rowStart: 3, numRows: 1 };
  env.state.ui.responses = ['YES'];
  env.state.lock.busy = true;
  env.ctx.menuCancelSelected();
  assert.equal(lastAlert(env.state), 'Busy, try again.');
  env.state.lock.busy = false;
  assert.equal(env.byId().c2.status, 'CONFIRMED');
});

test('menuRetryFailed reports BUSY on a busy lock', () => {
  const env = setup();
  env.as('org@example.com');
  env.state.lock.busy = true;
  env.ctx.menuRetryFailed();
  assert.equal(lastAlert(env.state), 'Busy, try again.');
});

test('menuCheckSlack as owner: OK, token missing, invalid_auth; never shows the token', () => {
  const env = setup();
  env.as('owner@example.com');
  env.ctx.menuCheckSlack();
  assert.equal(lastAlert(env.state), 'Slack connection OK (bot: seatkeeper).');
  env.state.slack.overrides = [{ code: 200, headers: {}, body: { ok: false, error: 'invalid_auth' } }];
  env.ctx.menuCheckSlack();
  assert.equal(lastAlert(env.state), 'Slack check failed: auth: invalid_auth');
  env.state.slack.overrides = [{ throw: 'connect failed for ' + TOKEN }];
  env.ctx.menuCheckSlack();
  assert.equal(lastAlert(env.state), 'Slack check failed: auth: fetch_error connect failed for [redacted]');
  delete env.state.properties.SLACK_BOT_TOKEN;
  env.ctx.menuCheckSlack();
  assert.equal(lastAlert(env.state), 'SLACK_BOT_TOKEN is not set. See README, Slack app.');
  assert.ok(env.state.ui.alerts.every((a) => !a.text.includes(TOKEN)));
  assertSecretAbsent(env.state, TOKEN);
});

test('menuCheckSlack as organizer throws NOT_AUTHORIZED', () => {
  const env = setup();
  env.as('org@example.com');
  assert.throws(() => env.ctx.menuCheckSlack(), { message: 'NOT_AUTHORIZED' });
  assert.equal(env.state.slack.calls.length, 0);
});

test('setup(): owner guard, URL logging, and the token-missing hint', () => {
  const env = setup();
  const urls = { formUrl: 'https://forms.example.com/f', shortFormUrl: 'https://forms.example.com/s',
    sheetUrl: 'https://sheets.example.com/s' };
  let runs = 0;
  env.ctx.setupImpl_ = () => { runs++; return urls; };

  env.as('owner@example.com');
  env.ctx.setup();
  assert.equal(runs, 1);
  assert.ok(env.state.consoleLines.some((l) => l.includes(urls.formUrl)));
  assert.ok(env.state.consoleLines.some((l) => l.includes(urls.shortFormUrl)));
  assert.ok(env.state.consoleLines.some((l) => l.includes(urls.sheetUrl)));
  assert.ok(!env.state.consoleLines.some((l) => l.includes('SLACK_BOT_TOKEN is not set')));
  assertSecretAbsent(env.state, TOKEN);

  delete env.state.properties.SLACK_BOT_TOKEN;
  env.ctx.setup();
  assert.ok(env.state.consoleLines.some((l) => l === 'SLACK_BOT_TOKEN is not set; see README, Slack app.'));

  env.as('org@example.com');
  assert.throws(() => env.ctx.setup(), { message: 'NOT_AUTHORIZED: setup must be run by owner@example.com' });
  assert.equal(runs, 2);
});

test('setup(): the first run sets OWNER_EMAIL only when the active user is the effective user', () => {
  const env = setup();
  env.ctx.setupImpl_ = () => ({ formUrl: 'f', shortFormUrl: 's', sheetUrl: 'u' });
  delete env.state.properties.OWNER_EMAIL;

  env.state.effectiveEmail = 'owner@example.com';
  env.as('');
  assert.throws(() => env.ctx.setup(), /^Error: NOT_AUTHORIZED/);
  env.as('other@example.com');
  assert.throws(() => env.ctx.setup(), /^Error: NOT_AUTHORIZED/);
  assert.equal(env.state.properties.OWNER_EMAIL, undefined);

  env.as('Owner@Example.com');
  env.ctx.setup();
  assert.equal(env.state.properties.OWNER_EMAIL, 'owner@example.com');
});
