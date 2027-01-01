import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { inTestWorker, put, REPO_ROOT, testEnv, tmpVault, vaultSnapshot } from './helpers.mjs';

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const SOURCE = '2026-01-01-measurements';
const DECLARATION = '<!-- evidence-file: source facts.md -->';

function setup(t, draft, name = 'draft.md') {
  const root = tmpVault('rv-gate-numbers-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  mkdirSync(vault);
  writeFileSync(join(root, '.research-vault.json'), '{"vault":"vault","gates":{"globs":["draft.md"]}}\n');
  writeFileSync(join(root, name), draft);

  function source(body, id = SOURCE) {
    return put(vault, 'source', id, { source_type: 'article', source_url: `https://example.org/${id}` }, body);
  }
  function facts(body) {
    writeFileSync(join(root, 'facts.md'), body);
  }
  function command(...args) {
    const run = spawnSync(process.execPath, [CLI, 'gate', ...args], {
      cwd: root, encoding: 'utf8', timeout: 10_000, env: testEnv(),
    });
    assert.ifError(run.error);
    return { status: run.status, stderr: run.stderr, stdout: run.stdout };
  }
  function numbers(...flags) {
    return command('numbers', name, ...flags);
  }
  function json() {
    const { status, stdout, stderr } = numbers('--json');
    assert.equal(status, 0, stderr);
    assert.equal(stderr, '');
    return JSON.parse(stdout);
  }
  function unchangedAfter(...flags) {
    const before = vaultSnapshot(root);
    const result = numbers(...flags);
    assert.deepEqual(vaultSnapshot(root), before);
    return result;
  }
  return { root, vault, source, facts, command, numbers, json, unchangedAfter };
}

test('gate numbers lists a number missing from its own unit even when another unit cites it', t => {
  const { source, json } = setup(t, [
    '# Left', `<!-- evidence: ${SOURCE} -->`, 'We found 72 and 89.',
    '# Right', '<!-- evidence: 2026-01-01-other -->', 'We found 89.',
  ].join('\n'));
  source('No measurements in this entry.');
  source('We found 89.', '2026-01-01-other');
  assert.deepEqual(json().numbers, [
    { unit: 'sec:left', line: 3, number: '72', result: 'none' },
    { unit: 'sec:left', line: 3, number: '89', result: 'none' },
    { unit: 'sec:right', line: 6, number: '89', result: 'occurs' },
  ]);
});

test('gate numbers checks a row against inherited section evidence', t => {
  const { source, json } = setup(t, [
    '# Timings', `<!-- evidence: ${SOURCE} -->`, '| Name | Time |', '| --- | --- |', '| Read | 71 ms |',
  ].join('\n'));
  source('Read took 71 ms.');
  assert.deepEqual(json().numbers, [{ unit: 'sec:timings/read', line: 5, number: '71', result: 'occurs' }]);
});

test('gate numbers finds numbers in sources behind notes and in declared repository files', t => {
  const note = '2026-01-01-note';
  const { vault, source, facts, json } = setup(t, [
    '# Timings', `<!-- evidence: ${note} -->`, 'The values were 62 and 74.',
    '# Sizes', DECLARATION, 'The file also gives 74.',
  ].join('\n'));
  source('The first value was 62.');
  put(vault, 'note', note, { sources: [SOURCE], confidence: 'medium' }, 'Recorded timings.');
  facts('The second value was 74.\n');
  assert.deepEqual(json().numbers, [
    { unit: 'sec:timings', line: 3, number: '62', result: 'occurs' },
    { unit: 'sec:timings', line: 3, number: '74', result: 'occurs' },
    { unit: 'sec:sizes', line: 6, number: '74', result: 'occurs' },
  ]);
});

test('gate numbers lists only the unmatched end of word and hyphen ranges', t => {
  const { source, numbers } = setup(t, `# Time\n<!-- evidence: ${SOURCE} -->\n12 to 15 ms\n12-15 ms\n`);
  source('Median 12.4 to 14.4 ms.');
  const { status, stdout, stderr } = numbers();
  assert.equal(status, 0, stderr);
  assert.deepEqual(stdout.split('\n').filter(line => line.startsWith('sec:')), [
    'sec:time line 3: 15 in no evidence of this unit: "12 to 15 ms"',
    'sec:time line 4: 15 in no evidence of this unit: "12-15 ms"',
  ]);
});

test('gate numbers equates an exponent with a word multiplier in evidence', t => {
  const { source, json } = setup(t, `# Count\n<!-- evidence: ${SOURCE} -->\nThere were 4.5e12 requests.\n`);
  source('There were 4.5 trillion requests.');
  assert.deepEqual(json().numbers, [{ unit: 'sec:count', line: 3, number: '4.5e12', result: 'occurs' }]);
});

test('gate numbers lists the evidence value for a scale change', t => {
  const { source, numbers, json } = setup(t, `# Size\n<!-- evidence: ${SOURCE} -->\nThe file is 0.38 MB.\n`);
  source('The file is 384,240 B.');
  const { status, stdout, stderr } = numbers();
  assert.equal(status, 0, stderr);
  assert.match(stdout, /^sec:size line 3: 0\.38 scaled: the evidence has 384,240$/m);
  assert.deepEqual(json().numbers, [
    { unit: 'sec:size', line: 3, number: '0.38', result: 'scaled', evidence: ['384,240'] },
  ]);
});

test('gate numbers reads numerical prose and leaves Markdown syntax and identifiers out', t => {
  const { source, json } = setup(t, [
    '# Formats', `<!-- evidence: ${SOURCE} -->`,
    '\x60\x60\x60js', '35', '\x60\x60\x60',
    '~~~', '36', '~~~',
    'The code is \x60example(37)\x60.',
    '<!-- 38 -->',
    '![39 players](40.png)',
    '[Link](./41/42.md)',
    '[named]: ../43.md',
    'https://example.org/44',
    'At 2031-02-03.',
    'See 2031-02-03-test-45.',
    '3. First step.',
    '4) Next step.',
    'Phases 03, 04, 05, 09 and 10 finished.',
    'See issue 2, sections 3 and 5, step 6, row 118, line 7, page 8, chapter 9, part 10, point 11, item 12, round 13, spec 14, table 15, figure 16, note 17, draft 18, test 19, stage 20, option 21 and #22.',
    'Names f64, SHA-256, 716dae9c6, column_23 and part.24.',
    'Phase 01 and 500ms elapsed.',
    'We processed 1,350 items and 4.5e12 bytes.',
    'It ran version 0.17.1.',
    '- 250 ms per request',
    'We ran at -25 ms.',
    'The run took 12–15 ms.',
    '## 3. Methods',
    '## 6.1 Results',
    '## 500 players',
    'We served 4.5 trillion requests.',
  ].join('\n'));
  source('Values: task500 1,350 4.5e12 v0.17.1 250 25 12 15.');
  assert.deepEqual(json().numbers, [
    { unit: 'sec:formats', line: 22, number: '500', result: 'occurs' },
    { unit: 'sec:formats', line: 23, number: '1,350', result: 'occurs' },
    { unit: 'sec:formats', line: 23, number: '4.5e12', result: 'occurs' },
    { unit: 'sec:formats', line: 24, number: '0.17.1', result: 'occurs' },
    { unit: 'sec:formats', line: 25, number: '250', result: 'occurs' },
    { unit: 'sec:formats', line: 26, number: '25', result: 'occurs' },
    { unit: 'sec:formats', line: 27, number: '12', result: 'occurs' },
    { unit: 'sec:formats', line: 27, number: '15', result: 'occurs' },
    { unit: 'sec:500-players', line: 30, number: '500', result: 'occurs' },
    { unit: 'sec:500-players', line: 31, number: '4.5 trillion', result: 'occurs' },
  ]);
});

test('gate numbers ends a phase list only at a correctly cased measurement unit', t => {
  const { source, json } = setup(t, [
    '# Phases', `<!-- evidence: ${SOURCE} -->`,
    'Phases 02b, 04, 06 and 08',
    'Phases 03 and 64 KB',
  ].join('\n'));
  source('The measurement was 64 KB.');
  assert.deepEqual(json().numbers, [{ unit: 'sec:phases', line: 4, number: '64', result: 'occurs' }]);
});

test('gate numbers preserves lines after multiline code and comments and checks a table row once', t => {
  const { source, json } = setup(t, [
    '# Time', `<!-- evidence: ${SOURCE} -->`, '<pre>', '110', '</pre>',
    '<!--', '120', '-->',
    'It took 130 ms.', '| Work | Time |', '| --- | --- |', '| Write | 140 ms |',
  ].join('\r\n'));
  source('No timings here.');
  assert.deepEqual(json().numbers, [
    { unit: 'sec:time', line: 9, number: '130', result: 'none' },
    { unit: 'sec:time/write', line: 12, number: '140', result: 'none' },
  ]);
});

test('gate numbers excludes dates, ids and tagged hashes from evidence numbers', t => {
  const { source, facts, json } = setup(t, [
    '# Counts', '<!-- evidence: 2031-02-03-measurements-447 -->', DECLARATION, 'Found 2031, 447, 831, 1 and 256.',
  ].join('\n'));
  source('2031-02-03 2031-02-03-measurements-447 sha256:' + '831a'.repeat(16), '2031-02-03-measurements-447');
  facts('No numbers here.\n');
  assert.deepEqual(json().numbers, [
    { unit: 'sec:counts', line: 4, number: '2031', result: 'none' },
    { unit: 'sec:counts', line: 4, number: '447', result: 'none' },
    { unit: 'sec:counts', line: 4, number: '831', result: 'none' },
    { unit: 'sec:counts', line: 4, number: '1', result: 'none' },
    { unit: 'sec:counts', line: 4, number: '256', result: 'none' },
  ]);
});

test('gate numbers refuses a missing declared file without output or writes', t => {
  const fixture = setup(t, `# Count\n${DECLARATION}\nWe counted 49.\n`);
  const expected = { status: 1, stdout: '', stderr: 'gate: evidence-file: facts.md: does not exist\n' };
  assert.deepEqual(fixture.unchangedAfter('--json'), expected);
  assert.deepEqual(fixture.command('evidence', 'draft.md', '--changed', '--parts', 'parts'), expected);
});

test('gate numbers names a unit without evidence once in text and in JSON', t => {
  const { numbers, json } = setup(t, '# Count\n<!-- evidence: 2026-01-01-absent -->\nThere were 8 and 9.\n');
  const { status, stdout, stderr } = numbers();
  assert.equal(status, 0, stderr);
  assert.deepEqual(stdout.split('\n').filter(line => line.includes('sec:count')), ['no evidence: sec:count (2 numbers)']);
  const result = json();
  assert.deepEqual(result.withoutEvidence, [{ unit: 'sec:count', count: 2 }]);
  assert.deepEqual(result.counts, { checked: 2, units: 1, occurs: 0, rounded: 0, scaled: 0, none: 2 });
});

test('gate numbers screens draft context and displays only the numeric evidence value', t => {
  const { source, numbers } = setup(t, `# Size\x1b\n<!-- evidence: ${SOURCE} -->\nThe\x1b file is 0.38 MB and 72 requests.\n`);
  source('Private wording before 384,240 B and private wording after.');
  const { status, stdout, stderr } = numbers();
  assert.equal(status, 0, stderr);
  assert.doesNotMatch(stdout, /\x1b|Private wording/);
  assert.match(stdout, /^sec:size line 3: 0\.38 scaled: the evidence has 384,240$/m);
  assert.match(stdout, /"The file is 0\.38 MB and 72 requests\."$/m);
});

test('gate numbers succeeds with a list and leaves repository and vault names and bytes intact', t => {
  const fixture = setup(t, `# Count\n<!-- evidence: ${SOURCE} -->\n${DECLARATION}\nWe counted 49.\n`);
  fixture.source('We counted workers.');
  fixture.facts('The file has no count.\n');
  writeFileSync(join(fixture.root, '.research-vault-ledger.jsonl'), 'Existing ledger bytes\n');
  const { status, stdout, stderr } = fixture.unchangedAfter();
  assert.equal(status, 0, stderr);
  assert.equal(stdout, [
    'numbers: 1 checked in 1 unit; 0 occur, 0 rounded, 0 scaled, 1 in no evidence',
    'sec:count line 4: 49 in no evidence of this unit: "We counted 49."',
    'An occurrence is no support: the number can stand there about something else.',
    '',
  ].join('\n'));
});

test('gate numbers refuses a code file even if it has a Markdown-looking heading', t => {
  const draft = '# Count\nWe counted 49.\n';
  const python = setup(t, draft, 'draft.py');
  const custom = setup(t, draft);
  writeFileSync(join(custom.root, '.research-vault.json'), JSON.stringify({ vault: 'vault', code: {
    globs: ['draft.md'], languages: { '.md': { comment: '^# (.*)$', decl: String.raw`^(\w+) =` } }, versions: {},
  } }));
  for (const { unchangedAfter } of [python, custom]) {
    const { status, stdout, stderr } = unchangedAfter();
    assert.equal(status, 2);
    assert.equal(stdout, '');
    assert.match(stderr, /only a Markdown draft/);
  }
});

test('gate numbers refuses a headingless draft with no declared file', t => {
  const { unchangedAfter } = setup(t, 'We counted 49.\n');
  const { status, stdout, stderr } = unchangedAfter();
  assert.equal(status, 2);
  assert.equal(stdout, '');
  assert.match(stderr, /only a Markdown draft/);
});

test('gate numbers checks headingless Markdown that declares a repository file', t => {
  const { facts, json } = setup(t, `${DECLARATION}\nWe counted 49.\n`, 'draft.markdown');
  facts('We counted 49.\n');
  assert.deepEqual(json().numbers, [{ unit: 'all', line: 2, number: '49', result: 'occurs' }]);
});

test('gate numbers includes rounded results and up to three matching values in JSON', t => {
  const { source, json } = setup(t, `# Time\n<!-- evidence: ${SOURCE} -->\nIt took 12 ms, 4.3 ms and 1.1 ms.\n`);
  source('Times were 11.5, 12.4, 12.5, 11.9, 4.25 and 1.05 ms.');
  assert.deepEqual(json().numbers, [
    { unit: 'sec:time', line: 3, number: '12', result: 'rounded', evidence: ['11.5', '12.4', '12.5'] },
    { unit: 'sec:time', line: 3, number: '4.3', result: 'rounded', evidence: ['4.25'] },
    { unit: 'sec:time', line: 3, number: '1.1', result: 'rounded', evidence: ['1.05'] },
  ]);
});

test('gate numbers gives the same output with an explicit vault as with the bound vault', t => {
  const { vault, source, numbers } = setup(t, `# Count\n<!-- evidence: ${SOURCE} -->\nWe counted 49.\n`);
  source('We counted 49.');
  const bound = numbers();
  assert.equal(bound.status, 0, bound.stderr);
  assert.deepEqual(numbers('--vault', vault), bound);
});

test('gate numbers refuses flags other than --json, --vault and --cwd without changing files', t => {
  const { unchangedAfter } = setup(t, '# Count\nWe counted 49.\n');
  for (const flags of [['--extra', SOURCE], ['--changed'], ['--unknown']]) {
    const { status, stdout, stderr } = unchangedAfter(...flags);
    assert.equal(status, 2);
    assert.equal(stdout, '');
    assert.match(stderr, flags[0] === '--unknown' ? /unknown option --unknown/ : /numbers <draft> \[--json\]/);
  }
});

test('number checks bound four kinds of malformed 200 KB prose lines', { timeout: 10_000 }, async () => {
  const lines = [
    ['address', 'a-'.repeat(100_000)],
    ['place join', 'rows 1,' + ' '.repeat(200_000) + 'x 2'],
    ['link target', '](<'.repeat(67_000)],
    ['HTML tag', '<a '.repeat(67_000)],
  ];
  const results = await Promise.all(lines.map(async ([name, text]) => {
    try {
      const numbers = await inTestWorker({ signal: AbortSignal.timeout(3_000) }, async ({ url, text }) => {
        const { checkNumbers } = await import(url);
        return checkNumbers(text, [{ unit: 'all', start: 1, end: 1 }], new Map()).numbers;
      }, { url: new URL('../bin/lib/gate-numbers.ts', import.meta.url).href, text });
      return [name, numbers];
    } catch (error) {
      if (error.name !== 'AbortError') throw error;
      return [name, 'exceeded three seconds'];
    }
  }));
  assert.deepEqual(results, [
    ['address', []],
    ['place join', [{ unit: 'all', line: 1, number: '2', result: 'none' }]],
    ['link target', []],
    ['HTML tag', []],
  ]);
});
