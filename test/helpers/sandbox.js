'use strict';

// Loads every src/*.js into one vm context whose globals are the Apps Script fakes from fakes.js.
// Tests override time by assigning ctx.nowMs_ and ctx.clockMs_.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createFakeEnv, DEFAULT_SPREADSHEET_ID, DEFAULT_FORM_ID, NAME_ITEM_ID } = require('./fakes.js');
const SeatCore = require('../../src/Core.js');

const SRC_DIR = path.join(__dirname, '..', '..', 'src');

function loadHtmlFiles() {
  const files = {};
  for (const name of fs.readdirSync(SRC_DIR).sort()) {
    if (name.endsWith('.html')) files[name.slice(0, -'.html'.length)] = fs.readFileSync(path.join(SRC_DIR, name), 'utf8');
  }
  return files;
}

function loadSandbox(opts) {
  const options = { htmlFiles: loadHtmlFiles(), ...(opts || {}) };
  const { globals, state } = createFakeEnv(options);
  const ctx = vm.createContext({ ...globals });
  for (const name of fs.readdirSync(SRC_DIR).filter((n) => n.endsWith('.js')).sort()) {
    const filename = path.join(SRC_DIR, name);
    vm.runInContext(fs.readFileSync(filename, 'utf8'), ctx, { filename });
  }
  return { ctx, state };
}

const DEFAULT_CONFIG = {
  event_name: 'Example event',
  event_date: '2026-12-15 18:00',
  event_venue: 'Example venue',
};

/**
 * Creates every tab with headers, a Config with `opts.capacity` (default 10), the default form with a name item,
 * deployment properties, and Staff rows for staff@example.com (STAFF) and org@example.com (ORGANIZER).
 */
function seedDeployment(state, opts) {
  const options = opts || {};
  const capacity = options.capacity === undefined ? 10 : options.capacity;
  const headers = (tab) => SeatCore.COLUMNS[tab].map((c) => c.header);
  state.seedSheet(SeatCore.TABS.CONFIG, [
    headers('Config'),
    ['event_name', DEFAULT_CONFIG.event_name],
    ['event_date', DEFAULT_CONFIG.event_date],
    ['event_venue', DEFAULT_CONFIG.event_venue],
    ['capacity', String(capacity)],
  ]);
  state.seedSheet(SeatCore.TABS.RESERVATIONS, [headers('Reservations')]);
  state.seedSheet(SeatCore.TABS.RESPONSES, [headers('Responses')]);
  state.seedSheet(SeatCore.TABS.STAFF, [
    headers('Staff'),
    ['staff@example.com', 'STAFF', ''],
    ['org@example.com', 'ORGANIZER', ''],
  ]);
  state.seedSheet(SeatCore.TABS.LOG, [headers('Log')]);
  state.seedForm(DEFAULT_FORM_ID, [{ id: NAME_ITEM_ID, title: 'Full name', type: 'TEXT', required: true }]);
  Object.assign(state.properties, {
    SPREADSHEET_ID: DEFAULT_SPREADSHEET_ID,
    FORM_ID: DEFAULT_FORM_ID,
    NAME_ITEM_ID: String(NAME_ITEM_ID),
    OWNER_EMAIL: 'owner@example.com',
    SLACK_BOT_TOKEN: 'test-bot-token',
  });
  return state;
}

module.exports = { loadSandbox, seedDeployment, SRC_DIR };
