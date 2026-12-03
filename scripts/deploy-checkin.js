'use strict';

// Publishes the check-in web page and records its address, so the "Add check-in link" window can fill it in. Apps
// Script does not reliably report a web app's own address, so the address is built from the deployment ID that clasp
// prints. It goes into src/DeployedUrl.js, which is gitignored and uploaded with the code.
//
// Run from the project root: node scripts/deploy-checkin.js

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DESCRIPTION = 'check-in';
const URL_FILE = path.join(__dirname, '..', 'src', 'DeployedUrl.js');

// The ID of the versioned deployment described "check-in", or null. `listing` is `clasp list-deployments` output.
function findDeployment(listing) {
  const ids = [...listing.matchAll(/^- ([A-Za-z0-9_-]+) @\d+ - check-in\s*$/gm)].map((m) => m[1]);
  if (ids.length > 1) throw new Error('More than one "check-in" deployment. Archive all but one, then run again.');
  return ids.length ? ids[0] : null;
}

// The ID in `clasp create-deployment` or `update-deployment` output.
function deployedId(output) {
  const m = output.match(/\b(?:Deployed|Redeployed) ([A-Za-z0-9_-]+) @\d+/);
  if (!m) throw new Error('clasp did not report a deployment:\n' + output);
  return m[1];
}

function urlFileText(id) {
  return '// Written by scripts/deploy-checkin.js. Do not commit.\n' +
    "var DeployedCheckin = { url: 'https://script.google.com/macros/s/" + id + "/exec' };\n";
}

function publish(clasp, writeUrlFile) {
  clasp(['push', '--force']);
  const existing = findDeployment(clasp(['list-deployments']));
  const args = existing ? ['update-deployment', existing] : ['create-deployment'];
  const id = deployedId(clasp(args.concat('--description', DESCRIPTION)));
  writeUrlFile(urlFileText(id));
  clasp(['push', '--force']);
  return { id, created: !existing };
}

function runClasp(args) {
  return execFileSync('npx', ['--yes', '@google/clasp@3', ...args], { encoding: 'utf8' });
}

if (require.main === module) {
  const result = publish(runClasp, (text) => fs.writeFileSync(URL_FILE, text));
  console.log((result.created ? 'Created' : 'Updated') + ' the check-in page.');
  console.log('Refresh the Sheet: Seatkeeper → Add check-in link now fills in its address.');
}

module.exports = { findDeployment, deployedId, urlFileText, publish };
