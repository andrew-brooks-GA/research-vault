// scripts/fail-first.mjs: the parts that decide what a run showed. The script's own run (a worktree, two test
// runs) is exercised by hand; these tests start no process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baseVerdict, failFirstArgs, failFirstRecord, insideRepository } from '../scripts/fail-first.mjs';

test('failFirstArgs reads test files, a name and a base, and refuses none, an unknown option or an option with no value', () => {
  assert.deepEqual(failFirstArgs(['test/helpers.mjs', '--name', 'x y', '--base', 'HEAD~1']), { files: ['test/helpers.mjs'], name: 'x y', base: 'HEAD~1' });
  assert.deepEqual(failFirstArgs(['test/helpers.mjs']), { files: ['test/helpers.mjs'], name: null, base: 'HEAD' });
  for (const words of [[], ['--name', 'x'], ['test/helpers.mjs', '--force'], ['test/helpers.mjs', '--base'], ['test/helpers.mjs', '--name', '--base', 'HEAD']]) {
    assert.equal(failFirstArgs(words), null, words.join(' '));
  }
});

test('insideRepository refuses an absolute path and one with a .. part', () => {
  assert.equal(insideRepository('test/helpers.mjs'), true);
  for (const file of ['/etc/passwd', '../outside', 'sub/../../outside', '']) assert.equal(insideRepository(file), false, file);
});

test('baseVerdict tells a failed assertion from a test that could not be loaded, and from one that passed', () => {
  const run = (status, output, stopped = false) => baseVerdict({ status, output, stopped });
  assert.equal(run(1, 'AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal'), 'failed');
  assert.equal(run(1, "SyntaxError: The requested module '../bin/lib/x.ts' does not provide an export named 'y'"), 'failed to load');
  assert.equal(run(1, "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/r/bin/lib/new.ts' imported from /r/test/helpers.mjs"), 'failed to load');
  assert.equal(run(0, 'AssertionError in a name'), 'passed');
});

test('baseVerdict calls an assertion whose message quotes a loader error a failure, not a load failure', () => {
  assert.equal(baseVerdict({ status: 1, output: 'AssertionError [ERR_ASSERTION]: got "Error [ERR_MODULE_NOT_FOUND]: x"', stopped: false }), 'failed');
});

test('baseVerdict does not judge a stopped run or one that lacks a test helper', () => {
  assert.match(baseVerdict({ status: null, output: '', stopped: true }), /^not judged/);
  assert.match(baseVerdict({ status: 1, output: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/r/test/new-helper.mjs' imported from /r/test/helpers.mjs", stopped: false }), /^not judged: a test helper/);
});

test('baseVerdict does not judge a run in which a test timed out', () => {
  assert.match(baseVerdict({ status: 1, output: 'Error: test timed out after 600000ms', stopped: false }), /^not judged/);
});

test('failFirstRecord does not judge a working tree run in which no test ran', () => {
  const record = failFirstRecord({ files: ['test/helpers.mjs'], name: 'no such name', base: 'HEAD', revision: 'abc1234', baseResult: 'failed to load', candidate: { status: 0, stopped: false, output: '\u2714 test/helpers.mjs (12.5ms)\nℹ tests 1\nℹ pass 1\n' } });
  assert.equal(record.code, 2);
  assert.match(record.text, /no test ran/);
});

test('failFirstRecord judges a working tree run in which one test of the file ran, and not one in which a test timed out', () => {
  const row = { files: ['test/helpers.mjs'], name: 'x', base: 'HEAD', revision: 'abc1234', baseResult: 'failed' };
  assert.equal(failFirstRecord({ ...row, candidate: { status: 0, stopped: false, output: '\u2714 the one test named x (1.2ms)\nℹ tests 1\n' } }).code, 0);
  assert.equal(failFirstRecord({ ...row, candidate: { status: 1, stopped: false, output: 'Error: test timed out after 600000ms\n' } }).code, 2);
});

test('failFirstRecord gives 0 only when the base run fails and the working tree passes, and 2 when a run was not judged', () => {
  const row = { files: ['test/helpers.mjs'], name: 'x', base: 'HEAD', revision: 'abc1234' };
  const passed = { status: 0, stopped: false, output: 'ℹ tests 3\n' };
  const failed = { status: 1, stopped: false, output: 'ℹ tests 3\n' };
  assert.equal(failFirstRecord({ ...row, baseResult: 'failed', candidate: passed }).code, 0);
  assert.equal(failFirstRecord({ ...row, baseResult: 'failed to load', candidate: passed }).code, 0);
  assert.equal(failFirstRecord({ ...row, baseResult: 'passed', candidate: passed }).code, 1);
  assert.equal(failFirstRecord({ ...row, baseResult: 'failed', candidate: failed }).code, 1);
  assert.equal(failFirstRecord({ ...row, baseResult: 'not judged: a test helper is missing at the base', candidate: passed }).code, 2);
  assert.equal(failFirstRecord({ ...row, baseResult: 'failed', candidate: { status: null, stopped: true, output: '' } }).code, 2);
  assert.equal(failFirstRecord({ ...row, baseResult: 'passed', candidate: passed }).text,
    'fail-first: test/helpers.mjs --name "x"\n  without the change (HEAD at abc1234): passed, so the test does not need the change\n  with the change (working tree): passed');
});
