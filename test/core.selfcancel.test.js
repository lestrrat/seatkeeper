'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../src/Core.js');

const NOW = Date.parse('2026-12-03T12:00:00Z');

function req(kind, row, user, minute) {
  const id = kind + ':' + String(row).padStart(12, '0');
  return {
    id, kind, source: id + user + minute, slackUser: user, submittedMs: NOW - 3600000 + minute * 60000,
    name: kind === 'registration' ? 'Name ' + user : '', error: ''
  };
}

function run(state, requests) {
  const out = Core.processRequests(state, requests, NOW);
  return {
    out,
    state: { reservations: out.reservations, replies: out.replies, capacity: state.capacity,
      ledger: state.ledger.concat(out.ledgerEntries) }
  };
}

function empty(capacity) {
  return { reservations: [], replies: [], ledger: [], capacity };
}

const statuses = (list) => list.map((r) => r.slackUser + ':' + r.status);

test('cancellation promotes the waitlist ahead of a later registration', () => {
  const seeded = run(empty(1), [req('registration', 2, 'U1', 1), req('registration', 3, 'U2', 2)]).state;
  const { out } = run(seeded, [req('registration', 4, 'U3', 4), req('cancel', 2, 'U1', 3)]);
  assert.deepEqual(statuses(out.reservations), ['U1:CANCELLED', 'U2:CONFIRMED', 'U3:WAITLISTED']);
  assert.equal(out.reservations[0].notifyKind, 'CANCELLED');
  assert.equal(out.reservations[0].cancelledBy, 'U1');
  assert.equal(out.reservations[1].notifyKind, 'PROMOTED');
  assert.equal(out.replies.length, 0);
});

test('register, cancel, and register again in one run end with one active reservation', () => {
  const { out } = run(empty(1),
    [req('registration', 3, 'U1', 3), req('cancel', 2, 'U1', 2), req('registration', 2, 'U1', 1)]);
  assert.deepEqual(statuses(out.reservations), ['U1:CANCELLED', 'U1:CONFIRMED']);
});

test('a cancellation older than the reservation leaves it alone and replies with the status', () => {
  const seeded = run(empty(1), [req('registration', 2, 'U1', 5)]).state;
  const { out } = run(seeded, [req('cancel', 2, 'U1', 1)]);
  assert.deepEqual(statuses(out.reservations), ['U1:CONFIRMED']);
  assert.equal(out.replies[0].notifyKind, 'STATUS_CONFIRMED');
});

test('a cancellation only touches the requester, and replies when there is nothing to cancel', () => {
  const seeded = run(empty(1), [req('registration', 2, 'U1', 1)]).state;
  const { out } = run(seeded, [req('cancel', 2, 'U9', 2)]);
  assert.deepEqual(statuses(out.reservations), ['U1:CONFIRMED']);
  assert.equal(out.replies[0].slackUser, 'U9');
  assert.equal(out.replies[0].notifyKind, 'STATUS_NO_REGISTRATION');
});

test('a checked-in attendee cannot cancel', () => {
  const seeded = run(empty(1), [req('registration', 2, 'U1', 1)]).state;
  seeded.reservations = Core.checkIn(seeded.reservations, seeded.reservations[0].reservationId,
    'owner@example.com', NOW).reservations;
  const { out } = run(seeded, [req('cancel', 2, 'U1', 2)]);
  assert.deepEqual(statuses(out.reservations), ['U1:CHECKED_IN']);
  assert.equal(out.replies[0].notifyKind, 'CANCEL_REFUSED');
});

test('rerunning a cancellation whose ledger row was lost adds no second notice', () => {
  const seeded = run(empty(1), [req('registration', 2, 'U1', 1)]).state;
  const cancel = req('cancel', 2, 'U1', 2);
  const first = run(seeded, [cancel]).state;
  const { out } = run({ ...first, ledger: seeded.ledger }, [cancel]);
  assert.equal(out.ledgerEntries[0].outcome, 'CANCELLED');
  assert.equal(out.ledgerEntries[0].note, 'RECOVERED');
  assert.equal(out.dirtyIds.length, 0);
  assert.equal(out.replies.length, 0);
});
