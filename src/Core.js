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
  var NOTIFY_KIND = keyMirror(['CONFIRMED', 'WAITLISTED', 'PROMOTED', 'CANCELLED', 'STATUS_CONFIRMED',
    'STATUS_WAITLISTED', 'STATUS_CHECKED_IN', 'STATUS_CANCELLED', 'STATUS_NO_REGISTRATION', 'CANCEL_REFUSED']);
  var NOTIFY_STATUS = keyMirror(['PENDING', 'SENDING', 'SENT', 'FAILED']);
  var OUTCOME = keyMirror(['CREATED', 'DUPLICATE', 'CANCELLED', 'ANSWERED', 'REJECTED']);
  var KIND = Object.freeze({ REGISTRATION: 'registration', CANCEL: 'cancel', STATUS: 'status' });

  var TABS = Object.freeze({
    CONFIG: 'Config',
    RESERVATIONS: 'Reservations',
    REQUESTS: 'Requests',
    REPLIES: 'Replies',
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

  // Tabs that only the Slack connector appends to. Their columns are read by position.
  var INTAKE = Object.freeze({
    registration: Object.freeze({ tab: 'Registration requests', headers: Object.freeze(['slack_user', 'started_at',
      'name']) }),
    cancel: Object.freeze({ tab: 'Cancellation requests', headers: Object.freeze(['slack_user', 'started_at']) }),
    status: Object.freeze({ tab: 'Status requests', headers: Object.freeze(['slack_user', 'started_at']) })
  });

  var NOTIFY_COLUMNS = [
    col('notify_kind', 'notifyKind', 'string'),
    col('notify_status', 'notifyStatus', 'string'),
    col('notify_attempts', 'notifyAttempts', 'number', { default: 0 }),
    col('notify_claimed_at', 'notifyClaimedMs', 'date'),
    col('notify_last_attempt_at', 'notifyLastAttemptMs', 'date'),
    col('notify_error', 'notifyError', 'string')
  ];

  var COLUMNS = Object.freeze({
    Config: Object.freeze([
      col('key', 'key', 'string'),
      col('value', 'value', 'string')
    ]),
    Reservations: Object.freeze([
      col('reservation_id', 'reservationId', 'string'),
      col('slack_user', 'slackUser', 'string'),
      col('name', 'name', 'string'),
      col('status', 'status', 'string'),
      col('submitted_ms', 'submittedMs', 'number'),
      col('submitted_at', 'submittedMs', 'date', { readOnly: true }),
      col('created_at', 'createdMs', 'date'),
      col('confirmed_at', 'confirmedMs', 'date'),
      col('cancelled_at', 'cancelledMs', 'date'),
      col('cancelled_by', 'cancelledBy', 'string'),
      col('cancel_request_id', 'cancelRequestId', 'string'),
      col('checked_in_at', 'checkedInMs', 'date'),
      col('checked_in_by', 'checkedInBy', 'string')
    ].concat(NOTIFY_COLUMNS)),
    Requests: Object.freeze([
      col('request_id', 'requestId', 'string'),
      col('kind', 'kind', 'string'),
      col('submitted_ms', 'submittedMs', 'number'),
      col('submitted_at', 'submittedMs', 'date', { readOnly: true }),
      col('slack_user', 'slackUser', 'string'),
      col('name', 'name', 'string'),
      col('processed_at', 'processedMs', 'date'),
      col('outcome', 'outcome', 'string'),
      col('reservation_id', 'reservationId', 'string'),
      col('note', 'note', 'string'),
      col('source', 'source', 'string')
    ]),
    // Status replies share the notification fields with reservations, so one sender serves both. Their key field is
    // reservationId and holds the request ID.
    Replies: Object.freeze([
      col('request_id', 'reservationId', 'string'),
      col('slack_user', 'slackUser', 'string'),
      col('name', 'name', 'string'),
      col('submitted_ms', 'submittedMs', 'number'),
      col('created_at', 'createdMs', 'date')
    ].concat(NOTIFY_COLUMNS)),
    Log: Object.freeze([
      col('at', 'atMs', 'date'),
      col('actor', 'actor', 'string'),
      col('action', 'action', 'string'),
      col('reservation_id', 'reservationId', 'string'),
      col('detail', 'detail', 'string')
    ])
  });

  var LIMITS = Object.freeze({
    SENDING_STALE_MS: 600000,
    SLACK_MIN_INTERVAL_MS: 1800,
    // No new notice is claimed after this much time since execution start.
    SEND_HARD_STOP_MS: 240000,
    SLACK_DEFAULT_RETRY_AFTER_SEC: 60,
    NAME_MAX_LEN: 200,
    ERROR_MAX_LEN: 500,
    SEARCH_MIN_LEN: 2,
    SEARCH_LIMIT: 20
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

  // ====
  // Ordering, request processing, promotion
  // ====

  function copy(obj) {
    var out = {};
    for (var k in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) out[k] = obj[k];
    }
    return out;
  }

  function resetNotify(r, kind) {
    r.notifyKind = kind;
    r.notifyStatus = NOTIFY_STATUS.PENDING;
    r.notifyAttempts = 0;
    r.notifyError = '';
    r.notifyClaimedMs = null;
    r.notifyLastAttemptMs = null;
  }

  function submissionId(x) {
    return x.requestId !== undefined && x.requestId !== null ? x.requestId : x.reservationId;
  }

  function compareSubmissions(a, b) {
    if (a.submittedMs < b.submittedMs) return -1;
    if (a.submittedMs > b.submittedMs) return 1;
    var ia = submissionId(a);
    var ib = submissionId(b);
    if (ia < ib) return -1;
    if (ia > ib) return 1;
    return 0;
  }

  function isOccupying(status) {
    return status === STATUS.CONFIRMED || status === STATUS.CHECKED_IN;
  }

  function isActive(status) {
    return status === STATUS.CONFIRMED || status === STATUS.WAITLISTED || status === STATUS.CHECKED_IN;
  }

  function occupiedCount(reservations) {
    var n = 0;
    for (var i = 0; i < reservations.length; i++) {
      if (isOccupying(reservations[i].status)) n++;
    }
    return n;
  }

  function addDirty(dirtyIds, id) {
    if (dirtyIds.indexOf(id) === -1) dirtyIds.push(id);
  }

  // Promotes in place on `list` (a working copy owned by the caller). Replaces promoted elements with copies.
  function promoteInPlace(list, capacity, nowMs, dirtyIds, events) {
    var occupied = occupiedCount(list);
    while (occupied < capacity) {
      var best = -1;
      for (var i = 0; i < list.length; i++) {
        if (list[i].status !== STATUS.WAITLISTED) continue;
        if (best === -1 || compareSubmissions(list[i], list[best]) < 0) best = i;
      }
      if (best === -1) break;
      var r = copy(list[best]);
      r.status = STATUS.CONFIRMED;
      r.confirmedMs = nowMs;
      resetNotify(r, NOTIFY_KIND.PROMOTED);
      list[best] = r;
      occupied++;
      addDirty(dirtyIds, r.reservationId);
      events.push({ action: 'PROMOTE', reservationId: r.reservationId, detail: '' });
    }
  }

  function promoteWaitlist(reservations, capacity, nowMs) {
    var list = reservations.slice();
    var dirtyIds = [];
    var events = [];
    promoteInPlace(list, capacity, nowMs, dirtyIds, events);
    return { reservations: list, dirtyIds: dirtyIds, events: events };
  }

  function newReservation(request, status, nowMs) {
    var r = {
      reservationId: request.requestId,
      slackUser: request.slackUser,
      name: request.name,
      status: status,
      submittedMs: request.submittedMs,
      createdMs: nowMs,
      confirmedMs: status === STATUS.CONFIRMED ? nowMs : null,
      cancelledMs: null,
      cancelledBy: '',
      cancelRequestId: '',
      checkedInMs: null,
      checkedInBy: ''
    };
    resetNotify(r, status);
    return r;
  }

  function activeReservation(reservations, slackUser) {
    for (var i = 0; i < reservations.length; i++) {
      if (reservations[i].slackUser === slackUser && isActive(reservations[i].status)) return reservations[i];
    }
    return null;
  }

  // The active reservation's status, else CANCELLED when the user ever cancelled, else NO_REGISTRATION.
  function statusFor(reservations, slackUser) {
    var active = activeReservation(reservations, slackUser);
    if (active !== null) return { status: active.status, name: active.name };
    var latest = null;
    for (var i = 0; i < reservations.length; i++) {
      var r = reservations[i];
      if (r.slackUser !== slackUser) continue;
      if (latest === null || compareSubmissions(r, latest) > 0) latest = r;
    }
    if (latest === null) return { status: 'NO_REGISTRATION', name: '' };
    return { status: latest.status, name: latest.name };
  }

  function newReply(request, reservations, nowMs) {
    var found = statusFor(reservations, request.slackUser);
    var reply = {
      reservationId: request.requestId,
      slackUser: request.slackUser,
      name: found.name,
      submittedMs: request.submittedMs,
      createdMs: nowMs
    };
    resetNotify(reply, 'STATUS_' + found.status);
    return reply;
  }

  // A row-number ID is already taken when the ledger holds it, or when a stored record under it came from a different
  // request (rows were deleted or moved). The new request then gets a suffixed ID.
  function freeRequestId(request, ledgerIds, records) {
    var id = request.id;
    for (var n = 2; ; n++) {
      var clash = ledgerIds[id] === true;
      for (var i = 0; i < records.length && !clash; i++) {
        clash = records[i].reservationId === id &&
          (records[i].slackUser !== request.slackUser || records[i].submittedMs !== request.submittedMs);
      }
      if (!clash) return id;
      id = request.id + '~' + n;
    }
  }

  // Registrations and cancellations interleave by start time, so register-then-cancel and cancel-then-register both
  // work within one run. Status requests come last.
  function requestOrder(a, b) {
    if ((a.kind === KIND.STATUS) !== (b.kind === KIND.STATUS)) return a.kind === KIND.STATUS ? 1 : -1;
    if (!a.error !== !b.error) return a.error ? 1 : -1;
    if (!a.error && a.submittedMs !== b.submittedMs) return a.submittedMs - b.submittedMs;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  }

  // The user's CONFIRMED or WAITLISTED reservation made no later than the cancellation request, else -1.
  function cancellableIndex(reservations, slackUser, requestedMs) {
    for (var i = 0; i < reservations.length; i++) {
      var r = reservations[i];
      if (r.slackUser === slackUser && r.submittedMs <= requestedMs &&
          (r.status === STATUS.CONFIRMED || r.status === STATUS.WAITLISTED)) {
        return i;
      }
    }
    return -1;
  }

  function cancelledByRequest(reservations, request) {
    for (var i = 0; i < reservations.length; i++) {
      if (reservations[i].cancelRequestId === request.requestId && reservations[i].slackUser === request.slackUser) {
        return reservations[i];
      }
    }
    return null;
  }

  // Cancels list[idx] and promotes from the waitlist, in place on a working copy.
  function cancelInPlace(list, idx, capacity, cancelledBy, requestId, nowMs, dirtyIds, events) {
    var r = copy(list[idx]);
    r.status = STATUS.CANCELLED;
    r.cancelledMs = nowMs;
    r.cancelledBy = cancelledBy;
    r.cancelRequestId = requestId;
    resetNotify(r, NOTIFY_KIND.CANCELLED);
    list[idx] = r;
    addDirty(dirtyIds, r.reservationId);
    events.push({ action: 'CANCEL', reservationId: r.reservationId, detail: requestId });
    promoteInPlace(list, capacity, nowMs, dirtyIds, events);
  }

  /**
   * state = {reservations, replies, ledger, capacity}. requests = snapshots of connector rows:
   * {id, kind, source, slackUser, submittedMs, name, error}. A request whose source is already in the ledger is
   * skipped. Status requests are processed last.
   */
  function processRequests(state, requests, nowMs) {
    var promoted = promoteWaitlist(state.reservations, state.capacity, nowMs);
    var list = promoted.reservations;
    var dirtyIds = promoted.dirtyIds.slice();
    var events = promoted.events.slice();
    var replies = state.replies.slice();
    var replyDirtyIds = [];
    var ledgerEntries = [];

    var done = {};
    var ledgerIds = {};
    var maxLedgerMs = -Infinity;
    for (var i = 0; i < state.ledger.length; i++) {
      var old = state.ledger[i];
      done[old.source] = true;
      ledgerIds[old.requestId] = true;
      if (old.kind === KIND.REGISTRATION && old.outcome !== OUTCOME.REJECTED && old.submittedMs > maxLedgerMs) {
        maxLedgerMs = old.submittedMs;
      }
    }

    function addReply(request, kind) {
      if (findIndexById(replies, request.requestId) !== -1) return false;
      var reply = newReply(request, list, nowMs);
      if (kind) reply.notifyKind = kind;
      replies.push(reply);
      replyDirtyIds.push(request.requestId);
      return true;
    }

    var ordered = requests.slice().sort(requestOrder);
    for (var j = 0; j < ordered.length; j++) {
      var raw = ordered[j];
      if (done[raw.source] === true) continue;
      done[raw.source] = true;

      var request = copy(raw);
      request.name = cellText(raw.name).slice(0, LIMITS.NAME_MAX_LEN);
      request.requestId = freeRequestId(request, ledgerIds, raw.error ? [] : list.concat(replies));
      ledgerIds[request.requestId] = true;
      var entry = {
        requestId: request.requestId,
        kind: request.kind,
        submittedMs: request.submittedMs,
        slackUser: request.slackUser,
        name: request.name,
        processedMs: nowMs,
        outcome: '',
        reservationId: '',
        note: '',
        source: request.source
      };

      if (request.error) {
        entry.outcome = OUTCOME.REJECTED;
        entry.note = request.error;
        events.push({ action: 'REJECTED', reservationId: '', detail: request.requestId + ': ' + request.error });
      } else if (request.kind === KIND.STATUS) {
        entry.outcome = OUTCOME.ANSWERED;
        if (!addReply(request)) entry.note = 'RECOVERED';
      } else if (request.kind === KIND.CANCEL) {
        var applied = cancelledByRequest(list, request);
        var target = cancellableIndex(list, request.slackUser, request.submittedMs);
        if (applied !== null) {
          entry.outcome = OUTCOME.CANCELLED;
          entry.reservationId = applied.reservationId;
          entry.note = 'RECOVERED';
        } else if (findIndexById(replies, request.requestId) !== -1) {
          entry.outcome = OUTCOME.ANSWERED;
          entry.note = 'RECOVERED';
        } else if (target !== -1) {
          entry.outcome = OUTCOME.CANCELLED;
          entry.reservationId = list[target].reservationId;
          cancelInPlace(list, target, state.capacity, request.slackUser, request.requestId, nowMs, dirtyIds, events);
        } else {
          // Nothing to cancel: answer with the current status.
          entry.outcome = OUTCOME.ANSWERED;
          var current = activeReservation(list, request.slackUser);
          var checkedIn = current !== null && current.status === STATUS.CHECKED_IN;
          addReply(request, checkedIn ? NOTIFY_KIND.CANCEL_REFUSED : '');
        }
      } else {
        var existing = findIndexById(list, request.requestId);
        var active = activeReservation(list, request.slackUser);
        var replied = findIndexById(replies, request.requestId) !== -1;
        if (existing !== -1) {
          entry.outcome = OUTCOME.CREATED;
          entry.reservationId = request.requestId;
          entry.note = 'RECOVERED';
        } else if (replied) {
          // This request was already answered as a duplicate. A reservation under its ID would share the reply's key.
          entry.outcome = OUTCOME.DUPLICATE;
          entry.reservationId = active === null ? '' : active.reservationId;
          entry.note = 'RECOVERED';
        } else if (active !== null) {
          entry.outcome = OUTCOME.DUPLICATE;
          entry.reservationId = active.reservationId;
          addReply(request);
        } else {
          var status = occupiedCount(list) < state.capacity ? STATUS.CONFIRMED : STATUS.WAITLISTED;
          list.push(newReservation(request, status, nowMs));
          addDirty(dirtyIds, request.requestId);
          entry.outcome = OUTCOME.CREATED;
          entry.reservationId = request.requestId;
        }
        if (request.submittedMs < maxLedgerMs) {
          entry.note = entry.note ? entry.note + '; LATE' : 'LATE';
          events.push({ action: 'LATE_ORDER', reservationId: entry.reservationId, detail: request.requestId });
        }
      }
      ledgerEntries.push(entry);
    }

    return {
      reservations: list,
      dirtyIds: dirtyIds,
      replies: replies,
      replyDirtyIds: replyDirtyIds,
      ledgerEntries: ledgerEntries,
      events: events
    };
  }

  // ====
  // Cancellation and check-in
  // ====

  function findIndexById(reservations, reservationId) {
    for (var i = 0; i < reservations.length; i++) {
      if (reservations[i].reservationId === reservationId) return i;
    }
    return -1;
  }

  function cancelReservation(reservations, capacity, reservationId, actorEmail, nowMs) {
    var idx = findIndexById(reservations, reservationId);
    var noop = function (reason) {
      return { result: { ok: false, reason: reason }, reservations: reservations.slice(), dirtyIds: [], events: [] };
    };
    if (idx === -1) return noop('NOT_FOUND');
    if (reservations[idx].status === STATUS.CANCELLED) return noop('ALREADY_CANCELLED');
    if (reservations[idx].status === STATUS.CHECKED_IN) return noop('CHECKED_IN');

    var list = reservations.slice();
    var dirtyIds = [];
    var events = [];
    cancelInPlace(list, idx, capacity, normalizeEmail(actorEmail), '', nowMs, dirtyIds, events);
    var promoted = [];
    for (var i = 0; i < events.length; i++) {
      if (events[i].action === 'PROMOTE') promoted.push(events[i].reservationId);
    }
    return { result: { ok: true, promoted: promoted }, reservations: list, dirtyIds: dirtyIds, events: events };
  }

  function toAttendeeView(r) {
    return {
      reservationId: r.reservationId,
      name: r.name,
      slackUser: r.slackUser,
      status: r.status,
      checkedInAt: isBlank(r.checkedInMs) ? null : new Date(r.checkedInMs).toISOString(),
      checkedInBy: r.checkedInBy
    };
  }

  // What the staff check-in page may see: no Slack member IDs.
  function toStaffView(r) {
    return {
      reservationId: r.reservationId,
      name: r.name,
      status: r.status,
      registeredAt: isBlank(r.submittedMs) ? null : new Date(r.submittedMs).toISOString(),
      checkedInAt: isBlank(r.checkedInMs) ? null : new Date(r.checkedInMs).toISOString(),
      checkedInBy: r.checkedInBy
    };
  }

  // Reservations whose name contains `query`, sorted by name, then registration time.
  function searchRoster(reservations, query) {
    var q = String(query === null || query === undefined ? '' : query).trim().toLowerCase();
    if (q.length < LIMITS.SEARCH_MIN_LEN) return [];
    var matches = reservations.filter(function (r) {
      return String(r.name || '').toLowerCase().indexOf(q) !== -1;
    });
    matches.sort(function (a, b) {
      var x = String(a.name).toLowerCase();
      var y = String(b.name).toLowerCase();
      if (x !== y) return x < y ? -1 : 1;
      return a.submittedMs - b.submittedMs;
    });
    return matches.slice(0, LIMITS.SEARCH_LIMIT).map(toStaffView);
  }

  function checkIn(reservations, reservationId, staffEmail, nowMs) {
    var idx = findIndexById(reservations, reservationId);
    var unchanged = function (result) {
      return { result: result, reservations: reservations.slice(), dirtyIds: [], events: [] };
    };
    if (idx === -1) return unchanged({ ok: false, reason: 'NOT_FOUND' });
    var current = reservations[idx];
    if (current.status === STATUS.CHECKED_IN) {
      return unchanged({ ok: true, alreadyCheckedIn: true, attendee: toAttendeeView(current) });
    }
    if (current.status !== STATUS.CONFIRMED) {
      // WAITLISTED and CANCELLED (and any unexpected status) cannot check in.
      return unchanged({ ok: false, reason: current.status, attendee: toAttendeeView(current) });
    }
    var list = reservations.slice();
    var r = copy(current);
    r.status = STATUS.CHECKED_IN;
    r.checkedInMs = nowMs;
    r.checkedInBy = normalizeEmail(staffEmail);
    list[idx] = r;
    return {
      result: { ok: true, alreadyCheckedIn: false, attendee: toAttendeeView(r) },
      reservations: list,
      dirtyIds: [r.reservationId],
      events: [{ action: 'CHECK_IN', reservationId: r.reservationId, detail: '' }]
    };
  }

  // ====
  // Notifications
  // ====

  function truncateError(error) {
    var s = String(error === null || error === undefined || error === '' ? 'unknown_error' : error);
    return s.slice(0, LIMITS.ERROR_MAX_LEN);
  }

  function isStaleSending(r, nowMs, staleMs) {
    if (r.notifyStatus !== NOTIFY_STATUS.SENDING) return false;
    // A SENDING row without a claim time can never become fresh again, so it counts as stale.
    if (isBlank(r.notifyClaimedMs)) return true;
    return r.notifyClaimedMs <= nowMs - staleMs;
  }

  function claimNotifications(reservations, nowMs, opts) {
    var staleMs = opts.staleMs;
    var limit = opts.limit;
    var eligible = [];
    for (var i = 0; i < reservations.length; i++) {
      var r = reservations[i];
      if (r.notifyStatus === NOTIFY_STATUS.PENDING || isStaleSending(r, nowMs, staleMs)) eligible.push(i);
    }
    eligible.sort(function (a, b) {
      return compareSubmissions(reservations[a], reservations[b]);
    });
    var list = reservations.slice();
    var claims = [];
    var dirtyIds = [];
    for (var j = 0; j < eligible.length && j < limit; j++) {
      var c = copy(list[eligible[j]]);
      c.notifyStatus = NOTIFY_STATUS.SENDING;
      c.notifyClaimedMs = nowMs;
      list[eligible[j]] = c;
      dirtyIds.push(c.reservationId);
      claims.push({ reservationId: c.reservationId, slackUser: c.slackUser, name: c.name, kind: c.notifyKind });
    }
    return { claims: claims, reservations: list, dirtyIds: dirtyIds };
  }

  function recordNotificationResults(reservations, results, nowMs) {
    var list = reservations.slice();
    var dirtyIds = [];
    var events = [];
    for (var i = 0; i < results.length; i++) {
      var res = results[i];
      var idx = findIndexById(list, res.reservationId);
      if (idx === -1) continue;
      var cur = list[idx];
      // State changed meanwhile (cancelled, promoted, requeued, or reclaimed with another kind): ignore.
      if (cur.notifyStatus !== NOTIFY_STATUS.SENDING || cur.notifyKind !== res.kind) continue;
      var r = copy(cur);
      if (res.ok) {
        r.notifyStatus = NOTIFY_STATUS.SENT;
        r.notifyError = '';
      } else {
        r.notifyStatus = NOTIFY_STATUS.FAILED;
        r.notifyError = truncateError(res.error);
        events.push({ action: 'NOTIFY_FAILED', reservationId: r.reservationId, detail: r.notifyError });
      }
      r.notifyAttempts = (Number(r.notifyAttempts) || 0) + 1;
      r.notifyLastAttemptMs = nowMs;
      r.notifyClaimedMs = null;
      list[idx] = r;
      addDirty(dirtyIds, r.reservationId);
    }
    return { reservations: list, dirtyIds: dirtyIds, events: events };
  }

  function failPendingNotifications(reservations, error, nowMs, staleMs) {
    var list = reservations.slice();
    var dirtyIds = [];
    var events = [];
    var message = truncateError(error);
    for (var i = 0; i < list.length; i++) {
      var cur = list[i];
      if (cur.notifyStatus !== NOTIFY_STATUS.PENDING && !isStaleSending(cur, nowMs, staleMs)) continue;
      var r = copy(cur);
      r.notifyStatus = NOTIFY_STATUS.FAILED;
      r.notifyClaimedMs = null;
      r.notifyError = message;
      r.notifyAttempts = (Number(r.notifyAttempts) || 0) + 1;
      r.notifyLastAttemptMs = nowMs;
      list[i] = r;
      dirtyIds.push(r.reservationId);
      events.push({ action: 'NOTIFY_FAILED', reservationId: r.reservationId, detail: message });
    }
    return { reservations: list, dirtyIds: dirtyIds, count: dirtyIds.length, events: events };
  }

  function requeueFailedNotifications(reservations) {
    var list = reservations.slice();
    var dirtyIds = [];
    var events = [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].notifyStatus !== NOTIFY_STATUS.FAILED) continue;
      var r = copy(list[i]);
      r.notifyStatus = NOTIFY_STATUS.PENDING;
      list[i] = r;
      dirtyIds.push(r.reservationId);
      events.push({ action: 'NOTIFY_REQUEUED', reservationId: r.reservationId, detail: '' });
    }
    return { reservations: list, dirtyIds: dirtyIds, count: dirtyIds.length, events: events };
  }

  // ====
  // Slack text and responses
  // ====

  function slackEscape(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  var SEAT_CONFIRMED_LINE = 'Your seat is confirmed. At the door, give your name.';

  var MESSAGE_TEMPLATES = {
    CONFIRMED: {
      title: 'Confirmed: ',
      lines: [
        SEAT_CONFIRMED_LINE,
        'If you cannot attend, contact the organizers so your seat can go to someone on the waitlist.'
      ]
    },
    WAITLISTED: {
      title: 'Waitlisted: ',
      lines: [
        'The event is full and you are on the waitlist. Being on the waitlist does not guarantee admission. ' +
          'We will message you here if a seat opens.'
      ]
    },
    PROMOTED: {
      title: 'Confirmed from waitlist: ',
      lines: ['A seat opened and it is now yours. ' + SEAT_CONFIRMED_LINE]
    },
    CANCELLED: {
      title: 'Cancelled: ',
      lines: ['Your reservation has been cancelled.']
    },
    STATUS_CONFIRMED: { title: 'Status: ', lines: ['Your status is CONFIRMED. ' + SEAT_CONFIRMED_LINE] },
    STATUS_WAITLISTED: {
      title: 'Status: ',
      lines: ['Your status is WAITLISTED. Being on the waitlist does not guarantee admission.']
    },
    STATUS_CHECKED_IN: { title: 'Status: ', lines: ['Your status is CHECKED_IN.'] },
    STATUS_CANCELLED: { title: 'Status: ', lines: ['Your reservation is CANCELLED. You can register again.'] },
    STATUS_NO_REGISTRATION: { title: 'Status: ', lines: ['We have no registration for you.'] },
    CANCEL_REFUSED: { title: 'Not cancelled: ', lines: ['You are already checked in, so you cannot cancel.'] }
  };

  function buildSlackMessage(claim, config) {
    if (!Object.prototype.hasOwnProperty.call(MESSAGE_TEMPLATES, claim.kind)) {
      throw new Error('Unknown notification kind: ' + claim.kind);
    }
    var t = MESSAGE_TEMPLATES[claim.kind];
    var eventName = slackEscape(config.eventName);
    var greeting = claim.name ? 'Hi ' + slackEscape(claim.name) + ',' : 'Hi,';
    var lines = ['*' + t.title + eventName + '*', greeting];
    lines = lines.concat(t.lines);
    lines.push('Event: ' + eventName);
    lines.push('Date: ' + slackEscape(config.eventDate));
    lines.push('Venue: ' + slackEscape(config.eventVenue));
    lines.push('Questions? Contact the event organizers.');
    return { text: lines.join('\n') };
  }

  function headerValue(headers, name) {
    var want = name.toLowerCase();
    for (var k in headers || {}) {
      if (Object.prototype.hasOwnProperty.call(headers, k) && k.toLowerCase() === want) return headers[k];
    }
    return undefined;
  }

  function rateLimited(step, headers) {
    var raw = cellText(headerValue(headers, 'Retry-After'));
    var sec = /^\d+$/.test(raw) ? Number(raw) : 0;
    if (!(sec > 0)) sec = LIMITS.SLACK_DEFAULT_RETRY_AFTER_SEC;
    return { ok: false, rateLimited: true, retryAfterSec: sec, error: step + ': ratelimited retry_after=' + sec + 's' };
  }

  function classifySlackResponse(step, httpCode, headers, bodyText) {
    if (httpCode === 429) return rateLimited(step, headers);
    if (httpCode !== 200) return { ok: false, error: step + ': http_' + httpCode };
    var json;
    try {
      json = JSON.parse(bodyText);
    } catch (e) {
      return { ok: false, error: step + ': bad_response' };
    }
    if (json === null || typeof json !== 'object') return { ok: false, error: step + ': bad_response' };
    if (json.ok !== true) {
      if (json.error === 'ratelimited') return rateLimited(step, headers);
      var result = { ok: false, error: step + ': ' + (json.error || 'unknown_error') };
      if (SLACK_FATAL_ERRORS.indexOf(json.error) !== -1) result.fatal = true;
      return result;
    }
    return { ok: true, data: json };
  }

  function redactSecret(text, secret) {
    var s = String(text === null || text === undefined ? '' : text);
    if (secret === null || secret === undefined || secret === '') return s;
    return s.split(String(secret)).join('[redacted]');
  }

  return {
    STATUS: STATUS,
    NOTIFY_KIND: NOTIFY_KIND,
    NOTIFY_STATUS: NOTIFY_STATUS,
    OUTCOME: OUTCOME,
    KIND: KIND,
    INTAKE: INTAKE,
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
    compareSubmissions: compareSubmissions,
    occupiedCount: occupiedCount,
    promoteWaitlist: promoteWaitlist,
    statusFor: statusFor,
    processRequests: processRequests,
    cancelReservation: cancelReservation,
    checkIn: checkIn,
    toAttendeeView: toAttendeeView,
    toStaffView: toStaffView,
    searchRoster: searchRoster,
    claimNotifications: claimNotifications,
    recordNotificationResults: recordNotificationResults,
    failPendingNotifications: failPendingNotifications,
    requeueFailedNotifications: requeueFailedNotifications,
    slackEscape: slackEscape,
    buildSlackMessage: buildSlackMessage,
    classifySlackResponse: classifySlackResponse,
    redactSecret: redactSecret
  };
})();

if (typeof module !== 'undefined') module.exports = SeatCore;
