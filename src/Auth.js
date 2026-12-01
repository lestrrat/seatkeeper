/**
 * Auth: identity and role checks. Identity is the lower-cased active user email; empty means no access.
 */

function activeEmail_() {
  return SeatCore.normalizeEmail(Session.getActiveUser().getEmail());
}

function ownerEmail_() {
  return SeatCore.normalizeEmail(getProp_('OWNER_EMAIL'));
}

function currentRole_(ss) {
  return SeatCore.resolveRole(activeEmail_(), readStaff_(ss), getProp_('OWNER_EMAIL'));
}

function requireStaff_(ss) {
  if (currentRole_(ss) === null) throw new Error('NOT_AUTHORIZED');
  return activeEmail_();
}

function requireOrganizer_(ss) {
  if (currentRole_(ss) !== SeatCore.ROLE.ORGANIZER) throw new Error('NOT_AUTHORIZED');
  return activeEmail_();
}

function requireOwner_() {
  var owner = ownerEmail_();
  var email = activeEmail_();
  if (owner === '' || email !== owner) throw new Error('NOT_AUTHORIZED');
  return email;
}

// Trigger handlers are public names, so a domain user could call them via google.script.run. Such a caller always
// has a non-empty, non-owner active email and cannot know trigger IDs.
function isTrustedTriggerCall_(e) {
  if (e && typeof e.triggerUid === 'string') {
    var triggers = ScriptApp.getProjectTriggers();
    for (var i = 0; i < triggers.length; i++) {
      if (triggers[i].getUniqueId() === e.triggerUid) return true;
    }
  }
  var email = activeEmail_();
  if (email === '') return true;
  var owner = ownerEmail_();
  return owner !== '' && email === owner;
}
