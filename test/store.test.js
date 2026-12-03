'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSandbox, seedDeployment } = require('./helpers/sandbox.js');
const SeatCore = require('../src/Core.js');

const T0 = 1_700_000_000_000;
// Values built inside the vm context have that realm's prototypes; deepStrictEqual compares prototypes.
const plain = (x) => JSON.parse(JSON.stringify(x));
const RES_HEADERS = SeatCore.COLUMNS.Reservations.map((c) => c.header);
const LOG_HEADERS = SeatCore.COLUMNS.Log.map((c) => c.header);

function reservation(id, i, extra) {
  return {
    reservationId: id, slackUser: 'U' + id, name: 'Name ' + id, status: 'CONFIRMED', submittedMs: T0 + i,
    createdMs: T0, confirmedMs: T0, cancelledMs: null, cancelledBy: '', cancelRequestId: '', checkedInMs: null,
    checkedInBy: '',
    notifyKind: 'CONFIRMED', notifyStatus: 'SENT', notifyAttempts: 1, notifyClaimedMs: null,
    notifyLastAttemptMs: T0, notifyError: '', ...extra,
  };
}

// Builds a stored sheet row (as Sheets would hold it: no leading quotes) for `header`, with `extras` by header name.
function storedRow(columns, header, record, extras) {
  return SeatCore.recordToRow(columns, header, record).map((v, i) => {
    if (extras && Object.prototype.hasOwnProperty.call(extras, header[i])) return extras[header[i]];
    if (v === undefined) return '';
    return typeof v === 'string' && v.startsWith("'") ? v.slice(1) : v;
  });
}

function setup(opts) {
  const { ctx, state } = loadSandbox();
  seedDeployment(state, opts);
  ctx.clockMs_ = () => T0 + 123_456;
  return { ctx, state, ss: ctx.SpreadsheetApp.openById(state.properties.SPREADSHEET_ID) };
}

function locked(ctx, fn) {
  const lock = ctx.LockService.getScriptLock();
  assert.equal(lock.tryLock(30000), true);
  try {
    return fn();
  } finally {
    ctx.SpreadsheetApp.flush();
    lock.releaseLock();
  }
}

function seedReservations(state, header, records, extrasFor) {
  state.seedSheet('Reservations', [header, ...records.map((r, i) =>
    storedRow(SeatCore.COLUMNS.Reservations, header, r, extrasFor ? extrasFor(i) : null))]);
}

test('getProp_/setProp_ use Script Properties; openSpreadsheet_ requires setup', () => {
  const { ctx, state } = setup();
  assert.equal(ctx.getProp_('NOPE'), null);
  ctx.setProp_('SLACK_RETRY_AFTER_MS', 5);
  assert.equal(state.properties.SLACK_RETRY_AFTER_MS, '5');
  assert.equal(ctx.getProp_('SLACK_RETRY_AFTER_MS'), '5');
  delete state.properties.SPREADSHEET_ID;
  assert.throws(() => ctx.openSpreadsheet_(), { message: 'Seatkeeper is not set up. Run setup.' });
});

test('nowMs_ truncates the clock to whole seconds', () => {
  const { ctx } = setup();
  ctx.clockMs_ = () => T0 + 1999;
  assert.equal(ctx.nowMs_(), T0 + 1000);
});

test('readTable_ maps rows to records and row numbers; writeDirty_ updates a row in place', () => {
  const { ctx, state, ss } = setup();
  const recs = [reservation('r1', 1), reservation('r2', 2), reservation('r3', 3)];
  seedReservations(state, RES_HEADERS, recs);
  const table = ctx.readTable_(ss, 'Reservations');
  assert.deepEqual(plain(table.records), recs);
  assert.deepEqual(plain(table.rowNumberById), { r1: 2, r2: 3, r3: 4 });
  const updated = table.records.map((r) => (r.reservationId === 'r2' ? { ...r, status: 'CANCELLED', cancelledMs: T0 + 9000 } : r));
  locked(ctx, () => ctx.writeDirty_(table, updated, ['r2']));
  assert.deepEqual(state.lock.holds.at(-1).writes, [
    { sheet: 'Reservations', row: 3, col: 1, numRows: 1, numCols: RES_HEADERS.length },
  ]);
  const reread = ctx.readTable_(ss, 'Reservations');
  assert.deepEqual(plain(reread.records), plain(updated));
});

test('writeDirty_ appends new records as one block and coalesces contiguous dirty rows', () => {
  const { ctx, state, ss } = setup();
  const recs = ['r1', 'r2', 'r3', 'r4'].map((id, i) => reservation(id, i));
  seedReservations(state, RES_HEADERS, recs);
  const table = ctx.readTable_(ss, 'Reservations');
  const next = table.records.map((r) => ({ ...r, notifyStatus: 'PENDING' }));
  next.push(reservation('n1', 10), reservation('n2', 11));
  locked(ctx, () => ctx.writeDirty_(table, next, ['r4', 'n1', 'r1', 'r2', 'n2', 'r1']));
  assert.deepEqual(state.lock.holds.at(-1).writes, [
    { sheet: 'Reservations', row: 2, col: 1, numRows: 2, numCols: RES_HEADERS.length },
    { sheet: 'Reservations', row: 5, col: 1, numRows: 1, numCols: RES_HEADERS.length },
    { sheet: 'Reservations', row: 6, col: 1, numRows: 2, numCols: RES_HEADERS.length },
  ]);
  assert.equal(table.rowNumberById.n1, 6);
  assert.equal(table.rowNumberById.n2, 7);
  const reread = ctx.readTable_(ss, 'Reservations');
  assert.deepEqual(plain(reread.records.map((r) => [r.reservationId, r.notifyStatus])), [
    ['r1', 'PENDING'], ['r2', 'PENDING'], ['r3', 'SENT'], ['r4', 'PENDING'], ['n1', 'SENT'], ['n2', 'SENT'],
  ]);
});

test('a second writeDirty_ with new ids on the same table appends after the first, then updates in place', () => {
  const { ctx, state, ss } = setup();
  seedReservations(state, RES_HEADERS, [reservation('r1', 1)]);
  const table = ctx.readTable_(ss, 'Reservations');
  const a = [...table.records, reservation('n1', 2)];
  const b = [...a, reservation('n2', 3)];
  const c = b.map((r) => (r.reservationId === 'n1' ? { ...r, status: 'CANCELLED' } : r));
  locked(ctx, () => {
    ctx.writeDirty_(table, a, ['n1']);
    ctx.writeDirty_(table, b, ['n2']);
    ctx.writeDirty_(table, c, ['n1']);
  });
  assert.deepEqual(state.lock.holds.at(-1).writes.map((w) => w.row), [3, 4, 3]);
  assert.deepEqual(plain(ctx.readTable_(ss, 'Reservations').records.map((r) => [r.reservationId, r.status])),
    [['r1', 'CONFIRMED'], ['n1', 'CANCELLED'], ['n2', 'CONFIRMED']]);
});

test('writeDirty_ never writes extra columns between or after spec columns', () => {
  const { ctx, state, ss } = setup();
  const header = [...RES_HEADERS.slice(0, 5), 'helper', ...RES_HEADERS.slice(5), 'notes'];
  const helperCol = header.indexOf('helper') + 1;
  const notesCol = header.indexOf('notes') + 1;
  seedReservations(state, header, [reservation('r1', 1), reservation('r2', 2)],
    (i) => ({ helper: '=SUM(1)', notes: 'note ' + i }));
  const table = ctx.readTable_(ss, 'Reservations');
  const next = table.records.map((r) => ({ ...r, status: 'CHECKED_IN', checkedInMs: T0 + 5000 }));
  next.push(reservation('n1', 3));
  locked(ctx, () => ctx.writeDirty_(table, next, ['r1', 'r2', 'n1']));
  const writes = state.lock.holds.at(-1).writes;
  assert.deepEqual(writes, [
    { sheet: 'Reservations', row: 2, col: 1, numRows: 2, numCols: 5 },
    { sheet: 'Reservations', row: 2, col: 7, numRows: 2, numCols: RES_HEADERS.length - 5 },
    { sheet: 'Reservations', row: 4, col: 1, numRows: 1, numCols: 5 },
    { sheet: 'Reservations', row: 4, col: 7, numRows: 1, numCols: RES_HEADERS.length - 5 },
  ]);
  for (const w of writes) {
    for (const c of [helperCol, notesCol]) assert.ok(c < w.col || c > w.col + w.numCols - 1, 'write touches col ' + c);
  }
  const data = state.sheetData('Reservations');
  assert.deepEqual([data[1][helperCol - 1], data[2][helperCol - 1]], ['=SUM(1)', '=SUM(1)']);
  assert.deepEqual([data[1][notesCol - 1], data[2][notesCol - 1]], ['note 0', 'note 1']);
  assert.equal(data[3][helperCol - 1] ?? '', '');
  assert.deepEqual(plain(ctx.readTable_(ss, 'Reservations').records.map((r) => r.status)),
    ['CHECKED_IN', 'CHECKED_IN', 'CONFIRMED']);
});

test('appendRecords_ and appendLog_ never write an extra Log column', () => {
  const { ctx, state, ss } = setup();
  const header = ['at', 'actor', 'memo', 'action', 'reservation_id', 'detail'];
  state.seedSheet('Log', [header, [new Date(T0), 'system', 'keep me', 'SETUP', '', '']]);
  locked(ctx, () => ctx.appendLog_(ss, 'org@example.com', [
    { action: 'CANCEL', reservationId: 'r1', detail: '' },
    { action: 'PROMOTE', reservationId: 'r2' },
  ], T0 + 5000));
  assert.deepEqual(state.lock.holds.at(-1).writes, [
    { sheet: 'Log', row: 3, col: 1, numRows: 2, numCols: 2 },
    { sheet: 'Log', row: 3, col: 4, numRows: 2, numCols: 3 },
  ]);
  const data = state.sheetData('Log');
  assert.equal(data[1][2], 'keep me');
  assert.equal(data[2][2] ?? '', '');
  assert.equal(data[2][0].getTime(), T0 + 5000);
  assert.deepEqual(data[2].slice(3), ['CANCEL', 'r1', '']);
  assert.equal(data[3][1], 'org@example.com');
  assert.deepEqual(data[3].slice(3), ['PROMOTE', 'r2', '']);
  locked(ctx, () => ctx.appendRecords_(ss, 'Log', []));
  assert.deepEqual(state.lock.holds.at(-1).writes, [], 'empty append is a no-op');
});

test('new rows land after the last spec row even when an extra column is filled further down', () => {
  const { ctx, state, ss } = setup();
  const header = [...RES_HEADERS, 'formula'];
  const rows = [header];
  ['r1', 'r2', 'r3'].forEach((id, i) => rows.push(storedRow(SeatCore.COLUMNS.Reservations, header, reservation(id, i),
    { formula: 'f' + i })));
  while (rows.length < 50) rows.push([...RES_HEADERS.map(() => ''), 'f' + rows.length]);
  state.seedSheet('Reservations', rows);
  const table = ctx.readTable_(ss, 'Reservations');
  assert.equal(table.records.length, 3, 'blank spec rows are skipped');
  locked(ctx, () => ctx.writeDirty_(table, [...table.records, reservation('n1', 9)], ['n1']));
  assert.deepEqual(state.lock.holds.at(-1).writes, [
    { sheet: 'Reservations', row: 5, col: 1, numRows: 1, numCols: RES_HEADERS.length },
  ]);
  assert.equal(state.sheetData('Reservations')[4].at(-1), 'f4', 'extra column value kept');
  locked(ctx, () => ctx.appendRecords_(ss, 'Reservations', [reservation('n2', 10)]));
  assert.equal(state.lock.holds.at(-1).writes[0].row, 6);
});

test('writeDirty_ grows a full 1000-row grid before appending a new reservation', () => {
  const { ctx, state, ss } = setup();
  const recs = Array.from({ length: 999 }, (_, i) => reservation('r' + String(i).padStart(4, '0'), i));
  seedReservations(state, RES_HEADERS, recs);
  const sheet = ss.getSheetByName('Reservations');
  assert.equal(sheet.getMaxRows(), 1000, 'header + 999 rows fill the default grid');
  const table = ctx.readTable_(ss, 'Reservations');
  const extra = [reservation('n1', 2000), reservation('n2', 2001)];
  locked(ctx, () => ctx.writeDirty_(table, [...table.records, ...extra], ['n1', 'n2']));
  assert.deepEqual(state.lock.holds.at(-1).writes,
    [{ sheet: 'Reservations', row: 1001, col: 1, numRows: 2, numCols: RES_HEADERS.length }]);
  assert.ok(sheet.getMaxRows() >= 1002);
  const reread = ctx.readTable_(ss, 'Reservations');
  assert.equal(reread.records.length, 1001);
  assert.deepEqual(plain(reread.records.at(-1)), extra[1]);
});

test('appendLog_ grows a full Log grid', () => {
  const { ctx, state, ss } = setup();
  const rows = [LOG_HEADERS];
  for (let i = 1; i < 1000; i++) rows.push([new Date(T0), 'system', 'X', '', 'row ' + i]);
  state.seedSheet('Log', rows);
  locked(ctx, () => ctx.appendLog_(ss, 'system', [{ action: 'SETUP', reservationId: '', detail: 'past the grid' }], T0));
  const data = state.sheetData('Log');
  assert.equal(data.length, 1001);
  assert.equal(data[1000][4], 'past the grid');
});

test('readTable_ skips blank rows between records and reports their real row numbers', () => {
  const { ctx, state, ss } = setup();
  const blank = RES_HEADERS.map(() => '');
  state.seedSheet('Reservations', [RES_HEADERS,
    storedRow(SeatCore.COLUMNS.Reservations, RES_HEADERS, reservation('a', 1)), blank,
    storedRow(SeatCore.COLUMNS.Reservations, RES_HEADERS, reservation('b', 2))]);
  const table = ctx.readTable_(ss, 'Reservations');
  assert.deepEqual(plain(table.rowNumberById), { a: 2, b: 4 });
  assert.equal(table.nextRow, 5);
});

test('a missing header or tab throws the setup error', () => {
  const { ctx, state, ss } = setup();
  state.seedSheet('Reservations', [RES_HEADERS.filter((h) => h !== 'status' && h !== 'notify_error')]);
  assert.throws(() => ctx.readTable_(ss, 'Reservations'),
    { message: 'Sheet "Reservations" is missing columns: status, notify_error. Run setup.' });
  state.spreadsheets[state.properties.SPREADSHEET_ID].sheets =
    state.spreadsheets[state.properties.SPREADSHEET_ID].sheets.filter((s) => s.name !== 'Replies');
  assert.throws(() => ctx.readTable_(ss, 'Replies'), /^Error: Sheet "Replies" is missing columns: request_id, slack_user,/);
  assert.deepEqual(plain(ctx.readTable_(ss, 'Log').records), []);
  assert.equal(LOG_HEADERS.length, 5);
});

test('readConfig_ parses display values, so a date cell stays as displayed text', () => {
  const { ctx, state, ss } = setup();
  const when = new Date(Date.UTC(2026, 11, 15, 18, 0, 0));
  state.seedSheet('Config', [['key', 'value'], ['event_name', 'Team night'], ['event_date', when],
    ['event_venue', 'Hall A'], ['capacity', 12], ['reply_to', 'x']]);
  assert.deepEqual(plain(ctx.readConfig_(ss)), {
    eventName: 'Team night', eventDate: '2026-12-15 18:00:00', eventVenue: 'Hall A', capacity: 12,
  });
  state.seedSheet('Config', [['key', 'value'], ['capacity', 'lots']]);
  assert.throws(() => ctx.readConfig_(ss), /^Error: Config: /);
});

test('readRequests_ snapshots connector rows with their real row numbers and writes nothing', () => {
  const { ctx, state, ss } = setup();
  state.appendRequest('registration', ['<@UA1>', 'Dec 3, 2026, 3:10:42 AM', ' Ada ', 'extra']);
  state.appendRequest('registration', ['', '', '']);
  state.appendRequest('registration', ['@someone', new Date(T0), 'Bob']);
  state.appendRequest('status', ['<@UA1>', '']);
  const regs = plain(ctx.readRequests_(ss, 'registration'));
  assert.deepEqual(regs.map((r) => [r.id, r.slackUser, r.name, r.error]), [
    ['registration:000000000002', 'UA1', 'Ada', ''],
    ['registration:000000000004', '', 'Bob', 'slack_user is not a member ID'],
  ]);
  assert.equal(regs[0].submittedMs, Date.UTC(2026, 11, 3, 3, 10, 42));
  assert.equal(regs[1].submittedMs, T0);
  assert.deepEqual(plain(ctx.readRequests_(ss, 'status')).map((r) => [r.id, r.error]),
    [['status:000000000002', 'started_at is not a recognised time']]);
  assert.deepEqual(state.lock.attempts, []);
});

test('readRequests_ rejects a missing tab or unexpected headers', () => {
  const { ctx, state, ss } = setup();
  const message = 'Sheet "Registration requests" must start with columns: slack_user, started_at, name.';
  state.seedSheet('Registration requests', [['name', 'slack_user', 'started_at']]);
  assert.throws(() => ctx.readRequests_(ss, 'registration'), { message });
  const model = state.spreadsheets[state.properties.SPREADSHEET_ID];
  model.sheets = model.sheets.filter((s) => s.name !== 'Registration requests');
  assert.throws(() => ctx.readRequests_(ss, 'registration'), { message });
});
