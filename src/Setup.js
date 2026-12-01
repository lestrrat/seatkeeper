/**
 * Setup: idempotent creation of tabs, headers, defaults, protections, the Form, and triggers. setup() in Entry.js
 * applies the owner guard first. Setup never reads, writes, or logs SLACK_BOT_TOKEN.
 */

var CONFIG_DEFAULTS_ = [
  ['event_name', 'Example event'],
  ['event_date', 'YYYY-MM-DD HH:MM'],
  ['event_venue', 'Example venue'],
  ['capacity', '10']
];

var FORM_DESCRIPTION_TAIL_ = 'Submitting this form does not guarantee a seat. You will get a Slack message from the ' +
  'Seatkeeper app. Only a confirmation message guarantees admission.';

var FORM_CONFIRMATION_ = 'Thanks, we received your registration. You will get a Slack message saying whether you ' +
  'have a seat or are on the waitlist. Only a confirmation message guarantees admission.';

var SETUP_TRIGGER_HANDLERS_ = ['onFormSubmitTrigger', 'onTimerTrigger'];

function setupImpl_() {
  // 1. Spreadsheet.
  var ssId = getProp_('SPREADSHEET_ID');
  var ss = ssId ? SpreadsheetApp.openById(ssId) : SpreadsheetApp.getActiveSpreadsheet();
  setProp_('SPREADSHEET_ID', ss.getId());
  var owner = SeatCore.normalizeEmail(getProp_('OWNER_EMAIL'));

  // 2-5. Sheet structure and defaults, under the lock.
  withScriptLock_(LOCK_MS_.TRIGGER, function () {
    var tabs = [SeatCore.TABS.CONFIG, SeatCore.TABS.RESERVATIONS, SeatCore.TABS.RESPONSES, SeatCore.TABS.STAFF,
      SeatCore.TABS.LOG];
    for (var i = 0; i < tabs.length; i++) ensureTab_(ss, tabs[i]);
    ensureConfigDefaults_(ss);
    ensureOwnerStaff_(ss, owner);
    ensureProtections_(ss);
    ensureFailedHighlight_(ss);
  });

  // 6-7. Form and triggers, outside the lock. Config is read after step 3 added any missing keys.
  var config = readConfig_(ss);
  var form = ensureForm_(config);
  ensureTriggers_(form.getId());

  // 8. Log and return URLs.
  withScriptLock_(LOCK_MS_.TRIGGER, function () {
    appendLog_(ss, owner || 'system', [{ action: 'SETUP', reservationId: '', detail: '' }], nowMs_());
  });
  var url = form.getPublishedUrl();
  return { formUrl: url, shortFormUrl: form.shortenFormUrl(url), sheetUrl: ss.getUrl() };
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

function ensureOwnerStaff_(ss, owner) {
  if (!owner) return;
  var records = readTable_(ss, SeatCore.TABS.STAFF).records;
  for (var i = 0; i < records.length; i++) {
    if (SeatCore.normalizeEmail(records[i].email) === owner) return;
  }
  appendRecords_(ss, SeatCore.TABS.STAFF, [{ email: owner, role: SeatCore.ROLE.ORGANIZER, note: 'owner' }]);
}

function ensureProtections_(ss) {
  var tabs = [SeatCore.TABS.RESERVATIONS, SeatCore.TABS.RESPONSES, SeatCore.TABS.LOG];
  for (var i = 0; i < tabs.length; i++) {
    var sheet = ss.getSheetByName(tabs[i]);
    if (sheet.getProtections(SpreadsheetApp.ProtectionType.SHEET).length === 0) {
      sheet.protect().setWarningOnly(true);
    }
  }
}

function ensureFailedHighlight_(ss) {
  var sheet = ss.getSheetByName(SeatCore.TABS.RESERVATIONS);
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

function ensureForm_(config) {
  var form = null;
  var formId = getProp_('FORM_ID');
  if (formId) {
    try {
      form = FormApp.openById(formId);
    } catch (e) {
      form = null;
    }
  }
  if (form === null) {
    form = FormApp.create(config.eventName);
    var item = form.addTextItem().setTitle('Full name').setRequired(true);
    setProp_('FORM_ID', form.getId());
    setProp_('NAME_ITEM_ID', String(item.getId()));
  }
  var nameItemId = getProp_('NAME_ITEM_ID');
  var found = form.getItems().some(function (i) { return String(i.getId()) === nameItemId; });
  if (!found) {
    throw new Error('The Form has no item with NAME_ITEM_ID ' + nameItemId + '. Restore the "Full name" question ' +
      'or clear FORM_ID and NAME_ITEM_ID in Script properties, then run setup again.');
  }
  form.setTitle(config.eventName);
  form.setDescription('Date: ' + config.eventDate + '\nVenue: ' + config.eventVenue + '\n\n' + FORM_DESCRIPTION_TAIL_);
  form.setRequireLogin(true);
  if (typeof form.setEmailCollectionType === 'function') {
    form.setEmailCollectionType(FormApp.EmailCollectionType.VERIFIED);
  } else {
    form.setCollectEmail(true);
  }
  form.setAllowResponseEdits(false);
  form.setLimitOneResponsePerUser(false);
  form.setShowLinkToRespondAgain(false);
  form.setPublishingSummary(false);
  form.setConfirmationMessage(FORM_CONFIRMATION_);
  return form;
}

function ensureTriggers_(formId) {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (SETUP_TRIGGER_HANDLERS_.indexOf(triggers[i].getHandlerFunction()) !== -1) ScriptApp.deleteTrigger(triggers[i]);
  }
  ScriptApp.newTrigger('onFormSubmitTrigger').forForm(formId).onFormSubmit().create();
  ScriptApp.newTrigger('onTimerTrigger').timeBased().everyMinutes(5).create();
}
