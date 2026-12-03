'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadSandbox, seedDeployment, SRC_DIR } = require('./helpers/sandbox.js');
const SeatCore = require('../src/Core.js');

const T = 1_700_000_000_000;
const URL = 'https://script.google.com/macros/s/test-deploy/exec';
const HEADERS = SeatCore.COLUMNS.Reservations.map((c) => c.header);
const plain = (x) => JSON.parse(JSON.stringify(x));

function reservation(id, name, status) {
  return {
    reservationId: id, slackUser: 'U' + id, name, status, submittedMs: T - 100_000, createdMs: T - 50_000,
    confirmedMs: null, cancelledMs: null, cancelledBy: '', checkedInMs: null, checkedInBy: '', notifyKind: status,
    notifyStatus: 'SENT', notifyAttempts: 1, notifyClaimedMs: null, notifyLastAttemptMs: null, notifyError: '',
  };
}

function setup() {
  const { ctx, state } = loadSandbox();
  seedDeployment(state);
  ctx.clockMs_ = () => T;
  const rows = [reservation('a', 'Ada Example', 'CONFIRMED'), reservation('b', 'Adam Sample', 'WAITLISTED')];
  state.seedSheet('Reservations', [HEADERS, ...rows.map((r) =>
    SeatCore.recordToRow(SeatCore.COLUMNS.Reservations, HEADERS, r)
      .map((v) => (typeof v === 'string' && v.startsWith("'") ? v.slice(1) : v)))]);
  state.activeEmail = 'owner@example.com';
  return { ctx, state };
}

// Creates a link through the menu and returns its key, leaving the caller anonymous as a page visitor is.
function addLink(env, name, prompts) {
  env.state.activeEmail = 'owner@example.com';
  env.state.ui.prompts = prompts || [URL, name];
  env.ctx.menuAddStaffLink();
  const match = env.state.ui.alerts.at(-1).text.match(/\?k=([0-9a-f]{64})/);
  env.state.activeEmail = '';
  return match && match[1];
}

test('a link admits its holder, and only the hash of its key is stored', () => {
  const env = setup();
  const key = addLink(env, 'Kim');
  assert.ok(key);
  assert.ok(!env.state.properties.STAFF_KEYS.includes(key));
  assert.ok(!JSON.stringify(env.state.sheetData('Log')).includes(key));
  const page = env.ctx.doGet({ parameter: { k: key } });
  assert.ok(page);
  assert.deepEqual(plain(env.state.htmlOutputs.at(-1).vars),
    { staffKey: key, staffName: 'Kim', eventName: 'Example event' });
});

test('search returns matching names without Slack member IDs', () => {
  const env = setup();
  const key = addLink(env, 'Kim');
  const out = plain(env.ctx.staffSearch(key, 'ada'));
  assert.deepEqual(out.results.map((r) => [r.name, r.status]),
    [['Ada Example', 'CONFIRMED'], ['Adam Sample', 'WAITLISTED']]);
  assert.ok(out.results.every((r) => r.slackUser === undefined));
  assert.deepEqual(plain(env.ctx.staffSearch(key, 'a')).results, []);
});

test('check-in records the staff name, repeats safely, and refuses a waitlisted row', () => {
  const env = setup();
  const key = addLink(env, 'Kim');
  const first = plain(env.ctx.staffCheckIn(key, 'a'));
  assert.deepEqual([first.ok, first.alreadyCheckedIn, first.checkedInBy], [true, false, 'staff:kim']);
  assert.equal(plain(env.ctx.staffCheckIn(key, 'a')).alreadyCheckedIn, true);
  assert.deepEqual(plain(env.ctx.staffCheckIn(key, 'b')), { ok: false, reason: 'WAITLISTED' });
});

test('no key, a wrong key, or a removed key gets nothing', () => {
  const env = setup();
  const key = addLink(env, 'Kim');
  env.state.activeEmail = 'owner@example.com';
  env.state.ui.prompts = ['kim'];
  env.ctx.menuRemoveStaffLink();
  env.state.activeEmail = '';
  for (const bad of [undefined, '', 'x', 'a'.repeat(64), key, { toString: () => key }]) {
    assert.deepEqual(plain(env.ctx.staffSearch(bad, 'ada')), { ok: false, reason: 'NOT_AUTHORIZED' });
    assert.deepEqual(plain(env.ctx.staffCheckIn(bad, 'a')), { ok: false, reason: 'NOT_AUTHORIZED' });
    env.ctx.doGet({ parameter: { k: bad } });
    assert.equal(env.state.htmlOutputs.at(-1).content, '<p>This check-in link is not valid.</p>');
  }
  env.ctx.doGet(undefined);
  assert.equal(env.state.sheetData('Reservations')[1][HEADERS.indexOf('status')], 'CONFIRMED');
});

test('the menu rejects a wrong page address and a second link for the same name', () => {
  const env = setup();
  assert.equal(addLink(env, 'Kim', ['https://example.com/exec']), null);
  assert.equal(env.state.properties.CHECKIN_URL, undefined);
  assert.ok(addLink(env, 'Kim'));
  assert.equal(addLink(env, 'KIM', ['KIM']), null);
  assert.match(env.state.ui.alerts.at(-1).text, /already has a link/);
});

test('the page calls only the staff functions', () => {
  const html = fs.readFileSync(path.join(SRC_DIR, 'CheckIn.html'), 'utf8');
  assert.deepEqual([...html.matchAll(/\.(staff\w+)\(/g)].map((m) => m[1]).sort(), ['staffCheckIn', 'staffSearch']);
  const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
  assert.doesNotThrow(() => new Function(script));
  assert.ok(!html.includes('innerHTML'));
});
