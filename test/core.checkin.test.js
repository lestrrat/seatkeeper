'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const SeatCore = require('../src/Core.js');

const T0 = 1_700_000_000_000;
const NOW = T0 + 60_000;

function reservation(id, ms, status, extra) {
  return {
    reservationId: id, email: id + '@example.com', name: 'Name ' + id, status, submittedMs: ms, createdMs: T0,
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
      reservationId: 'a', name: 'Name a', email: 'a@example.com', status: 'CHECKED_IN',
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
  const out = SeatCore.ingestResponses({ reservations: checked.reservations, ledger: [], capacity: 1 },
    [{ responseId: 'n', submittedMs: T0 + 10, email: 'n@example.com', name: 'New' }], NOW + 1000);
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
    reservationId: 'a', name: 'Name a', email: 'a@example.com', status: 'CHECKED_IN',
    checkedInAt: new Date(T0).toISOString(), checkedInBy: 's@example.com',
  });
  assert.equal(SeatCore.toAttendeeView(reservation('b', T0, 'CONFIRMED')).checkedInAt, null);
});

function roster() {
  return [
    reservation('r1', T0, 'CONFIRMED', { name: 'bob Smith', email: 'bsmith@example.com' }),
    reservation('r2', T0 + 1, 'WAITLISTED', { name: 'Alice Smith', email: 'alice@example.com' }),
    reservation('r3', T0 + 2, 'CANCELLED', { name: 'Carol', email: 'carol.smith@example.com' }),
    reservation('r4', T0 + 3, 'CHECKED_IN', { name: 'Alice Smith', email: 'asmith@example.com', checkedInMs: T0 }),
    reservation('r5', T0 + 4, 'CONFIRMED', { name: 'Dave', email: 'dave@example.com' }),
  ];
}

test('searchRoster requires at least SEARCH_MIN_LEN characters after trimming', () => {
  assert.deepEqual(SeatCore.searchRoster(roster(), 'a', 20), []);
  assert.deepEqual(SeatCore.searchRoster(roster(), '  a  ', 20), []);
  assert.deepEqual(SeatCore.searchRoster(roster(), '', 20), []);
  assert.deepEqual(SeatCore.searchRoster(roster(), null, 20), []);
  assert.equal(SeatCore.searchRoster(roster(), 'da', 20).length, 1);
});

test('searchRoster matches name or email case-insensitively across all statuses, sorted by name then email', () => {
  const list = roster();
  const before = structuredClone(list);
  const out = SeatCore.searchRoster(list, '  SMITH ', 20);
  assert.deepEqual(out.map((v) => v.reservationId), ['r2', 'r4', 'r1', 'r3']);
  assert.deepEqual(out.map((v) => v.status), ['WAITLISTED', 'CHECKED_IN', 'CONFIRMED', 'CANCELLED']);
  assert.deepEqual(out[1], SeatCore.toAttendeeView(list[3]));
  assert.deepEqual(SeatCore.searchRoster(list, 'dave@', 20).map((v) => v.reservationId), ['r5']);
  assert.deepEqual(list, before, 'searchRoster must not mutate its input');
});

test('searchRoster returns at most limit results', () => {
  const list = Array.from({ length: 30 }, (_, i) =>
    reservation('p' + i, T0 + i, 'CONFIRMED', { name: 'Person ' + String(i).padStart(2, '0'), email: 'p' + i + '@example.com' }));
  const out = SeatCore.searchRoster(list, 'person', 20);
  assert.equal(out.length, 20);
  assert.equal(out[0].name, 'Person 00');
  assert.equal(out[19].name, 'Person 19');
  assert.equal(SeatCore.searchRoster(list, 'person', 3).length, 3);
});
