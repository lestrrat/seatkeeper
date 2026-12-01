/**
 * SeatCore: all Seatkeeper decision logic. Pure JavaScript with no Apps Script globals and no clock access; time
 * arrives as a nowMs parameter. Functions never mutate their inputs.
 */
var SeatCore = (function () {
  'use strict';

  // ====
  // Constants
  // ====

  function keyMirror(keys) {
    var out = {};
    for (var i = 0; i < keys.length; i++) out[keys[i]] = keys[i];
    return Object.freeze(out);
  }

  var STATUS = keyMirror(['CONFIRMED', 'WAITLISTED', 'CANCELLED', 'CHECKED_IN']);
  var NOTIFY_KIND = keyMirror(['CONFIRMED', 'WAITLISTED', 'PROMOTED', 'CANCELLED']);
  var NOTIFY_STATUS = keyMirror(['PENDING', 'SENDING', 'SENT', 'FAILED']);
  var OUTCOME = keyMirror(['CREATED', 'DUPLICATE', 'REJECTED']);
  var ROLE = keyMirror(['STAFF', 'ORGANIZER']);

  var TABS = Object.freeze({
    CONFIG: 'Config',
    RESERVATIONS: 'Reservations',
    RESPONSES: 'Responses',
    STAFF: 'Staff',
    LOG: 'Log'
  });

  function col(header, field, type, extra) {
    var spec = { header: header, field: field, type: type };
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) spec[k] = extra[k];
      }
    }
    return Object.freeze(spec);
  }

  var COLUMNS = Object.freeze({
    Config: Object.freeze([
      col('key', 'key', 'string'),
      col('value', 'value', 'string')
    ]),
    Reservations: Object.freeze([
      col('reservation_id', 'reservationId', 'string'),
      col('email', 'email', 'string'),
      col('name', 'name', 'string'),
      col('status', 'status', 'string'),
      col('submitted_ms', 'submittedMs', 'number'),
      col('submitted_at', 'submittedMs', 'date', { readOnly: true }),
      col('created_at', 'createdMs', 'date'),
      col('confirmed_at', 'confirmedMs', 'date'),
      col('cancelled_at', 'cancelledMs', 'date'),
      col('cancelled_by', 'cancelledBy', 'string'),
      col('checked_in_at', 'checkedInMs', 'date'),
      col('checked_in_by', 'checkedInBy', 'string'),
      col('notify_kind', 'notifyKind', 'string'),
      col('notify_status', 'notifyStatus', 'string'),
      col('notify_attempts', 'notifyAttempts', 'number', { default: 0 }),
      col('notify_claimed_at', 'notifyClaimedMs', 'date'),
      col('notify_last_attempt_at', 'notifyLastAttemptMs', 'date'),
      col('notify_error', 'notifyError', 'string')
    ]),
    Responses: Object.freeze([
      col('response_id', 'responseId', 'string'),
      col('submitted_ms', 'submittedMs', 'number'),
      col('submitted_at', 'submittedMs', 'date', { readOnly: true }),
      col('email', 'email', 'string'),
      col('name', 'name', 'string'),
      col('processed_at', 'processedMs', 'date'),
      col('outcome', 'outcome', 'string'),
      col('reservation_id', 'reservationId', 'string'),
      col('note', 'note', 'string')
    ]),
    Staff: Object.freeze([
      col('email', 'email', 'string'),
      col('role', 'role', 'string'),
      col('note', 'note', 'string')
    ]),
    Log: Object.freeze([
      col('at', 'atMs', 'date'),
      col('actor', 'actor', 'string'),
      col('action', 'action', 'string'),
      col('reservation_id', 'reservationId', 'string'),
      col('detail', 'detail', 'string')
    ])
  });

  var LIMITS = Object.freeze({
    SETTLE_MS: 3000,
    SENDING_STALE_MS: 600000,
    SLACK_MIN_INTERVAL_MS: 1800,
    // No new notice is claimed after this much time since execution start.
    SEND_HARD_STOP_MS: 240000,
    INGEST_THROTTLE_MS: 30000,
    SLACK_DEFAULT_RETRY_AFTER_SEC: 60,
    SEARCH_MIN_LEN: 2,
    SEARCH_LIMIT: 20,
    NAME_MAX_LEN: 200,
    ERROR_MAX_LEN: 500
  });

  var SLACK_FATAL_ERRORS = Object.freeze([
    'invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive', 'missing_scope'
  ]);

  // ====
  // Small helpers
  // ====

  function isDate(v) {
    return Object.prototype.toString.call(v) === '[object Date]';
  }

  function isBlank(v) {
    return v === '' || v === null || v === undefined;
  }

  function cellText(v) {
    return String(v === null || v === undefined ? '' : v).trim();
  }

  function headerKey(h) {
    return cellText(h);
  }

  function headerIndexMap(headerRow) {
    var map = {};
    for (var i = 0; i < headerRow.length; i++) {
      var h = headerKey(headerRow[i]);
      if (h !== '' && !Object.prototype.hasOwnProperty.call(map, h)) map[h] = i;
    }
    return map;
  }

  function roundToSecond(ms) {
    return Math.round(ms / 1000) * 1000;
  }

  // ====
  // Records and columns
  // ====

  function normalizeEmail(v) {
    return String(v === null || v === undefined ? '' : v).trim().toLowerCase();
  }

  function sheetSafeString(v) {
    var s = String(v === null || v === undefined ? '' : v);
    if (s === '') return '';
    return "'" + s;
  }

  function validateHeaders(columns, headerRow) {
    var map = headerIndexMap(headerRow);
    var missing = [];
    for (var i = 0; i < columns.length; i++) {
      var h = columns[i].header;
      if (!Object.prototype.hasOwnProperty.call(map, h) && missing.indexOf(h) === -1) missing.push(h);
    }
    return missing;
  }

  function readCell(spec, v) {
    if (spec.type === 'string') {
      return isBlank(v) ? '' : String(v);
    }
    if (spec.type === 'number') {
      if (isBlank(v)) return spec.default === undefined ? null : spec.default;
      return Number(v);
    }
    if (spec.type === 'date') {
      if (isBlank(v)) return null;
      if (isDate(v)) return roundToSecond(v.getTime());
      if (typeof v === 'number' && isFinite(v)) return roundToSecond(v);
      return null;
    }
    throw new Error('Unknown column type: ' + spec.type);
  }

  function writeCell(spec, v) {
    if (spec.type === 'string') return sheetSafeString(v);
    if (spec.type === 'number') return isBlank(v) ? '' : Number(v);
    if (spec.type === 'date') return isBlank(v) ? '' : new Date(v);
    throw new Error('Unknown column type: ' + spec.type);
  }

  function rowToRecord(columns, headerRow, row) {
    var map = headerIndexMap(headerRow);
    var record = {};
    for (var i = 0; i < columns.length; i++) {
      var spec = columns[i];
      if (spec.readOnly) continue;
      var idx = map[spec.header];
      var v = idx === undefined || !row ? '' : row[idx];
      record[spec.field] = readCell(spec, v);
    }
    return record;
  }

  function recordToRow(columns, headerRow, record) {
    var map = headerIndexMap(headerRow);
    var row = new Array(headerRow.length);
    for (var i = 0; i < row.length; i++) row[i] = undefined;
    for (var j = 0; j < columns.length; j++) {
      var spec = columns[j];
      var idx = map[spec.header];
      if (idx === undefined) continue;
      row[idx] = writeCell(spec, record[spec.field]);
    }
    return row;
  }

  function columnRuns(columns, headerRow) {
    var specHeaders = {};
    for (var i = 0; i < columns.length; i++) specHeaders[columns[i].header] = true;
    var map = headerIndexMap(headerRow);
    var runs = [];
    var start = -1;
    for (var c = 0; c < headerRow.length; c++) {
      var h = headerKey(headerRow[c]);
      // Only the first occurrence of a header is a spec column; duplicates are treated as extra columns.
      var isSpec = specHeaders[h] === true && map[h] === c;
      if (isSpec && start === -1) start = c;
      if (!isSpec && start !== -1) {
        runs.push({ start: start, end: c - 1 });
        start = -1;
      }
    }
    if (start !== -1) runs.push({ start: start, end: headerRow.length - 1 });
    return runs;
  }

  // ====
  // Config, staff, roles
  // ====

  var CONFIG_KEYS = {
    event_name: 'eventName',
    event_date: 'eventDate',
    event_venue: 'eventVenue',
    capacity: 'capacity'
  };

  function parseConfig(rows) {
    var problems = [];
    var header = rows && rows.length ? rows[0].map(cellText) : [];
    var missing = validateHeaders(COLUMNS.Config, header);
    if (missing.length) {
      throw new Error('Sheet "' + TABS.CONFIG + '" is missing columns: ' + missing.join(', ') + '. Run setup.');
    }
    var keyIdx = header.indexOf('key');
    var valueIdx = header.indexOf('value');

    var values = {};
    for (var r = 1; r < rows.length; r++) {
      var key = cellText(rows[r][keyIdx]);
      if (!Object.prototype.hasOwnProperty.call(CONFIG_KEYS, key)) continue;
      // First row for a key wins; later duplicates are ignored.
      if (Object.prototype.hasOwnProperty.call(values, key)) continue;
      values[key] = cellText(rows[r][valueIdx]);
    }

    var textKeys = ['event_name', 'event_date', 'event_venue'];
    for (var i = 0; i < textKeys.length; i++) {
      if (!values[textKeys[i]]) problems.push(textKeys[i] + ' is required');
    }
    var capText = values.capacity === undefined ? '' : values.capacity;
    var capacity = null;
    if (!/^\d+$/.test(capText)) {
      problems.push('capacity must be a whole number >= 0 (got "' + capText + '")');
    } else {
      capacity = Number(capText);
    }
    if (problems.length) throw new Error('Config: ' + problems.join('; '));
    return {
      eventName: values.event_name,
      eventDate: values.event_date,
      eventVenue: values.event_venue,
      capacity: capacity
    };
  }

  function parseStaff(records) {
    var staff = [];
    var organizers = [];
    for (var i = 0; i < (records || []).length; i++) {
      var email = normalizeEmail(records[i].email);
      if (email === '') continue;
      var role = cellText(records[i].role).toUpperCase();
      if (role === ROLE.ORGANIZER) {
        if (organizers.indexOf(email) === -1) organizers.push(email);
      } else if (role === ROLE.STAFF) {
        if (staff.indexOf(email) === -1) staff.push(email);
      }
    }
    return { staff: staff, organizers: organizers };
  }

  function resolveRole(email, staffInfo, ownerEmail) {
    var e = normalizeEmail(email);
    if (e === '') return null;
    var owner = normalizeEmail(ownerEmail);
    var info = staffInfo || { staff: [], organizers: [] };
    if (owner !== '' && e === owner) return ROLE.ORGANIZER;
    if ((info.organizers || []).indexOf(e) !== -1) return ROLE.ORGANIZER;
    if ((info.staff || []).indexOf(e) !== -1) return ROLE.STAFF;
    return null;
  }

  return {
    STATUS: STATUS,
    NOTIFY_KIND: NOTIFY_KIND,
    NOTIFY_STATUS: NOTIFY_STATUS,
    OUTCOME: OUTCOME,
    ROLE: ROLE,
    TABS: TABS,
    COLUMNS: COLUMNS,
    LIMITS: LIMITS,
    SLACK_FATAL_ERRORS: SLACK_FATAL_ERRORS,
    normalizeEmail: normalizeEmail,
    sheetSafeString: sheetSafeString,
    validateHeaders: validateHeaders,
    rowToRecord: rowToRecord,
    recordToRow: recordToRow,
    columnRuns: columnRuns,
    parseConfig: parseConfig,
    parseStaff: parseStaff,
    resolveRole: resolveRole
  };
})();

if (typeof module !== 'undefined') module.exports = SeatCore;
