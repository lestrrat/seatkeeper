'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSandbox } = require('./helpers/sandbox.js');
const { assertSecretAbsent } = require('./helpers/fakes.js');
const SeatCore = require('../src/Core.js');

const T = 1_700_000_000_000;
const TABS = ['Config', 'Reservations', 'Requests', 'Replies', 'Log'];
const INTAKE = ['Registration requests', 'Cancellation requests', 'Status requests'];
const headersOf = (tab) => SeatCore.COLUMNS[tab].map((c) => c.header);

function fresh() {
  const { ctx, state } = loadSandbox();
  ctx.clockMs_ = () => T;
  state.activeEmail = 'owner@example.com';
  state.effectiveEmail = 'owner@example.com';
  const env = { ctx, state };
  env.ssModel = () => state.spreadsheets[state.activeSpreadsheetId];
  env.sheet = (name) => env.ssModel().sheets.find((s) => s.name === name);
  env.rows = (name) => env.sheet(name).data.filter((r) => r.some((v) => v !== '' && v !== null && v !== undefined));
  return env;
}

test('first run on an empty spreadsheet creates tabs, defaults, the timer, and properties', () => {
  const env = fresh();
  env.ctx.setup();
  const { state } = env;

  assert.deepEqual(env.ssModel().sheets.map((s) => s.name), [...TABS, ...INTAKE]);
  assert.equal(env.ssModel().timeZone, 'Etc/UTC');
  for (const tab of TABS) {
    assert.deepEqual(env.sheet(tab).data[0], headersOf(tab), tab + ' headers');
    assert.equal(env.sheet(tab).frozenRows, 1, tab + ' frozen header');
  }
  assert.deepEqual(env.sheet('Registration requests').data, [['slack_user', 'started_at', 'name']]);
  assert.deepEqual(env.sheet('Cancellation requests').data, [['slack_user', 'started_at']]);
  assert.deepEqual(env.sheet('Status requests').data, [['slack_user', 'started_at']]);
  for (const tab of INTAKE) {
    const s = env.sheet(tab);
    assert.deepEqual([s.numberFormats, s.protections, s.conditionalRules, s.frozenRows], [[], [], [], 0], tab);
  }
  assert.deepEqual(env.rows('Config').slice(1), [
    ['event_name', 'Example event'], ['event_date', 'YYYY-MM-DD HH:MM'], ['event_venue', 'Example venue'],
    ['capacity', '10'],
  ]);

  const resFormats = env.sheet('Reservations').numberFormats;
  const colOf = (h) => headersOf('Reservations').indexOf(h) + 1;
  assert.ok(resFormats.some((f) => f.col === colOf('submitted_ms') && f.format === '0' && f.row === 2));
  for (const h of ['submitted_at', 'created_at', 'confirmed_at', 'cancelled_at', 'checked_in_at', 'notify_claimed_at',
    'notify_last_attempt_at']) {
    assert.ok(resFormats.some((f) => f.col === colOf(h) && f.format === 'yyyy-mm-dd hh:mm:ss'), h);
  }
  assert.ok(env.sheet('Log').numberFormats.some((f) => f.col === 1 && f.format === 'yyyy-mm-dd hh:mm:ss'));

  for (const tab of ['Reservations', 'Requests', 'Replies', 'Log']) {
    assert.deepEqual(env.sheet(tab).protections, [{ type: 'SHEET', warningOnly: true }], tab);
  }
  assert.deepEqual(env.sheet('Config').protections, []);
  for (const tab of ['Reservations', 'Replies']) {
    const rules = env.sheet(tab).conditionalRules;
    assert.equal(rules.length, 1, tab);
    assert.equal(rules[0].criteria, 'TEXT_EQUAL_TO');
    assert.deepEqual(rules[0].values, ['FAILED']);
    assert.equal(rules[0].background, '#f4cccc');
    assert.equal(rules[0].ranges[0].col, headersOf(tab).indexOf('notify_status') + 1);
  }

  assert.deepEqual(state.triggers.map((t) => [t.handler, t.type, t.everyMinutes, t.owner]),
    [['onTimerTrigger', 'CLOCK', 5, 'owner@example.com']]);
  assert.equal(state.properties.SPREADSHEET_ID, state.activeSpreadsheetId);
  assert.equal(state.properties.OWNER_EMAIL, 'owner@example.com');
  assert.equal(state.properties.SLACK_BOT_TOKEN, undefined);

  assert.deepEqual(env.rows('Log').slice(1).map((r) => [r[1], r[2]]), [['owner@example.com', 'SETUP']]);
  assert.ok(state.consoleLines.includes('Sheet URL: ' + env.ssModel().url));
  assert.ok(state.consoleLines.includes('SLACK_BOT_TOKEN is not set; see README, Slack app.'));
});

test('second run creates no duplicate tabs, headers, rows, protections, rules, or triggers', () => {
  const env = fresh();
  env.ctx.setup();
  env.state.appendRequest('registration', ['<@UA>', 'Dec 3, 2026, 3:10:42 AM', 'Ada']);
  const snapshot = (tab) => JSON.stringify(env.rows(tab));
  const kept = ['Config', 'Reservations', 'Requests', 'Replies', ...INTAKE];
  const before = Object.fromEntries(kept.map((t) => [t, snapshot(t)]));
  env.ctx.setup();
  assert.deepEqual(env.ssModel().sheets.map((s) => s.name), [...TABS, ...INTAKE]);
  for (const t of kept) assert.equal(snapshot(t), before[t], t);
  for (const tab of ['Reservations', 'Requests', 'Replies', 'Log']) assert.equal(env.sheet(tab).protections.length, 1, tab);
  assert.equal(env.sheet('Reservations').conditionalRules.length, 1);
  assert.deepEqual(env.state.triggers.map((t) => t.handler), ['onTimerTrigger']);
  assert.equal(env.rows('Log').filter((r) => r[2] === 'SETUP').length, 2);
});

test('an intake tab the owner made first is accepted as is; wrong headers stop setup', () => {
  const env = fresh();
  env.state.seedSheet('Registration requests', [['slack_user', 'started_at', 'name'], ['<@UA>', 'x', 'Ada']]);
  env.ctx.setup();
  assert.equal(env.sheet('Registration requests').data.length, 2);
  env.sheet('Status requests').data[0] = ['who', 'when'];
  assert.throws(() => env.ctx.setup(), /Sheet "Status requests" must start with columns: slack_user, started_at\./);
});

test('a missing header is appended after the last column without touching data', () => {
  const env = fresh();
  env.ctx.setup();
  const headers = headersOf('Reservations').filter((h) => h !== 'notify_error');
  const row = headers.map((h) => (h === 'reservation_id' ? 'r1' : h === 'status' ? 'CONFIRMED' : ''));
  env.state.seedSheet('Reservations', [[...headers, 'organizer_note'], [...row, 'keep']]);
  env.ctx.setup();
  const data = env.sheet('Reservations').data;
  assert.deepEqual(data[0], [...headers, 'organizer_note', 'notify_error']);
  assert.deepEqual(data[1], [...row, 'keep']);
});

test('a non-owner setup() throws and changes nothing', () => {
  const env = fresh();
  env.ctx.setup();
  const props = { ...env.state.properties };
  const triggers = env.state.triggers.length;
  env.state.activeEmail = 'other@example.com';
  env.state.effectiveEmail = 'other@example.com';
  assert.throws(() => env.ctx.setup(), { message: 'NOT_AUTHORIZED: setup must be run by owner@example.com' });
  assert.deepEqual(env.state.properties, props);
  assert.equal(env.state.triggers.length, triggers);
});

test('setup never reads, writes, or logs SLACK_BOT_TOKEN', () => {
  const env = fresh();
  env.state.properties.OWNER_EMAIL = 'owner@example.com';
  env.state.properties.SLACK_BOT_TOKEN = 'test-bot-token';
  const reads = [];
  const writes = [];
  const origGet = env.ctx.getProp_;
  const origSet = env.ctx.setProp_;
  env.ctx.getProp_ = (k) => { reads.push(k); return origGet(k); };
  env.ctx.setProp_ = (k, v) => { writes.push(k); return origSet(k, v); };
  env.ctx.setupImpl_();
  assert.ok(!reads.includes('SLACK_BOT_TOKEN'));
  assert.ok(!writes.includes('SLACK_BOT_TOKEN'));
  env.ctx.setup();
  assert.ok(!writes.includes('SLACK_BOT_TOKEN'));
  assert.equal(env.state.properties.SLACK_BOT_TOKEN, 'test-bot-token');
  assert.ok(!env.state.consoleLines.some((l) => l.includes('SLACK_BOT_TOKEN is not set')));
  assertSecretAbsent(env.state, 'test-bot-token');
});
