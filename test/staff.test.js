'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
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
  state.properties.CHECKIN_OPEN = 'true';
  state.activeEmail = 'owner@example.com';
  return { ctx, state };
}

// Creates a link as the owner's dialog does and returns its key, leaving the caller anonymous as a page visitor is.
function addLink(env, name, url) {
  env.state.activeEmail = 'owner@example.com';
  const key = crypto.randomBytes(32).toString('hex');
  const out = plain(env.ctx.addStaffLink(name, url || URL, key));
  env.state.activeEmail = '';
  if (!out.ok) return null;
  assert.equal(out.link, URL + '?k=' + key);
  assert.deepEqual(out.qr, plain(env.ctx.SeatQr.encode(out.link)));
  return key;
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

test('a wrong page address, a second link for a name, and a weak key shape are rejected', () => {
  const env = setup();
  assert.equal(addLink(env, 'Kim', 'https://example.com/exec'), null);
  assert.ok(addLink(env, 'Kim'));
  assert.equal(addLink(env, 'KIM'), null);
  env.state.activeEmail = 'owner@example.com';
  for (const bad of [undefined, '', 'abc', 'g'.repeat(64)]) {
    assert.equal(env.ctx.addStaffLink('Lee', URL, bad).ok, false);
  }
  assert.deepEqual(Object.keys(JSON.parse(env.state.properties.STAFF_KEYS)), ['kim']);
});

test('the address box is filled only with the published address, and is blank otherwise', () => {
  const env = setup();
  addLink(env, 'Kim');
  const open = () => {
    env.state.activeEmail = 'owner@example.com';
    env.ctx.menuAddStaffLink();
    return plain(env.state.htmlOutputs.at(-1).vars);
  };
  assert.deepEqual(open(), { pageUrl: '' }, 'an address typed earlier is not offered again');
  env.ctx.DeployedCheckin = { url: URL };
  assert.deepEqual(open(), { pageUrl: URL });
});

test('only the owner can open the dialog or add a link', () => {
  const env = setup();
  for (const who of ['visitor@example.com', '']) {
    env.state.activeEmail = who;
    assert.throws(() => env.ctx.menuAddStaffLink(), { message: 'NOT_AUTHORIZED' });
    assert.throws(() => env.ctx.addStaffLink('Eve', URL, 'a'.repeat(64)), { message: 'NOT_AUTHORIZED' });
  }
  assert.equal(env.state.properties.STAFF_KEYS, undefined);
  env.state.activeEmail = 'owner@example.com';
  env.ctx.menuAddStaffLink();
  assert.deepEqual(env.state.ui.dialogs, ['Add check-in link']);
});

test('the dialog sends a key made from 32 bytes of the browser random generator', () => {
  const html = fs.readFileSync(path.join(SRC_DIR, 'AddLink.html'), 'utf8');
  const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
  const listeners = {};
  const element = (id) => ({ value: id, style: {}, addEventListener: (type, fn) => { listeners[id] = fn; } });
  const elements = {};
  const calls = [];
  const run = {
    withSuccessHandler: () => run,
    withFailureHandler: () => run,
    addStaffLink: (...args) => calls.push(args),
  };
  let asked = 0;
  vm.runInNewContext(script, {
    Uint8Array,
    document: { getElementById: (id) => (elements[id] = elements[id] || element(id)) },
    window: { crypto: { getRandomValues: (b) => { asked = b.length; b.forEach((_, i) => { b[i] = i; }); } } },
    google: { script: { run } },
  });
  listeners.form({ preventDefault() {} });
  assert.equal(asked, 32);
  assert.deepEqual(calls, [['name', 'url', Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString('hex')]]);
  assert.ok(!script.includes('Math.random'));
});

test('the page calls only the staff functions', () => {
  const html = fs.readFileSync(path.join(SRC_DIR, 'CheckIn.html'), 'utf8');
  assert.deepEqual([...html.matchAll(/\.(staff\w+)\(/g)].map((m) => m[1]).sort(), ['staffCheckIn', 'staffSearch']);
  const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
  assert.doesNotThrow(() => new Function(script));
  assert.ok(!html.includes('innerHTML'));
});
