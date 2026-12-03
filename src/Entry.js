/**
 * Entry: every public (non-underscore) function. Apps Script exposes each of these to google.script.run callers,
 * so each one applies its guard from the design's "Public functions" table before doing anything else.
 */

function onOpen(e) {
  try {
    SpreadsheetApp.getUi()
      .createMenu('Seatkeeper')
      .addItem('Check in selected reservation', 'menuCheckInSelected')
      .addItem('Cancel selected reservation', 'menuCancelSelected')
      .addItem('Retry failed Slack messages', 'menuRetryFailed')
      .addSeparator()
      .addItem('Open check-in', 'menuOpenCheckin')
      .addItem('Close check-in', 'menuCloseCheckin')
      .addItem('Add check-in link', 'menuAddStaffLink')
      .addItem('Remove check-in link', 'menuRemoveStaffLink')
      .addSeparator()
      .addItem('Check Slack connection', 'menuCheckSlack')
      .addItem('Run setup', 'setup')
      .addToUi();
  } catch (err) {
    // Called without a Sheet UI (e.g. via google.script.run): building the menu is harmless to skip.
    console.warn('onOpen: menu not added: ' + (err && err.message));
  }
}

function onTimerTrigger(e) {
  if (!isTrustedTriggerCall_(e)) {
    console.warn('onTimerTrigger: ignored an untrusted call');
    return;
  }
  runScheduled_(clockMs_());
}

// The staff check-in page. The link's key is the only thing that admits a visitor; without a valid one the page
// shows nothing about the event.
function doGet(e) {
  var key = e && e.parameter ? e.parameter.k : undefined;
  var refusal = staffRefusal_(key);
  if (refusal !== null) {
    var text = refusal === 'CLOSED' ? 'Check-in is not open. Reload this page after it opens.'
      : 'This check-in link is not valid.';
    return HtmlService.createHtmlOutput('<p>' + text + '</p>').setTitle('Seatkeeper')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1');
  }
  var template = HtmlService.createTemplateFromFile('CheckIn');
  template.staffKey = key;
  template.staffName = staffNameForKey_(key);
  template.eventName = readConfig_(openSpreadsheet_()).eventName;
  return template.evaluate()
    .setTitle('Seatkeeper check-in')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function staffSearch(key, query) {
  var refusal = staffRefusal_(key);
  if (refusal !== null) return { ok: false, reason: refusal };
  var records = readTable_(openSpreadsheet_(), SeatCore.TABS.RESERVATIONS).records;
  return { ok: true, results: SeatCore.searchRoster(records, query) };
}

function staffCheckIn(key, reservationId) {
  var refusal = staffRefusal_(key);
  if (refusal !== null) return { ok: false, reason: refusal };
  var name = staffNameForKey_(key);
  var result;
  try {
    result = checkIn_(String(reservationId), 'staff:' + name);
  } catch (err) {
    if (err && err.message === 'LOCK_BUSY') return { ok: false, reason: 'BUSY' };
    throw err;
  }
  if (!result.ok) return { ok: false, reason: result.reason };
  return {
    ok: true,
    alreadyCheckedIn: result.alreadyCheckedIn,
    name: result.attendee.name,
    checkedInAt: result.attendee.checkedInAt,
    checkedInBy: result.attendee.checkedInBy
  };
}

function menuOpenCheckin() {
  setCheckinOpen_(true, requireOwner_());
  SpreadsheetApp.getUi().alert('Check-in is open. Staff links work until you run Seatkeeper → Close check-in.');
}

function menuCloseCheckin() {
  setCheckinOpen_(false, requireOwner_());
  SpreadsheetApp.getUi().alert('Check-in is closed. Staff links are kept and work again after you open it.');
}

// Opens the dialog that creates a staff key in the owner's browser.
function menuAddStaffLink() {
  requireOwner_();
  var template = HtmlService.createTemplateFromFile('AddLink');
  template.pageUrl = deployedCheckinUrl_();
  SpreadsheetApp.getUi().showModalDialog(template.evaluate().setWidth(480).setHeight(640), 'Add check-in link');
}

// Called by the AddLink dialog. Stores the hash of `key`, and returns the staff link and its QR code.
function addStaffLink(name, url, key) {
  var actor = requireOwner_();
  var address = String(url).trim();
  if (!CHECKIN_URL_RE_.test(address)) {
    return { ok: false, message: 'The page address starts with https://script.google.com/ and ends in /exec.' };
  }
  var clean = String(name).trim();
  var added = addStaffKey_(clean, key, actor);
  if (!added.ok) {
    var messages = {
      BAD_NAME: 'Enter a name of 1 to ' + STAFF_NAME_MAX_ + ' characters.',
      EXISTS: clean + ' already has a link. Remove it first to make a new one.',
      BAD_KEY: 'The browser did not create a usable key. Close this window and try again.'
    };
    return { ok: false, message: messages[added.reason] };
  }
  var link = address + '?k=' + key;
  return { ok: true, link: link, qr: SeatQr.encode(link) };
}

function menuRemoveStaffLink() {
  var actor = requireOwner_();
  var ui = SpreadsheetApp.getUi();
  var names = staffNames_();
  if (names.length === 0) {
    ui.alert('There are no check-in links.');
    return;
  }
  var who = ui.prompt('Remove check-in link', 'Links exist for: ' + names.join(', ') + '\nName to remove:',
    ui.ButtonSet.OK_CANCEL);
  if (who.getSelectedButton() !== ui.Button.OK) return;
  var name = who.getResponseText().trim();
  ui.alert(removeStaffKey_(name, actor) ? 'Removed the link for ' + name + '.' : 'No link exists for ' + name + '.');
}

var CANCEL_REASON_TEXT_ = {
  NOT_FOUND: 'That reservation was not found.',
  ALREADY_CANCELLED: 'That reservation is already cancelled.',
  CHECKED_IN: 'That attendee is already checked in and cannot be cancelled.'
};

// The one reservation row selected in the Reservations tab, or null after telling the user what to select.
function selectedReservation_(ss, ui) {
  var sheet = SpreadsheetApp.getActiveSheet();
  if (sheet.getName() !== SeatCore.TABS.RESERVATIONS) {
    ui.alert('Open the Reservations sheet, select one reservation row, then try again.');
    return null;
  }
  var range = SpreadsheetApp.getActiveRange();
  if (!range || range.getNumRows() !== 1 || range.getRow() < 2) {
    ui.alert('Select exactly one reservation row (not the header row), then try again.');
    return null;
  }
  var table = readTable_(ss, SeatCore.TABS.RESERVATIONS);
  var row = range.getRow();
  for (var i = 0; i < table.records.length; i++) {
    if (table.rowNumberById[table.records[i].reservationId] === row) {
      return { target: table.records[i], records: table.records };
    }
  }
  ui.alert('The selected row has no reservation. Select one reservation row, then try again.');
  return null;
}

function describeReservation_(r) {
  return 'Name: ' + r.name + '\nSlack user: ' + r.slackUser + '\nStatus: ' + r.status +
    '\nReservation ID: ' + r.reservationId;
}

function menuCheckInSelected() {
  var actor = requireOwner_();
  var ss = openSpreadsheet_();
  var ui = SpreadsheetApp.getUi();
  var selected = selectedReservation_(ss, ui);
  if (selected === null) return;
  var answer = ui.alert('Check in this attendee?', describeReservation_(selected.target), ui.ButtonSet.YES_NO);
  if (answer !== ui.Button.YES) return;
  var result;
  try {
    result = checkIn_(selected.target.reservationId, actor);
  } catch (err) {
    if (err && err.message === 'LOCK_BUSY') {
      ui.alert('Busy, try again.');
      return;
    }
    throw err;
  }
  if (!result.ok) {
    ui.alert('Not checked in. The reservation is ' + result.reason + '.');
  } else if (result.alreadyCheckedIn) {
    ui.alert('Already checked in at ' + result.attendee.checkedInAt + ' by ' + result.attendee.checkedInBy + '.');
  } else {
    ui.alert('Checked in ' + result.attendee.name + '.');
  }
}

function menuCancelSelected() {
  var actor = requireOwner_();
  var ss = openSpreadsheet_();
  var ui = SpreadsheetApp.getUi();
  var selected = selectedReservation_(ss, ui);
  if (selected === null) return;
  var target = selected.target;
  var answer = ui.alert('Cancel this reservation?', describeReservation_(target), ui.ButtonSet.YES_NO);
  if (answer !== ui.Button.YES) return;

  var result;
  try {
    result = cancel_(target.reservationId, actor);
  } catch (err) {
    if (err && err.message === 'LOCK_BUSY') {
      ui.alert('Busy, try again.');
      return;
    }
    throw err;
  }
  if (!result.ok) {
    ui.alert('Not cancelled. ' + (CANCEL_REASON_TEXT_[result.reason] || result.reason));
    return;
  }
  var names = result.promoted.map(function (id) {
    for (var j = 0; j < selected.records.length; j++) {
      if (selected.records[j].reservationId === id) return selected.records[j].name || selected.records[j].slackUser;
    }
    return id;
  });
  var promotedText = names.length
    ? ' Promoted from the waitlist: ' + names.join(', ') + '.'
    : ' No one was promoted from the waitlist.';
  ui.alert('Cancelled ' + target.name + '.' + promotedText + ' Slack messages usually go out within 5 minutes.');
}

function menuRetryFailed() {
  var actor = requireOwner_();
  var ui = SpreadsheetApp.getUi();
  var count;
  try {
    count = requeueFailed_(actor);
  } catch (err) {
    if (err && err.message === 'LOCK_BUSY') {
      ui.alert('Busy, try again.');
      return;
    }
    throw err;
  }
  ui.alert(count + ' Slack message(s) queued; they usually go out within 5 minutes.');
}

function menuCheckSlack() {
  requireOwner_();
  var ui = SpreadsheetApp.getUi();
  var token = getSlackToken_();
  if (token === null) {
    ui.alert('SLACK_BOT_TOKEN is not set. See README, Slack app.');
    return;
  }
  var r = slackAuthTest_(token);
  if (r.ok) {
    ui.alert('Slack connection OK (bot: ' + (r.data && r.data.user) + ').');
  } else {
    ui.alert('Slack check failed: ' + r.error);
  }
}

function setup() {
  var active = activeEmail_();
  var owner = SeatCore.normalizeEmail(getProp_('OWNER_EMAIL'));
  if (owner === '') {
    // Triggers belong to the user who creates them, so the first setup run fixes the owner.
    var effective = SeatCore.normalizeEmail(Session.getEffectiveUser().getEmail());
    if (active === '' || active !== effective) {
      throw new Error('NOT_AUTHORIZED: setup must be run by the owner');
    }
    setProp_('OWNER_EMAIL', active);
  } else if (active !== owner) {
    throw new Error('NOT_AUTHORIZED: setup must be run by the owner');
  }
  var out = setupImpl_();
  console.log('Sheet URL: ' + out.sheetUrl);
  if (getSlackToken_() === null) console.log('SLACK_BOT_TOKEN is not set; see README, Slack app.');
}
