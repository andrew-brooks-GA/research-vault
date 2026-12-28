import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';
import { args, handedIn, plan, run } from './workflow-harness.mjs';

const SCRIPT = 'scripts/generated-blocks.mjs';
const REFERENCE = 'docs/REFERENCE.md';
const REFERENCE_OPEN = '<!-- <generated gate-words> -->';
const REFERENCE_CLOSE = '<!-- </generated gate-words> -->';
const WORKFLOW = 'workflows/research-orchestrate-protected.js';
const OPEN = '// <generated judge-item-codes>';
const CLOSE = '// </generated judge-item-codes>';
const CLERK_OPEN = '// <generated clerk-schema>';
const CLERK_CLOSE = '// </generated clerk-schema>';
const COMMAND_TIMEOUT = 10_000;
const TEST_TIMEOUT = 20_000;

async function command(cwd, diagnostic, ...options) {
  const descriptor = openSync(diagnostic, 'w');
  try {
    const child = spawn(process.execPath, [join(REPO_ROOT, SCRIPT), ...options], {
      cwd, env: testEnv(), timeout: COMMAND_TIMEOUT, stdio: ['ignore', 'ignore', descriptor],
    });
    const [status, signal] = await once(child, 'exit');
    assert.equal(signal, null);
    return { status, stderr: readFileSync(diagnostic, 'utf8') };
  } finally {
    closeSync(descriptor);
  }
}

function fixture(t, text) {
  const temporary = tmpVault('rv-generated-blocks-');
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const folder = join(temporary, 'repo');
  const file = join(folder, WORKFLOW);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  const reference = join(folder, REFERENCE);
  mkdirSync(dirname(reference), { recursive: true });
  writeFileSync(reference, `${REFERENCE_OPEN}\n${REFERENCE_CLOSE}\n`);
  const snapshot = () => ({
    names: readdirSync(folder, { recursive: true }).sort(),
    bytes: [readFileSync(file), readFileSync(reference)],
  });
  const runCommand = (...options) => command(folder, join(temporary, 'stderr'), ...options);
  return { file, reference, snapshot, runCommand };
}

test('an edited block makes the check exit 1, name the file and change nothing', { timeout: TEST_TIMEOUT }, async t => {
  const { runCommand, snapshot } = fixture(t, `${OPEN}\nedited\n${CLOSE}\n${CLERK_OPEN}\n${CLERK_CLOSE}\n`);
  const before = snapshot();
  const result = await runCommand();
  assert.deepEqual(snapshot(), before);
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes(WORKFLOW), result.stderr);
  assert.ok(result.stderr.includes('judge-item-codes'), result.stderr);
  assert.ok(result.stderr.includes(`node ${SCRIPT} --write`), result.stderr);
});

test('writing a block changes only the text between its markers', { timeout: TEST_TIMEOUT }, async t => {
  const prefix = `outside with trailing space \r\n${OPEN}\r\n`;
  const middle = `${CLOSE}\r\nkeep this line \r\n${CLERK_OPEN}\r\n`;
  const suffix = `${CLERK_CLOSE}\r\noutside without a final newline`;
  const { runCommand, file } = fixture(t, `${prefix}edited\r\n${middle}${suffix}`);
  const result = await runCommand('--write');
  const text = readFileSync(file, 'utf8');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(text.startsWith(prefix));
  assert.ok(text.endsWith(suffix));
  const [judge, clerk] = text.slice(prefix.length, -suffix.length).split(middle);
  assert.match(judge, /^const refusedCodes = /);
  assert.match(clerk, /^const clerkResult = /);
  assert.equal(judge.endsWith('\r\n') && clerk.endsWith('\r\n'), true);
});

test('replacement with block-specific markers changes only the text between them', async () => {
  const { renderBlocks } = await import('../scripts/generated-blocks.ts');
  const prefix = 'Before with trailing space \r\n<!-- open -->\r\n';
  const suffix = '<!-- close -->\r\nAfter without a final newline';
  const text = prefix + 'old\r\n' + suffix;
  const block = { name: 'sample', markers: ['<!-- open -->', '<!-- close -->'], render: () => 'one\ntwo' };
  assert.equal(renderBlocks(text, [block]), prefix + 'one\r\ntwo\r\n' + suffix);
});

test('a file with a marker missing or doubled is refused and not written', { timeout: TEST_TIMEOUT }, async t => {
  const { runCommand, file, snapshot } = fixture(t, '');
  for (const [text, marker] of [
    [`edited\n${CLOSE}\n`, OPEN],
    [`${OPEN}\nedited\n`, CLOSE],
    [`${OPEN}\n${OPEN}\nedited\n${CLOSE}\n`, OPEN],
    [`${OPEN}\nedited\n${CLOSE}\n${CLOSE}\n`, CLOSE],
  ]) {
    writeFileSync(file, text);
    const before = snapshot();
    for (const options of [['--write'], []]) {
      const result = await runCommand(...options);
      assert.deepEqual(snapshot(), before);
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(WORKFLOW), result.stderr);
      assert.ok(result.stderr.includes(marker), result.stderr);
    }
  }
});

// Source-scan guard for generated-block drift against the generator definitions.
test('every block in the repository is what its definition gives', async () => {
  const { GENERATED_BLOCKS, renderBlocks } = await import('../scripts/generated-blocks.ts');
  for (const [file, blocks] of Map.groupBy(GENERATED_BLOCKS, block => block.file)) {
    const text = readFileSync(join(REPO_ROOT, file), 'utf8');
    assert.equal(text === renderBlocks(text, blocks), true, `${file}: generated block drift`);
  }
});

test("the judge's explanation of id-taken and of unchanged reads as it did", async () => {
  const item = code => ({ kind: 'note', index: 0, code });
  const { calls } = await run({
    Judge: [handedIn, handedIn],
    Plan: [{ ...plan, stage: 'plan', next: 'judge', items: [item('id-taken')] }, plan],
    Review: [{ ...plan, next: 'correct', handIns: 3, items: [item('unchanged')] }, { ...plan, next: 'stop' }],
    'correcting judge': [handedIn],
  }, { version: 4, tickets: { ...args.tickets, judge2: 'correcting-ticket' } });
  const retriedJudge = calls.filter(call => call.tag === 'Judge').at(-1);
  const correctingJudge = calls.find(call => call.tag === 'correcting judge');
  assert.ok(retriedJudge.task.split('\n').includes("- id-taken means the entry would conflict at its destination. Change that entry's title."));
  assert.ok(correctingJudge.task.split('\n').includes('- unchanged means the entry had the same text as an entry the first reviewer flagged, or as a synthesis decided supported-except that had findings. Change it where its findings are.'));
});
