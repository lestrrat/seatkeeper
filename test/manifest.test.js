'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'appsscript.json'), 'utf8'));

const SCOPE = 'https://www.googleapis.com/auth/';

test('manifest uses the V8 runtime', () => {
  assert.equal(manifest.runtimeVersion, 'V8');
});

test('web app executes as the deploying user with domain access', () => {
  assert.equal(manifest.webapp.executeAs, 'USER_DEPLOYING');
  assert.equal(manifest.webapp.access, 'DOMAIN');
});

test('manifest declares exactly the expected OAuth scopes', () => {
  const expected = [
    'spreadsheets',
    'forms',
    'script.external_request',
    'script.scriptapp',
    'script.container.ui',
    'userinfo.email',
  ].map((s) => SCOPE + s);
  assert.deepEqual([...manifest.oauthScopes].sort(), [...expected].sort());
  assert.equal(new Set(manifest.oauthScopes).size, manifest.oauthScopes.length, 'no duplicate scopes');
  assert.ok(manifest.oauthScopes.includes(SCOPE + 'script.external_request'));
  assert.ok(!manifest.oauthScopes.includes(SCOPE + 'script.send_mail'));
});
