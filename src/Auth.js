/**
 * Auth: owner and trigger checks. Identity is the lower-cased active user email; empty is never the owner.
 */

function activeEmail_() {
  return SeatCore.normalizeEmail(Session.getActiveUser().getEmail());
}

function ownerEmail_() {
  return SeatCore.normalizeEmail(getProp_('OWNER_EMAIL'));
}

function requireOwner_() {
  var owner = ownerEmail_();
  var email = activeEmail_();
  if (owner === '' || email !== owner) throw new Error('NOT_AUTHORIZED');
  return email;
}

// Trigger handlers are public names, and the check-in web app lets anonymous visitors call them. A call is trusted
// when it carries an installed trigger's ID or when the active user is the owner. An unknown user is not trusted.
function isTrustedTriggerCall_(e) {
  if (e && typeof e.triggerUid === 'string') {
    var triggers = ScriptApp.getProjectTriggers();
    for (var i = 0; i < triggers.length; i++) {
      if (triggers[i].getUniqueId() === e.triggerUid) return true;
    }
  }
  var owner = ownerEmail_();
  return owner !== '' && activeEmail_() === owner;
}
