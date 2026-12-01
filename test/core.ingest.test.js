'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const SeatCore = require('../src/Core.js');

const T0 = 1_700_000_000_000;
const NOW = T0 + 60_000;

function resp(id, ms, email, name) {
  return { responseId: id, submittedMs: ms, email, name: name === undefined ? 'Name ' + id : name };
}

function reservation(id, ms, email, status, extra) {
  return {
    reservationId: id, email, name: 'Name ' + id, status, submittedMs: ms, createdMs: T0, confirmedMs: null,
    cancelledMs: null, cancelledBy: '', checkedInMs: null, checkedInBy: '', notifyKind: status,
    notifyStatus: 'SENT', notifyAttempts: 1, notifyClaimedMs: null, notifyLastAttemptMs: T0, notifyError: '',
    ...extra,
  };
}

function byId(list) {
  return Object.fromEntries(list.map((r) => [r.reservationId, r]));
}

function ingestFrozen(state, responses, nowMs) {
  const before = structuredClone({ state, responses });
  const out = SeatCore.ingestResponses(state, responses, nowMs);
  assert.deepEqual({ state, responses }, before, 'ingestResponses must not mutate its inputs');
  return out;
}

test('AT1: with one seat left, the earlier submission gets it even when passed second', () => {
  const state = {
    reservations: [reservation('r0', T0, 'zero@example.com', 'CONFIRMED')],
    ledger: [{ responseId: 'r0', submittedMs: T0 }],
    capacity: 2,
  };
  const later = resp('later', T0 + 2000, 'b@example.com');
  const earlier = resp('earlier', T0 + 1000, 'a@example.com');
  const out = ingestFrozen(state, [later, earlier], NOW);
  const res = byId(out.reservations);
  assert.equal(res.earlier.status, 'CONFIRMED');
  assert.equal(res.earlier.confirmedMs, NOW);
  assert.equal(res.earlier.notifyKind, 'CONFIRMED');
  assert.equal(res.later.status, 'WAITLISTED');
  assert.equal(res.later.confirmedMs, null);
  assert.equal(res.later.notifyKind, 'WAITLISTED');
  assert.deepEqual(out.dirtyIds, ['earlier', 'later']);
  assert.deepEqual(out.ledgerEntries.map((e) => [e.responseId, e.outcome]), [['earlier', 'CREATED'], ['later', 'CREATED']]);
  assert.equal(SeatCore.occupiedCount(out.reservations), 2);
});

test('created reservation has every field with a fresh PENDING notify slot', () => {
  const out = ingestFrozen({ reservations: [], ledger: [], capacity: 5 },
    [resp('x1', T0, ' Mixed@Example.COM ', '  Ada Lovelace  ')], NOW);
  assert.deepEqual(out.reservations[0], {
    reservationId: 'x1', email: 'mixed@example.com', name: 'Ada Lovelace', status: 'CONFIRMED', submittedMs: T0,
    createdMs: NOW, confirmedMs: NOW, cancelledMs: null, cancelledBy: '', checkedInMs: null, checkedInBy: '',
    notifyKind: 'CONFIRMED', notifyStatus: 'PENDING', notifyAttempts: 0, notifyClaimedMs: null,
    notifyLastAttemptMs: null, notifyError: '',
  });
  assert.deepEqual(out.ledgerEntries[0], {
    responseId: 'x1', submittedMs: T0, email: 'mixed@example.com', name: 'Ada Lovelace', processedMs: NOW,
    outcome: 'CREATED', reservationId: 'x1', note: '',
  });
  assert.deepEqual(out.events, []);
});

test('names are cut to NAME_MAX_LEN', () => {
  const out = ingestFrozen({ reservations: [], ledger: [], capacity: 1 }, [resp('x', T0, 'a@example.com', 'n'.repeat(300))], NOW);
  assert.equal(out.reservations[0].name.length, SeatCore.LIMITS.NAME_MAX_LEN);
});

test('AT1: selectReadyResponses applies the settle cutoff, drops ledger ids, and sorts', () => {
  const cutoff = T0 + 5000;
  const responses = [
    resp('c', T0 + 5001, 'c@example.com'),
    resp('b', T0 + 5000, 'b@example.com'),
    resp('a', T0 + 1000, 'a@example.com'),
    resp('done', T0, 'd@example.com'),
  ];
  const before = structuredClone(responses);
  const ready = SeatCore.selectReadyResponses(responses, [{ responseId: 'done', submittedMs: T0 }], cutoff);
  assert.deepEqual(ready.map((r) => r.responseId), ['a', 'b']);
  assert.deepEqual(responses, before);
});

test('ties on submittedMs are broken by id using code-unit order, not locale order', () => {
  // Code-unit order puts 'B' (0x42) before 'a' (0x61); localeCompare would put 'a' first.
  const out = ingestFrozen({ reservations: [], ledger: [], capacity: 1 },
    [resp('a', T0, 'a@example.com'), resp('B', T0, 'b@example.com')], NOW);
  const res = byId(out.reservations);
  assert.equal(res.B.status, 'CONFIRMED');
  assert.equal(res.a.status, 'WAITLISTED');
  assert.ok(SeatCore.compareSubmissions({ submittedMs: 1, responseId: 'B' }, { submittedMs: 1, responseId: 'a' }) < 0);
  assert.ok(SeatCore.compareSubmissions({ submittedMs: 1, reservationId: 'z' }, { submittedMs: 2, reservationId: 'a' }) < 0);
  assert.equal(SeatCore.compareSubmissions({ submittedMs: 1, reservationId: 'q' }, { submittedMs: 1, reservationId: 'q' }), 0);
  assert.ok(SeatCore.compareSubmissions({ submittedMs: 1, reservationId: 'b' }, { submittedMs: 1, reservationId: 'a' }) > 0);
});

test('AT2: re-ingesting the same responses changes nothing', () => {
  const responses = [resp('a', T0, 'a@example.com'), resp('b', T0 + 1, 'b@example.com')];
  const first = ingestFrozen({ reservations: [], ledger: [], capacity: 1 }, responses, NOW);
  const second = ingestFrozen({ reservations: first.reservations, ledger: first.ledgerEntries, capacity: 1 },
    responses, NOW + 1000);
  assert.deepEqual(second.dirtyIds, []);
  assert.deepEqual(second.ledgerEntries, []);
  assert.deepEqual(second.events, []);
  assert.deepEqual(second.reservations, first.reservations);
});

test('AT2: a second submission from the same account is DUPLICATE and keeps seat count and positions', () => {
  const state = {
    reservations: [
      reservation('a', T0, 'a@example.com', 'CONFIRMED'),
      reservation('b', T0 + 1, 'b@example.com', 'WAITLISTED'),
      reservation('c', T0 + 2, 'c@example.com', 'WAITLISTED'),
    ],
    ledger: [{ responseId: 'a', submittedMs: T0 }, { responseId: 'b', submittedMs: T0 + 1 },
      { responseId: 'c', submittedMs: T0 + 2 }],
    capacity: 1,
  };
  const out = ingestFrozen(state, [resp('b2', T0 + 10, ' B@example.com'), resp('a2', T0 + 11, 'a@example.com')], NOW);
  assert.deepEqual(out.dirtyIds, []);
  assert.deepEqual(out.reservations, state.reservations);
  assert.deepEqual(out.ledgerEntries.map((e) => [e.responseId, e.outcome, e.reservationId]),
    [['b2', 'DUPLICATE', 'b'], ['a2', 'DUPLICATE', 'a']]);
  assert.equal(SeatCore.occupiedCount(out.reservations), 1);
});

test('a CHECKED_IN reservation also blocks a new submission as DUPLICATE', () => {
  const state = { reservations: [reservation('a', T0, 'a@example.com', 'CHECKED_IN')], ledger: [], capacity: 5 };
  const out = ingestFrozen(state, [resp('a2', T0 + 10, 'a@example.com')], NOW);
  assert.equal(out.ledgerEntries[0].outcome, 'DUPLICATE');
  assert.deepEqual(out.dirtyIds, []);
});

test('two submissions from one account in the same batch create one reservation', () => {
  const out = ingestFrozen({ reservations: [], ledger: [], capacity: 5 },
    [resp('second', T0 + 5, 'a@example.com'), resp('first', T0, 'a@example.com')], NOW);
  assert.deepEqual(out.reservations.map((r) => r.reservationId), ['first']);
  assert.deepEqual(out.ledgerEntries.map((e) => [e.responseId, e.outcome, e.reservationId]),
    [['first', 'CREATED', 'first'], ['second', 'DUPLICATE', 'first']]);
});

test('a response id repeated inside one batch is processed once', () => {
  const out = ingestFrozen({ reservations: [], ledger: [], capacity: 5 },
    [resp('x', T0, 'a@example.com'), resp('x', T0, 'a@example.com')], NOW);
  assert.equal(out.ledgerEntries.length, 1);
  assert.equal(out.reservations.length, 1);
});

test('missing email is REJECTED with no reservation', () => {
  const out = ingestFrozen({ reservations: [], ledger: [], capacity: 5 }, [resp('x', T0, '  ')], NOW);
  assert.deepEqual(out.reservations, []);
  assert.deepEqual(out.dirtyIds, []);
  assert.equal(out.ledgerEntries[0].outcome, 'REJECTED');
  assert.equal(out.ledgerEntries[0].note, 'missing email');
  assert.equal(out.ledgerEntries[0].reservationId, '');
  assert.equal(out.ledgerEntries[0].processedMs, NOW);
});

test('RECOVERED: a reservation written without its ledger row is not duplicated', () => {
  const existing = reservation('x', T0, 'a@example.com', 'CONFIRMED', { notifyStatus: 'PENDING' });
  const out = ingestFrozen({ reservations: [existing], ledger: [], capacity: 5 }, [resp('x', T0, 'a@example.com')], NOW);
  assert.deepEqual(out.reservations, [existing]);
  assert.deepEqual(out.dirtyIds, []);
  assert.equal(out.ledgerEntries[0].outcome, 'CREATED');
  assert.equal(out.ledgerEntries[0].note, 'RECOVERED');
  assert.equal(out.ledgerEntries[0].reservationId, 'x');
});

test('LATE: a response older than the newest ledger entry is processed and flagged', () => {
  const state = { reservations: [], ledger: [{ responseId: 'z', submittedMs: T0 + 10_000 }], capacity: 5 };
  const out = ingestFrozen(state, [resp('late', T0 + 5000, 'l@example.com'), resp('fresh', T0 + 20_000, 'f@example.com')], NOW);
  const entries = Object.fromEntries(out.ledgerEntries.map((e) => [e.responseId, e]));
  assert.equal(entries.late.note, 'LATE');
  assert.equal(entries.late.outcome, 'CREATED');
  assert.equal(entries.fresh.note, '');
  assert.deepEqual(out.events, [{ action: 'LATE_ORDER', reservationId: 'late', detail: 'response late' }]);
});

test('LATE is appended to another note', () => {
  const state = { reservations: [], ledger: [{ responseId: 'z', submittedMs: T0 + 10_000 }], capacity: 5 };
  const out = ingestFrozen(state, [resp('late', T0, '')], NOW);
  assert.equal(out.ledgerEntries[0].note, 'missing email; LATE');
  assert.equal(out.events[0].action, 'LATE_ORDER');
});

test('re-registration after CANCELLED creates a new reservation at the back of the line', () => {
  const state = {
    reservations: [
      reservation('old', T0, 'a@example.com', 'CANCELLED', { cancelledMs: T0 + 1 }),
      reservation('b', T0 + 1, 'b@example.com', 'CONFIRMED'),
    ],
    ledger: [{ responseId: 'old', submittedMs: T0 }, { responseId: 'b', submittedMs: T0 + 1 }],
    capacity: 1,
  };
  const out = ingestFrozen(state, [resp('new', T0 + 100, 'a@example.com')], NOW);
  const res = byId(out.reservations);
  assert.equal(res.old.status, 'CANCELLED');
  assert.equal(res.new.status, 'WAITLISTED');
  assert.equal(res.new.submittedMs, T0 + 100);
  assert.deepEqual(out.dirtyIds, ['new']);
});

test('raised capacity promotes the waitlist in submission order before new registrations', () => {
  const state = {
    reservations: [
      reservation('a', T0, 'a@example.com', 'CONFIRMED'),
      reservation('w2', T0 + 2, 'w2@example.com', 'WAITLISTED'),
      reservation('w1', T0 + 1, 'w1@example.com', 'WAITLISTED'),
      reservation('w3', T0 + 3, 'w3@example.com', 'WAITLISTED'),
    ],
    ledger: [],
    capacity: 3,
  };
  const out = ingestFrozen(state, [resp('n', T0 + 10, 'n@example.com')], NOW);
  const res = byId(out.reservations);
  assert.equal(res.w1.status, 'CONFIRMED');
  assert.equal(res.w2.status, 'CONFIRMED');
  assert.equal(res.w3.status, 'WAITLISTED');
  assert.equal(res.n.status, 'WAITLISTED');
  assert.deepEqual(out.events.filter((e) => e.action === 'PROMOTE').map((e) => e.reservationId), ['w1', 'w2']);
  assert.deepEqual(out.dirtyIds, ['w1', 'w2', 'n']);
  for (const id of ['w1', 'w2']) {
    assert.equal(res[id].confirmedMs, NOW);
    assert.equal(res[id].notifyKind, 'PROMOTED');
    assert.equal(res[id].notifyStatus, 'PENDING');
    assert.equal(res[id].notifyAttempts, 0);
    assert.equal(res[id].notifyLastAttemptMs, null);
  }
});

test('promoteWaitlist: no promotion when full; CHECKED_IN counts toward capacity', () => {
  const list = [
    reservation('c', T0, 'c@example.com', 'CHECKED_IN'),
    reservation('w', T0 + 1, 'w@example.com', 'WAITLISTED'),
  ];
  const before = structuredClone(list);
  const out = SeatCore.promoteWaitlist(list, 1, NOW);
  assert.deepEqual(out.dirtyIds, []);
  assert.deepEqual(out.events, []);
  assert.deepEqual(out.reservations, list);
  assert.notEqual(out.reservations, list, 'returns a new array');
  const out2 = SeatCore.promoteWaitlist(list, 2, NOW);
  assert.deepEqual(out2.dirtyIds, ['w']);
  assert.deepEqual(out2.events, [{ action: 'PROMOTE', reservationId: 'w', detail: '' }]);
  assert.deepEqual(list, before, 'promoteWaitlist must not mutate its input');
});

test('occupiedCount counts CONFIRMED and CHECKED_IN only', () => {
  const list = ['CONFIRMED', 'CHECKED_IN', 'WAITLISTED', 'CANCELLED', 'CONFIRMED'].map((s, i) =>
    reservation('r' + i, T0 + i, 'r' + i + '@example.com', s));
  assert.equal(SeatCore.occupiedCount(list), 3);
});
