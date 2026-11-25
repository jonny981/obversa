// @obversa-example-acceptance
// Replace this example with the project owner's acceptance check.
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');

const output = execFileSync(process.execPath, ['-p', 'require("./output.cjs")'], { encoding: 'utf8' });
assert.equal(output.trim(), '42', 'The program must return 42.');
