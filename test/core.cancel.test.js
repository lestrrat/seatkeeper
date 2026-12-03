'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const SeatCore = require('../src/Core.js');

const T0 = 1_700_000_000_000;
const NOW = T0 + 60_000;

function reservation(id, ms, status, extra) {
  return {
    reservationId: id, slackUser: 'U' + id, name: 'Name ' + id, status, submittedMs: ms, createdMs: T0,
    confirmedMs: status === 'CONFIRMED' ? T0 : null, cancelledMs: null, cancelledBy: '', checkedInMs: null,
    checkedInBy: '', notifyKind: status, notifyStatus: 'SENT', notifyAttempts: 1, notifyClaimedMs: null,
    notifyLastAttemptMs: T0, notifyError: '', ...extra,
  };
}

function byId(list) {
  return Object.fromEntries(list.map((r) => [r.reservationId, r]));
}

function cancelFrozen(list, capacity, id, actor, nowMs) {
  const before = structuredClone(list);
  const out = SeatCore.cancelReservation(list, capacity, id, actor, nowMs);
  assert.deepEqual(list, before, 'cancelReservation must not mutate its input');
  return out;
}

function fullEvent() {
  return [
    reservation('c1', T0, 'CONFIRMED'),
    reservation('w2', T0 + 2, 'WAITLISTED'),
    reservation('w1', T0 + 1, 'WAITLISTED'),
  ];
}

const newcomer = { id: 'n', kind: 'registration', source: 'n', slackUser: 'UN', submittedMs: T0 + 50, name: 'New',
  error: '' };

function assertPromotedOldest(list) {
  const res = byId(list);
  assert.equal(res.c1.status, 'CANCELLED');
  assert.equal(res.w1.status, 'CONFIRMED', 'oldest waitlisted gets the freed seat');
  assert.equal(res.w1.notifyKind, 'PROMOTED');
  assert.equal(res.w2.status, 'WAITLISTED');
  assert.equal(res.n.status, 'WAITLISTED', 'new registrant cannot take the seat owed to the waitlist');
  assert.equal(SeatCore.occupiedCount(list), 1);
}

test('AT3: cancel then ingest promotes the oldest waitlisted and waitlists the newcomer', () => {
  const cancelled = cancelFrozen(fullEvent(), 1, 'c1', 'Org@Example.com', NOW);
  assert.deepEqual(cancelled.result, { ok: true, promoted: ['w1'] });
  const ingested = SeatCore.processRequests({ reservations: cancelled.reservations, replies: [], ledger: [], capacity: 1 },
    [newcomer], NOW + 1000);
  assertPromotedOldest(ingested.reservations);
});

test('AT3: ingest then cancel promotes the oldest waitlisted and keeps the newcomer waitlisted', () => {
  const ingested = SeatCore.processRequests({ reservations: fullEvent(), replies: [], ledger: [], capacity: 1 }, [newcomer], NOW);
  assert.equal(byId(ingested.reservations).n.status, 'WAITLISTED');
  const cancelled = cancelFrozen(ingested.reservations, 1, 'c1', 'org@example.com', NOW + 1000);
  assert.deepEqual(cancelled.result, { ok: true, promoted: ['w1'] });
  assertPromotedOldest(cancelled.reservations);
});

test('cancel sets cancellation fields, resets the notify slot, and logs CANCEL then PROMOTE', () => {
  const out = cancelFrozen(fullEvent(), 1, 'c1', ' Org@Example.com ', NOW);
  const c1 = byId(out.reservations).c1;
  assert.equal(c1.cancelledMs, NOW);
  assert.equal(c1.cancelledBy, 'org@example.com');
  assert.equal(c1.notifyKind, 'CANCELLED');
  assert.equal(c1.notifyStatus, 'PENDING');
  assert.equal(c1.notifyAttempts, 0);
  assert.equal(c1.notifyError, '');
  assert.equal(c1.notifyClaimedMs, null);
  assert.equal(c1.notifyLastAttemptMs, null);
  assert.equal(c1.confirmedMs, T0, 'confirmedMs is kept');
  assert.deepEqual(out.dirtyIds, ['c1', 'w1']);
  assert.deepEqual(out.events.map((e) => [e.action, e.reservationId]), [['CANCEL', 'c1'], ['PROMOTE', 'w1']]);
  assert.equal(byId(out.reservations).w1.confirmedMs, NOW);
});

test('cancelling a waitlisted reservation promotes nobody', () => {
  const out = cancelFrozen(fullEvent(), 1, 'w2', 'org@example.com', NOW);
  assert.deepEqual(out.result, { ok: true, promoted: [] });
  assert.deepEqual(out.dirtyIds, ['w2']);
  assert.equal(byId(out.reservations).w1.status, 'WAITLISTED');
});

test('cancel with capacity lowered below occupied promotes nobody', () => {
  const list = [reservation('a', T0, 'CONFIRMED'), reservation('b', T0 + 1, 'CONFIRMED'),
    reservation('w', T0 + 2, 'WAITLISTED')];
  const out = cancelFrozen(list, 1, 'a', 'org@example.com', NOW);
  assert.deepEqual(out.result, { ok: true, promoted: [] });
  assert.equal(byId(out.reservations).w.status, 'WAITLISTED');
});

test('cancel reasons: NOT_FOUND, ALREADY_CANCELLED, CHECKED_IN are no-ops', () => {
  const list = [
    reservation('x', T0, 'CANCELLED', { cancelledMs: T0 + 5, cancelledBy: 'org@example.com' }),
    reservation('ci', T0 + 1, 'CHECKED_IN', { checkedInMs: T0 + 9, checkedInBy: 'staff@example.com' }),
  ];
  for (const [id, reason] of [['missing', 'NOT_FOUND'], ['x', 'ALREADY_CANCELLED'], ['ci', 'CHECKED_IN']]) {
    const out = cancelFrozen(list, 5, id, 'org@example.com', NOW);
    assert.deepEqual(out.result, { ok: false, reason });
    assert.deepEqual(out.dirtyIds, []);
    assert.deepEqual(out.events, []);
    assert.deepEqual(out.reservations, list);
  }
});
