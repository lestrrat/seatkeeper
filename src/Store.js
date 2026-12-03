/**
 * Store: Sheet and Properties I/O. All functions are private (underscore suffix). Column mapping goes through
 * SeatCore. Every write here must run inside withScriptLock_ (callers own the lock).
 */

function getProp_(key) {
  var v = PropertiesService.getScriptProperties().getProperty(key);
  return v === null || v === undefined ? null : v;
}

function setProp_(key, value) {
  PropertiesService.getScriptProperties().setProperty(key, String(value));
}

function openSpreadsheet_() {
  var id = getProp_('SPREADSHEET_ID');
  if (!id) throw new Error('Seatkeeper is not set up. Run setup.');
  return SpreadsheetApp.openById(id);
}

function missingColumnsError_(tabName, missing) {
  return new Error('Sheet "' + tabName + '" is missing columns: ' + missing.join(', ') + '. Run setup.');
}

function isBlankCell_(v) {
  return v === '' || v === null || v === undefined;
}

// Reads the header row and every data row of a tab. Returns header indexes of the spec columns as well.
function readSheetGrid_(ss, tabName) {
  var columns = SeatCore.COLUMNS[tabName];
  var sheet = ss.getSheetByName(tabName);
  if (!sheet) {
    throw missingColumnsError_(tabName, columns.map(function (c) { return c.header; }));
  }
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  var headerRow = lastCol > 0 ? sheet.getRange(1, 1, 1, lastCol).getValues()[0] : [];
  var missing = SeatCore.validateHeaders(columns, headerRow);
  if (missing.length) throw missingColumnsError_(tabName, missing);
  var rows = lastRow >= 2 ? sheet.getRange(2, 1, lastRow - 1, lastCol).getValues() : [];
  var runs = SeatCore.columnRuns(columns, headerRow);
  return { sheet: sheet, columns: columns, headerRow: headerRow, rows: rows, runs: runs };
}

function rowHasSpecValue_(row, runs) {
  for (var i = 0; i < runs.length; i++) {
    for (var c = runs[i].start; c <= runs[i].end; c++) {
      if (!isBlankCell_(row[c])) return true;
    }
  }
  return false;
}

// 1 + last sheet row in which any spec column is non-empty (min 2). Helper formulas filled down an extra column do
// not push new rows away.
function nextRow_(grid) {
  for (var i = grid.rows.length - 1; i >= 0; i--) {
    if (rowHasSpecValue_(grid.rows[i], grid.runs)) return i + 3;
  }
  return 2;
}

function readTable_(ss, tabName) {
  var grid = readSheetGrid_(ss, tabName);
  var records = [];
  var rowNumberById = {};
  for (var i = 0; i < grid.rows.length; i++) {
    if (!rowHasSpecValue_(grid.rows[i], grid.runs)) continue;
    var record = SeatCore.rowToRecord(grid.columns, grid.headerRow, grid.rows[i]);
    records.push(record);
    if (record.reservationId !== undefined) rowNumberById[record.reservationId] = i + 2;
  }
  return {
    sheet: grid.sheet,
    tabName: tabName,
    headerRow: grid.headerRow,
    records: records,
    rowNumberById: rowNumberById,
    nextRow: nextRow_(grid)
  };
}

// Writes one block of records starting at sheet row `startRow`: one setValues per column run. First grows the
// sheet's grid when the block would end past its last row. Apps Script does not document what a range outside the
// grid does, so this is defensive; inserting rows after the last row moves no data.
function writeBlock_(sheet, columns, headerRow, startRow, records) {
  var lastNeeded = startRow + records.length - 1;
  var maxRows = sheet.getMaxRows();
  if (lastNeeded > maxRows) sheet.insertRowsAfter(maxRows, lastNeeded - maxRows);
  var runs = SeatCore.columnRuns(columns, headerRow);
  var rows = records.map(function (r) { return SeatCore.recordToRow(columns, headerRow, r); });
  for (var i = 0; i < runs.length; i++) {
    var run = runs[i];
    var values = rows.map(function (row) { return row.slice(run.start, run.end + 1); });
    sheet.getRange(startRow, run.start + 1, values.length, run.end - run.start + 1).setValues(values);
  }
}

function writeDirty_(table, records, dirtyIds) {
  var columns = SeatCore.COLUMNS[table.tabName];
  var byId = {};
  for (var i = 0; i < records.length; i++) byId[records[i].reservationId] = records[i];
  var seen = {};
  var existing = [];
  var created = [];
  for (var j = 0; j < dirtyIds.length; j++) {
    var id = dirtyIds[j];
    if (seen[id] || !byId[id]) continue;
    seen[id] = true;
    if (table.rowNumberById[id]) existing.push({ row: table.rowNumberById[id], record: byId[id] });
    else created.push(byId[id]);
  }
  existing.sort(function (a, b) { return a.row - b.row; });
  var k = 0;
  while (k < existing.length) {
    var start = k;
    while (k + 1 < existing.length && existing[k + 1].row === existing[k].row + 1) k++;
    var block = existing.slice(start, k + 1).map(function (e) { return e.record; });
    writeBlock_(table.sheet, columns, table.headerRow, existing[start].row, block);
    k++;
  }
  if (created.length) {
    var at = table.nextRow;
    writeBlock_(table.sheet, columns, table.headerRow, at, created);
    for (var n = 0; n < created.length; n++) table.rowNumberById[created[n].reservationId] = at + n;
    table.nextRow = at + created.length;
  }
}

function appendRecords_(ss, tabName, records) {
  if (!records || records.length === 0) return;
  var grid = readSheetGrid_(ss, tabName);
  writeBlock_(grid.sheet, grid.columns, grid.headerRow, nextRow_(grid), records);
}

function appendLog_(ss, actor, events, nowMs) {
  var records = (events || []).map(function (e) {
    return {
      atMs: nowMs,
      actor: actor,
      action: e.action,
      reservationId: e.reservationId || '',
      detail: e.detail || ''
    };
  });
  appendRecords_(ss, SeatCore.TABS.LOG, records);
}

function readConfig_(ss) {
  var sheet = ss.getSheetByName(SeatCore.TABS.CONFIG);
  if (!sheet) throw missingColumnsError_(SeatCore.TABS.CONFIG, ['key', 'value']);
  return SeatCore.parseConfig(sheet.getDataRange().getDisplayValues());
}

// Connector rows as request snapshots. Read-only: Seatkeeper never writes to an intake tab.
function readRequests_(ss, kind) {
  var intake = SeatCore.INTAKE[kind];
  var width = intake.headers.length;
  var sheet = ss.getSheetByName(intake.tab);
  var header = sheet && sheet.getLastColumn() >= width ? sheet.getRange(1, 1, 1, width).getValues()[0] : [];
  var matches = intake.headers.every(function (h, i) { return String(header[i]).trim() === h; });
  if (!matches) {
    throw new Error('Sheet "' + intake.tab + '" must start with columns: ' + intake.headers.join(', ') + '.');
  }
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var requests = [];
  sheet.getRange(2, 1, lastRow - 1, width).getValues().forEach(function (values, i) {
    if (values.every(isBlankCell_)) return;
    requests.push(WorkflowIntake.snapshot(kind, i + 2, values));
  });
  return requests;
}

// Every stored time: whole seconds.
function nowMs_() {
  return Math.floor(clockMs_() / 1000) * 1000;
}

// Raw clock for leases and Slack backoff. Tests override nowMs_ and clockMs_.
function clockMs_() {
  return Date.now();
}
