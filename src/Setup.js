/**
 * Setup: idempotent creation of tabs, headers, defaults, protections, and the timer. setup() in Entry.js applies the
 * owner guard first. Setup never reads, writes, or logs SLACK_BOT_TOKEN.
 */

var CONFIG_DEFAULTS_ = [
  ['event_name', 'Example event'],
  ['event_date', 'YYYY-MM-DD HH:MM'],
  ['event_venue', 'Example venue'],
  ['capacity', '10']
];

var SETUP_TRIGGER_HANDLERS_ = ['onTimerTrigger'];

function setupImpl_() {
  // 1. Spreadsheet.
  var ssId = getProp_('SPREADSHEET_ID');
  var ss = ssId ? SpreadsheetApp.openById(ssId) : SpreadsheetApp.getActiveSpreadsheet();
  setProp_('SPREADSHEET_ID', ss.getId());
  var owner = SeatCore.normalizeEmail(getProp_('OWNER_EMAIL'));

  // 2. The connector writes start times in UTC, so a time cell that Sheets converts to a date reads correctly.
  ss.setSpreadsheetTimeZone('Etc/UTC');

  // 3. Sheet structure and defaults, under the lock.
  withScriptLock_(LOCK_MS_.TRIGGER, function () {
    var tabs = [SeatCore.TABS.CONFIG, SeatCore.TABS.RESERVATIONS, SeatCore.TABS.REQUESTS, SeatCore.TABS.REPLIES,
      SeatCore.TABS.LOG];
    for (var i = 0; i < tabs.length; i++) ensureTab_(ss, tabs[i]);
    ensureIntakeTab_(ss, SeatCore.KIND.REGISTRATION);
    ensureIntakeTab_(ss, SeatCore.KIND.CANCEL);
    ensureIntakeTab_(ss, SeatCore.KIND.STATUS);
    ensureConfigDefaults_(ss);
    ensureProtections_(ss);
    ensureFailedHighlight_(ss, SeatCore.TABS.RESERVATIONS);
    ensureFailedHighlight_(ss, SeatCore.TABS.REPLIES);
  });

  // 4. Timer.
  ensureTriggers_();

  // 5. Log and return the URL.
  withScriptLock_(LOCK_MS_.TRIGGER, function () {
    appendLog_(ss, owner || 'system', [{ action: 'SETUP', reservationId: '', detail: '' }], nowMs_());
  });
  return { sheetUrl: ss.getUrl() };
}

// Creates a connector tab with its header row only. No formatting: Slack appends after the last formatted cell. An
// existing tab with content is checked, never changed.
function ensureIntakeTab_(ss, kind) {
  var intake = SeatCore.INTAKE[kind];
  var sheet = ss.getSheetByName(intake.tab) || ss.insertSheet(intake.tab);
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, intake.headers.length).setValues([intake.headers.slice()]);
    return;
  }
  readRequests_(ss, kind);
}

function headerIndex_(headerRow, header) {
  for (var i = 0; i < headerRow.length; i++) {
    if (String(headerRow[i] === null || headerRow[i] === undefined ? '' : headerRow[i]).trim() === header) return i;
  }
  return -1;
}

function ensureTab_(ss, tabName) {
  var columns = SeatCore.COLUMNS[tabName];
  var sheet = ss.getSheetByName(tabName) || ss.insertSheet(tabName);
  var lastCol = sheet.getLastColumn();
  var headerRow = lastCol > 0 ? sheet.getRange(1, 1, 1, lastCol).getValues()[0] : [];
  var hasHeader = headerRow.some(function (h) { return String(h).trim() !== ''; });
  if (!hasHeader) {
    var headers = columns.map(function (c) { return c.header; });
    sheet.getRange(1, 1, 1, headers.length).setValues([headers.map(SeatCore.sheetSafeString)]);
    headerRow = headers;
  } else {
    var missing = SeatCore.validateHeaders(columns, headerRow);
    if (missing.length) {
      sheet.getRange(1, lastCol + 1, 1, missing.length).setValues([missing.map(SeatCore.sheetSafeString)]);
      headerRow = headerRow.concat(missing);
    }
  }
  sheet.setFrozenRows(1);
  var dataRows = Math.max(1, sheet.getMaxRows() - 1);
  for (var i = 0; i < columns.length; i++) {
    var spec = columns[i];
    var format = null;
    if (spec.header === 'submitted_ms') format = '0';
    else if (spec.type === 'date') format = 'yyyy-mm-dd hh:mm:ss';
    if (format === null) continue;
    var col = headerIndex_(headerRow, spec.header) + 1;
    sheet.getRange(2, col, dataRows, 1).setNumberFormat(format);
  }
  return sheet;
}

function ensureConfigDefaults_(ss) {
  var present = {};
  var records = readTable_(ss, SeatCore.TABS.CONFIG).records;
  for (var i = 0; i < records.length; i++) present[String(records[i].key).trim()] = true;
  var add = [];
  for (var j = 0; j < CONFIG_DEFAULTS_.length; j++) {
    if (!present[CONFIG_DEFAULTS_[j][0]]) add.push({ key: CONFIG_DEFAULTS_[j][0], value: CONFIG_DEFAULTS_[j][1] });
  }
  appendRecords_(ss, SeatCore.TABS.CONFIG, add);
}

function ensureProtections_(ss) {
  var tabs = [SeatCore.TABS.RESERVATIONS, SeatCore.TABS.REQUESTS, SeatCore.TABS.REPLIES, SeatCore.TABS.LOG];
  for (var i = 0; i < tabs.length; i++) {
    var sheet = ss.getSheetByName(tabs[i]);
    if (sheet.getProtections(SpreadsheetApp.ProtectionType.SHEET).length === 0) {
      sheet.protect().setWarningOnly(true);
    }
  }
}

function ensureFailedHighlight_(ss, tabName) {
  var sheet = ss.getSheetByName(tabName);
  var rules = sheet.getConditionalFormatRules();
  for (var i = 0; i < rules.length; i++) {
    var cond = rules[i].getBooleanCondition();
    if (cond && cond.getCriteriaType() === SpreadsheetApp.BooleanCriteria.TEXT_EQUAL_TO &&
        String(cond.getCriteriaValues()[0]) === SeatCore.NOTIFY_STATUS.FAILED) {
      return;
    }
  }
  var lastCol = sheet.getLastColumn();
  var headerRow = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  var col = headerIndex_(headerRow, 'notify_status') + 1;
  var range = sheet.getRange(2, col, Math.max(1, sheet.getMaxRows() - 1), 1);
  var rule = SpreadsheetApp.newConditionalFormatRule()
    .whenTextEqualTo(SeatCore.NOTIFY_STATUS.FAILED)
    .setBackground('#f4cccc')
    .setRanges([range])
    .build();
  sheet.setConditionalFormatRules(rules.concat([rule]));
}

function ensureTriggers_() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (SETUP_TRIGGER_HANDLERS_.indexOf(triggers[i].getHandlerFunction()) !== -1) ScriptApp.deleteTrigger(triggers[i]);
  }
  ScriptApp.newTrigger('onTimerTrigger').timeBased().everyMinutes(5).create();
}
