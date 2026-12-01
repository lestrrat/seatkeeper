/**
 * Entry: every public (non-underscore) function. Apps Script exposes each of these to google.script.run callers,
 * so each one applies its guard from the design's "Public functions" table before doing anything else.
 */

function onOpen(e) {
  try {
    SpreadsheetApp.getUi()
      .createMenu('Seatkeeper')
      .addItem('Cancel selected reservation', 'menuCancelSelected')
      .addItem('Retry failed Slack messages', 'menuRetryFailed')
      .addSeparator()
      .addItem('Check Slack connection (owner only)', 'menuCheckSlack')
      .addItem('Run setup (owner only)', 'setup')
      .addToUi();
  } catch (err) {
    // Called without a Sheet UI (e.g. via google.script.run): building the menu is harmless to skip.
    console.warn('onOpen: menu not added: ' + (err && err.message));
  }
}

function onFormSubmitTrigger(e) {
  if (!isTrustedTriggerCall_(e)) {
    console.warn('onFormSubmitTrigger: ignored an untrusted call');
    return;
  }
  runScheduled_(clockMs_(), 'form');
}

function onTimerTrigger(e) {
  if (!isTrustedTriggerCall_(e)) {
    console.warn('onTimerTrigger: ignored an untrusted call');
    return;
  }
  runScheduled_(clockMs_(), 'timer');
}

function doGet(e) {
  var ss = openSpreadsheet_();
  if (currentRole_(ss) === null) {
    return HtmlService.createHtmlOutput('<p>Not authorized.</p>').setTitle('Seatkeeper');
  }
  var template = HtmlService.createTemplateFromFile('CheckIn');
  var eventName;
  try {
    eventName = readConfig_(ss).eventName;
  } catch (err) {
    eventName = 'Seatkeeper';
  }
  template.eventName = eventName;
  return template.evaluate()
    .setTitle('Seatkeeper check-in')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function apiSearch(query) {
  var ss = openSpreadsheet_();
  try {
    requireStaff_(ss);
  } catch (err) {
    if (err && err.message === 'NOT_AUTHORIZED') return { ok: false, reason: 'NOT_AUTHORIZED' };
    throw err;
  }
  return { ok: true, results: search_(String(query)) };
}

function apiCheckIn(reservationId) {
  var ss = openSpreadsheet_();
  var staffEmail;
  try {
    staffEmail = requireStaff_(ss);
  } catch (err) {
    if (err && err.message === 'NOT_AUTHORIZED') return { ok: false, reason: 'NOT_AUTHORIZED' };
    throw err;
  }
  try {
    return checkIn_(String(reservationId), staffEmail);
  } catch (err) {
    if (err && err.message === 'LOCK_BUSY') return { ok: false, reason: 'BUSY' };
    throw err;
  }
}

var CANCEL_REASON_TEXT_ = {
  NOT_FOUND: 'That reservation was not found.',
  ALREADY_CANCELLED: 'That reservation is already cancelled.',
  CHECKED_IN: 'That attendee is already checked in and cannot be cancelled.'
};

function menuCancelSelected() {
  var ss = openSpreadsheet_();
  var actor = requireOrganizer_(ss);
  var ui = SpreadsheetApp.getUi();
  var sheet = SpreadsheetApp.getActiveSheet();
  if (sheet.getName() !== SeatCore.TABS.RESERVATIONS) {
    ui.alert('Open the Reservations sheet, select one reservation row, then try again.');
    return;
  }
  var range = SpreadsheetApp.getActiveRange();
  if (!range || range.getNumRows() !== 1 || range.getRow() < 2) {
    ui.alert('Select exactly one reservation row (not the header row), then try again.');
    return;
  }
  var table = readTable_(ss, SeatCore.TABS.RESERVATIONS);
  var row = range.getRow();
  var target = null;
  for (var i = 0; i < table.records.length; i++) {
    if (table.rowNumberById[table.records[i].reservationId] === row) target = table.records[i];
  }
  if (target === null) {
    ui.alert('The selected row has no reservation. Select one reservation row, then try again.');
    return;
  }
  var answer = ui.alert('Cancel this reservation?',
    'Name: ' + target.name + '\nEmail: ' + target.email + '\nStatus: ' + target.status +
      '\nReservation ID: ' + target.reservationId,
    ui.ButtonSet.YES_NO);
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
    for (var j = 0; j < table.records.length; j++) {
      if (table.records[j].reservationId === id) return table.records[j].name || table.records[j].email;
    }
    return id;
  });
  var promotedText = names.length
    ? ' Promoted from the waitlist: ' + names.join(', ') + '.'
    : ' No one was promoted from the waitlist.';
  ui.alert('Cancelled ' + target.name + '.' + promotedText + ' Slack messages usually go out within 5 minutes.');
}

function menuRetryFailed() {
  var ss = openSpreadsheet_();
  var actor = requireOrganizer_(ss);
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
      throw new Error('NOT_AUTHORIZED: setup must be run by ' + effective);
    }
    setProp_('OWNER_EMAIL', active);
  } else if (active !== owner) {
    throw new Error('NOT_AUTHORIZED: setup must be run by ' + owner);
  }
  var out = setupImpl_();
  console.log('Form URL: ' + out.formUrl);
  console.log('Short form URL (share this in Slack): ' + out.shortFormUrl);
  console.log('Sheet URL: ' + out.sheetUrl);
  if (getSlackToken_() === null) console.log('SLACK_BOT_TOKEN is not set; see README, Slack app.');
}
