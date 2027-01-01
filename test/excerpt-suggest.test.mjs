import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildResearchPlan, planBody } from '../bin/lib/research-plan.ts';
import { fencedBlock } from '../bin/lib/stored-body.ts';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';
import { inTestWorker, noNetworkArgs, put, REPO_ROOT, testEnv, tmpVault, vaultSnapshot } from './helpers.mjs';

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const SOURCE = '2026-01-01-guide', OTHER = '2026-01-01-manual', NOTE = '2026-01-02-note';
const EXCERPT = '2026-01-02-excerpt';
const CLOSE = 'Close every file you open.';
const RECORD = 'Keep records for every change.';
const CODE = 'Store each revision by date.';
const GONE = 'Leave all temporary files open.';
const FILLER = 'The guide covers storage and reviews in detail. '.repeat(6).trimEnd();
const ADVISORY = 'An excerpt holds only these paragraphs. Check that they carry everything the draft takes from the source.';

function fixture(t, text = FILLER, fields = {}) {
  const root = tmpVault('rv-suggest-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  function source(id, body, extra = {}) {
    put(vault, 'source', id, { source_type: 'docs', source_url: 'https://example.org/' + id, ...extra },
      `# Guide\n${fencedBlock(body)}\n`);
  }
  source(SOURCE, text, fields);
  function cli(...args) {
    const log = join(root, 'network.log');
    writeFileSync(log, '');
    const run = spawnSync(process.execPath, [...noNetworkArgs, CLI, 'capture', '--vault', vault, ...args], {
      cwd: root, encoding: 'utf8', timeout: 10_000,
      env: testEnv({ RESEARCH_VAULT_ALLOW_NETWORK: '1', RESEARCH_VAULT_LOCK_WAIT_MS: '0', RV_TEST_NET_LOG: log }),
    });
    assert.ifError(run.error);
    assert.equal(readFileSync(log, 'utf8'), 'loaded\n');
    return run;
  }
  const suggest = (id = SOURCE, ...flags) => cli('--excerpt', id, '--suggest', ...flags);
  const note = (body, fields = {}, id = NOTE) => put(vault, 'note', id, { sources: [SOURCE], ...fields }, body);
  function runNote(blocks, quote) {
    const plan = buildResearchPlan({
      now: '2026-01-02', runKey: 'run-abcdef012345', question: 'What does the guide say?',
      proposal: {
        notes: [{ title: 'Guide note', summary: 'A storage rule.', confidence: 'high', blocks }],
        questions: [],
        synthesis: { title: 'Storage finding', summary: 'A storage rule.', confidence: 'high', basis: 'interpretive',
          notes: [0], questions: [], answer: [], evidence: [], recommendation: [] },
      },
      quotes: new Map([['c0', { sourceId: SOURCE, quote }]]), sourceTags: () => ({}),
    });
    assert.deepEqual(plan.mismatches, []);
    const { spec } = plan.items[0];
    note(planBody(spec.title, spec.body), { sources: spec.sources });
  }
  return { root, vault, cli, suggest, source, note, runNote };
}

function passages(result, expected) {
  assert.equal(result.status, expected.length ? 0 : 1, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), expected);
}

test('a long fence from the run note writer gives a passage that can be used to capture an excerpt', t => {
  const quote = 'Keep the ``` token while you write.';
  const { root, cli, suggest, runNote } = fixture(t, `${quote} ${FILLER}`);
  runNote([{ quote: 'c0' }], quote);
  const result = suggest();
  passages(result, ['Keep the ``` token while you write.']);
  const file = join(root, 'passages.json');
  writeFileSync(file, result.stdout);
  const cut = cli('--excerpt', SOURCE, '--passages', file, '--title', 'Guide passage');
  assert.equal(cut.status, 0, cut.stderr);
  assert.match(cut.stdout, /^created /);
});

test('a two-line fenced quotation with a tab gives a passage that can be used to capture an excerpt', t => {
  const quote = 'Close every\tfile you open.\nKeep records for every change.';
  const { root, cli, suggest, runNote } = fixture(t, `${CLOSE} ${RECORD} ${FILLER}`);
  runNote([{ quote: 'c0' }], quote);
  const result = suggest();
  passages(result, [quote]);
  const file = join(root, 'passages.json');
  writeFileSync(file, result.stdout);
  const cut = cli('--excerpt', SOURCE, '--passages', file, '--title', 'Guide passage');
  assert.equal(cut.status, 0, cut.stderr);
  assert.match(cut.stdout, /^created /);
});

test('escaped prose from the run note writer gives a quotation ending in a full stop', t => {
  const { runNote, suggest } = fixture(t, `${CLOSE} ${FILLER}`);
  runNote([{ p: 'The guide says "Close every file you open."', refs: ['c0'] }], CLOSE);
  passages(suggest(), ['Close every file you open.']);
});

for (const [name, body, expected] of [
  ['straight double marks', '"Close every file you open."', ['Close every file you open.']],
  ['curly double marks', '“Keep records for every change.”', ['Keep records for every change.']],
  ['a code span', '`` "Store each revision by date." ``', []],
]) test(`suggestion reads prose outside code with ${name}`, t => {
  const { note, suggest } = fixture(t, `${CLOSE} ${RECORD} ${CODE} ${FILLER}`);
  note(body);
  passages(suggest(), expected);
});

const row = notes => ({ date: '2026-01-01', by_type: 'human', by_id: '', method: 'quote-matched', result: 'confirmed', notes });

for (const [name, notes] of [
  ['a stored row with a run key', 'a1234567 L3@b1234567 run-abcdef012345: Records show this: keep every revision.'],
  ['a stored row without a run key', 'a1234567 L3@b1234567: Records show this: keep every revision.'],
  ['a fetched-page row', 'a1234567: Records show this: keep every revision.'],
]) test(`the text after the prefix of ${name} gives a passage`, t => {
  const { suggest } = fixture(t, `Records show this: keep every revision. ${FILLER}`, { verifications: [row(notes)] });
  passages(suggest(), ['Records show this: keep every revision.']);
});

test('a quotation in a note and a row is printed once, in note order', t => {
  const { note, suggest } = fixture(t, `${CLOSE} ${RECORD} ${CODE} ${FILLER}`,
    { verifications: [row('a1234567: Store each revision by date.'), row('b1234567: Close every file you open.')] });
  note(`"${CLOSE}" "${RECORD}"`);
  passages(suggest(), ['Close every file you open.', 'Keep records for every change.', 'Store each revision by date.']);
});

test('a longer missing quotation leaves a matching shorter quotation in the array', t => {
  const { note, suggest } = fixture(t, `${CLOSE} ${FILLER}`);
  note('"Always close nothing. Close every file you open." "Close every file you open."');
  const result = suggest();
  passages(result, ['Close every file you open.']);
  assert.match(result.stderr, /Always close nothing\. Close every file you open\..*not in the stored text/);
});

test('a printed longer quotation covers a shorter quotation inside it', t => {
  const { note, suggest } = fixture(t, `After reading, ${CLOSE} ${FILLER}`);
  note('"Close every file you open." "After reading, Close every file you open."');
  passages(suggest(), ['After reading, Close every file you open.']);
});

test('suggestions merge two quotations in one short paragraph for the report', t => {
  const { note, suggest } = fixture(t, `${CLOSE} ${RECORD}\n\n${FILLER}`);
  note(`"${CLOSE}" "${RECORD}"`);
  const result = suggest();
  passages(result, ['Close every file you open.', 'Keep records for every change.']);
  assert.match(result.stderr, /2 passages, 1 paragraph, 57 of 346 bytes/);
  assert.match(result.stderr, /capture --excerpt will refuse.*fewer than 200 characters/);
  assert.ok(result.stderr.endsWith(ADVISORY + '\n'));
});

test('a matching quotation with a zero-width space is refused and named in a screened report', t => {
  const quote = 'Close every file\u200b you open.';
  const { vault, note, suggest } = fixture(t, `${quote} ${FILLER}`);
  note(`"${quote}"`);
  const before = vaultSnapshot(vault);
  const result = suggest();
  passages(result, []);
  assert.match(result.stderr, /2026-01-02-note.*Close every file you open\..*screened/);
  assert.ok(!result.stderr.includes('\u200b'));
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('a matching quotation with U+2028 is excluded from standard output', t => {
  const quote = 'Close every file\u2028you open.';
  const { vault, note, suggest } = fixture(t, `${CLOSE} ${FILLER}`);
  note(`"${quote}"`);
  const before = vaultSnapshot(vault);
  const result = suggest();
  passages(result, []);
  assert.match(result.stderr, /2026-01-02-note.*Close every file you open\..*screened/);
  assert.ok(!result.stderr.includes('\u2028'));
  assert.ok(!result.stdout.includes('\u2028'));
  assert.deepEqual(vaultSnapshot(vault), before);
});

for (const [name, chunk] of [['curly open quotes', '“'], ['unclosed pre tags', '<pre ']]) {
  test(`excerpt suggestions bound a 200 KB line of ${name}`, { timeout: 10_000 }, async t => {
    const { vault, note } = fixture(t);
    note(chunk.repeat(Math.ceil(200_000 / Buffer.byteLength(chunk))));
    const result = await inTestWorker({ signal: AbortSignal.timeout(3_000) }, async ({ url, vault, id }) => {
      const { suggestExcerpts } = await import(url);
      return suggestExcerpts(vault, id).passages;
    }, { url: new URL('../bin/lib/excerpt-suggest.ts', import.meta.url).href, vault, id: SOURCE }).catch(error => {
      if (error.name !== 'AbortError') throw error;
      assert.fail('suggesting passages exceeded three seconds');
    });
    assert.deepEqual(result, []);
  });
}

test('a clean quotation longer than the report screen limit is printed whole', t => {
  const quote = `${'Keep these records for the annual review. '.repeat(8)}File the signed copy.`;
  const { note, suggest } = fixture(t, quote);
  note(`"${quote}"`);
  passages(suggest(), [quote]);
});

test('suggestion without an excerpt refuses a valid batch before it can write', t => {
  const { vault, root, cli } = fixture(t);
  const plan = join(root, 'plan.json');
  writeFileSync(plan, JSON.stringify([{ type: 'source', title: 'Batch source', url: 'https://example.org/batch' }]));
  const before = vaultSnapshot(vault);
  const result = cli('--suggest', '--batch', plan);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /^usage: research-vault capture --excerpt <source id> --suggest/m);
  assert.equal(result.stdout, '');
  assert.deepEqual(vaultSnapshot(vault), before);
});

for (const flags of [
  ['--batch', 'plan.json'], ['--fill', SOURCE], ['--operation-id', 'job'], ['--type', 'source'],
  ['--url', 'https://example.org'], ['--content', 'text'], ['--content-file', 'text.txt'],
  ['--passages', 'passages.json'], ['--title', 'Title'], ['--summary', 'Summary'],
]) test(`suggestion refuses ${flags[0]} without writing`, t => {
  const { vault, suggest } = fixture(t);
  const before = vaultSnapshot(vault);
  const result = suggest(SOURCE, ...flags);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /^usage: research-vault capture --excerpt <source id> --suggest/m);
  assert.equal(result.stdout, '');
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('a repeated quotation reports both source file lines and gives no passage', t => {
  const { vault, note, suggest } = fixture(t);
  writeFileSync(join(vault, 'sources', SOURCE + '.md'),
    `---\ntype: source\nstatus: active\n---\n# Guide\n${CLOSE}\n\n${FILLER}\n\n${CLOSE}\n`);
  note(`"${CLOSE}"`);
  const before = vaultSnapshot(vault);
  const result = suggest();
  passages(result, []);
  assert.match(result.stderr, /2026-01-02-note.*stands more than once, at lines 6, 10 of sources\/2026-01-01-guide\.md/);
  assert.match(result.stderr, /\{"quote": "\.\.\.", "line": <one of them>\}/);
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('a quotation found nowhere is reported with its note id', t => {
  const { note, suggest } = fixture(t);
  note(`"${GONE}"`);
  const result = suggest();
  passages(result, []);
  assert.match(result.stderr, /2026-01-02-note.*Leave all temporary files open\..*not in the stored text/);
});

test('a prose quotation found in another source of the note is omitted without a diagnostic', t => {
  const { note, source, suggest } = fixture(t);
  source(OTHER, `${GONE} ${FILLER}`);
  note(`"${GONE}"`, { sources: [SOURCE, OTHER] });
  const result = suggest();
  passages(result, []);
  assert.doesNotMatch(result.stderr, /Leave all temporary files open/);
});

test('prose quotations below the minimum word or character count are omitted silently', t => {
  const { note, suggest } = fixture(t);
  note('"Unnecessarily long wording" "One two three four."');
  const result = suggest();
  passages(result, []);
  assert.doesNotMatch(result.stderr, /Unnecessarily long wording|One two three four/);
});

test('a note and fence that name an excerpt of the source give a passage', t => {
  const { note, source, suggest } = fixture(t, `${CLOSE} ${FILLER}`);
  source(EXCERPT, CLOSE, { excerpt_of: SOURCE });
  note(`\`\`\`text\n${CLOSE}\n\`\`\`\nSource: ${EXCERPT}\n`, { sources: [EXCERPT] });
  passages(suggest(), ['Close every file you open.']);
});

test('a superseded note gives no passage', t => {
  const { note, suggest } = fixture(t, `${CLOSE} ${FILLER}`);
  note(`"${CLOSE}"`, { status: 'superseded' });
  passages(suggest(), []);
});

test('no recorded quotations give an empty array and status 1', t => {
  const { suggest } = fixture(t);
  const result = suggest();
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '[]\n');
});

test('suggestion leaves the vault unchanged by name and bytes', t => {
  const { vault, note, suggest } = fixture(t, `${CLOSE} ${FILLER}`);
  note(`"${CLOSE}"`);
  const before = vaultSnapshot(vault);
  passages(suggest(), ['Close every file you open.']);
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('suggestion runs while its parent process holds the writer lock', t => {
  const { vault, note, suggest } = fixture(t, `${CLOSE} ${FILLER}`);
  note(`"${CLOSE}"`);
  const lock = takeWriterLock(vault, 'other-capture', new Date());
  assert.equal(lock.stage, undefined);
  try {
    const before = vaultSnapshot(vault);
    passages(suggest(), ['Close every file you open.']);
    assert.deepEqual(vaultSnapshot(vault), before);
  } finally {
    lock.release();
  }
});

for (const [name, populate, parent, diagnostic] of [
  ['a missing source', () => {}, OTHER, /not a source entry of this vault/],
  ['a superseded source', ({ source }) => source(SOURCE, FILLER, { status: 'superseded' }), SOURCE, /is superseded/],
  ['an excerpt', ({ source }) => source(EXCERPT, FILLER, { excerpt_of: SOURCE }), EXCERPT, /is itself an excerpt/],
  ['a source without stored text', ({ source }) => source(SOURCE, '', {}), SOURCE, /holds no stored text/],
]) test(`suggestion refuses ${name} without writing`, t => {
  const setup = fixture(t);
  populate(setup);
  const before = vaultSnapshot(setup.vault);
  const result = setup.suggest(parent, '--json');
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, diagnostic);
  assert.ok(!result.stderr.includes(ADVISORY));
  assert.deepEqual(vaultSnapshot(setup.vault), before);
});
