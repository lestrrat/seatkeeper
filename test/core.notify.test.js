'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const SeatCore = require('../src/Core.js');

const T0 = 1_700_000_000_000;
const NOW = T0 + 3_600_000;
const STALE = SeatCore.LIMITS.SENDING_STALE_MS;

const NOTIFY_FIELDS = ['notifyKind', 'notifyStatus', 'notifyAttempts', 'notifyClaimedMs', 'notifyLastAttemptMs',
  'notifyError'];

function reservation(id, ms, notifyStatus, extra) {
  return {
    reservationId: id, slackUser: 'U' + id, name: 'Name ' + id, status: 'CONFIRMED', submittedMs: ms,
    createdMs: T0, confirmedMs: T0, cancelledMs: null, cancelledBy: '', checkedInMs: null, checkedInBy: '',
    notifyKind: 'CONFIRMED', notifyStatus, notifyAttempts: 0, notifyClaimedMs: null, notifyLastAttemptMs: null,
    notifyError: '', ...extra,
  };
}

function withoutNotify(r) {
  const out = { ...r };
  for (const f of NOTIFY_FIELDS) delete out[f];
  return out;
}

function byId(list) {
  return Object.fromEntries(list.map((r) => [r.reservationId, r]));
}

function frozen(fn, ...args) {
  const before = structuredClone(args);
  const out = fn(...args);
  assert.deepEqual(args, before, 'input must not be mutated');
  return out;
}

const config = { eventName: 'Team night', eventDate: '2026-12-15 18:00', eventVenue: 'Hall A', capacity: 10 };

test('claimNotifications claims PENDING and stale SENDING rows but not fresh SENDING', () => {
  const list = [
    reservation('p', T0 + 3, 'PENDING'),
    reservation('stale', T0 + 1, 'SENDING', { notifyClaimedMs: NOW - STALE }),
    reservation('fresh', T0 + 2, 'SENDING', { notifyClaimedMs: NOW - STALE + 1000 }),
    reservation('sent', T0, 'SENT'),
    reservation('failed', T0, 'FAILED'),
    reservation('noclaim', T0 + 4, 'SENDING', { notifyClaimedMs: null }),
  ];
  const out = frozen(SeatCore.claimNotifications, list, NOW, { staleMs: STALE, limit: 10 });
  assert.deepEqual(out.claims, [
    { reservationId: 'stale', slackUser: 'Ustale', name: 'Name stale', kind: 'CONFIRMED' },
    { reservationId: 'p', slackUser: 'Up', name: 'Name p', kind: 'CONFIRMED' },
    { reservationId: 'noclaim', slackUser: 'Unoclaim', name: 'Name noclaim', kind: 'CONFIRMED' },
  ]);
  assert.deepEqual(out.dirtyIds, ['stale', 'p', 'noclaim']);
  const res = byId(out.reservations);
  assert.equal(res.p.notifyStatus, 'SENDING');
  assert.equal(res.p.notifyClaimedMs, NOW);
  assert.equal(res.stale.notifyClaimedMs, NOW);
  assert.equal(res.fresh.notifyClaimedMs, NOW - STALE + 1000);
  assert.equal(res.sent.notifyStatus, 'SENT');
  assert.equal(res.failed.notifyStatus, 'FAILED');
});

test('claimNotifications with limit 1 claims only the oldest eligible row', () => {
  const list = [
    reservation('b', T0 + 2, 'PENDING', { notifyKind: 'PROMOTED' }),
    reservation('a2', T0 + 1, 'PENDING'),
    reservation('a1', T0 + 1, 'SENT'),
    reservation('c', T0 + 3, 'PENDING'),
  ];
  const out = frozen(SeatCore.claimNotifications, list, NOW, { staleMs: STALE, limit: 1 });
  assert.deepEqual(out.claims.map((c) => c.reservationId), ['a2']);
  assert.deepEqual(out.dirtyIds, ['a2']);
  assert.equal(byId(out.reservations).b.notifyStatus, 'PENDING');
  assert.equal(byId(out.reservations).c.notifyStatus, 'PENDING');
  const none = SeatCore.claimNotifications([reservation('s', T0, 'SENT')], NOW, { staleMs: STALE, limit: 1 });
  assert.deepEqual(none.claims, []);
  assert.deepEqual(none.dirtyIds, []);
});

test('recordNotificationResults: success → SENT, failure → FAILED with error and event', () => {
  const list = [
    reservation('ok', T0, 'SENDING', { notifyClaimedMs: NOW - 5000, notifyError: 'old' }),
    reservation('bad', T0 + 1, 'SENDING', { notifyClaimedMs: NOW - 5000, notifyAttempts: 2 }),
  ];
  const out = frozen(SeatCore.recordNotificationResults, list, [
    { reservationId: 'ok', kind: 'CONFIRMED', ok: true },
    { reservationId: 'bad', kind: 'CONFIRMED', ok: false, error: 'lookup: users_not_found' },
  ], NOW);
  const res = byId(out.reservations);
  assert.deepEqual(
    NOTIFY_FIELDS.map((f) => res.ok[f]),
    ['CONFIRMED', 'SENT', 1, null, NOW, ''],
  );
  assert.deepEqual(
    NOTIFY_FIELDS.map((f) => res.bad[f]),
    ['CONFIRMED', 'FAILED', 3, null, NOW, 'lookup: users_not_found'],
  );
  assert.deepEqual(out.dirtyIds, ['ok', 'bad']);
  assert.deepEqual(out.events, [{ action: 'NOTIFY_FAILED', reservationId: 'bad', detail: 'lookup: users_not_found' }]);
});

test('recordNotificationResults ignores a result when the kind or status changed meanwhile', () => {
  const list = [
    reservation('cancelled', T0, 'PENDING', { status: 'CANCELLED', notifyKind: 'CANCELLED' }),
    reservation('rekind', T0 + 1, 'SENDING', { notifyKind: 'PROMOTED', notifyClaimedMs: NOW }),
    reservation('already', T0 + 2, 'SENT', { notifyAttempts: 1, notifyLastAttemptMs: NOW - 1 }),
    reservation('requeued', T0 + 3, 'PENDING'),
  ];
  const out = frozen(SeatCore.recordNotificationResults, list, [
    { reservationId: 'cancelled', kind: 'CONFIRMED', ok: true },
    { reservationId: 'rekind', kind: 'WAITLISTED', ok: false, error: 'post: x' },
    { reservationId: 'already', kind: 'CONFIRMED', ok: false, error: 'post: y' },
    { reservationId: 'requeued', kind: 'CONFIRMED', ok: true },
    { reservationId: 'missing', kind: 'CONFIRMED', ok: true },
  ], NOW);
  assert.deepEqual(out.dirtyIds, []);
  assert.deepEqual(out.events, []);
  assert.deepEqual(out.reservations, list);
});

test('errors are truncated to ERROR_MAX_LEN', () => {
  const long = 'e'.repeat(800);
  const rec = SeatCore.recordNotificationResults([reservation('a', T0, 'SENDING', { notifyClaimedMs: NOW })],
    [{ reservationId: 'a', kind: 'CONFIRMED', ok: false, error: long }], NOW);
  assert.equal(rec.reservations[0].notifyError.length, SeatCore.LIMITS.ERROR_MAX_LEN);
  assert.equal(rec.events[0].detail.length, SeatCore.LIMITS.ERROR_MAX_LEN);
  const fail = SeatCore.failPendingNotifications([reservation('a', T0, 'PENDING')], long, NOW, STALE);
  assert.equal(fail.reservations[0].notifyError.length, SeatCore.LIMITS.ERROR_MAX_LEN);
});

test('failPendingNotifications fails PENDING and stale SENDING rows only', () => {
  const list = [
    reservation('p', T0, 'PENDING', { notifyAttempts: 1 }),
    reservation('stale', T0 + 1, 'SENDING', { notifyClaimedMs: NOW - STALE }),
    reservation('fresh', T0 + 2, 'SENDING', { notifyClaimedMs: NOW - 1000 }),
    reservation('sent', T0 + 3, 'SENT', { notifyAttempts: 1 }),
    reservation('failed', T0 + 4, 'FAILED', { notifyError: 'older', notifyAttempts: 1 }),
  ];
  const out = frozen(SeatCore.failPendingNotifications, list, 'lookup: invalid_auth', NOW, STALE);
  assert.equal(out.count, 2);
  assert.deepEqual(out.dirtyIds, ['p', 'stale']);
  assert.deepEqual(out.events.map((e) => [e.action, e.reservationId, e.detail]),
    [['NOTIFY_FAILED', 'p', 'lookup: invalid_auth'], ['NOTIFY_FAILED', 'stale', 'lookup: invalid_auth']]);
  const res = byId(out.reservations);
  assert.deepEqual(NOTIFY_FIELDS.map((f) => res.p[f]), ['CONFIRMED', 'FAILED', 2, null, NOW, 'lookup: invalid_auth']);
  assert.deepEqual(NOTIFY_FIELDS.map((f) => res.stale[f]),
    ['CONFIRMED', 'FAILED', 1, null, NOW, 'lookup: invalid_auth']);
  assert.deepEqual(res.fresh, list[2]);
  assert.deepEqual(res.sent, list[3]);
  assert.deepEqual(res.failed, list[4]);
});

test('requeueFailedNotifications moves FAILED to PENDING and changes nothing else', () => {
  const list = [
    reservation('f', T0, 'FAILED', { notifyError: 'token_missing', notifyAttempts: 1, notifyLastAttemptMs: NOW }),
    reservation('s', T0 + 1, 'SENT'),
  ];
  const out = frozen(SeatCore.requeueFailedNotifications, list);
  assert.equal(out.count, 1);
  assert.deepEqual(out.dirtyIds, ['f']);
  assert.deepEqual(out.events, [{ action: 'NOTIFY_REQUEUED', reservationId: 'f', detail: '' }]);
  assert.deepEqual(out.reservations[0], { ...list[0], notifyStatus: 'PENDING' });
  assert.deepEqual(out.reservations[1], list[1]);
});

test('AT6 core: a failed notice is retried to SENT without changing the reservation', () => {
  const start = [reservation('a', T0, 'PENDING', {
    status: 'CANCELLED', cancelledMs: T0 + 10_000, cancelledBy: 'org@example.com', notifyKind: 'CANCELLED',
  })];
  let list = start;
  let c = SeatCore.claimNotifications(list, NOW, { staleMs: STALE, limit: 1 });
  list = SeatCore.recordNotificationResults(c.reservations,
    [{ reservationId: 'a', kind: c.claims[0].kind, ok: false, error: 'lookup: users_not_found' }], NOW).reservations;
  assert.equal(list[0].notifyStatus, 'FAILED');
  assert.equal(list[0].notifyError, 'lookup: users_not_found');
  list = SeatCore.requeueFailedNotifications(list).reservations;
  assert.equal(list[0].notifyStatus, 'PENDING');
  c = SeatCore.claimNotifications(list, NOW + 1000, { staleMs: STALE, limit: 1 });
  assert.equal(c.claims[0].kind, 'CANCELLED');
  list = SeatCore.recordNotificationResults(c.reservations,
    [{ reservationId: 'a', kind: 'CANCELLED', ok: true }], NOW + 2000).reservations;
  assert.equal(list[0].notifyStatus, 'SENT');
  assert.equal(list[0].notifyError, '');
  assert.equal(list[0].notifyAttempts, 2);
  assert.deepEqual(withoutNotify(list[0]), withoutNotify(start[0]), 'non-notify fields unchanged');
});

test('slackEscape escapes &, <, > so names cannot inject mentions', () => {
  assert.equal(SeatCore.slackEscape('<!channel> & <@U1>'), '&lt;!channel&gt; &amp; &lt;@U1&gt;');
  assert.equal(SeatCore.slackEscape('a &amp; b'), 'a &amp;amp; b');
  assert.equal(SeatCore.slackEscape(null), '');
});

function messageLines(kind, name) {
  return SeatCore.buildSlackMessage({ reservationId: 'r', slackUser: 'Ur', name: name || 'Ada', kind }, config)
    .text.split('\n');
}

test('each template has its title, greeting, required lines, and event footer', () => {
  const expected = {
    CONFIRMED: ['*Confirmed: Team night*',
      'Your seat is confirmed. At the door, give your name.',
      'If you cannot attend, contact the organizers so your seat can go to someone on the waitlist.'],
    WAITLISTED: ['*Waitlisted: Team night*',
      'The event is full and you are on the waitlist. Being on the waitlist does not guarantee admission. ' +
        'We will message you here if a seat opens.'],
    PROMOTED: ['*Confirmed from waitlist: Team night*',
      'A seat opened and it is now yours. Your seat is confirmed. At the door, give your name.'],
    CANCELLED: ['*Cancelled: Team night*', 'Your reservation has been cancelled.'],
    STATUS_CONFIRMED: ['*Status: Team night*',
      'Your status is CONFIRMED. Your seat is confirmed. At the door, give your name.'],
    STATUS_WAITLISTED: ['*Status: Team night*',
      'Your status is WAITLISTED. Being on the waitlist does not guarantee admission.'],
    STATUS_CHECKED_IN: ['*Status: Team night*', 'Your status is CHECKED_IN.'],
    STATUS_CANCELLED: ['*Status: Team night*', 'Your reservation is CANCELLED. You can register again.'],
    STATUS_NO_REGISTRATION: ['*Status: Team night*', 'We have no registration for you.'],
    CANCEL_REFUSED: ['*Not cancelled: Team night*', 'You are already checked in, so you cannot cancel.'],
  };
  assert.deepEqual(Object.keys(expected).sort(), Object.keys(SeatCore.NOTIFY_KIND).sort());
  for (const [kind, [title, ...body]] of Object.entries(expected)) {
    assert.deepEqual(messageLines(kind), [
      title, 'Hi Ada,', ...body, 'Event: Team night', 'Date: 2026-12-15 18:00', 'Venue: Hall A',
      'Questions? Contact the event organizers.',
    ], kind);
  }
  assert.throws(() => messageLines('BOGUS'), /Unknown notification kind/);
});

test('a message with no name greets without one', () => {
  const lines = SeatCore.buildSlackMessage({ reservationId: 'r', slackUser: 'Ur', name: '',
    kind: 'STATUS_NO_REGISTRATION' }, config).text.split('\n');
  assert.equal(lines[1], 'Hi,');
});

test('buildSlackMessage escapes the name and every event field', () => {
  const evil = { eventName: 'A<b>', eventDate: 'x&y', eventVenue: '<#C1>', capacity: 1 };
  const text = SeatCore.buildSlackMessage({ reservationId: 'r', slackUser: 'Ur', name: '<!channel> & <@U1>',
    kind: 'CONFIRMED' }, evil).text;
  assert.ok(text.includes('Hi &lt;!channel&gt; &amp; &lt;@U1&gt;,'));
  assert.ok(text.startsWith('*Confirmed: A&lt;b&gt;*'));
  assert.ok(text.includes('Event: A&lt;b&gt;'));
  assert.ok(text.includes('Date: x&amp;y'));
  assert.ok(text.includes('Venue: &lt;#C1&gt;'));
  assert.ok(!/[<>]/.test(text));
});

const J = (o) => JSON.stringify(o);

test('classifySlackResponse: 429 uses Retry-After (any case) or the 60 s default', () => {
  assert.deepEqual(SeatCore.classifySlackResponse('lookup', 429, { 'Retry-After': '30' }, ''),
    { ok: false, rateLimited: true, retryAfterSec: 30, error: 'lookup: ratelimited retry_after=30s' });
  assert.deepEqual(SeatCore.classifySlackResponse('post', 429, { 'retry-after': '7' }, ''),
    { ok: false, rateLimited: true, retryAfterSec: 7, error: 'post: ratelimited retry_after=7s' });
  for (const headers of [{}, { 'Retry-After': 'soon' }, { 'Retry-After': '0' }, { 'Retry-After': '-5' },
    { 'Retry-After': '1.5' }, null]) {
    assert.deepEqual(SeatCore.classifySlackResponse('lookup', 429, headers, ''),
      { ok: false, rateLimited: true, retryAfterSec: 60, error: 'lookup: ratelimited retry_after=60s' },
      JSON.stringify(headers));
  }
});

test('classifySlackResponse: non-200, non-JSON, ratelimited body, error body, and ok body', () => {
  assert.deepEqual(SeatCore.classifySlackResponse('post', 500, {}, J({ ok: true })), { ok: false, error: 'post: http_500' });
  assert.deepEqual(SeatCore.classifySlackResponse('lookup', 200, {}, '<html>'), { ok: false, error: 'lookup: bad_response' });
  assert.deepEqual(SeatCore.classifySlackResponse('lookup', 200, {}, 'null'), { ok: false, error: 'lookup: bad_response' });
  assert.deepEqual(SeatCore.classifySlackResponse('post', 200, { 'Retry-After': '12' }, J({ ok: false, error: 'ratelimited' })),
    { ok: false, rateLimited: true, retryAfterSec: 12, error: 'post: ratelimited retry_after=12s' });
  assert.deepEqual(SeatCore.classifySlackResponse('lookup', 200, {}, J({ ok: false, error: 'users_not_found' })),
    { ok: false, error: 'lookup: users_not_found' });
  assert.deepEqual(SeatCore.classifySlackResponse('post', 200, {}, J({ ok: false, error: 'channel_not_found' })),
    { ok: false, error: 'post: channel_not_found' });
  assert.deepEqual(SeatCore.classifySlackResponse('post', 200, {}, J({ ok: false })), { ok: false, error: 'post: unknown_error' });
  const body = { ok: true, user: { id: 'U1' } };
  assert.deepEqual(SeatCore.classifySlackResponse('lookup', 200, {}, J(body)), { ok: true, data: body });
});

test('classifySlackResponse marks every fatal token error and nothing else', () => {
  for (const err of SeatCore.SLACK_FATAL_ERRORS) {
    assert.deepEqual(SeatCore.classifySlackResponse('auth', 200, {}, J({ ok: false, error: err })),
      { ok: false, error: 'auth: ' + err, fatal: true }, err);
  }
  const nf = SeatCore.classifySlackResponse('lookup', 200, {}, J({ ok: false, error: 'users_not_found' }));
  assert.equal('fatal' in nf, false);
});

test('redactSecret replaces every occurrence, and leaves text alone for an empty secret', () => {
  assert.equal(SeatCore.redactSecret('a SECRET b SECRET', 'SECRET'), 'a [redacted] b [redacted]');
  assert.equal(SeatCore.redactSecret('nothing here', 'SECRET'), 'nothing here');
  assert.equal(SeatCore.redactSecret('keep SECRET', ''), 'keep SECRET');
  assert.equal(SeatCore.redactSecret('keep SECRET', null), 'keep SECRET');
  assert.equal(SeatCore.redactSecret(undefined, 'x'), '');
  assert.equal(SeatCore.redactSecret('a.b.c', '.'), 'a[redacted]b[redacted]c', 'secret is matched literally');
});
