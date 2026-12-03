'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { findDeployment, deployedId, urlFileText, publish } = require('../scripts/deploy-checkin.js');

const LISTING = 'Found 2 deployments.\n- head-id @HEAD \n- page-id @3 - check-in\n';

test('only the versioned check-in deployment is picked', () => {
  assert.equal(findDeployment(LISTING), 'page-id');
  assert.equal(findDeployment('Found 1 deployment.\n- head-id @HEAD \n'), null);
  assert.throws(() => findDeployment(LISTING + '- other-id @4 - check-in\n'), /More than one/);
});

test('unexpected clasp output is an error', () => {
  assert.equal(deployedId('Redeployed page-id @4'), 'page-id');
  assert.throws(() => deployedId('something else'), /did not report/);
});

test('publishing updates an existing page, or creates one, then records its address and uploads it', () => {
  for (const [listing, verb] of [[LISTING, 'update-deployment'], ['- head-id @HEAD \n', 'create-deployment']]) {
    const calls = [];
    const clasp = (args) => {
      calls.push(args[0]);
      return args[0] === 'list-deployments' ? listing : 'Deployed page-id @5';
    };
    publish(clasp, (text) => {
      calls.push('write');
      const context = vm.createContext({});
      vm.runInContext(text, context);
      assert.equal(context.DeployedCheckin.url, 'https://script.google.com/macros/s/page-id/exec');
    });
    assert.deepEqual(calls, ['push', 'list-deployments', verb, 'write', 'push']);
    assert.equal(urlFileText('page-id').includes('Do not commit'), true);
  }
});
