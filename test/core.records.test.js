'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const SeatCore = require('../src/Core.js');

const { COLUMNS } = SeatCore;

test('constants have values equal to their keys', () => {
  for (const name of ['STATUS', 'NOTIFY_KIND', 'NOTIFY_STATUS', 'OUTCOME']) {
    for (const [k, v] of Object.entries(SeatCore[name])) assert.equal(v, k, name + '.' + k);
  }
  assert.deepEqual(Object.keys(SeatCore.STATUS), ['CONFIRMED', 'WAITLISTED', 'CANCELLED', 'CHECKED_IN']);
  assert.deepEqual(Object.keys(SeatCore.NOTIFY_KIND), ['CONFIRMED', 'WAITLISTED', 'PROMOTED', 'CANCELLED',
    'STATUS_CONFIRMED', 'STATUS_WAITLISTED', 'STATUS_CHECKED_IN', 'STATUS_CANCELLED', 'STATUS_NO_REGISTRATION',
    'CANCEL_REFUSED']);
  assert.deepEqual(Object.keys(SeatCore.NOTIFY_STATUS), ['PENDING', 'SENDING', 'SENT', 'FAILED']);
  assert.deepEqual(Object.keys(SeatCore.OUTCOME), ['CREATED', 'DUPLICATE', 'CANCELLED', 'ANSWERED', 'REJECTED']);
  assert.deepEqual(SeatCore.TABS, {
    CONFIG: 'Config', RESERVATIONS: 'Reservations', REQUESTS: 'Requests', REPLIES: 'Replies', LOG: 'Log',
  });
  assert.deepEqual(SeatCore.INTAKE, {
    registration: { tab: 'Registration requests', headers: ['slack_user', 'started_at', 'name'] },
    cancel: { tab: 'Cancellation requests', headers: ['slack_user', 'started_at'] },
    status: { tab: 'Status requests', headers: ['slack_user', 'started_at'] },
  });
  assert.deepEqual(SeatCore.LIMITS, {
    SENDING_STALE_MS: 600000, SLACK_MIN_INTERVAL_MS: 1800, SEND_HARD_STOP_MS: 240000,
    SLACK_DEFAULT_RETRY_AFTER_SEC: 60, NAME_MAX_LEN: 200, ERROR_MAX_LEN: 500,
    SEARCH_MIN_LEN: 2, SEARCH_LIMIT: 20,
  });
  assert.deepEqual([...SeatCore.SLACK_FATAL_ERRORS], [
    'invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive', 'missing_scope',
  ]);
});

test('column specs match the data model', () => {
  const headers = (tab) => COLUMNS[tab].map((c) => c.header);
  const notify = ['notify_kind', 'notify_status', 'notify_attempts', 'notify_claimed_at', 'notify_last_attempt_at',
    'notify_error'];
  assert.deepEqual(headers('Config'), ['key', 'value']);
  assert.deepEqual(headers('Reservations'), [
    'reservation_id', 'slack_user', 'name', 'status', 'submitted_ms', 'submitted_at', 'created_at', 'confirmed_at',
    'cancelled_at', 'cancelled_by', 'cancel_request_id', 'checked_in_at', 'checked_in_by', ...notify,
  ]);
  assert.deepEqual(headers('Requests'), [
    'request_id', 'kind', 'submitted_ms', 'submitted_at', 'slack_user', 'name', 'processed_at', 'outcome',
    'reservation_id', 'note', 'source',
  ]);
  assert.deepEqual(headers('Replies'),
    ['request_id', 'slack_user', 'name', 'submitted_ms', 'created_at', ...notify]);
  assert.equal(COLUMNS.Replies[0].field, 'reservationId', 'the sender keys replies like reservations');
  assert.deepEqual(headers('Log'), ['at', 'actor', 'action', 'reservation_id', 'detail']);
  const res = Object.fromEntries(COLUMNS.Reservations.map((c) => [c.header, c]));
  assert.deepEqual({ ...res.submitted_at }, { header: 'submitted_at', field: 'submittedMs', type: 'date', readOnly: true });
  assert.deepEqual({ ...res.notify_attempts },
    { header: 'notify_attempts', field: 'notifyAttempts', type: 'number', default: 0 });
  assert.equal(res.checked_in_at.type, 'date');
  assert.equal(res.submitted_ms.type, 'number');
  const log = Object.fromEntries(COLUMNS.Log.map((c) => [c.header, c]));
  assert.equal(log.at.field, 'atMs');
  assert.equal(log.at.type, 'date');
});

test('normalizeEmail trims and lower-cases; null becomes empty', () => {
  assert.equal(SeatCore.normalizeEmail('  Alice@Example.COM '), 'alice@example.com');
  assert.equal(SeatCore.normalizeEmail(null), '');
  assert.equal(SeatCore.normalizeEmail(undefined), '');
});

test('sheetSafeString prefixes non-empty strings with a quote', () => {
  assert.equal(SeatCore.sheetSafeString('=1+1'), "'=1+1");
  assert.equal(SeatCore.sheetSafeString('TRUE'), "'TRUE");
  assert.equal(SeatCore.sheetSafeString('April 5'), "'April 5");
  assert.equal(SeatCore.sheetSafeString('plain'), "'plain");
  assert.equal(SeatCore.sheetSafeString(12), "'12");
  assert.equal(SeatCore.sheetSafeString(''), '');
  assert.equal(SeatCore.sheetSafeString(null), '');
  assert.equal(SeatCore.sheetSafeString(undefined), '');
});

test('validateHeaders lists missing headers; empty when valid', () => {
  assert.deepEqual(SeatCore.validateHeaders(COLUMNS.Config, ['key', 'value']), []);
  assert.deepEqual(SeatCore.validateHeaders(COLUMNS.Config, ['value', 'extra', 'key']), []);
  assert.deepEqual(SeatCore.validateHeaders(COLUMNS.Config, ['key']), ['value']);
  assert.deepEqual(SeatCore.validateHeaders(COLUMNS.Config, [' key ', 'value']), []);
});

const LOG_HEADERS = ['at', 'actor', 'action', 'reservation_id', 'detail'];

test('string columns: blank reads as empty, writes are quote-prefixed', () => {
  const header = ['key', 'value'];
  assert.deepEqual(SeatCore.rowToRecord(COLUMNS.Config, header, ['k', null]), { key: 'k', value: '' });
  assert.deepEqual(SeatCore.rowToRecord(COLUMNS.Config, header, [42, true]), { key: '42', value: 'true' });
  assert.deepEqual(SeatCore.recordToRow(COLUMNS.Config, header, { key: 'k', value: null }), ["'k", '']);
});

test('number columns: blank reads null or default; null writes blank', () => {
  const header = COLUMNS.Reservations.map((c) => c.header);
  const rec = SeatCore.rowToRecord(COLUMNS.Reservations, header, header.map(() => ''));
  assert.equal(rec.submittedMs, null);
  assert.equal(rec.notifyAttempts, 0);
  const rec2 = SeatCore.rowToRecord(COLUMNS.Reservations, header,
    header.map((h) => (h === 'submitted_ms' ? '1700000000123' : h === 'notify_attempts' ? 3 : '')));
  assert.equal(rec2.submittedMs, 1700000000123);
  assert.equal(rec2.notifyAttempts, 3);
  const row = SeatCore.recordToRow(COLUMNS.Reservations, header, { submittedMs: null, notifyAttempts: 2 });
  assert.equal(row[header.indexOf('submitted_ms')], '');
  assert.equal(row[header.indexOf('notify_attempts')], 2);
});

test('date columns round to whole seconds on read and write Date objects', () => {
  const rec = SeatCore.rowToRecord(COLUMNS.Log, LOG_HEADERS, [new Date(1700000000499), 'x', 'y', '', '']);
  assert.equal(rec.atMs, 1700000000000);
  const rec2 = SeatCore.rowToRecord(COLUMNS.Log, LOG_HEADERS, [new Date(1700000000500), 'x', 'y', '', '']);
  assert.equal(rec2.atMs, 1700000001000);
  const rec3 = SeatCore.rowToRecord(COLUMNS.Log, LOG_HEADERS, ['', 'x', 'y', '', '']);
  assert.equal(rec3.atMs, null);
  const row = SeatCore.recordToRow(COLUMNS.Log, LOG_HEADERS, { atMs: 1700000000000, actor: 'system', action: 'A' });
  assert.equal(Object.prototype.toString.call(row[0]), '[object Date]');
  assert.equal(row[0].getTime(), 1700000000000);
  assert.deepEqual(row.slice(1), ["'system", "'A", '', '']);
  const blank = SeatCore.recordToRow(COLUMNS.Log, LOG_HEADERS, { atMs: null });
  assert.equal(blank[0], '');
});

test('readOnly date column is ignored on read and written from its field', () => {
  const header = COLUMNS.Requests.map((c) => c.header);
  const row = header.map(() => '');
  row[header.indexOf('submitted_ms')] = 1700000000123;
  row[header.indexOf('submitted_at')] = new Date(5000);
  const rec = SeatCore.rowToRecord(COLUMNS.Requests, header, row);
  assert.equal(rec.submittedMs, 1700000000123, 'readOnly date does not overwrite the number field');
  const out = SeatCore.recordToRow(COLUMNS.Requests, header, rec);
  assert.equal(out[header.indexOf('submitted_ms')], 1700000000123);
  assert.equal(out[header.indexOf('submitted_at')].getTime(), 1700000000123);
  const out2 = SeatCore.recordToRow(COLUMNS.Requests, header, { submittedMs: null });
  assert.equal(out2[header.indexOf('submitted_at')], '');
});

test('reservation record round-trips through a row', () => {
  const header = COLUMNS.Reservations.map((c) => c.header);
  const record = {
    reservationId: 'r1', slackUser: 'UA', name: 'Alice', status: 'CONFIRMED', submittedMs: 1700000000123,
    createdMs: 1700000001000, confirmedMs: 1700000001000, cancelledMs: null, cancelledBy: '', cancelRequestId: '',
    checkedInMs: 1700000005000, checkedInBy: 'staff@example.com', notifyKind: 'CONFIRMED', notifyStatus: 'SENT',
    notifyAttempts: 1, notifyClaimedMs: null, notifyLastAttemptMs: 1700000002000, notifyError: '',
  };
  const row = SeatCore.recordToRow(COLUMNS.Reservations, header, record);
  // Simulate Sheets: strings lose the leading quote, everything else stays.
  const stored = row.map((v) => (typeof v === 'string' && v.startsWith("'") ? v.slice(1) : v));
  assert.deepEqual(SeatCore.rowToRecord(COLUMNS.Reservations, header, stored), record);
});

test('recordToRow leaves non-spec positions undefined and follows header order', () => {
  const header = ['detail', 'extra1', 'at', 'actor', 'action', 'reservation_id', 'extra2'];
  const row = SeatCore.recordToRow(COLUMNS.Log, header,
    { atMs: 1000, actor: 'a', action: 'B', reservationId: 'r', detail: 'd' });
  assert.equal(row.length, header.length);
  assert.equal(row[0], "'d");
  assert.equal(row[1], undefined);
  assert.equal(row[2].getTime(), 1000);
  assert.deepEqual(row.slice(3, 6), ["'a", "'B", "'r"]);
  assert.equal(row[6], undefined);
  const rec = SeatCore.rowToRecord(COLUMNS.Log, header, ['d', '=SUM(1)', new Date(1000), 'a', 'B', 'r', 'z']);
  assert.deepEqual(rec, { atMs: 1000, actor: 'a', action: 'B', reservationId: 'r', detail: 'd' });
});

test('columnRuns splits around extra columns between and after spec columns', () => {
  assert.deepEqual(SeatCore.columnRuns(COLUMNS.Log, LOG_HEADERS), [{ start: 0, end: 4 }]);
  assert.deepEqual(SeatCore.columnRuns(COLUMNS.Log, ['at', 'actor', 'helper', 'action', 'reservation_id', 'detail', 'x']),
    [{ start: 0, end: 1 }, { start: 3, end: 5 }]);
  assert.deepEqual(SeatCore.columnRuns(COLUMNS.Log, ['x', 'at', 'actor', 'action', 'reservation_id', 'detail', '']),
    [{ start: 1, end: 5 }]);
});

test('core functions do not mutate the header row or record', () => {
  const header = [...LOG_HEADERS, 'extra'];
  const record = { atMs: 1000, actor: 'a', action: 'B', reservationId: 'r', detail: 'd' };
  const hCopy = structuredClone(header);
  const rCopy = structuredClone(record);
  SeatCore.recordToRow(COLUMNS.Log, header, record);
  SeatCore.columnRuns(COLUMNS.Log, header);
  assert.deepEqual(header, hCopy);
  assert.deepEqual(record, rCopy);
});
