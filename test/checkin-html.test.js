'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'CheckIn.html'), 'utf8');

test('the staff page never uses HTML-injecting APIs or unescaped template output', () => {
  for (const banned of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', '<?!=']) {
    assert.ok(!html.includes(banned), 'CheckIn.html must not contain ' + banned);
  }
});

test('the staff page calls apiSearch and apiCheckIn and escapes the event name', () => {
  assert.ok(html.includes('apiSearch'));
  assert.ok(html.includes('apiCheckIn'));
  assert.ok(html.includes('<?= eventName ?>'));
  assert.ok(html.includes('withFailureHandler'));
});

test('the staff page loads no external resources', () => {
  assert.ok(!/<script[^>]+src=/i.test(html));
  assert.ok(!/<link[^>]+href=/i.test(html));
  assert.ok(!/@import/i.test(html));
});
