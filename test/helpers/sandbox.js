'use strict';

// Loads every src/*.js into one vm context whose globals are the Apps Script fakes from fakes.js.
// Tests override time by assigning ctx.nowMs_ and ctx.clockMs_.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createFakeEnv, DEFAULT_SPREADSHEET_ID } = require('./fakes.js');
const SeatCore = require('../../src/Core.js');

const SRC_DIR = path.join(__dirname, '..', '..', 'src');

function loadSandbox(opts) {
  const { globals, state } = createFakeEnv(opts);
  const ctx = vm.createContext({ ...globals });
  for (const name of fs.readdirSync(SRC_DIR).filter((n) => n.endsWith('.js') && n !== 'DeployedUrl.js').sort()) {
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
 * Creates every tab with headers (including the two connector tabs), a Config with `opts.capacity` (default 10), and
 * deployment properties.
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
  for (const tab of ['Reservations', 'Requests', 'Replies', 'Log']) state.seedSheet(tab, [headers(tab)]);
  for (const kind of ['registration', 'cancel', 'status']) {
    state.seedSheet(SeatCore.INTAKE[kind].tab, [[...SeatCore.INTAKE[kind].headers]]);
  }
  Object.assign(state.properties, {
    SPREADSHEET_ID: DEFAULT_SPREADSHEET_ID,
    OWNER_EMAIL: 'owner@example.com',
    SLACK_BOT_TOKEN: 'test-bot-token',
  });
  return state;
}

module.exports = { loadSandbox, seedDeployment, SRC_DIR };
