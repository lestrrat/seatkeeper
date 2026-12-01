'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSandbox, seedDeployment } = require('./helpers/sandbox.js');

function setup() {
  const { ctx, state } = loadSandbox();
  seedDeployment(state);
  return { ctx, state, ss: ctx.SpreadsheetApp.openById(state.properties.SPREADSHEET_ID) };
}

const ALLOWED = 'allowed';
const DENIED = 'NOT_AUTHORIZED';

function outcome(fn) {
  try {
    fn();
    return ALLOWED;
  } catch (e) {
    return e.message;
  }
}

test('activeEmail_ normalizes the session email; currentRole_ resolves roles', () => {
  const { ctx, state, ss } = setup();
  state.activeEmail = '  Staff@Example.COM ';
  assert.equal(ctx.activeEmail_(), 'staff@example.com');
  assert.equal(ctx.currentRole_(ss), 'STAFF');
  state.activeEmail = 'org@example.com';
  assert.equal(ctx.currentRole_(ss), 'ORGANIZER');
  state.activeEmail = 'owner@example.com';
  assert.equal(ctx.currentRole_(ss), 'ORGANIZER');
  state.activeEmail = 'visitor@example.com';
  assert.equal(ctx.currentRole_(ss), null);
  state.activeEmail = '';
  assert.equal(ctx.currentRole_(ss), null);
});

test('requireStaff_/requireOrganizer_/requireOwner_ matrix', () => {
  const { ctx, state, ss } = setup();
  const matrix = {
    'owner@example.com': [ALLOWED, ALLOWED, ALLOWED],
    'org@example.com': [ALLOWED, ALLOWED, DENIED],
    'staff@example.com': [ALLOWED, DENIED, DENIED],
    'visitor@example.com': [DENIED, DENIED, DENIED],
    '': [DENIED, DENIED, DENIED],
  };
  for (const [email, expected] of Object.entries(matrix)) {
    state.activeEmail = email;
    const got = [
      outcome(() => ctx.requireStaff_(ss)),
      outcome(() => ctx.requireOrganizer_(ss)),
      outcome(() => ctx.requireOwner_()),
    ];
    assert.deepEqual(got, expected, 'for ' + JSON.stringify(email));
  }
  state.activeEmail = 'Staff@Example.com';
  assert.equal(ctx.requireStaff_(ss), 'staff@example.com', 'returns the normalized email');
});

test('requireOwner_ throws when OWNER_EMAIL is unset, even for an empty active email', () => {
  const { ctx, state } = setup();
  delete state.properties.OWNER_EMAIL;
  state.activeEmail = '';
  assert.throws(() => ctx.requireOwner_(), { message: 'NOT_AUTHORIZED' });
  state.activeEmail = 'owner@example.com';
  assert.throws(() => ctx.requireOwner_(), { message: 'NOT_AUTHORIZED' });
});

test('isTrustedTriggerCall_: matching triggerUid, unknown uid + visitor, empty email, owner', () => {
  const { ctx, state } = setup();
  const trig = state.addTrigger({ handler: 'onTimerTrigger' });
  state.activeEmail = 'visitor@example.com';
  assert.equal(ctx.isTrustedTriggerCall_({ triggerUid: trig.uid }), true);
  assert.equal(ctx.isTrustedTriggerCall_({ triggerUid: 'trigger-unknown' }), false);
  assert.equal(ctx.isTrustedTriggerCall_({ triggerUid: 123 }), false);
  assert.equal(ctx.isTrustedTriggerCall_(undefined), false);
  assert.equal(ctx.isTrustedTriggerCall_({}), false);
  state.activeEmail = '';
  assert.equal(ctx.isTrustedTriggerCall_({ triggerUid: 'trigger-unknown' }), true);
  state.activeEmail = 'Owner@Example.com';
  assert.equal(ctx.isTrustedTriggerCall_(undefined), true);
  delete state.properties.OWNER_EMAIL;
  state.activeEmail = 'visitor@example.com';
  assert.equal(ctx.isTrustedTriggerCall_(undefined), false);
});
