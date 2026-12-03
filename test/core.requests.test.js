'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const SeatCore = require('../src/Core.js');

const T0 = 1_700_000_000_000;
const NOW = T0 + 60_000;

function req(id, ms, slackUser, extra) {
  const kind = id.startsWith('status') ? 'status' : 'registration';
  const name = kind === 'registration' ? 'Name ' + slackUser : '';
  return { id, kind, source: JSON.stringify([kind, slackUser, ms, id]), slackUser, submittedMs: ms, name, error: '',
    ...extra };
}

function reservation(id, ms, slackUser, status, extra) {
  return {
    reservationId: id, slackUser, name: 'Name ' + slackUser, status, submittedMs: ms, createdMs: T0, confirmedMs: null,
    cancelledMs: null, cancelledBy: '', checkedInMs: null, checkedInBy: '', notifyKind: status,
    notifyStatus: 'SENT', notifyAttempts: 1, notifyClaimedMs: null, notifyLastAttemptMs: T0, notifyError: '',
    ...extra,
  };
}

function byId(list) {
  return Object.fromEntries(list.map((r) => [r.reservationId, r]));
}

function run(state, requests, nowMs = NOW) {
  const full = { reservations: [], replies: [], ledger: [], capacity: 10, ...state };
  const before = structuredClone({ full, requests });
  const out = SeatCore.processRequests(full, requests, nowMs);
  assert.deepEqual({ full, requests }, before, 'processRequests must not mutate its inputs');
  return out;
}

const after = (out, capacity) => ({ reservations: out.reservations, replies: out.replies, ledger: out.ledgerEntries,
  capacity });

test('AT1: with one seat left, the earlier start time gets it even when its row is later', () => {
  const state = { reservations: [reservation('r0', T0, 'U0', 'CONFIRMED')], capacity: 2 };
  const out = run(state, [req('registration:1', T0 + 2000, 'UB'), req('registration:2', T0 + 1000, 'UA')]);
  const res = byId(out.reservations);
  assert.equal(res['registration:2'].status, 'CONFIRMED');
  assert.equal(res['registration:2'].confirmedMs, NOW);
  assert.equal(res['registration:1'].status, 'WAITLISTED');
  assert.equal(res['registration:1'].confirmedMs, null);
  assert.deepEqual(out.dirtyIds, ['registration:2', 'registration:1']);
  assert.equal(SeatCore.occupiedCount(out.reservations), 2);
});

test('equal start times are ordered by request ID (row number)', () => {
  const out = run({ capacity: 1 }, [req('registration:3', T0, 'UB'), req('registration:2', T0, 'UA')]);
  assert.equal(byId(out.reservations)['registration:2'].status, 'CONFIRMED');
  assert.equal(byId(out.reservations)['registration:3'].status, 'WAITLISTED');
});

test('compareSubmissions orders by time, then ID by code unit', () => {
  assert.ok(SeatCore.compareSubmissions({ submittedMs: 1, requestId: 'B' }, { submittedMs: 1, requestId: 'a' }) < 0);
  assert.ok(SeatCore.compareSubmissions({ submittedMs: 1, reservationId: 'z' },
    { submittedMs: 2, reservationId: 'a' }) < 0);
  assert.equal(SeatCore.compareSubmissions({ submittedMs: 1, reservationId: 'q' },
    { submittedMs: 1, reservationId: 'q' }), 0);
});

test('a created reservation and its ledger entry have every field', () => {
  const request = req('registration:2', T0, 'UA', { name: '  Ada Lovelace  ' });
  const out = run({}, [request]);
  assert.deepEqual(out.reservations[0], {
    reservationId: 'registration:2', slackUser: 'UA', name: 'Ada Lovelace', status: 'CONFIRMED', submittedMs: T0,
    createdMs: NOW, confirmedMs: NOW, cancelledMs: null, cancelledBy: '', cancelRequestId: '', checkedInMs: null,
    checkedInBy: '',
    notifyKind: 'CONFIRMED', notifyStatus: 'PENDING', notifyAttempts: 0, notifyClaimedMs: null,
    notifyLastAttemptMs: null, notifyError: '',
  });
  assert.deepEqual(out.ledgerEntries[0], {
    requestId: 'registration:2', kind: 'registration', submittedMs: T0, slackUser: 'UA', name: 'Ada Lovelace',
    processedMs: NOW, outcome: 'CREATED', reservationId: 'registration:2', note: '', source: request.source,
  });
  assert.deepEqual(out.replies, []);
  assert.deepEqual(out.events, []);
});

test('names are cut to NAME_MAX_LEN', () => {
  const out = run({}, [req('registration:2', T0, 'UA', { name: 'n'.repeat(300) })]);
  assert.equal(out.reservations[0].name.length, SeatCore.LIMITS.NAME_MAX_LEN);
});

test('AT2: reprocessing the same rows changes nothing', () => {
  const requests = [req('registration:2', T0, 'UA'), req('registration:3', T0 + 1, 'UB'), req('status:2', T0 + 2, 'UA')];
  const first = run({ capacity: 1 }, requests);
  const second = run(after(first, 1), requests, NOW + 1000);
  assert.deepEqual([second.dirtyIds, second.replyDirtyIds, second.ledgerEntries, second.events], [[], [], [], []]);
  assert.deepEqual(second.reservations, first.reservations);
  assert.deepEqual(second.replies, first.replies);
});

test('AT2: a second registration by the same user is DUPLICATE, keeps positions, and is answered', () => {
  const state = { capacity: 1, reservations: [reservation('a', T0, 'UA', 'CONFIRMED'),
    reservation('b', T0 + 1, 'UB', 'WAITLISTED'), reservation('c', T0 + 2, 'UC', 'WAITLISTED')] };
  const out = run(state, [req('registration:9', T0 + 10, 'UB')]);
  assert.deepEqual(out.dirtyIds, []);
  assert.deepEqual(out.reservations, state.reservations);
  assert.deepEqual(out.ledgerEntries.map((e) => [e.outcome, e.reservationId]), [['DUPLICATE', 'b']]);
  assert.deepEqual(out.replyDirtyIds, ['registration:9']);
  assert.deepEqual([out.replies[0].slackUser, out.replies[0].notifyKind, out.replies[0].notifyStatus],
    ['UB', 'STATUS_WAITLISTED', 'PENDING']);
});

test('a CHECKED_IN reservation also blocks a new registration', () => {
  const out = run({ reservations: [reservation('a', T0, 'UA', 'CHECKED_IN')] }, [req('registration:9', T0 + 10, 'UA')]);
  assert.equal(out.ledgerEntries[0].outcome, 'DUPLICATE');
  assert.deepEqual(out.dirtyIds, []);
});

test('two registrations by one user in the same snapshot create one reservation', () => {
  const out = run({}, [req('registration:3', T0 + 5, 'UA'), req('registration:2', T0, 'UA')]);
  assert.deepEqual(out.reservations.map((r) => r.reservationId), ['registration:2']);
  assert.deepEqual(out.ledgerEntries.map((e) => [e.requestId, e.outcome, e.reservationId]),
    [['registration:2', 'CREATED', 'registration:2'], ['registration:3', 'DUPLICATE', 'registration:2']]);
});

test('a rejected row allocates nothing, is recorded once, and is read again after its contents change', () => {
  const bad = req('registration:2', null, '', { source: '["registration","@someone","x","N"]', error: 'bad row' });
  const first = run({}, [bad]);
  assert.deepEqual([first.reservations, first.replies, first.dirtyIds], [[], [], []]);
  assert.deepEqual(first.ledgerEntries.map((e) => [e.outcome, e.note]), [['REJECTED', 'bad row']]);
  assert.deepEqual(first.events, [{ action: 'REJECTED', reservationId: '', detail: 'registration:2: bad row' }]);
  const second = run(after(first, 10), [bad]);
  assert.deepEqual([second.ledgerEntries, second.events], [[], []]);
  const fixed = run(after(first, 10), [req('registration:2', T0, 'UA')]);
  assert.deepEqual(fixed.ledgerEntries.map((e) => [e.requestId, e.outcome]), [['registration:2~2', 'CREATED']]);
});

test('RECOVERED: a reservation written without its ledger row is not duplicated', () => {
  const existing = reservation('registration:2', T0, 'UA', 'CONFIRMED', { notifyStatus: 'PENDING' });
  const out = run({ reservations: [existing] }, [req('registration:2', T0, 'UA')]);
  assert.deepEqual(out.reservations, [existing]);
  assert.deepEqual(out.dirtyIds, []);
  assert.deepEqual(out.ledgerEntries.map((e) => [e.outcome, e.reservationId, e.note]),
    [['CREATED', 'registration:2', 'RECOVERED']]);
});

test('RECOVERED: a reply written without its ledger row is not added again', () => {
  const first = run({}, [req('registration:2', T0, 'UA'), req('registration:3', T0 + 1, 'UA'), req('status:2', T0, 'UA')]);
  const out = run({ reservations: first.reservations, replies: first.replies },
    [req('registration:2', T0, 'UA'), req('registration:3', T0 + 1, 'UA'), req('status:2', T0, 'UA')]);
  assert.deepEqual([out.dirtyIds, out.replyDirtyIds], [[], []]);
  assert.deepEqual(out.replies, first.replies);
  assert.deepEqual(out.ledgerEntries.map((e) => e.note), ['RECOVERED', 'RECOVERED', 'RECOVERED']);
});

test('RECOVERED: an answered duplicate stays a duplicate after the original is cancelled', () => {
  const requests = [req('registration:2', T0, 'UA'), req('registration:3', T0 + 1, 'UA')];
  const first = run({}, requests);
  const cancelled = SeatCore.cancelReservation(first.reservations, 10, 'registration:2', 'owner@example.com', NOW);
  const out = run({ reservations: cancelled.reservations, replies: first.replies,
    ledger: [first.ledgerEntries[0]] }, requests);
  assert.deepEqual(out.dirtyIds, []);
  assert.deepEqual(out.ledgerEntries.map((e) => [e.requestId, e.outcome, e.note]),
    [['registration:3', 'DUPLICATE', 'RECOVERED']]);
});

test('moved rows are recognised by contents; a new request on a used row number gets a suffixed ID', () => {
  const a = req('registration:2', T0, 'UA');
  const b = req('registration:3', T0 + 1, 'UB');
  const first = run({}, [a, b]);
  // The organizer deleted row 2: B moved up, and a new request C then landed on row 3.
  const out = run(after(first, 10), [{ ...b, id: 'registration:2' }, req('registration:3', T0 + 5, 'UC')]);
  assert.deepEqual(out.ledgerEntries.map((e) => [e.requestId, e.slackUser, e.outcome]),
    [['registration:3~2', 'UC', 'CREATED']]);
  assert.deepEqual(out.reservations.map((r) => [r.reservationId, r.slackUser]),
    [['registration:2', 'UA'], ['registration:3', 'UB'], ['registration:3~2', 'UC']]);
});

test('LATE: a registration older than the newest processed one is processed and flagged', () => {
  const state = { ledger: [{ requestId: 'z', kind: 'registration', outcome: 'CREATED', submittedMs: T0 + 10_000,
    source: 'z' }] };
  const out = run(state, [req('registration:5', T0 + 5000, 'UL'), req('registration:6', T0 + 20_000, 'UF')]);
  assert.deepEqual(out.ledgerEntries.map((e) => [e.requestId, e.outcome, e.note]),
    [['registration:5', 'CREATED', 'LATE'], ['registration:6', 'CREATED', '']]);
  assert.deepEqual(out.events, [{ action: 'LATE_ORDER', reservationId: 'registration:5', detail: 'registration:5' }]);
});

test('status and rejected ledger entries never make a registration LATE', () => {
  const state = { ledger: [
    { requestId: 's', kind: 'status', outcome: 'ANSWERED', submittedMs: T0 + 10_000, source: 's' },
    { requestId: 'x', kind: 'registration', outcome: 'REJECTED', submittedMs: T0 + 10_000, source: 'x' }] };
  assert.equal(run(state, [req('registration:5', T0, 'UA')]).ledgerEntries[0].note, '');
});

test('status requests are answered after registrations, with only the requester\'s own record', () => {
  const state = { capacity: 2, reservations: [
    reservation('ci', T0, 'UCI', 'CHECKED_IN'),
    reservation('old', T0 + 1, 'UX', 'CANCELLED', { name: 'Old X' }),
    reservation('new', T0 + 2, 'UX', 'CANCELLED', { name: 'New X' })] };
  const out = run(state, [req('status:2', T0, 'UNEW'), req('status:3', T0, 'UCI'), req('status:4', T0, 'UX'),
    req('status:5', T0, 'UNONE'), req('registration:2', T0 + 100, 'UNEW')]);
  assert.deepEqual(out.replies.map((r) => [r.reservationId, r.slackUser, r.name, r.notifyKind]), [
    ['status:2', 'UNEW', 'Name UNEW', 'STATUS_CONFIRMED'],
    ['status:3', 'UCI', 'Name UCI', 'STATUS_CHECKED_IN'],
    ['status:4', 'UX', 'New X', 'STATUS_CANCELLED'],
    ['status:5', 'UNONE', '', 'STATUS_NO_REGISTRATION'],
  ]);
  assert.deepEqual(out.ledgerEntries.map((e) => e.outcome),
    ['CREATED', 'ANSWERED', 'ANSWERED', 'ANSWERED', 'ANSWERED']);
  assert.deepEqual(out.dirtyIds, ['registration:2'], 'status requests never change a reservation');
});

test('re-registration after CANCELLED creates a new reservation at the back of the line', () => {
  const state = { capacity: 1, reservations: [reservation('old', T0, 'UA', 'CANCELLED', { cancelledMs: T0 + 1 }),
    reservation('b', T0 + 1, 'UB', 'CONFIRMED')] };
  const out = run(state, [req('registration:9', T0 + 100, 'UA')]);
  const res = byId(out.reservations);
  assert.equal(res.old.status, 'CANCELLED');
  assert.equal(res['registration:9'].status, 'WAITLISTED');
  assert.deepEqual(out.dirtyIds, ['registration:9']);
});

test('raised capacity promotes the waitlist in submission order before new registrations', () => {
  const state = { capacity: 3, reservations: [reservation('a', T0, 'UA', 'CONFIRMED'),
    reservation('w2', T0 + 2, 'UW2', 'WAITLISTED'), reservation('w1', T0 + 1, 'UW1', 'WAITLISTED'),
    reservation('w3', T0 + 3, 'UW3', 'WAITLISTED')] };
  const out = run(state, [req('registration:9', T0 + 10, 'UN')]);
  const res = byId(out.reservations);
  assert.deepEqual(['w1', 'w2', 'w3', 'registration:9'].map((id) => res[id].status),
    ['CONFIRMED', 'CONFIRMED', 'WAITLISTED', 'WAITLISTED']);
  assert.deepEqual(out.dirtyIds, ['w1', 'w2', 'registration:9']);
  for (const id of ['w1', 'w2']) {
    assert.deepEqual([res[id].confirmedMs, res[id].notifyKind, res[id].notifyStatus, res[id].notifyAttempts,
      res[id].notifyLastAttemptMs], [NOW, 'PROMOTED', 'PENDING', 0, null]);
  }
});

test('promoteWaitlist: no promotion when full; CHECKED_IN counts toward capacity', () => {
  const list = [reservation('c', T0, 'UC', 'CHECKED_IN'), reservation('w', T0 + 1, 'UW', 'WAITLISTED')];
  const before = structuredClone(list);
  const out = SeatCore.promoteWaitlist(list, 1, NOW);
  assert.deepEqual([out.dirtyIds, out.events], [[], []]);
  assert.notEqual(out.reservations, list, 'returns a new array');
  const out2 = SeatCore.promoteWaitlist(list, 2, NOW);
  assert.deepEqual(out2.dirtyIds, ['w']);
  assert.deepEqual(out2.events, [{ action: 'PROMOTE', reservationId: 'w', detail: '' }]);
  assert.deepEqual(list, before, 'promoteWaitlist must not mutate its input');
});

test('occupiedCount counts CONFIRMED and CHECKED_IN only', () => {
  const list = ['CONFIRMED', 'CHECKED_IN', 'WAITLISTED', 'CANCELLED', 'CONFIRMED']
    .map((s, i) => reservation('r' + i, T0 + i, 'U' + i, s));
  assert.equal(SeatCore.occupiedCount(list), 3);
});
