'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSandbox } = require('./helpers/sandbox.js');

test('workflow request parses a runner mention, UTC time, and name', () => {
  const { ctx } = loadSandbox();
  const request = ctx.WorkflowIntake.parse('registration', 2, ['<@U123ABC>', '2026-12-03T10:00:00Z', '  Ada  ']);
  assert.equal(request.id, 'registration:000000000002');
  assert.equal(request.slackUser, 'U123ABC');
  assert.equal(request.submittedMs, Date.parse('2026-12-03T10:00:00Z'));
  assert.equal(request.name, 'Ada');
});

test('workflow request rejects ambiguous identities and timestamps', () => {
  const { ctx } = loadSandbox();
  assert.equal(ctx.WorkflowIntake.parse('status', 2, ['Ada', '2026-12-03T10:00:00Z']), null);
  assert.equal(ctx.WorkflowIntake.parse('status', 2, ['U123ABC', '2026-12-03 10:00']), null);
  assert.equal(ctx.WorkflowIntake.parse('registration', 2, ['U123ABC', new Date(), '']), null);
});

test('workflow request reads the connector time text as UTC', () => {
  const { ctx } = loadSandbox();
  const at = (text) => ctx.WorkflowIntake.parse('status', 2, ['<@U123ABC>', text]);
  assert.equal(at('Dec 3, 2026, 3:10:42 AM').submittedMs, Date.UTC(2026, 11, 3, 3, 10, 42));
  assert.equal(at('Dec 3, 2026, 12:00:00 AM').submittedMs, Date.UTC(2026, 11, 3, 0, 0, 0));
  assert.equal(at('Dec 3, 2026, 12:00:00\u202fPM').submittedMs, Date.UTC(2026, 11, 3, 12, 0, 0));
  assert.equal(at('Feb 30, 2026, 3:10:42 AM'), null);
  assert.equal(at('Dec 3, 2026, 13:10:42 PM'), null);
});

test('workflow request rejects an @username identity', () => {
  const { ctx } = loadSandbox();
  assert.equal(ctx.WorkflowIntake.parse('status', 2, ['@someone', 'Dec 3, 2026, 3:10:42 AM']), null);
});
