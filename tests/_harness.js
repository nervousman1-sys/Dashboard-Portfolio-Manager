// Tiny dependency-free test harness (plain node). Each tests/test-*.js file calls test(); the
// counters are shared so tests/run-all.js can report one total and exit non-zero on any failure.
'use strict';
const assert = require('assert');

const state = globalThis.__finextiumTests || (globalThis.__finextiumTests = { pass: 0, fail: 0, failures: [] });

function test(name, fn) {
    try {
        fn();
        state.pass++;
        console.log(`  ✓ ${name}`);
    } catch (e) {
        state.fail++;
        state.failures.push(`${name}: ${e.message}`);
        console.log(`  ✗ ${name}\n      ${String(e.message).split('\n').join('\n      ')}`);
    }
}
function suite(title) { console.log(`\n${title}`); }
const near = (actual, expected, eps, msg) => {
    if (!(typeof actual === 'number' && Math.abs(actual - expected) <= (eps || 1e-9))) {
        throw new assert.AssertionError({ message: `${msg || 'value'}: expected ≈${expected}, got ${actual}`, actual, expected });
    }
};
// When a single file is run directly (node tests/test-x.js), report + set the exit code.
function finishIfMain(mod) {
    if (require.main === mod) {
        console.log(`\n${state.pass} passed, ${state.fail} failed`);
        if (state.fail) process.exitCode = 1;
    }
}

module.exports = { test, suite, assert, near, state, finishIfMain };
