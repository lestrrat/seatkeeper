'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSandbox, seedDeployment } = require('./helpers/sandbox.js');
const { assertSecretAbsent } = require('./helpers/fakes.js');

const TOKEN = 'test-bot-token';
const API = 'https://slack.com/api/';
const plain = (x) => JSON.parse(JSON.stringify(x));

function setup() {
  const { ctx, state } = loadSandbox();
  seedDeployment(state);
  state.slack.users['ada@example.com'] = 'U123';
  return { ctx, state };
}

function done(state) {
  assertSecretAbsent(state, TOKEN);
  assert.ok(state.slack.calls.every((c) => !c.lockHeld));
}

test('happy path: one lookup then one post to the looked-up user, both POST with the bearer header', () => {
  const { ctx, state } = setup();
  const r = ctx.sendSlackDm_(TOKEN, 'ada@example.com', 'Hello *there*');
  assert.equal(r.ok, true);
  assert.deepEqual(state.slack.calls.map((c) => c.apiMethod), ['users.lookupByEmail', 'chat.postMessage']);
  for (const call of state.slack.calls) {
    assert.equal(call.httpMethod, 'post');
    assert.equal(call.url, API + call.apiMethod);
    assert.ok(!call.url.includes('ada@example.com'), 'email never in the URL');
    assert.equal(call.headers.Authorization, 'Bearer ' + TOKEN);
  }
  assert.deepEqual(state.slack.calls[0].payload, { email: 'ada@example.com' });
  assert.deepEqual(state.slack.calls[1].payload,
    { channel: 'U123', text: 'Hello *there*', unfurl_links: 'false', unfurl_media: 'false' });
  assert.deepEqual(state.slack.dms, [{ channel: 'U123', text: 'Hello *there*' }]);
  done(state);
});

test('users_not_found → no post, error lookup: users_not_found', () => {
  const { ctx, state } = setup();
  const r = ctx.sendSlackDm_(TOKEN, 'nobody@example.com', 'x');
  assert.deepEqual(plain(r), { ok: false, error: 'lookup: users_not_found' });
  assert.equal(state.slack.calls.length, 1);
  assert.equal(state.slack.dms.length, 0);
  done(state);
});

test('post ok:false → post: <error>', () => {
  const { ctx, state } = setup();
  state.slack.overrides = [{ default: true }, { code: 200, headers: {}, body: { ok: false, error: 'channel_not_found' } }];
  assert.deepEqual(plain(ctx.sendSlackDm_(TOKEN, 'ada@example.com', 'x')), { ok: false, error: 'post: channel_not_found' });
  done(state);
});

test('http 500 → <step>: http_500 for lookup and for post', () => {
  const { ctx, state } = setup();
  state.slack.overrides = [{ code: 500, headers: {}, body: 'oops' }];
  assert.deepEqual(plain(ctx.sendSlackDm_(TOKEN, 'ada@example.com', 'x')), { ok: false, error: 'lookup: http_500' });
  state.slack.overrides = [{ default: true }, { code: 500, headers: {}, body: 'oops' }];
  assert.deepEqual(plain(ctx.sendSlackDm_(TOKEN, 'ada@example.com', 'x')), { ok: false, error: 'post: http_500' });
  done(state);
});

test('429 with Retry-After: 30 → rateLimited with retryAfterSec 30', () => {
  const { ctx, state } = setup();
  state.slack.overrides = [{ code: 429, headers: { 'Retry-After': '30' }, body: '' }];
  assert.deepEqual(plain(ctx.sendSlackDm_(TOKEN, 'ada@example.com', 'x')),
    { ok: false, rateLimited: true, retryAfterSec: 30, error: 'lookup: ratelimited retry_after=30s' });
  assert.equal(state.slack.calls.length, 1);
  done(state);
});

test('a fetch throw becomes fetch_error and the token in its message is redacted', () => {
  const { ctx, state } = setup();
  state.slack.overrides = [{ throw: 'DNS error for Bearer ' + TOKEN + ' at host' }];
  const r = ctx.sendSlackDm_(TOKEN, 'ada@example.com', 'x');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'lookup: fetch_error DNS error for Bearer [redacted] at host');
  assert.ok(!r.error.includes(TOKEN));
  state.slack.overrides = [{ default: true }, { throw: 'reset' }];
  assert.equal(ctx.sendSlackDm_(TOKEN, 'ada@example.com', 'x').error, 'post: fetch_error reset');
  done(state);
});

test('a Slack error body echoing the token is redacted', () => {
  const { ctx, state } = setup();
  state.slack.overrides = [{ code: 200, headers: {}, body: { ok: false, error: 'bad_' + TOKEN } }];
  assert.equal(ctx.sendSlackDm_(TOKEN, 'ada@example.com', 'x').error, 'lookup: bad_[redacted]');
  done(state);
});

test('lookup ok without user id → lookup: bad_response, no post', () => {
  const { ctx, state } = setup();
  state.slack.overrides = [{ code: 200, headers: {}, body: { ok: true, user: {} } }];
  assert.deepEqual(plain(ctx.sendSlackDm_(TOKEN, 'ada@example.com', 'x')), { ok: false, error: 'lookup: bad_response' });
  state.slack.overrides = [{ code: 200, headers: {}, body: { ok: true } }];
  assert.deepEqual(plain(ctx.sendSlackDm_(TOKEN, 'ada@example.com', 'x')), { ok: false, error: 'lookup: bad_response' });
  assert.equal(state.slack.calls.length, 2);
  done(state);
});

test('invalid token → fatal lookup: invalid_auth', () => {
  const { ctx, state } = setup();
  assert.deepEqual(plain(ctx.sendSlackDm_('wrong-token', 'ada@example.com', 'x')),
    { ok: false, error: 'lookup: invalid_auth', fatal: true });
  done(state);
});

test('slackAuthTest_ calls auth.test and returns the parsed body', () => {
  const { ctx, state } = setup();
  const r = ctx.slackAuthTest_(TOKEN);
  assert.equal(r.ok, true);
  assert.equal(r.data.user, 'seatkeeper');
  assert.equal(state.slack.calls[0].url, API + 'auth.test');
  assert.equal(state.slack.calls[0].httpMethod, 'post');
  assert.equal(plain(ctx.slackAuthTest_('nope')).error, 'auth: invalid_auth');
  done(state);
});

test('getSlackToken_ trims and maps empty to null', () => {
  const { ctx, state } = setup();
  state.properties.SLACK_BOT_TOKEN = '  ' + TOKEN + '\n';
  assert.equal(ctx.getSlackToken_(), TOKEN);
  state.properties.SLACK_BOT_TOKEN = '   ';
  assert.equal(ctx.getSlackToken_(), null);
  state.properties.SLACK_BOT_TOKEN = '';
  assert.equal(ctx.getSlackToken_(), null);
  delete state.properties.SLACK_BOT_TOKEN;
  assert.equal(ctx.getSlackToken_(), null);
  assertSecretAbsent(state, TOKEN);
});
