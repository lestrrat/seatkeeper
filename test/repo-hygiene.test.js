'use strict';

// Fails when the repository contains company identifiers or credentials: real email domains, long ID-like tokens
// (Apps Script / Google IDs are ~57 chars), or Slack token shapes. Negative fixtures below are built by string
// concatenation so this file does not trip its own email check.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SELF = path.relative(ROOT, __filename).split(path.sep).join('/');
const SCAN_ROOTS = ['src', 'scripts', 'test', 'docs', 'README.md', 'CLAUDE.md'];
// Local deployment output that holds a real ID. It must stay gitignored and untracked.
const LOCAL_FILES = ['.clasp.json', 'src/DeployedUrl.js'];
const ALLOWED_EMAIL_DOMAINS = new Set(['example.com', 'example.org']);

const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g;
const LONG_TOKEN_RE = /[A-Za-z0-9_-]{50,}/g;
const SLACK_TOKEN_RES = [/xox[a-z]-[A-Za-z0-9-]+/g, /xapp-[A-Za-z0-9-]+/g];

function listFiles(rel) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return [];
  const st = fs.statSync(abs);
  if (st.isFile()) return [rel];
  if (!st.isDirectory()) return [];
  const out = [];
  for (const name of fs.readdirSync(abs).sort()) {
    out.push(...listFiles(rel + '/' + name));
  }
  return out;
}

// Returns a list of problem strings for one file's text. relPath decides whether the self-skip applies.
function scanText(relPath, text) {
  const problems = [];
  for (const m of text.matchAll(EMAIL_RE)) {
    const domain = m[0].slice(m[0].indexOf('@') + 1).toLowerCase();
    if (!ALLOWED_EMAIL_DOMAINS.has(domain)) problems.push(relPath + ': email with non-example domain ' + domain);
  }
  if (relPath !== SELF) {
    for (const m of text.matchAll(LONG_TOKEN_RE)) {
      problems.push(relPath + ': ID-like token of ' + m[0].length + ' chars starting ' + m[0].slice(0, 8));
    }
    for (const re of SLACK_TOKEN_RES) {
      for (const m of text.matchAll(re)) {
        problems.push(relPath + ': Slack token shape starting ' + m[0].slice(0, 5));
      }
    }
  }
  return problems;
}

test('scanner flags a non-example email, a long token, and Slack token shapes', () => {
  const email = 'someone' + '@' + 'corp-name' + '.co.jp';
  const longToken = 'A1b2'.repeat(15);
  const botToken = 'xo' + 'xb-' + '1234-abcd';
  const appToken = 'xa' + 'pp-' + '1-A2-3';
  const problems = scanText('docs/fixture.md', [email, longToken, botToken, appToken].join('\n'));
  assert.equal(problems.filter((p) => p.includes('non-example domain')).length, 1);
  assert.equal(problems.filter((p) => p.includes('ID-like token')).length, 1);
  assert.equal(problems.filter((p) => p.includes('Slack token shape')).length, 2);
});

test('scanner accepts example domains, the clasp package name, and the xoxb-… prefix mention', () => {
  const text = [
    'owner' + '@' + 'example.com',
    'staff' + '@' + 'example.org',
    'npx --yes @google/clasp@3 login',
    'token looks like xoxb-…',
    'a'.repeat(49),
  ].join('\n');
  assert.deepEqual(scanText('docs/fixture.md', text), []);
});

test('scanner skips long-token and Slack-token checks for this file only', () => {
  const text = 'b'.repeat(60) + ' ' + 'xo' + 'xp-' + '99';
  assert.deepEqual(scanText(SELF, text), []);
  assert.equal(scanText('test/other.test.js', text).length, 2);
  const email = 'x' + '@' + 'real-company' + '.com';
  assert.equal(scanText(SELF, email).length, 1, 'email check still applies to this file');
});

test('tracked text contains no company identifiers or credentials', () => {
  const files = SCAN_ROOTS.flatMap(listFiles).filter((f) => !LOCAL_FILES.includes(f));
  assert.ok(files.length > 0, 'scan found files');
  const problems = [];
  for (const rel of files) {
    problems.push(...scanText(rel, fs.readFileSync(path.join(ROOT, rel), 'utf8')));
  }
  assert.deepEqual(problems, []);
});

test('local deployment files are gitignored and not tracked', () => {
  const ignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split(/\r?\n/).map((l) => l.trim());
  for (const file of LOCAL_FILES) {
    assert.ok(ignore.includes(file), '.gitignore lists ' + file);
    const tracked = execFileSync('git', ['ls-files', file], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(tracked.trim(), '', file + ' is not tracked');
  }
});
