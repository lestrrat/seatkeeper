/**
 * Service: locked operations. All functions are private. Actor strings are 'system' for the timer, else the
 * owner's email. Sheet writes happen only inside withScriptLock_; Slack calls happen only outside it.
 */

var LOCK_MS_ = { TRIGGER: 30000, INTERACTIVE: 15000 };

function withScriptLock_(timeoutMs, fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(timeoutMs)) throw new Error('LOCK_BUSY');
  try {
    return fn();
  } finally {
    try {
      SpreadsheetApp.flush();
    } finally {
      lock.releaseLock();
    }
  }
}

// Like withScriptLock_, but tries to take the lock up to `tries` times before throwing LOCK_BUSY. A LOCK_BUSY thrown
// after fn started is never retried.
function withScriptLockTries_(timeoutMs, tries, fn) {
  var started = false;
  for (var i = 1; ; i++) {
    try {
      return withScriptLock_(timeoutMs, function () {
        started = true;
        return fn();
      });
    } catch (e) {
      if (started || i >= tries || !e || e.message !== 'LOCK_BUSY') throw e;
    }
  }
}

function processPending_(actor) {
  return withScriptLock_(LOCK_MS_.TRIGGER, function () {
    var ss = openSpreadsheet_();
    var config = readConfig_(ss);
    var reservations = readTable_(ss, SeatCore.TABS.RESERVATIONS);
    var replies = readTable_(ss, SeatCore.TABS.REPLIES);
    var ledger = readTable_(ss, SeatCore.TABS.REQUESTS).records;
    var nowMs = nowMs_();
    // Read status, then cancellation, then registration rows: a registration appended before a later request is then
    // always in this snapshot.
    var statusRequests = readRequests_(ss, SeatCore.KIND.STATUS);
    var cancelRequests = readRequests_(ss, SeatCore.KIND.CANCEL);
    var requests = readRequests_(ss, SeatCore.KIND.REGISTRATION).concat(cancelRequests, statusRequests);
    var out = SeatCore.processRequests(
      { reservations: reservations.records, replies: replies.records, ledger: ledger, capacity: config.capacity },
      requests, nowMs);
    // Reservations, then replies, become durable before ledger rows (see RECOVERED in processRequests).
    writeDirty_(reservations, out.reservations, out.dirtyIds);
    SpreadsheetApp.flush();
    writeDirty_(replies, out.replies, out.replyDirtyIds);
    SpreadsheetApp.flush();
    appendRecords_(ss, SeatCore.TABS.REQUESTS, out.ledgerEntries);
    appendLog_(ss, actor, out.events, nowMs);
    var counts = { created: 0, duplicates: 0, cancelled: 0, answered: 0, rejected: 0 };
    var keys = {
      CREATED: 'created', DUPLICATE: 'duplicates', CANCELLED: 'cancelled', ANSWERED: 'answered', REJECTED: 'rejected'
    };
    out.ledgerEntries.forEach(function (e) { counts[keys[e.outcome]]++; });
    return counts;
  });
}

// Reservation notices and status replies, read together so one sender serves both.
function readOutbox_(ss) {
  var reservations = readTable_(ss, SeatCore.TABS.RESERVATIONS);
  var replies = readTable_(ss, SeatCore.TABS.REPLIES);
  return { tables: [reservations, replies], records: reservations.records.concat(replies.records) };
}

// `records` is the outbox list with the same order and length as outbox.records.
function writeOutbox_(outbox, records, dirtyIds) {
  var offset = 0;
  outbox.tables.forEach(function (table) {
    var part = records.slice(offset, offset + table.records.length);
    offset += table.records.length;
    writeDirty_(table, part, dirtyIds);
  });
}

function sendPendingNotifications_(execStartMs) {
  var L = SeatCore.LIMITS;
  var startMs = execStartMs === undefined || execStartMs === null ? clockMs_() : execStartMs;
  var totals = { sent: 0, failed: 0 };

  // Lock-free pre-check. Step A.3 below stays the authoritative check.
  if (clockMs_() < Number(getProp_('SLACK_SENDER_UNTIL_MS') || 0)) return totals;

  var token = getSlackToken_();
  var holdsLease = false;
  var lastLookupStartMs = null;
  var pending = null;
  var fatalError = null;

  // Step A: one lock hold. Records `pending`, then claims the next row. Returns {claim, config} or null for END.
  function stepA() {
    var ss = openSpreadsheet_();
    var nowMs = nowMs_();
    var outbox = readOutbox_(ss);
    var records = outbox.records;

    // 1. Record the previous notice's result.
    if (pending !== null) {
      var rec = SeatCore.recordNotificationResults(records, [pending], nowMs);
      writeOutbox_(outbox, rec.reservations, rec.dirtyIds);
      appendLog_(ss, 'system', rec.events, nowMs);
      if (rec.dirtyIds.length) {
        if (pending.ok) totals.sent++;
        else totals.failed++;
      }
      records = rec.reservations;
      pending = null;
    }

    // 2. A token-level Slack error fails the rest without further calls.
    if (fatalError !== null) {
      failAll(ss, outbox, records, fatalError, nowMs);
      return null;
    }

    // 3. Another run holds the send lease.
    var lease = Number(getProp_('SLACK_SENDER_UNTIL_MS') || 0);
    if (!holdsLease && clockMs_() < lease) return null;

    // 4. No token: fail every pending notice before any claim.
    if (token === null) {
      failAll(ss, outbox, records, 'token_missing', nowMs);
      return null;
    }

    // 5. Hard stop: claim nothing new late in the execution.
    if (clockMs_() - startMs >= L.SEND_HARD_STOP_MS) return null;

    // 6. Slack rate-limit backoff.
    if (clockMs_() < Number(getProp_('SLACK_RETRY_AFTER_MS') || 0)) {
      console.warn('Slack backoff active');
      return null;
    }

    // 7. Config errors propagate; step 1's write is flushed by withScriptLock_.
    var config = readConfig_(ss);

    // 8. Claim exactly one row and take or renew the lease.
    var c = SeatCore.claimNotifications(records, nowMs, { staleMs: L.SENDING_STALE_MS, limit: 1 });
    if (c.claims.length === 0) return null;
    writeOutbox_(outbox, c.reservations, c.dirtyIds);
    setProp_('SLACK_SENDER_UNTIL_MS', String(clockMs_() + L.SENDING_STALE_MS));
    holdsLease = true;
    return { claim: c.claims[0], config: config };
  }

  function failAll(ss, outbox, records, error, nowMs) {
    var f = SeatCore.failPendingNotifications(records, error, nowMs, L.SENDING_STALE_MS);
    writeOutbox_(outbox, f.reservations, f.dirtyIds);
    appendLog_(ss, 'system', f.events, nowMs);
    totals.failed += f.count;
  }

  try {
    for (;;) {
      var step;
      if (pending === null) {
        step = withScriptLock_(LOCK_MS_.TRIGGER, stepA);
      } else {
        // Giving up here would cost a duplicate DM, so the record step waits longer and retries once.
        step = withScriptLockTries_(LOCK_MS_.TRIGGER, 2, stepA);
      }
      if (step === null) break;

      // Step B: no lock held.
      if (lastLookupStartMs !== null) {
        var wait = L.SLACK_MIN_INTERVAL_MS - (clockMs_() - lastLookupStartMs);
        if (wait > 0) Utilities.sleep(wait);
      }
      lastLookupStartMs = clockMs_();
      var claim = step.claim;
      var r = sendSlackDm_(token, claim.slackUser, SeatCore.buildSlackMessage(claim, step.config).text);
      pending = { reservationId: claim.reservationId, kind: claim.kind, ok: r.ok, error: r.error };
      if (r.rateLimited) {
        var until = Math.max(Number(getProp_('SLACK_RETRY_AFTER_MS') || 0), clockMs_() + r.retryAfterSec * 1000);
        setProp_('SLACK_RETRY_AFTER_MS', String(until));
      }
      if (r.fatal) fatalError = r.error;
    }
  } finally {
    // Best-effort and without the lock: only the lease holder writes an unexpired lease value.
    if (holdsLease) {
      try {
        setProp_('SLACK_SENDER_UNTIL_MS', '0');
      } catch (ignored) {
        // A killed or failing run's lease expires after SENDING_STALE_MS.
      }
    }
  }
  return totals;
}

function logScheduledError_(e) {
  var token = null;
  try {
    token = getSlackToken_();
  } catch (ignored) {
    // Redaction is defensive; a Properties failure must not hide the original error.
  }
  var message = SeatCore.redactSecret(e && e.message !== undefined ? e.message : String(e), token);
  console.error('Seatkeeper run failed: ' + message);
  try {
    withScriptLock_(LOCK_MS_.INTERACTIVE, function () {
      appendLog_(openSpreadsheet_(), 'system', [{ action: 'ERROR', reservationId: '', detail: message }], nowMs_());
    });
  } catch (ignored) {
    // The ERROR log write is best-effort.
  }
}

function runScheduled_(execStartMs) {
  var firstError = null;

  function handle(e) {
    if (e && e.message === 'LOCK_BUSY') {
      console.warn('Seatkeeper: lock busy; a later run retries.');
      return;
    }
    logScheduledError_(e);
    if (firstError === null) firstError = e;
  }

  try {
    processPending_('system');
  } catch (e) {
    handle(e);
  }

  try {
    sendPendingNotifications_(execStartMs);
  } catch (e) {
    handle(e);
  }

  if (firstError !== null) throw firstError;
}

function cancel_(reservationId, actor) {
  return withScriptLock_(LOCK_MS_.INTERACTIVE, function () {
    var ss = openSpreadsheet_();
    var config = readConfig_(ss);
    var table = readTable_(ss, SeatCore.TABS.RESERVATIONS);
    var nowMs = nowMs_();
    var out = SeatCore.cancelReservation(table.records, config.capacity, reservationId, actor, nowMs);
    writeDirty_(table, out.reservations, out.dirtyIds);
    appendLog_(ss, actor, out.events, nowMs);
    return out.result;
  });
}

function requeueFailed_(actor) {
  return withScriptLock_(LOCK_MS_.INTERACTIVE, function () {
    var ss = openSpreadsheet_();
    var outbox = readOutbox_(ss);
    var nowMs = nowMs_();
    var out = SeatCore.requeueFailedNotifications(outbox.records);
    writeOutbox_(outbox, out.reservations, out.dirtyIds);
    appendLog_(ss, actor, out.events, nowMs);
    return out.count;
  });
}

function checkIn_(reservationId, staffEmail) {
  return withScriptLock_(LOCK_MS_.INTERACTIVE, function () {
    var ss = openSpreadsheet_();
    var table = readTable_(ss, SeatCore.TABS.RESERVATIONS);
    var nowMs = nowMs_();
    var out = SeatCore.checkIn(table.records, reservationId, staffEmail, nowMs);
    writeDirty_(table, out.reservations, out.dirtyIds);
    appendLog_(ss, SeatCore.normalizeEmail(staffEmail), out.events, nowMs);
    return out.result;
  });
}
