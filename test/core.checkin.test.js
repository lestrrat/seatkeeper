'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const SeatCore = require('../src/Core.js');

const T0 = 1_700_000_000_000;
const NOW = T0 + 60_000;

function reservation(id, ms, status, extra) {
  return {
    reservationId: id, slackUser: 'U' + id, name: 'Name ' + id, status, submittedMs: ms, createdMs: T0,
    confirmedMs: null, cancelledMs: null, cancelledBy: '', checkedInMs: null, checkedInBy: '', notifyKind: status,
    notifyStatus: 'SENT', notifyAttempts: 1, notifyClaimedMs: null, notifyLastAttemptMs: T0, notifyError: '',
    ...extra,
  };
}

function checkInFrozen(list, id, staff, nowMs) {
  const before = structuredClone(list);
  const out = SeatCore.checkIn(list, id, staff, nowMs);
  assert.deepEqual(list, before, 'checkIn must not mutate its input');
  return out;
}

test('AT4: a second check-in by different staff returns the original time and staff', () => {
  const list = [reservation('a', T0, 'CONFIRMED')];
  const first = checkInFrozen(list, 'a', ' Staff1@Example.com ', NOW);
  assert.deepEqual(first.result, {
    ok: true,
    alreadyCheckedIn: false,
    attendee: {
      reservationId: 'a', name: 'Name a', slackUser: 'Ua', status: 'CHECKED_IN',
      checkedInAt: new Date(NOW).toISOString(), checkedInBy: 'staff1@example.com',
    },
  });
  assert.deepEqual(first.dirtyIds, ['a']);
  assert.deepEqual(first.events, [{ action: 'CHECK_IN', reservationId: 'a', detail: '' }]);
  const stored = first.reservations[0];
  assert.equal(stored.checkedInMs, NOW);
  assert.equal(stored.notifyStatus, 'SENT', 'notify slot untouched');
  assert.equal(stored.notifyKind, 'CONFIRMED');

  const second = checkInFrozen(first.reservations, 'a', 'staff2@example.com', NOW + 5000);
  assert.equal(second.result.ok, true);
  assert.equal(second.result.alreadyCheckedIn, true);
  assert.deepEqual(second.result.attendee, first.result.attendee);
  assert.deepEqual(second.dirtyIds, []);
  assert.deepEqual(second.events, []);
  assert.deepEqual(second.reservations, first.reservations);
});

test('AT5: CHECKED_IN counts toward capacity and blocks a new confirmation', () => {
  const checked = checkInFrozen([reservation('a', T0, 'CONFIRMED')], 'a', 'staff@example.com', NOW);
  assert.equal(checked.reservations[0].status, 'CHECKED_IN');
  assert.equal(SeatCore.occupiedCount(checked.reservations), 1);
  const out = SeatCore.processRequests({ reservations: checked.reservations, replies: [], ledger: [], capacity: 1 },
    [{ id: 'n', kind: 'registration', source: 'n', slackUser: 'UN', submittedMs: T0 + 10, name: 'New', error: '' }],
    NOW + 1000);
  assert.equal(out.reservations.find((r) => r.reservationId === 'n').status, 'WAITLISTED');
  const cancel = SeatCore.cancelReservation(checked.reservations, 1, 'a', 'org@example.com', NOW + 2000);
  assert.deepEqual(cancel.result, { ok: false, reason: 'CHECKED_IN' }, 'a checked-in seat cannot be freed');
});

test('AT5: waitlisted and cancelled attendees are rejected at check-in', () => {
  const list = [reservation('w', T0, 'WAITLISTED'), reservation('c', T0 + 1, 'CANCELLED', { cancelledMs: T0 + 2 })];
  for (const [id, reason] of [['w', 'WAITLISTED'], ['c', 'CANCELLED']]) {
    const out = checkInFrozen(list, id, 'staff@example.com', NOW);
    assert.equal(out.result.ok, false);
    assert.equal(out.result.reason, reason);
    assert.equal(out.result.attendee.reservationId, id);
    assert.equal(out.result.attendee.status, reason);
    assert.equal(out.result.attendee.checkedInAt, null);
    assert.deepEqual(out.dirtyIds, []);
    assert.deepEqual(out.events, []);
    assert.deepEqual(out.reservations, list);
  }
});

test('check-in of an unknown id returns NOT_FOUND', () => {
  const out = checkInFrozen([reservation('a', T0, 'CONFIRMED')], 'nope', 'staff@example.com', NOW);
  assert.deepEqual(out.result, { ok: false, reason: 'NOT_FOUND' });
  assert.deepEqual(out.dirtyIds, []);
});

test('toAttendeeView returns plain values with an ISO check-in time or null', () => {
  const view = SeatCore.toAttendeeView(reservation('a', T0, 'CHECKED_IN', { checkedInMs: T0, checkedInBy: 's@example.com' }));
  assert.deepEqual(view, {
    reservationId: 'a', name: 'Name a', slackUser: 'Ua', status: 'CHECKED_IN',
    checkedInAt: new Date(T0).toISOString(), checkedInBy: 's@example.com',
  });
  assert.equal(SeatCore.toAttendeeView(reservation('b', T0, 'CONFIRMED')).checkedInAt, null);
});
