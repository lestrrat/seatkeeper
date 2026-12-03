/** Parse connector-owned request rows without modifying their contents. */
var WorkflowIntake = (function () {
  'use strict';

  function userId(value) {
    var raw = String(value == null ? '' : value).trim();
    var mention = /^<@([UW][A-Z0-9]+)>$/.exec(raw);
    if (mention) return mention[1];
    return /^[UW][A-Z0-9]+$/.test(raw) ? raw : null;
  }

  // The connector writes text such as "Dec 3, 2026, 3:07:06 AM". The text names no zone; it is UTC.
  function connectorTime(value) {
    var m = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2}), (\d{4}), (\d{1,2}):(\d\d):(\d\d)\s(AM|PM)$/
      .exec(value);
    if (!m) return null;
    var month = 'JanFebMarAprMayJunJulAugSepOctNovDec'.indexOf(m[1]) / 3;
    var day = Number(m[2]);
    var hour = Number(m[4]);
    if (hour < 1 || hour > 12 || Number(m[5]) > 59 || Number(m[6]) > 59) return null;
    var ms = Date.UTC(Number(m[3]), month, day, hour % 12 + (m[7] === 'PM' ? 12 : 0), Number(m[5]), Number(m[6]));
    // Date.UTC rolls an impossible day such as Feb 30 into the next month.
    return new Date(ms).getUTCDate() === day ? ms : null;
  }

  function timestamp(value) {
    if (Object.prototype.toString.call(value) === '[object Date]') {
      var ms = value.getTime();
      return isFinite(ms) ? ms : null;
    }
    if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
      var parsed = Date.parse(value);
      return isFinite(parsed) ? parsed : null;
    }
    if (typeof value === 'string') return connectorTime(value);
    return null;
  }

  function cellSource(value) {
    var text = Object.prototype.toString.call(value) === '[object Date]' && isFinite(value.getTime())
      ? value.toISOString() : String(value == null ? '' : value);
    return text.slice(0, 300);
  }

  /**
   * One connector row as a request. `error` is '' for a usable row, else a short reason that never repeats cell
   * contents. `source` identifies the row's contents, so a row already processed is recognised after it moves.
   */
  function snapshot(kind, rowNumber, values) {
    var width = kind === 'registration' ? 3 : 2;
    var identity = userId(values[0]);
    var at = timestamp(values[1]);
    var name = kind === 'registration' ? String(values[2] == null ? '' : values[2]).trim() : '';
    var errors = [];
    if (!identity) errors.push('slack_user is not a member ID');
    if (at === null) errors.push('started_at is not a recognised time');
    if (kind === 'registration' && !name) errors.push('name is empty');
    return {
      id: kind + ':' + String(rowNumber).padStart(12, '0'),
      kind: kind,
      source: JSON.stringify([kind].concat(values.slice(0, width).map(cellSource))),
      slackUser: identity || '',
      submittedMs: at,
      name: name,
      error: errors.join('; ')
    };
  }

  function parse(kind, rowNumber, values) {
    if (['registration', 'cancel', 'status'].indexOf(kind) === -1 || !Number.isSafeInteger(rowNumber) || rowNumber < 2) {
      return null;
    }
    var request = snapshot(kind, rowNumber, values);
    return request.error ? null : request;
  }

  return { parse: parse, snapshot: snapshot };
}());
