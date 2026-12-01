'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSandbox } = require('./helpers/sandbox.js');
const { assertSecretAbsent } = require('./helpers/fakes.js');
const SeatCore = require('../src/Core.js');

const T = 1_700_000_000_000;
const TABS = ['Config', 'Reservations', 'Responses', 'Staff', 'Log'];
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
  env.form = () => state.forms[state.properties.FORM_ID];
  return env;
}

test('first run on an empty spreadsheet creates tabs, defaults, owner row, form, triggers, and properties', () => {
  const env = fresh();
  env.ctx.setup();
  const { state } = env;

  assert.deepEqual(env.ssModel().sheets.map((s) => s.name), TABS);
  for (const tab of TABS) {
    assert.deepEqual(env.sheet(tab).data[0], headersOf(tab), tab + ' headers');
    assert.equal(env.sheet(tab).frozenRows, 1, tab + ' frozen header');
  }
  assert.deepEqual(env.rows('Config').slice(1), [
    ['event_name', 'Example event'], ['event_date', 'YYYY-MM-DD HH:MM'], ['event_venue', 'Example venue'],
    ['capacity', '10'],
  ]);
  assert.ok(!env.rows('Config').some((r) => r[0] === 'reply_to'));
  assert.deepEqual(env.rows('Staff').slice(1), [['owner@example.com', 'ORGANIZER', 'owner']]);

  const resFormats = env.sheet('Reservations').numberFormats;
  const colOf = (h) => headersOf('Reservations').indexOf(h) + 1;
  assert.ok(resFormats.some((f) => f.col === colOf('submitted_ms') && f.format === '0' && f.row === 2));
  for (const h of ['submitted_at', 'created_at', 'confirmed_at', 'cancelled_at', 'checked_in_at', 'notify_claimed_at',
    'notify_last_attempt_at']) {
    assert.ok(resFormats.some((f) => f.col === colOf(h) && f.format === 'yyyy-mm-dd hh:mm:ss'), h);
  }
  assert.ok(env.sheet('Log').numberFormats.some((f) => f.col === 1 && f.format === 'yyyy-mm-dd hh:mm:ss'));

  for (const tab of ['Reservations', 'Responses', 'Log']) {
    assert.deepEqual(env.sheet(tab).protections, [{ type: 'SHEET', warningOnly: true }], tab);
  }
  assert.deepEqual(env.sheet('Config').protections, []);
  const rules = env.sheet('Reservations').conditionalRules;
  assert.equal(rules.length, 1);
  assert.equal(rules[0].criteria, 'TEXT_EQUAL_TO');
  assert.deepEqual(rules[0].values, ['FAILED']);
  assert.equal(rules[0].background, '#f4cccc');
  assert.equal(rules[0].ranges[0].col, colOf('notify_status'));

  const form = env.form();
  assert.ok(form, 'form created');
  assert.equal(form.createdTitle, 'Example event');
  assert.equal(form.items.length, 1);
  assert.equal(String(form.items[0].id), state.properties.NAME_ITEM_ID);
  assert.equal(form.items[0].title, 'Full name');
  assert.equal(form.items[0].required, true);
  const s = form.settings;
  assert.equal(s.setTitle, 'Example event');
  assert.match(s.setDescription, /YYYY-MM-DD HH:MM/);
  assert.match(s.setDescription, /Example venue/);
  assert.match(s.setDescription, /Slack message from the Seatkeeper app/);
  assert.match(s.setDescription, /does not guarantee a seat/);
  assert.match(s.setConfirmationMessage, /Slack message/);
  assert.ok(!/email/i.test(s.setDescription) && !/email/i.test(s.setConfirmationMessage), 'no email wording');
  assert.equal(s.setRequireLogin, true);
  assert.equal(s.setEmailCollectionType, 'VERIFIED');
  assert.equal(s.setCollectEmail, undefined);
  assert.equal(s.setAllowResponseEdits, false);
  assert.equal(s.setLimitOneResponsePerUser, false);
  assert.equal(s.setShowLinkToRespondAgain, false);
  assert.equal(s.setPublishingSummary, false);

  assert.deepEqual(state.triggers.map((t) => [t.handler, t.type, t.sourceId || t.everyMinutes, t.owner]), [
    ['onFormSubmitTrigger', 'FORM_SUBMIT', state.properties.FORM_ID, 'owner@example.com'],
    ['onTimerTrigger', 'CLOCK', 5, 'owner@example.com'],
  ]);
  assert.equal(state.properties.SPREADSHEET_ID, state.activeSpreadsheetId);
  assert.equal(state.properties.OWNER_EMAIL, 'owner@example.com');
  assert.ok(state.properties.FORM_ID);
  assert.equal(state.properties.SLACK_BOT_TOKEN, undefined);

  const log = env.rows('Log').slice(1);
  assert.deepEqual(log.map((r) => [r[1], r[2]]), [['owner@example.com', 'SETUP']]);
  assert.ok(state.consoleLines.includes('Form URL: https://forms.example.com/' + state.properties.FORM_ID + '/viewform'));
  assert.ok(state.consoleLines.includes('Short form URL (share this in Slack): https://forms.example.com/s/' +
    state.properties.FORM_ID));
  assert.ok(state.consoleLines.includes('SLACK_BOT_TOKEN is not set; see README, Slack app.'));
});

test('second run creates no duplicate tabs, headers, rows, protections, rules, forms, or triggers', () => {
  const env = fresh();
  env.ctx.setup();
  const snapshot = (tab) => JSON.stringify(env.rows(tab));
  const before = Object.fromEntries(['Config', 'Reservations', 'Responses', 'Staff'].map((t) => [t, snapshot(t)]));
  const formId = env.state.properties.FORM_ID;
  const itemId = env.state.properties.NAME_ITEM_ID;
  env.ctx.setup();
  assert.deepEqual(env.ssModel().sheets.map((s) => s.name), TABS);
  for (const t of Object.keys(before)) assert.equal(snapshot(t), before[t], t);
  for (const tab of ['Reservations', 'Responses', 'Log']) assert.equal(env.sheet(tab).protections.length, 1, tab);
  assert.equal(env.sheet('Reservations').conditionalRules.length, 1);
  assert.deepEqual(Object.keys(env.state.forms), [formId]);
  assert.equal(env.state.properties.FORM_ID, formId);
  assert.equal(env.state.properties.NAME_ITEM_ID, itemId);
  assert.equal(env.form().items.length, 1);
  assert.equal(env.state.triggers.length, 2);
  assert.deepEqual(env.state.triggers.map((t) => t.handler), ['onFormSubmitTrigger', 'onTimerTrigger']);
  assert.equal(env.rows('Log').filter((r) => r[2] === 'SETUP').length, 2);
});

test('a rerun applies changed Config values to the Form title and description', () => {
  const env = fresh();
  env.ctx.setup();
  const data = env.sheet('Config').data;
  data[1][1] = 'Winter party';
  data[2][1] = '2026-12-20 19:00';
  env.ctx.setup();
  assert.equal(env.form().settings.setTitle, 'Winter party');
  assert.match(env.form().settings.setDescription, /2026-12-20 19:00/);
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

test('falls back to setCollectEmail(true) when setEmailCollectionType is absent', () => {
  const env = fresh();
  env.state.formCreateHidden = ['setEmailCollectionType'];
  env.ctx.setup();
  assert.equal(env.form().settings.setCollectEmail, true);
  assert.equal(env.form().settings.setEmailCollectionType, undefined);
});

test('a stored NAME_ITEM_ID missing from the form throws', () => {
  const env = fresh();
  env.ctx.setup();
  env.state.properties.NAME_ITEM_ID = '999999';
  assert.throws(() => env.ctx.setup(), /The Form has no item with NAME_ITEM_ID 999999/);
});

test('a deleted form is recreated with a new name item', () => {
  const env = fresh();
  env.ctx.setup();
  const oldId = env.state.properties.FORM_ID;
  delete env.state.forms[oldId];
  env.ctx.setup();
  assert.notEqual(env.state.properties.FORM_ID, oldId);
  assert.equal(String(env.form().items[0].id), env.state.properties.NAME_ITEM_ID);
  assert.equal(env.state.triggers.find((t) => t.handler === 'onFormSubmitTrigger').sourceId, env.state.properties.FORM_ID);
});

test('a non-owner setup() throws and changes nothing', () => {
  const env = fresh();
  env.ctx.setup();
  const props = { ...env.state.properties };
  const triggers = env.state.triggers.length;
  env.state.activeEmail = 'org@example.com';
  env.state.effectiveEmail = 'org@example.com';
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
