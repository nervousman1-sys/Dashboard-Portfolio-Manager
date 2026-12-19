// Runs every tests/test-*.js (plain node, no dependencies, no network):  node tests/run-all.js
'use strict';
const fs = require('fs');
const path = require('path');
const { state } = require('./_harness');

const files = fs.readdirSync(__dirname).filter(f => /^test-.*\.js$/.test(f)).sort();
for (const f of files) {
    console.log(`\n=== ${f} ===`);
    require(path.join(__dirname, f));
}
console.log(`\n${files.length} files · ${state.pass} passed · ${state.fail} failed`);
if (state.fail) {
    console.log('\nFailures:\n  - ' + state.failures.join('\n  - '));
    process.exitCode = 1;
}
