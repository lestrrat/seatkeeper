/**
 * Staff: personal check-in links. All functions are private. Script Property STAFF_KEYS maps a lower-cased staff name
 * to { name, hash }. Only the hash of a key is stored, so a lost link is replaced, never shown again.
 */

var STAFF_NAME_MAX_ = 40;
var STAFF_KEY_RE_ = /^[0-9a-f]{64}$/;
var CHECKIN_URL_RE_ = /^https:\/\/script\.google\.com\/[A-Za-z0-9_\-.\/]+\/exec$/;

// The page stays closed until the owner opens it from the menu.
function isCheckinOpen_() {
  return getProp_('CHECKIN_OPEN') === 'true';
}

function setCheckinOpen_(open, actor) {
  withScriptLock_(LOCK_MS_.INTERACTIVE, function () {
    setProp_('CHECKIN_OPEN', open ? 'true' : 'false');
    var action = open ? 'CHECKIN_OPEN' : 'CHECKIN_CLOSE';
    appendLog_(openSpreadsheet_(), actor, [{ action: action, reservationId: '', detail: '' }], nowMs_());
  });
}

// null when `key` may use the page now, else the reason. An invalid key never learns whether check-in is open.
function staffRefusal_(key) {
  if (staffNameForKey_(key) === null) return 'NOT_AUTHORIZED';
  return isCheckinOpen_() ? null : 'CLOSED';
}

// The published page's address, which scripts/deploy-checkin.js records in DeployedUrl.js, or '' when it did not.
function deployedCheckinUrl_() {
  return typeof DeployedCheckin === 'undefined' ? '' : DeployedCheckin.url;
}

function readStaff_() {
  return JSON.parse(getProp_('STAFF_KEYS') || '{}');
}

function hashStaffKey_(key) {
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, key));
}

// The staff name that owns `key`, or null.
function staffNameForKey_(key) {
  if (typeof key !== 'string' || !STAFF_KEY_RE_.test(key)) return null;
  var hash = hashStaffKey_(key);
  var staff = readStaff_();
  var ids = Object.keys(staff);
  for (var i = 0; i < ids.length; i++) {
    if (staff[ids[i]].hash === hash) return staff[ids[i]].name;
  }
  return null;
}

function staffNames_() {
  var staff = readStaff_();
  return Object.keys(staff).sort().map(function (id) { return staff[id].name; });
}

// `key` comes from the owner's browser, which has a cryptographically secure random generator; Apps Script documents
// none. Returns { ok: true } or { ok: false, reason: 'BAD_NAME' | 'BAD_KEY' | 'EXISTS' }.
function addStaffKey_(name, key, actor) {
  var clean = String(name).trim();
  if (clean === '' || clean.length > STAFF_NAME_MAX_) return { ok: false, reason: 'BAD_NAME' };
  if (typeof key !== 'string' || !STAFF_KEY_RE_.test(key)) return { ok: false, reason: 'BAD_KEY' };
  return withScriptLock_(LOCK_MS_.INTERACTIVE, function () {
    var staff = readStaff_();
    var id = clean.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(staff, id)) return { ok: false, reason: 'EXISTS' };
    staff[id] = { name: clean, hash: hashStaffKey_(key) };
    setProp_('STAFF_KEYS', JSON.stringify(staff));
    appendLog_(openSpreadsheet_(), actor, [{ action: 'STAFF_ADD', reservationId: '', detail: clean }], nowMs_());
    return { ok: true };
  });
}

function removeStaffKey_(name, actor) {
  return withScriptLock_(LOCK_MS_.INTERACTIVE, function () {
    var staff = readStaff_();
    var id = String(name).trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(staff, id)) return false;
    var removed = staff[id].name;
    delete staff[id];
    setProp_('STAFF_KEYS', JSON.stringify(staff));
    appendLog_(openSpreadsheet_(), actor, [{ action: 'STAFF_REMOVE', reservationId: '', detail: removed }], nowMs_());
    return true;
  });
}
