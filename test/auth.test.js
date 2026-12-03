'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSandbox, seedDeployment } = require('./helpers/sandbox.js');

function setup() {
  const { ctx, state } = loadSandbox();
  seedDeployment(state);
  return { ctx, state };
}

const DENIED = 'NOT_AUTHORIZED';

function outcome(fn) {
  try {
    fn();
    return 'allowed';
  } catch (e) {
    return e.message;
  }
}

test('activeEmail_ normalizes the session email; requireOwner_ admits only the owner', () => {
  const { ctx, state } = setup();
  state.activeEmail = '  Owner@Example.COM ';
  assert.equal(ctx.activeEmail_(), 'owner@example.com');
  assert.equal(ctx.requireOwner_(), 'owner@example.com');
  for (const email of ['other@example.com', '']) {
    state.activeEmail = email;
    assert.equal(outcome(() => ctx.requireOwner_()), DENIED, JSON.stringify(email));
  }
});

test('requireOwner_ throws when OWNER_EMAIL is unset, even for an empty active email', () => {
  const { ctx, state } = setup();
  delete state.properties.OWNER_EMAIL;
  state.activeEmail = '';
  assert.throws(() => ctx.requireOwner_(), { message: 'NOT_AUTHORIZED' });
  state.activeEmail = 'owner@example.com';
  assert.throws(() => ctx.requireOwner_(), { message: 'NOT_AUTHORIZED' });
});

test('isTrustedTriggerCall_: matching triggerUid, unknown uid + visitor, unknown user, owner', () => {
  const { ctx, state } = setup();
  const trig = state.addTrigger({ handler: 'onTimerTrigger' });
  state.activeEmail = 'visitor@example.com';
  assert.equal(ctx.isTrustedTriggerCall_({ triggerUid: trig.uid }), true);
  assert.equal(ctx.isTrustedTriggerCall_({ triggerUid: 'trigger-unknown' }), false);
  assert.equal(ctx.isTrustedTriggerCall_({ triggerUid: 123 }), false);
  assert.equal(ctx.isTrustedTriggerCall_(undefined), false);
  assert.equal(ctx.isTrustedTriggerCall_({}), false);
  state.activeEmail = '';
  assert.equal(ctx.isTrustedTriggerCall_({ triggerUid: 'trigger-unknown' }), false);
  state.activeEmail = 'Owner@Example.com';
  assert.equal(ctx.isTrustedTriggerCall_(undefined), true);
  delete state.properties.OWNER_EMAIL;
  state.activeEmail = 'visitor@example.com';
  assert.equal(ctx.isTrustedTriggerCall_(undefined), false);
});
