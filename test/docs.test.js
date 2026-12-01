'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const runbook = fs.readFileSync(path.join(ROOT, 'docs', 'verification.md'), 'utf8');

function headings(text) {
  return text.split(/\r?\n/).filter((l) => /^## /.test(l)).map((l) => l.slice(3).trim());
}

test('README has the required sections', () => {
  const h = headings(readme);
  for (const name of ['Deployment', 'Slack app', 'Permissions', 'Event configuration', 'Day-of operation', 'Tests']) {
    assert.ok(h.includes(name), 'README is missing "## ' + name + '"');
  }
});

test('README mentions the token property, bot scopes, and the main failure codes', () => {
  for (const needle of ['SLACK_BOT_TOKEN', 'users:read.email', 'chat:write', 'im:write', 'token_missing',
    'users_not_found']) {
    assert.ok(readme.includes(needle), 'README does not mention ' + needle);
  }
});

test('README Tests section shows the capped npm test command', () => {
  assert.ok(readme.includes('systemd-run --user --scope -p MemoryMax=3G -p MemorySwapMax=0 -- nice -n 19 timeout 300 npm test'));
});

test('README Event configuration lists every Config key', () => {
  for (const key of ['event_name', 'event_date', 'event_venue', 'capacity']) {
    assert.ok(readme.includes('`' + key + '`'), 'README does not list ' + key);
  }
});

test('verification runbook has the smoke check and one section per acceptance test', () => {
  const h = headings(runbook);
  for (const name of ['Deployment smoke check', 'AT1', 'AT2', 'AT3', 'AT4', 'AT5', 'AT6']) {
    assert.ok(h.includes(name), 'docs/verification.md is missing "## ' + name + '"');
  }
  assert.ok(h.indexOf('Deployment smoke check') < h.indexOf('AT1'), 'smoke check comes before AT1');
});
