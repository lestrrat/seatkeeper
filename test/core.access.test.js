'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const SeatCore = require('../src/Core.js');

const HEADER = ['key', 'value'];

function configRows(overrides) {
  const base = {
    event_name: 'Team night',
    event_date: '2026-12-15 18:00',
    event_venue: 'Hall A',
    capacity: '12',
  };
  const merged = { ...base, ...overrides };
  return [HEADER, ...Object.entries(merged).filter(([, v]) => v !== undefined).map(([k, v]) => [k, v])];
}

test('parseConfig accepts a valid config', () => {
  assert.deepEqual(SeatCore.parseConfig(configRows({})), {
    eventName: 'Team night', eventDate: '2026-12-15 18:00', eventVenue: 'Hall A', capacity: 12,
  });
});

test('parseConfig keeps the event_date display string verbatim', () => {
  assert.equal(SeatCore.parseConfig(configRows({ event_date: '2026-12-15 18:00' })).eventDate, '2026-12-15 18:00');
});

test('parseConfig trims cells and parses capacity from a padded string', () => {
  const rows = [[' key ', ' value '], [' event_name ', ' Team night '], ['event_date', ' Fri '],
    ['event_venue', 'Hall A'], [' capacity', ' 12 ']];
  assert.deepEqual(SeatCore.parseConfig(rows),
    { eventName: 'Team night', eventDate: 'Fri', eventVenue: 'Hall A', capacity: 12 });
  assert.equal(SeatCore.parseConfig(configRows({ capacity: '0' })).capacity, 0);
});

test('parseConfig ignores unknown keys such as reply_to', () => {
  const rows = [...configRows({}), ['reply_to', 'someone']];
  assert.deepEqual(SeatCore.parseConfig(rows), SeatCore.parseConfig(configRows({})));
});

test('parseConfig rejects each invalid field', () => {
  const cases = [
    [{ event_name: '' }, 'event_name is required'],
    [{ event_name: undefined }, 'event_name is required'],
    [{ event_date: '  ' }, 'event_date is required'],
    [{ event_venue: '' }, 'event_venue is required'],
    [{ capacity: '' }, 'capacity must be a whole number'],
    [{ capacity: undefined }, 'capacity must be a whole number'],
    [{ capacity: '12.5' }, 'capacity must be a whole number'],
    [{ capacity: '-1' }, 'capacity must be a whole number'],
    [{ capacity: 'abc' }, 'capacity must be a whole number'],
  ];
  for (const [override, needle] of cases) {
    assert.throws(() => SeatCore.parseConfig(configRows(override)), (err) => {
      assert.match(err.message, /^Config: /);
      assert.ok(err.message.includes(needle), JSON.stringify(override) + ' → ' + err.message);
      return true;
    });
  }
});

test('parseConfig lists every problem in one message', () => {
  assert.throws(() => SeatCore.parseConfig(configRows({ event_name: '', event_venue: '', capacity: 'x' })), (err) => {
    assert.match(err.message, /^Config: /);
    assert.ok(err.message.includes('event_name is required'));
    assert.ok(err.message.includes('event_venue is required'));
    assert.ok(err.message.includes('capacity must be a whole number'));
    assert.equal(err.message.split('; ').length, 3);
    return true;
  });
});

test('parseConfig reports missing key/value columns with the data-model message', () => {
  assert.throws(() => SeatCore.parseConfig([['name', 'value'], ['event_name', 'x']]),
    { message: 'Sheet "Config" is missing columns: key. Run setup.' });
  assert.throws(() => SeatCore.parseConfig([]), { message: 'Sheet "Config" is missing columns: key, value. Run setup.' });
});

test('parseStaff normalizes email and role and skips unknown roles and empty emails', () => {
  const info = SeatCore.parseStaff([
    { email: ' Staff@Example.com ', role: 'staff', note: '' },
    { email: 'org@example.com', role: ' Organizer ', note: '' },
    { email: 'other@example.com', role: 'VOLUNTEER', note: '' },
    { email: '', role: 'STAFF', note: '' },
    { email: 'staff@example.com', role: 'STAFF', note: 'dup' },
  ]);
  assert.deepEqual(info, { staff: ['staff@example.com'], organizers: ['org@example.com'] });
});

test('resolveRole covers owner, organizer, staff, unknown, and empty', () => {
  const info = { staff: ['staff@example.com'], organizers: ['org@example.com'] };
  const owner = 'owner@example.com';
  assert.equal(SeatCore.resolveRole('Owner@Example.com', info, owner), 'ORGANIZER');
  assert.equal(SeatCore.resolveRole('org@example.com', info, owner), 'ORGANIZER');
  assert.equal(SeatCore.resolveRole(' STAFF@example.com', info, owner), 'STAFF');
  assert.equal(SeatCore.resolveRole('visitor@example.com', info, owner), null);
  assert.equal(SeatCore.resolveRole('', info, owner), null);
  assert.equal(SeatCore.resolveRole(null, info, owner), null);
  assert.equal(SeatCore.resolveRole('', info, ''), null, 'empty email never matches an empty owner');
  assert.equal(SeatCore.resolveRole('visitor@example.com', info, null), null);
  assert.equal(SeatCore.resolveRole('', { staff: [''], organizers: [''] }, ''), null, 'empty email is never a role');
});

test('parseConfig and parseStaff do not mutate inputs', () => {
  const rows = configRows({});
  const recs = [{ email: 'A@example.com', role: 'staff', note: '' }];
  const rowsCopy = structuredClone(rows);
  const recsCopy = structuredClone(recs);
  SeatCore.parseConfig(rows);
  SeatCore.parseStaff(recs);
  assert.deepEqual(rows, rowsCopy);
  assert.deepEqual(recs, recsCopy);
});
