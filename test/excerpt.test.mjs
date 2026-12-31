import { claimsFixture, gateReplyText } from './helpers.mjs';
// Excerpts (bin/lib/excerpt.ts): passages of a stored source as an entry of their own, how the claims gate lists one in
// place of the whole document, and that a verdict ends with the text its excerpt was cut from.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run as captureCommand } from '../bin/commands/capture.ts';
import { run as gateCommand } from '../bin/commands/gate.ts';
import { refreshVault } from '../bin/commands/refresh.ts';
import { advise } from '../bin/lib/advise.ts';
import { captureEntry } from '../bin/lib/capture-entry.ts';
import { captureOperation } from '../bin/lib/capture-operation.ts';
import { reviewRequest } from '../bin/lib/codex-review.ts';
import { excerptProblemFrom } from '../bin/lib/excerpt.ts';
import { captureExcerpt } from '../bin/lib/excerpt-capture.ts';
import { buildExport } from '../bin/lib/exportjsonl.ts';
import { fillSource } from '../bin/lib/fill.ts';
import { readEntry } from '../bin/lib/fsutil.ts';
import { LEDGER_FILENAME, runReviewerHash } from '../bin/lib/gate-ledger.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { lintVault } from '../bin/lib/lintrules.ts';
import { checkQuotes } from '../bin/lib/quotes.ts';
import { shortRefusal, shortSubject } from '../bin/lib/short-checks.ts';
import { listStale } from '../bin/lib/stale.ts';
import { applyVerification } from '../bin/lib/verification.ts';
import { vaultContext } from '../hooks/pre-web.ts';
import { missingGates } from '../hooks/stop-gate.ts';
import { captureCommandOutput, noNetworkArgs, put, REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { takeWriterLock } from '../bin/lib/writer-lock.ts';

const CLI = join(REPO_ROOT, 'bin', 'research-vault.mjs');
const DOC = '2026-01-01-guide', OTHER = '2026-01-01-manual', URL = 'https://example.org/guide', TITLE = 'Guide excerpt: closing files';
test('an excerpt reader reports the missing parent to onUnread', () => {
  const excerpt = '2026-01-02-excerpt';
  const unread = [];
  const problem = excerptProblemFrom(excerpt, id => id === excerpt ? {
    data: { excerpt_of: DOC }, body: '',
  } : undefined, id => unread.push(id));
  assert.equal(problem, `its source ${DOC} is gone`);
  assert.deepEqual(unread, [DOC]);
});

const FILLER = Array.from({ length: 60 }, (_, i) => `Paragraph ${i} of the guide speaks of something else entirely.\n`).join('\n');
const RULE = 'Close every file you open.\nThe one exception is a file opened by the runtime, which closes it “itself” - do not close that one.';
const TEXT = `${FILLER}\n${RULE}\n\nThe handle is a number.\n\n${FILLER.replaceAll('guide', 'appendix')}\nThe handle is a number.\n\nA closed handle can be given out again, so a handle kept after the close may be another file by the time it is used.`;
const body = (id, text = TEXT) => `# ${id}\n\`\`\`\n${text}\n\`\`\`\n`;
const PASSAGES = ['The one exception is a file opened by the runtime', 'a handle kept after the close may be another file by the time it is used'];
const lineOf = (text, words) => text.split('\n').findIndex((line) => line.includes(words)) + 1;

function cli(root, args, env = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', timeout: 60_000, env: testEnv({ RESEARCH_VAULT_PATH: undefined, ...env }) });
}
// Every file under a folder with its text, to show that a refusal wrote nothing.
const files = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort().map((file) => [file, readFileSync(file, 'utf8')]));

// A bound repo whose vault holds the guide (stored whole), a second source, a note over the guide and an experiment.
function repo(t, { doc = {}, text = TEXT } = {}) {
  const root = tmpVault('rv-excerpt-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'research');
  put(vault, 'source', DOC, { source_type: 'docs', source_url: URL, subject: { name: 'files', version: '2.1' }, authority_tier: 'primary', ...doc }, body(DOC, text));
  put(vault, 'source', OTHER, { source_type: 'docs', source_url: 'https://example.org/manual' }, body(OTHER));
  put(vault, 'note', '2026-01-01-over-guide', { sources: [DOC], confidence: 'high' }, body('2026-01-01-over-guide'));
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research', gates: { globs: ['docs/*.md'] } }) + '\n');
  const cut = (passages = PASSAGES, title = TITLE, parent = DOC, env) => {
    writeFileSync(join(root, 'passages.json'), JSON.stringify(passages));
    return cli(root, ['capture', '--excerpt', parent, '--passages', 'passages.json', '--title', title], env);
  };
  const excerpt = (passages, title) => {
    const done = cut(passages, title);
    assert.equal(done.status, 0, done.stderr);
    return /created .*[/\\](.+)\.md/.exec(done.stdout)[1];
  };
  const write = (name, content) => {
    const file = join(root, name);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, content);
    return file;
  };
  const gate = async (words, flags = {}) => {
    const out = [], err = [], { stdout, stderr } = process, writes = [stdout.write, stderr.write];
    stdout.write = (chunk) => { out.push(chunk); return true; };
    stderr.write = (chunk) => { err.push(chunk); return true; };
    try { return { code: await gateCommand({ _: ['gate', ...words], cwd: root, vault, ...flags }), out: out.join(''), err: err.join('') }; }
    finally { [stdout.write, stderr.write] = writes; }
  };
  const evidence = async (file, flags = {}) => {
    const result = await gate(['evidence', file], { changed: true, json: true, ...flags });
    assert.equal(result.code, 0, result.err);
    return JSON.parse(result.out);
  };
  const submit = (file, dispatch, answers = {}) => {
    const reply = join(root, 'reply.json');
    writeFileSync(reply, gateReplyText(dispatch, answers));
    return gate(['record', file], { reply, expect: dispatch.reviewHash });
  };
  const pass = async file => submit(file, await evidence(file));
  const source = (id) => join(vault, 'sources', `${id}.md`);
  const changeDoc = () => writeFileSync(source(DOC), readFileSync(source(DOC), 'utf8').replace('Paragraph 3 of', 'Paragraph three of'));
  return { root, vault, cut, excerpt, write, gate, evidence, pass, submit, source, changeDoc, status: (file) => teachGate.gateStatus(root, file, { vaultPath: vault }), ledger: join(root, LEDGER_FILENAME), rows: () => readFileSync(join(root, LEDGER_FILENAME), 'utf8').trim().split('\n') };
}
const ids = ({ entries }) => entries.map(({ id }) => id);
const section = (name, cite, text) => `## ${name}\n<!-- evidence: ${cite} -->\n\n${text}\n`;

// --- Making one ---

test('capture --excerpt keeps the whole paragraph of each passage, with its lines, the address, the version and the hash of the stored text', (t) => {
  const { excerpt, source } = repo(t);
  const parent = readEntry(source(DOC));
  const { data, body: cut } = readEntry(source(excerpt()));
  assert.equal(data.type, 'source');
  assert.equal(data.excerpt_of, DOC);
  assert.equal(data.source_url, URL);
  assert.deepEqual(data.subject, { name: 'files', version: '2.1' });
  assert.equal(data.content_hash, `sha256:${createHash('sha256').update(parent.body).digest('hex')}`);
  const at = lineOf(parent.body, 'Close every file you open.'), last = lineOf(parent.body, 'A closed handle');
  assert.deepEqual(data.excerpt_lines, [`${at}-${at + 1}`, `${last}-${last}`]);
  assert.ok(cut.includes(`Lines ${at}-${at + 1}:\n\n\`\`\`\n${RULE}\n\`\`\`\n`), cut);
  assert.ok(!cut.includes('Paragraph 3 of'));
});

test('capture --excerpt refuses a passage that does not stand in the stored text, and writes nothing', (t) => {
  const { root, cut } = repo(t);
  writeFileSync(join(root, 'passages.json'), JSON.stringify([PASSAGES[0], 'The one exception is a file opened by the kernel']));
  const before = files(root);
  const refused = cut([PASSAGES[0], 'The one exception is a file opened by the kernel']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /passage 2: not in the stored text/);
  assert.deepEqual(files(root), before);
});

test('capture --excerpt matches a passage as verify --quotes does: quote marks, dashes, code marks and white space are ignored', (t) => {
  const { excerpt, source } = repo(t);
  const id = excerpt(["opened by  the `runtime`, which\ncloses it 'itself' – do not", PASSAGES[1]].map((passage) => passage.replaceAll("'", '"')));
  assert.ok(readEntry(source(id)).body.includes('closes it “itself” - do not close that one.'));
});

test('capture --excerpt refuses a passage that stands twice until a line says which', (t) => {
  const { vault, cut, excerpt, source } = repo(t);
  const inFile = (text, last) => text.split('\n').findIndex((line, i, all) => line === 'The handle is a number.' && (!last || !all.includes(line, i + 1))) + 1;
  const file = readFileSync(source(DOC), 'utf8'), first = inFile(file), second = inFile(file, true);
  const before = files(vault);
  const refused = cut(['The handle is a number.', ...PASSAGES]);
  assert.equal(refused.status, 1);
  assert.deepEqual(files(vault), before);
  assert.ok(refused.stderr.includes(`stands more than once, at lines ${first}, ${second} of sources/${DOC}.md;`), refused.stderr);
  const id = excerpt([{ quote: 'The handle is a number.', line: second }, ...PASSAGES]);
  const stored = inFile(readEntry(source(DOC)).body, true);
  assert.ok(readEntry(source(id)).data.excerpt_lines.includes(`${stored}-${stored}`));
});

test('capture --excerpt refuses a line counted from the start of the stored text, names the lines of the file, and writes nothing', (t) => {
  const { vault, cut, source } = repo(t);
  const places = (text) => text.split('\n').flatMap((line, i) => (line === 'The handle is a number.' ? [i + 1] : []));
  const file = places(readFileSync(source(DOC), 'utf8')), [, stored] = places(readEntry(source(DOC)).body);
  assert.ok(!file.includes(stored));
  const before = files(vault);
  const refused = cut([{ quote: 'The handle is a number.', line: stored }, ...PASSAGES]);
  assert.equal(refused.status, 1);
  assert.ok(refused.stderr.includes(`does not stand at line ${stored} of sources/${DOC}.md, counted from the first line of the file, but at ${file.join(', ')}`), refused.stderr);
  assert.deepEqual(files(vault), before);
});

test('capture --excerpt prints the lines it kept as lines of the entry file', (t) => {
  const { cut, source } = repo(t);
  const file = readFileSync(source(DOC), 'utf8');
  const at = lineOf(file, 'Close every file you open.'), last = lineOf(file, 'A closed handle');
  assert.ok(cut().stdout.includes(`\nlines ${at}-${at + 1}, ${last}-${last} of sources/${DOC}.md: `));
});

// The date of an id is the UTC day, so an entry made in the evening is asked for under the day before.
const DAY_BEFORE = DOC.replace('2026-01-01', '2025-12-31');
for (const [name, words] of [
  ['capture --excerpt', ['capture', '--excerpt', DAY_BEFORE, '--passages', 'passages.json', '--title', TITLE]],
  ['capture --fill', ['capture', '--fill', DAY_BEFORE, '--content-file', 'page.txt', '--ack-data-egress']],
  ['verify', ['verify', '--id', DAY_BEFORE, '--method', 'human-spot-check', '--result', 'confirmed']],
  ['verify --quotes', ['verify', '--id', DAY_BEFORE, '--quotes', 'passages.json']],
  ['related', ['related', DAY_BEFORE]],
  ['refresh', ['refresh', '--id', DAY_BEFORE]],
]) {
  test(`${name} refuses an id with another date than the entry has, names the entry, and changes no file`, (t) => {
    const { root } = repo(t);
    writeFileSync(join(root, 'passages.json'), JSON.stringify(PASSAGES));
    writeFileSync(join(root, 'page.txt'), TEXT);
    const log = join(root, 'net.log'), before = files(join(root, 'research'));
    const refused = spawnSync(process.execPath, [...noNetworkArgs, CLI, ...words],
      { cwd: root, encoding: 'utf8', timeout: 60_000, env: testEnv({ RESEARCH_VAULT_PATH: undefined, RESEARCH_VAULT_ALLOW_NETWORK: '1', RV_TEST_NET_LOG: log }) });
    assert.notEqual(refused.status, 0);
    assert.ok(`${refused.stdout}${refused.stderr}`.includes(`; the vault has ${DOC} (capture dates an id by the UTC day`), refused.stdout + refused.stderr);
    assert.deepEqual([...new Set(readFileSync(log, 'utf8').trim().split('\n'))], ['loaded']);
    assert.deepEqual(files(join(root, 'research')), before);
  });
}

test('capture --fill names every source whose id differs in the date only, however long the list', (t) => {
  const { root, vault } = repo(t);
  const names = Array.from({ length: 6 }, (_, i) => `2026-02-0${i + 1}-reference-manual-of-the-command-line-options`);
  for (const id of names) put(vault, 'source', id, { source_type: 'docs', source_url: `https://example.org/${id}` }, body(id));
  const refused = cli(root, ['capture', '--fill', names[0].replace('2026-02', '2025-02'), '--ack-data-egress']);
  assert.equal(refused.status, 1);
  assert.ok(refused.stdout.includes(`; the vault has ${names.join(', ')} (capture dates an id by the UTC day, which can be the day after or before the local one))`), refused.stdout);
});

test('a refusal for want of a source does not name an entry of another type with the same words', (t) => {
  const { root, vault } = repo(t);
  const before = files(vault);
  const refused = cli(root, ['capture', '--fill', '2025-12-31-over-guide', '--content-file', 'passages.json', '--ack-data-egress']);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout + refused.stderr, /not a source entry of this vault/);
  assert.ok(!(refused.stdout + refused.stderr).includes('2026-01-01-over-guide'));
  assert.deepEqual(files(vault), before);
});

test('capture --excerpt keeps the heading a passage is said to stand under, and refuses one that is not above it', (t) => {
  const { vault, cut, excerpt, source } = repo(t, { text: TEXT.replace(RULE, `Closing\n\n${RULE}`).replace('A closed handle', 'Later\n\nA closed handle') });
  const before = files(vault);
  assert.match(cut([{ quote: PASSAGES[0], under: 'Later' }, PASSAGES[1]]).stderr, /passage 1: no line above it reads Later/);
  assert.deepEqual(files(vault), before);
  const { data, body: text } = readEntry(source(excerpt([{ quote: PASSAGES[0], under: 'Closing' }, PASSAGES[1]])));
  const at = lineOf(readEntry(source(DOC)).body, 'Close every file you open.');
  assert.deepEqual(data.excerpt_lines.slice(0, 2), [`${at - 2}-${at - 2}`, `${at}-${at + 1}`]);
  assert.ok(text.includes(`Lines ${at - 2}-${at - 2}:\n\n\`\`\`\nClosing\n`));
});

test('capture --excerpt fetches nothing for a source without stored text, and refuses it', (t) => {
  const { root, vault } = repo(t);
  put(vault, 'source', '2026-01-01-bare', { source_type: 'docs', source_url: 'https://example.org/bare' });
  writeFileSync(join(root, 'passages.json'), JSON.stringify(PASSAGES));
  const log = join(root, 'net.log'), before = files(vault);
  const refused = spawnSync(process.execPath, [...noNetworkArgs, CLI, 'capture', '--excerpt', '2026-01-01-bare', '--passages', 'passages.json', '--title', TITLE],
    { cwd: root, encoding: 'utf8', timeout: 60_000, env: testEnv({ RESEARCH_VAULT_ALLOW_NETWORK: '1', RV_TEST_NET_LOG: log }) });
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /holds no stored text/);
  assert.deepEqual([...new Set(readFileSync(log, 'utf8').trim().split('\n'))], ['loaded']);
  assert.deepEqual(files(vault), before);
});

test('capture --excerpt refuses passages that hold fewer than 200 characters with their paragraphs', (t) => {
  const { vault, cut } = repo(t);
  const before = files(vault);
  const refused = cut([PASSAGES[1]]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /fewer than 200 characters/);
  assert.deepEqual(files(vault), before);
});

test('capture --excerpt keeps the whole paragraph of the line given as a heading', (t) => {
  const { excerpt, source } = repo(t, { text: `Every file may be closed by hand.\nExcept the one the runtime opened.\n\n${TEXT}` });
  const id = excerpt([{ quote: PASSAGES[0], under: 'Every file may be closed by hand.' }, PASSAGES[1]]);
  assert.ok(readEntry(source(id)).body.includes('Every file may be closed by hand.\nExcept the one the runtime opened.\n'));
});

test('capture --excerpt beside the flags of another form of capture runs neither', (t) => {
  const { root, vault } = repo(t);
  writeFileSync(join(root, 'passages.json'), JSON.stringify(PASSAGES));
  writeFileSync(join(root, 'page.txt'), 'A page of text that is long enough to be stored. '.repeat(10));
  put(vault, 'source', '2026-01-01-bare', { source_type: 'docs', source_url: 'https://example.org/bare' });
  const before = files(vault);
  const refused = cli(root, ['capture', '--excerpt', DOC, '--passages', 'passages.json', '--title', TITLE, '--fill', '2026-01-01-bare', '--content-file', 'page.txt', '--ack-data-egress']);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /^usage: /);
  assert.deepEqual(files(vault), before);
});

test('capture --excerpt writes nothing in a vault with an entry that cannot be read', (t) => {
  const { vault, cut } = repo(t);
  writeFileSync(join(vault, 'notes', '2026-01-01-broken.md'), '---\ntitle: [\nrelated: x\n---\n');
  const before = files(vault);
  assert.notEqual(cut().status, 0);
  assert.deepEqual(files(vault), before);
});

test('capture --excerpt refuses to cut from an excerpt', (t) => {
  const { vault, cut, excerpt } = repo(t);
  const id = excerpt(), before = files(vault);
  assert.equal(cut(PASSAGES, 'Second cut of it', id).status, 1);
  assert.deepEqual(files(vault), before);
});

// --- Its standing ---

test('an excerpt has the checks of its source and no other', (t) => {
  const { excerpt, source } = repo(t, { doc: { verifications: [{ date: '2026-01-01', by_type: 'agent', by_id: '', method: 'captured', result: 'confirmed', notes: '' }] } });
  assert.deepEqual(readEntry(source(excerpt())).data.verifications.map(({ method, result }) => [method, result]), [['captured', 'confirmed']]);
});

const sourceCheck = (date, method, result, notes) => ({ date, method, result, notes, by_type: 'human', by_id: '' });

test('an excerpt keeps the newest date for each method and result', t => {
  const { excerpt, source } = repo(t, { doc: { verifications: [
    sourceCheck('2026-01-04', 'refetched-source', 'confirmed', 'Latest fetch'),
    sourceCheck('2026-01-01', 'refetched-source', 'confirmed', 'Earlier fetch entered later'),
    sourceCheck('2026-01-03', 'refetched-source', 'inconclusive', 'Inconclusive fetch'),
    sourceCheck('2026-01-02', 'cross-referenced', 'confirmed', 'Independent check'),
  ] } });
  const { data } = readEntry(source(excerpt()));
  assert.deepEqual(data.verifications.map(({ date, method, result, notes }) => [date, method, result, notes]), [
    ['2026-01-04', 'refetched-source', 'confirmed', 'of 2026-01-01-guide: Latest fetch'],
    ['2026-01-03', 'refetched-source', 'inconclusive', 'of 2026-01-01-guide: Inconclusive fetch'],
    ['2026-01-02', 'cross-referenced', 'confirmed', 'of 2026-01-01-guide: Independent check'],
  ]);
});

test('an excerpt keeps the last verification row when its date ties', t => {
  const { excerpt, source } = repo(t, { doc: { verifications: [
    sourceCheck('2026-01-02', 'refetched-source', 'confirmed', 'First check'),
    sourceCheck('2026-01-02', 'refetched-source', 'confirmed', 'Last check'),
  ] } });
  const { data } = readEntry(source(excerpt()));
  assert.deepEqual(data.verifications.map(({ notes }) => notes), ['of 2026-01-01-guide: Last check']);
});

test('verify gives an excerpt no check of its own', (t) => {
  const { vault, excerpt } = repo(t);
  const id = excerpt(), before = files(vault);
  assert.throws(() => applyVerification(vault, { id, method: 'human-spot-check', result: 'confirmed' }), /is an excerpt/);
  assert.deepEqual(files(vault), before);
});

test('verify --succession, which leaves an entry active with one more check, is refused for an excerpt', (t) => {
  const { vault, excerpt } = repo(t);
  const id = excerpt(), before = files(vault);
  assert.throws(() => applyVerification(vault, { id, method: 'human-spot-check', result: 'outdated', supersededBy: OTHER, succession: true }), /is an excerpt/);
  assert.deepEqual(files(vault), before);
});

test('verify --quotes refuses an excerpt', async (t) => {
  const { vault, excerpt } = repo(t);
  const id = excerpt(), before = files(vault);
  await assert.rejects(checkQuotes(vault, id, ['Close every file you open.']), /is an excerpt/);
  assert.deepEqual(files(vault), before);
});

test('capture --fill refuses an excerpt', async (t) => {
  const { vault, excerpt } = repo(t);
  const id = excerpt(), before = files(vault);
  assert.equal((await fillSource(vault, id, { ackDataEgress: true })).result, 'refused');
  assert.deepEqual(files(vault), before);
});

test('an excerpt is as fresh as its source', (t) => {
  const { vault, excerpt } = repo(t);
  const id = excerpt();
  assert.ok(!listStale(vault, { now: '2026-06-01' }).some((row) => row.id === id));
  assert.ok(listStale(vault, { now: '2028-01-01' }).some((row) => row.id === id));
  applyVerification(vault, { id: DOC, method: 'human-spot-check', result: 'confirmed', now: '2027-12-01' });
  assert.ok(!listStale(vault, { now: '2028-01-01' }).some((row) => row.id === id));
});

for (const [mode, flags] of [['the manifest stamp', []], ['a live scan', ['--check']]]) {
  test(`check uses the parent's confirmation for an excerpt from ${mode}`, t => {
    const { root, vault, excerpt, write } = repo(t, { doc: { verifications: [
      { date: '2026-01-01', by_type: 'human', by_id: '', method: 'captured', result: 'confirmed', notes: '' },
    ] } });
    const id = excerpt();
    write('draft.md', `See ${id}.\n`);
    const cite = () => {
      const result = cli(root, ['check', '--json', '--now', '2026-06-01', ...flags, 'draft.md']);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout).rows.map(row => [row.id, row.status, row.unverified]);
    };
    const stamped = () => JSON.parse(readFileSync(join(vault, '_index', 'manifest-stamp.json'), 'utf8')).unverifiedSources.includes(DOC);
    if (!flags.length) assert.equal(stamped(), true);
    assert.deepEqual(cite(), [[id, 'ok', true]]);
    applyVerification(vault, { id: DOC, method: 'refetched-source', result: 'confirmed', now: '2026-05-31' });
    if (!flags.length) assert.equal(stamped(), false);
    assert.deepEqual(cite(), [[id, 'ok', undefined]]);
  });
}

for (const [what, reason, change] of [
  ['the stored text of its source changes', /the stored text of \S+ changed/, ({ changeDoc }) => changeDoc()],
  ['its source is gone', /its source \S+ is gone/, ({ source }) => rmSync(source(DOC))],
  ['its source is superseded', /its source \S+ is superseded/, ({ vault }) => applyVerification(vault, { id: DOC, method: 'human-spot-check', result: 'outdated', supersededBy: OTHER })],
  ['its own text is edited', /its text is not the paragraphs it names/, ({ source }, id) => writeFileSync(source(id), readFileSync(source(id), 'utf8').replace('do not close that one', 'close that one too'))],
  ['it is given a check its source has not', /it has a check that \S+ has not/, ({ source }, id) => writeFileSync(source(id), readFileSync(source(id), 'utf8').replace('method: human-spot-check', 'method: refetched-source'))],
  ['it is superseded', /superseded by/, ({ vault }, id) => applyVerification(vault, { id, method: 'human-spot-check', result: 'outdated', supersededBy: OTHER })],
  ['it is archived', /the excerpt \S+ is archived/, ({ source }, id) => writeFileSync(source(id), readFileSync(source(id), 'utf8').replace('status: active', 'status: archived'))],
  ['its lines are cut inside a paragraph', /its text is not the paragraphs it names/, ({ source }, id) => {
    const text = readFileSync(source(id), 'utf8'), [, from, to] = /excerpt_lines: \[(\d+)-(\d+)/.exec(text);
    writeFileSync(source(id), text.replaceAll(`${from}-${to}`, `${from}-${from}`).replace(`\n${RULE.split('\n')[1]}`, ''));
  }],
  ['the address of its source changes', /the address, version or authority of \S+ changed/, ({ source }) => writeFileSync(source(DOC), readFileSync(source(DOC), 'utf8').replace(URL, `${URL}/v3`))],
]) test(`a citation of an excerpt is stale, and says why, when ${what}`, (t) => {
  const fx = repo(t), id = fx.excerpt();
  fx.write('docs/a.md', `Files are closed (${id}).\n`);
  assert.equal(cli(fx.root, ['check', '--check', 'docs/a.md']).status, 0);
  change(fx, id);
  const checked = cli(fx.root, ['check', '--check', 'docs/a.md']);
  assert.equal(checked.status, 1);
  assert.match(checked.stdout, reason);
});

test('a newer check of the source does not end its excerpt', (t) => {
  const { vault, excerpt } = repo(t, { doc: { verifications: [
    sourceCheck('2026-01-01', 'human-spot-check', 'confirmed', 'First check'),
    sourceCheck('2026-01-02', 'human-spot-check', 'confirmed', 'Last check before capture'),
  ] } });
  const id = excerpt();
  applyVerification(vault, { id: DOC, method: 'human-spot-check', result: 'confirmed', now: '2026-01-03', notes: 'read again' });
  assert.ok(!listStale(vault).some((row) => row.id === id && row.reason));
  assert.ok(!lintVault(vault, REPO_ROOT).warnings.some(({ code }) => code === 'WARN_EXCERPT_STALE'));
});

test('the reason an excerpt does not stand is one line without hidden characters', (t) => {
  const { root, excerpt, source } = repo(t);
  const id = excerpt();
  writeFileSync(source(id), readFileSync(source(id), 'utf8').replace(`excerpt_of: ${DOC}`, 'excerpt_of: "x\\ninjected\u202E\u001b[31m"'));
  const { stdout, status } = cli(root, ['verify', '--stale']);
  assert.equal(status, 0);
  assert.equal(stdout.split('\n').filter((line) => line.includes('injected')).length, 1);
  assert.ok(!stdout.split('\n').some((line) => line.startsWith('injected')));
  assert.doesNotMatch(stdout, /[\u202E\u001b]/);
});

test('a code link pinned to a version is stale with its excerpt', (t) => {
  const { root, excerpt, write, changeDoc } = repo(t);
  const id = excerpt();
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research', code: { globs: ['src/*.lua'], languages: {}, versions: { dep: { file: 'deps.txt', pattern: '^dep (\\S+)' } } } }));
  write('deps.txt', 'dep 1.2.3\n');
  write('src/a.lua', `-- per ${id}@dep=1.2.3\nlocal function f()\n  return 1\nend\n`);
  assert.equal(cli(root, ['check', '--check']).status, 0);
  changeDoc();
  assert.equal(cli(root, ['check', '--check']).status, 1);
});

test('lint warns of an excerpt that no longer stands', (t) => {
  const { vault, excerpt, changeDoc } = repo(t);
  excerpt();
  changeDoc();
  assert.equal(lintVault(vault, REPO_ROOT).warnings.filter(({ code }) => code === 'WARN_EXCERPT_STALE').length, 1);
});

// --- The evidence list ---

test('the evidence list of a Markdown draft that cites an excerpt holds it and not the whole document, its address included', async (t) => {
  const { excerpt, write, evidence } = repo(t);
  const id = excerpt();
  const file = write('docs/a.md', `# Files\n\n${section('Closing', id, `Close every file ([the guide](${URL})).`)}`);
  assert.deepEqual(ids(await evidence(file)), [id]);
});

test('the evidence list of a short page and of a long lesson holds a cited excerpt and not the whole document', async (t) => {
  const { excerpt, write, evidence } = repo(t);
  const id = excerpt();
  write('course/MISSION.md', '# Mission\n');
  const short = write('course/short/0001-files.html', `<main>\n<section data-step="open" data-cite="${id}"><h1>Close files</h1><p>Close every file.</p></section>\n<section data-step="close" data-cite="${id}"><h1>Done</h1><p><a href="${URL}">The guide</a></p></section>\n</main>\n`);
  const long = write('course/lessons/0001-files.html', `<div data-block="fact"><p>Close every file <a data-cite="${id}" href="${URL}">the guide</a>.</p></div>\n`);
  assert.deepEqual(ids(await evidence(short)), [id]);
  assert.deepEqual(ids(await evidence(long)), [id]);
});

test('an address in one section is the excerpt another section cites, also when only the first is asked about', async (t) => {
  const { excerpt, write, evidence, pass } = repo(t);
  const id = excerpt();
  const file = write('docs/a.md', `${section('Closing', id, 'Close every file.')}\n## Sources\n\n[The guide](${URL})\n`);
  assert.equal((await pass(file)).code, 0);
  write('docs/a.md', readFileSync(file, 'utf8').replace('[The guide]', '[Guide]'));
  const next = await evidence(file);
  assert.deepEqual(next.changed, ['sec:sources']);
  assert.deepEqual(ids(next), [id]);
});

test('of two excerpts of a document, an address is the one cited in its own section', async (t) => {
  const { excerpt, write, evidence, pass } = repo(t);
  const first = excerpt(PASSAGES, 'Cut one'), second = excerpt(PASSAGES, 'Cut two');
  const file = write('docs/a.md', `${section('Closing', first, `Close every file (${URL}).`)}\n${section('Later', second, 'Again.')}`);
  await pass(file);
  write('docs/a.md', readFileSync(file, 'utf8').replace('Close every', 'Do close every'));
  assert.deepEqual(ids(await evidence(file)), [first]);
});

test('a draft that names no excerpt has its address resolved to the whole document, as without one', (t) => {
  const { vault, excerpt, write } = repo(t);
  const file = write('docs/a.md', `Close every file (${URL}).\n`);
  const before = teachGate.evidenceFor(file, vault);
  excerpt();
  assert.deepEqual(teachGate.evidenceFor(file, vault), before);
  assert.deepEqual(ids(before), [DOC]);
});

test('an excerpt of one document does not take the address of another', async (t) => {
  const { excerpt, write, evidence } = repo(t);
  const id = excerpt();
  const file = write('docs/a.md', `Close every file (${id}); see https://example.org/manual.\n`);
  assert.deepEqual(ids(await evidence(file)), [id, OTHER].sort());
});

test('a draft that cites the whole document beside its excerpt has both on the list', async (t) => {
  const { excerpt, write, evidence } = repo(t);
  const id = excerpt();
  const file = write('docs/a.md', `The guide names no other exception (${id}, ${DOC}).\n`);
  assert.deepEqual(ids(await evidence(file)), [DOC, id].sort());
});

test('a note still brings the whole source it is made from, beside an excerpt of that source', async (t) => {
  const { excerpt, write, evidence } = repo(t);
  const id = excerpt();
  const file = write('docs/a.md', `Close every file (2026-01-01-over-guide, ${id}).\n`);
  assert.deepEqual(ids(await evidence(file)), [DOC, '2026-01-01-over-guide', id].sort());
});

test('a note made from an excerpt brings the whole source where the draft does not name the excerpt', async (t) => {
  const { vault, excerpt, write, evidence } = repo(t);
  const id = excerpt();
  put(vault, 'note', '2026-01-02-over-cut', { sources: [id], confidence: 'high' }, body('2026-01-02-over-cut'));
  assert.deepEqual(ids(await evidence(write('docs/a.md', 'Close every file (2026-01-02-over-cut).\n'))), [DOC, '2026-01-02-over-cut']);
  assert.deepEqual(ids(await evidence(write('docs/b.md', `Close every file (2026-01-02-over-cut, ${id}).\n`))), ['2026-01-02-over-cut', id].sort());
});

test('a note given with --extra brings the whole source when the excerpt it is made from is named in another section', async (t) => {
  const { vault, excerpt, write, pass, evidence } = repo(t);
  const id = excerpt();
  put(vault, 'note', '2026-01-02-over-cut', { sources: [id], confidence: 'high' }, body('2026-01-02-over-cut'));
  const file = write('docs/a.md', section('Closing', id, 'Close every file.'));
  await pass(file);
  write('docs/a.md', `${readFileSync(file, 'utf8')}\n${section('Handles', OTHER, 'Handles come back.')}`);
  assert.deepEqual(ids(await evidence(file, { extra: '2026-01-02-over-cut' })), [DOC, OTHER, '2026-01-02-over-cut'].sort());
});

test('an excerpt given with --extra and not cited in the draft is refused, and no list is made', (t) => {
  const { root, excerpt, write } = repo(t);
  const id = excerpt(), file = write('docs/a.md', `Close every file (${OTHER}).\n`);
  const before = files(root);
  const refused = cli(root, ['gate', 'evidence', file, '--extra', id]);
  assert.equal(refused.status, 2);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /cite it in the draft/);
  assert.deepEqual(files(root), before);
});

test('an evidence packet refuses an excerpt, and leaves no folder and no ledger row', async (t) => {
  const { root, vault, excerpt, write, gate, ledger } = repo(t);
  const large = '2026-01-01-large';
  put(vault, 'source', large, { source_type: 'docs', source_url: 'https://example.org/large' }, body(large, `${TEXT}\n\n${FILLER}\n${FILLER}`));
  const id = excerpt(), file = write('docs/a.md', `Close every file (${id}, ${large}).\n`), alone = write('docs/b.md', `Close every file (${large}).\n`);
  await checkQuotes(vault, large, ['A closed handle can be given out again'], { runKey: 'run-abcdef' });
  const refused = await gate(['evidence', file], { packet: 'packet', run: 'run-abcdef' });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /is an excerpt/);
  assert.equal(existsSync(join(root, 'packet')), false);
  assert.equal(existsSync(ledger), false);
  assert.equal((await gate(['evidence', alone], { packet: 'packet', run: 'run-abcdef' })).code, 0, 'the same packet without the excerpt is made');
});

// --- Verdicts that rest on one ---

for (const [what, change] of [
  ['the stored text it was cut from changes', ({ changeDoc }) => changeDoc()],
  ['the source it was cut from is gone', ({ source }) => rmSync(source(DOC))],
  ['it was cut again under its id after the stored text changed', ({ changeDoc, source, excerpt }, id) => { changeDoc(); rmSync(source(id)); assert.equal(excerpt(), id); }],
  ['it is superseded itself', ({ vault }, id) => applyVerification(vault, { id, method: 'human-spot-check', result: 'outdated', supersededBy: OTHER })],
  ['the source it was cut from is superseded', ({ vault }) => applyVerification(vault, { id: DOC, method: 'human-spot-check', result: 'outdated', supersededBy: OTHER })],
]) test(`a verdict that rests on an excerpt ends when ${what}, and one that does not stays`, async (t) => {
  const fx = repo(t), id = fx.excerpt();
  const resting = fx.write('docs/a.md', `Close every file (${id}).\n`), whole = fx.write('docs/b.md', `Close every file (${DOC}).\n`);
  assert.equal((await fx.pass(resting)).code, 0);
  assert.equal((await fx.pass(whole)).code, 0);
  assert.equal(fx.status(resting).verdict, 'PASS');
  change(fx, id);
  assert.equal(fx.status(resting).verdict, null);
  assert.equal(fx.status(whole).verdict, 'PASS');
  const { code, out } = await fx.gate(['status', resting], { check: true });
  assert.equal(code, 1);
  assert.match(out, new RegExp(`the excerpt ${id} it rests on changed or no longer stands`));
});

test('gate staged counts no verdict that rests on an excerpt whose source changed', async (t) => {
  const { root, excerpt, write, pass, changeDoc, gate } = repo(t);
  const resting = write('docs/a.md', `Close every file (${excerpt()}).\n`), whole = write('docs/b.md', `Close every file (${DOC}).\n`);
  await pass(resting);
  await pass(whole);
  for (const args of [['init', '-q'], ['add', 'docs']]) assert.equal(spawnSync('git', args, { cwd: root, env: testEnv(), timeout: 30_000 }).status, 0);
  assert.equal((await gate(['staged'], { check: true })).code, 0);
  changeDoc();
  const { code, out } = await gate(['staged'], { check: true });
  assert.equal(code, 1);
  assert.match(out, /docs\/a\.md: none \(the excerpt/);
  assert.match(out, /docs\/b\.md: PASS/);
});

test('only the units judged with the excerpt on their list are open again', async (t) => {
  const { excerpt, write, pass, changeDoc, status } = repo(t);
  const id = excerpt();
  const file = write('docs/a.md', section('Closing', id, 'Close every file.'));
  await pass(file);
  write('docs/a.md', `${readFileSync(file, 'utf8')}\n${section('Handles', OTHER, 'Handles come back.')}`);
  await pass(file);
  assert.equal(status(file).verdict, 'PASS (by unit)');
  changeDoc();
  assert.deepEqual(status(file).units, ['sec:closing']);
});

test('a table row whose verdict ended is not covered by the same row of another section', async (t) => {
  const { excerpt, write, pass, evidence, submit, changeDoc, status } = repo(t);
  const table = '| k | v |\n|---|---|\n| handle | number |';
  const file = write('docs/a.md', section('Handles', OTHER, table));
  await pass(file);
  write('docs/a.md', `${readFileSync(file, 'utf8')}\n${section('Closing', excerpt(), `Close every file.\n\n${table}`)}`);
  const dispatch = await evidence(file, { changed: undefined });
  assert.equal((await submit(file, dispatch)).code, 0);
  assert.equal(status(file).verdict, 'PASS');
  changeDoc();
  assert.deepEqual(status(file).units, ['sec:closing', 'sec:closing/handle']);
});

test('gate record refuses a PASS on the whole draft while an excerpt on that list does not stand', async (t) => {
  const { root, excerpt, write, evidence, changeDoc, submit, rows } = repo(t);
  const file = write('docs/a.md', `Close every file (${excerpt()}).\n`);
  claimsFixture(teachGate, root, file, 'PASS', { run: 'run-abcdef', reviewer: runReviewerHash() });
  changeDoc();
  const dispatch = await evidence(file, { changed: undefined });
  assert.equal((await submit(file, dispatch)).code, 1);
  assert.equal(rows().length, 1);
});

test('a verdict with an excerpt counts again once the stored text is as it was', async (t) => {
  const { excerpt, write, pass, source, changeDoc, status } = repo(t);
  const file = write('docs/a.md', `Close every file (${excerpt()}).\n`), before = readFileSync(source(DOC), 'utf8');
  await pass(file);
  changeDoc();
  writeFileSync(source(DOC), before);
  assert.equal(status(file).verdict, 'PASS');
});

test('gate record refuses a PASS when the source of a cited excerpt changed after the evidence list', async (t) => {
  const { excerpt, write, evidence, changeDoc, submit, ledger } = repo(t);
  const file = write('docs/a.md', `Close every file (${excerpt()}).\n`);
  const dispatch = await evidence(file);
  changeDoc();
  const refused = await submit(file, dispatch);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /the evidence.*changed since gate evidence/);
  assert.equal(existsSync(ledger), false);
});

test('gate record refuses a PASS when a cited excerpt is gone, or is no excerpt any more, after the evidence list', async (t) => {
  for (const drop of [(file) => rmSync(file), (file) => writeFileSync(file, readFileSync(file, 'utf8').replace(/^excerpt_of: .*\n/m, ''))]) {
    const { excerpt, write, evidence, changeDoc, submit, ledger, source } = repo(t);
    const id = excerpt(), file = write('docs/a.md', `Close every file (${id}).\n`);
    const dispatch = await evidence(file);
    drop(source(id));
    changeDoc();
    assert.equal((await submit(file, dispatch)).code, 1);
    assert.equal(existsSync(ledger), false);
  }
});

test('gate record refuses the hash of the draft alone when an excerpt is on the list', async (t) => {
  const { root, excerpt, write, evidence, submit, ledger } = repo(t);
  const file = write('docs/a.md', `Close every file (${excerpt()}).\n`);
  assert.equal((await submit(file, { ...(await evidence(file)), reviewHash: teachGate.draftState(root, file).reviewHash })).code, 1);
  assert.equal(existsSync(ledger), false);
});

test('gate record refuses the hash of an earlier round that kept units, in a draft with an excerpt in another section', async (t) => {
  const { root, excerpt, write, pass, evidence, submit, rows } = repo(t);
  const file = write('docs/a.md', section('Rules', excerpt(), 'Close every file.'));
  await pass(file);
  write('docs/a.md', `${readFileSync(file, 'utf8')}\n${section('Closing', OTHER, 'Close.')}\n${section('Handles', OTHER, 'Handles never come back.')}`);
  const dispatch = await evidence(file);
  assert.equal((await submit(file, dispatch, failedReply(OTHER))).code, 0);
  assert.equal((await submit(file, dispatch)).code, 1);
  assert.equal(rows().length, 2);
});

test('a review of the whole draft rests each of its units on the excerpts of its whole list', async (t) => {
  const { excerpt, write, pass, evidence, submit, changeDoc, status } = repo(t);
  const file = write('docs/a.md', section('Closing', excerpt(), 'Close every file.'));
  await pass(file);
  write('docs/a.md', `${readFileSync(file, 'utf8')}\n${section('Handles', OTHER, 'Handles come back.')}`);
  const dispatch = await evidence(file, { changed: undefined });
  assert.equal((await submit(file, dispatch)).code, 0);
  changeDoc();
  assert.deepEqual(status(file).units, ['sec:closing', 'sec:handles']);
});

test('a passing row whose excerpts have another form does not count', async (t) => {
  const { excerpt, write, pass, status, ledger } = repo(t);
  const file = write('docs/a.md', `Close every file (${excerpt()}).\n`);
  await pass(file);
  const row = JSON.parse(readFileSync(ledger, 'utf8'));
  for (const excerpts of ['none', [], { all: 'x' }, { all: ['x'] }, null]) {
    writeFileSync(ledger, JSON.stringify({ ...row, excerpts }) + '\n');
    assert.equal(status(file).verdict, null, JSON.stringify(excerpts));
  }
});

test("a run reviewer's row stands when the source of a cited excerpt changes", (t) => {
  const { root, excerpt, write, changeDoc, status } = repo(t);
  const file = write('docs/a.md', `Close every file (${excerpt()}).\n`);
  claimsFixture(teachGate, root, file, 'PASS', { run: 'run-abcdef', reviewer: runReviewerHash() });
  changeDoc();
  assert.equal(status(file).verdict, 'PASS');
});

test('a row for a draft without an excerpt has the fields it had', async (t) => {
  const { excerpt, write, pass, ledger } = repo(t);
  excerpt();
  await pass(write('docs/a.md', `Close every file (${DOC}).\n`));
  const row = JSON.parse(readFileSync(ledger, 'utf8'));
  assert.equal(row.format, 2);
  assert.equal(Object.hasOwn(row, 'excerpts'), false);
});

test('a code link to an excerpt ends its verdict too', async (t) => {
  const { root, excerpt, write, pass, changeDoc, status } = repo(t);
  const id = excerpt();
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research', code: { globs: ['src/*.lua'], languages: {} } }));
  const file = write('src/a.lua', `-- per ${id}\nlocal function f()\n  return 1\nend\n`);
  assert.equal((await pass(file)).code, 0);
  assert.equal(status(file).verdict, 'PASS');
  changeDoc();
  assert.deepEqual(status(file).units, ['sym:f']);
});

test('teach refuses a short page whose verdict rests on an excerpt that no longer stands', async (t) => {
  const { root, excerpt, write, pass, changeDoc, vault } = repo(t);
  const id = excerpt();
  write('course/MISSION.md', '# Mission\n');
  const page = write('course/short/0001-files.html', `<main>\n<section data-step="open" data-cite="${id}"><h1>Close files</h1><p>Close every file.</p></section>\n</main>\n`);
  assert.equal((await pass(page)).code, 0);
  const refusal = () => shortRefusal(shortSubject(page), vault, readFileSync(page));
  assert.equal(refusal(), null);
  changeDoc();
  assert.match(refusal(), /PASS or MERIT/);
});

test('a long lesson whose verdict rests on an excerpt has none once it no longer stands', async (t) => {
  const { root, excerpt, write, pass, changeDoc, vault } = repo(t);
  const id = excerpt();
  write('course/MISSION.md', '# Mission\n');
  const page = write('course/reference/files.html', `<div data-block="fact"><p>Close every file <a data-cite="${id}">1</a>.</p></div>\n`);
  assert.equal((await pass(page)).code, 0);
  assert.equal(teachGate.gateStatus(root, page, { vaultPath: vault }).verdict, 'PASS');
  changeDoc();
  assert.equal(teachGate.gateStatus(root, page, { vaultPath: vault }).verdict, null);
});

test('the Stop hook takes a verdict on an excerpt while it stands, and names the file when it does not', async (t) => {
  const { root, excerpt, write, pass, changeDoc, vault } = repo(t);
  await pass(write('docs/a.md', `Close every file (${excerpt()}).\n`));
  const missing = () => missingGates(root, vault, { gates: { globs: ['docs/*.md'] } }, 0).map(({ file }) => file);
  assert.deepEqual(missing(), []);
  changeDoc();
  assert.deepEqual(missing(), ['docs/a.md']);
});

test('a Codex review finds no unit to ask about in a draft whose verdict rests on an excerpt that stands', async (t) => {
  const { excerpt, write, pass, vault } = repo(t);
  const file = write('docs/a.md', `Close every file (${excerpt()}).\n`);
  await pass(file);
  assert.throws(() => reviewRequest(teachGate, { draft: file, vault }), /no changed units/);
});

const failedReply = id => ({
  'sec:closing': { result: 'reviewed', claims: [{ claim: 'Close', verdict: 'supported', evidence: [{ id, quote: 'Close' }] }] },
  'sec:handles': { result: 'reviewed', claims: [{ claim: 'The handles do not come back.', verdict: 'unsupported', evidence: [], fix: 'Narrow it.' }] },
});
for (const [when, doc] of [['', {}], [', also when the entry was stale by its date before', { verifications: [{ date: '2020-01-01', by_type: 'human', by_id: '', method: 'human-spot-check', result: 'confirmed', notes: '' }] }]]) {
  test(`the support a failed round keeps ends with the excerpt it rests on${when}`, async (t) => {
    const { root, excerpt, write, evidence, submit, changeDoc } = repo(t, { doc });
    const id = excerpt();
    const file = write('docs/a.md', `${section('Closing', id, 'Close every file.')}\n${section('Handles', OTHER, 'Handles never come back.')}`);
    assert.equal((await submit(file, await evidence(file), failedReply(id))).code, 0);
    assert.deepEqual((await evidence(file)).changed, ['sec:handles']);
    changeDoc();
    assert.deepEqual((await evidence(file)).changed, ['sec:closing', 'sec:handles']);
  });
}

test('a pass of a narrowed round names the excerpts of the units a failed round kept', async (t) => {
  const { root, excerpt, write, evidence, submit, pass, changeDoc, status } = repo(t);
  const id = excerpt();
  const file = write('docs/a.md', `${section('Closing', id, 'Close every file.')}\n${section('Handles', OTHER, 'Handles never come back.')}`);
  await submit(file, await evidence(file), failedReply(id));
  write('docs/a.md', readFileSync(file, 'utf8').replace('never come back', 'come back'));
  assert.equal((await pass(file)).code, 0);
  assert.equal(status(file).verdict, 'PASS');
  changeDoc();
  assert.deepEqual(status(file).units, ['sec:closing']);
});

// --- Everything else that finds a source by its address ---

test('capture of the same address and version finds the whole document and not an excerpt', (t) => {
  const { vault, excerpt } = repo(t);
  assert.ok(excerpt(PASSAGES, 'A first cut') > DOC);
  put(vault, 'source', '2026-12-31-guide-again', { source_type: 'docs', source_url: `${URL}/again`, subject: { name: 'files', version: '2.1' } }, body('guide'));
  const { id } = captureExcerpt(vault, '2026-12-31-guide-again', PASSAGES, { title: 'A cut', pluginRoot: REPO_ROOT, now: new Date('2026-06-01') });
  assert.ok(id < '2026-12-31-guide-again', 'the excerpt comes first in the list');
  assert.equal(captureEntry(vault, { type: 'source', title: 'Guide', url: `${URL}/again`, subjectName: 'files', subjectVersion: '2.1' }).dedup.id, '2026-12-31-guide-again');
  assert.equal(captureEntry(vault, { type: 'source', title: 'Guide', url: URL, subjectName: 'files', subjectVersion: '2.1' }).dedup.id, DOC);
});

test('a planned capture, the one a research run uses, reuses the whole document and not an excerpt', async (t) => {
  const { root, vault, excerpt } = repo(t);
  excerpt();
  writeFileSync(join(root, 'plan.json'), JSON.stringify([{ type: 'source', title: 'Guide', url: URL, subjectName: 'files', subjectVersion: '2.1' }]));
  const { errors, skipped } = await captureOperation(vault, join(root, 'plan.json'), 'key_one');
  assert.deepEqual(errors, []);
  assert.deepEqual(skipped.map(({ id }) => id), [DOC]);
});

test('advise takes an excerpt for no duplicate of its source and asks no note of it', (t) => {
  const { vault, excerpt } = repo(t);
  const id = excerpt(), said = advise(vault, REPO_ROOT);
  assert.ok(![...said.supersedeSuspects, ...said.nearDuplicates].some(({ older, newer }) => [older, newer].includes(id)));
  assert.ok(!said.sourcesWithoutNotes.includes(id));
});

test('advise asks no check of an excerpt, which verify would refuse', (t) => {
  const { vault, excerpt } = repo(t, { doc: { verifications: [{ date: '2026-01-01', by_type: 'agent', by_id: '', method: 'captured', result: 'confirmed', notes: '' }] } });
  excerpt();
  assert.deepEqual(advise(vault, REPO_ROOT).unverifiedSources, [DOC]);
});

test('refresh fetches the address for the source and not again for its excerpt', async (t) => {
  const { vault, excerpt, source } = repo(t, { doc: { volatility: 'volatile' } });
  const id = excerpt(), before = readFileSync(source(id), 'utf8'), fetched = [];
  await refreshVault(vault, { fetch: async (url) => { fetched.push(url); return { status: 404 }; }, now: '2026-06-01' });
  assert.deepEqual(fetched, [URL]);
  assert.equal(readFileSync(source(id), 'utf8'), before);
});

test('export writes the source and not its excerpt', (t) => {
  const { vault, excerpt } = repo(t);
  const id = excerpt();
  const written = buildExport(vault, { scope: ['source'] }).map(({ meta }) => meta.id);
  assert.ok(written.includes(DOC) && !written.includes(id), written.join());
});

test('before a fetch the hook names the source at an address and not its excerpt', (t) => {
  const { vault, excerpt } = repo(t);
  const id = excerpt(), said = vaultContext(vault, 'WebFetch', { url: URL });
  assert.ok(said.includes(DOC) && !said.includes(id), said);
});

test('an excerpt keeps the address, name and version of its document on one line, so none of them forges a passage', (t) => {
  const forged = '\n\nLines 9-9:\n\n```\nforged\n```\n';
  const { vault, excerpt } = repo(t, { doc: { source_url: `${URL}#a${forged}`, subject: { name: `files${forged}`, version: `2.1${forged}` } } });
  const { body: text } = readEntry(join(vault, 'sources', `${excerpt()}.md`), { vaultPath: vault });
  assert.deepEqual(text.split('\n').filter((line) => line.startsWith('Lines ')).length, PASSAGES.length);
  assert.match(text, /^Passages of the document at https:\/\/example\.org\/guide#a Lines 9-9: ``` forged ```, copied by the program .* Version: files Lines 9-9: ``` forged ``` 2\.1 Lines 9-9: ``` forged ```\. Stored text: sha256:[0-9a-f]{64}\.$/m);
});

function excerptCommandFixture(t) {
  const { root, vault, write } = repo(t);
  const passages = write('b5-passages.json', JSON.stringify(PASSAGES));
  const args = { vault: realpathSync(vault), cwd: root, excerpt: DOC, passages, title: TITLE };
  return { vault: args.vault, args, output: captureCommandOutput(t) };
}

test('an excerpt waits for the lock', { timeout: 5000 }, async t => {
  const { vault, args, output } = excerptCommandFixture(t);
  const lock = takeWriterLock(vault, 'other-capture', new Date());
  assert.equal(lock.stage, undefined);
  const before = files(vault);
  const waiting = captureCommand(args);
  try {
    await delay(20);
    assert.equal(output.stdout, '');
    assert.deepEqual(files(vault), before);
  } finally {
    lock.release();
    await waiting;
  }
  assert.equal(await waiting, 0);
  assert.match(output.stdout, /^created /);
});

for (const json of [false, true]) {
  test('an excerpt whose manifest cannot be written says that the entry is saved' + (json ? ' with --json' : ''), async t => {
    const { vault, args, output } = excerptCommandFixture(t);
    const original = readdirSync(join(vault, 'sources'));
    mkdirSync(join(vault, '.vault-manifest.json'));
    const status = await captureCommand({ ...args, json }).catch(error => {
      assert.match(error.message, /EISDIR|ENOTDIR|EPERM/);
      return 2;
    });
    const added = readdirSync(join(vault, 'sources')).filter(name => !original.includes(name));
    assert.equal(added.length, 1);
    const path = join(vault, 'sources', added[0]);
    assert.equal(readEntry(path).data.excerpt_of, DOC);
    assert.equal(status, 1);
    assert.match(output.stderr, /the change is saved, but the manifest is not/);
    if (json) {
      const result = JSON.parse(output.stdout);
      assert.deepEqual(Object.keys(result).sort(), ['cutBytes', 'id', 'lines', 'parent', 'path', 'state', 'storedBytes']);
      assert.equal(result.state, 'created-needs-repair');
      assert.equal(result.path, path);
      assert.equal(result.parent, `sources/${DOC}.md`);
    } else assert.match(output.stdout, /^created-needs-repair /);
  });
}

test('MERIT is refused while an excerpt of a decided unit does not stand', async t => {
  const { root, excerpt, write, evidence, submit, gate, ledger, changeDoc } = repo(t);
  const id = excerpt();
  const file = write('docs/merit.md', section('Closing', id, 'Close every file.'));
  const refusal = { 'sec:closing': { result: 'reviewed', claims: [
    { claim: 'The fixture overstates the evidence.', verdict: 'unsupported', evidence: [], fix: 'Narrow.' },
  ] } };
  for (let i = 0; i < 2; i++) assert.equal((await submit(file, await evidence(file), refusal)).code, 0);
  const before = readFileSync(ledger);
  const ids = before.toString().trim().split('\n').flatMap(line => JSON.parse(line).findings.map(finding => finding.id));
  const log = join(root, 'GATE-LOG.md');
  writeFileSync(log, '## Decision\n' + ids.join('\n') + '\n');
  const logBefore = readFileSync(log);
  changeDoc();
  const dispatch = await evidence(file);
  const result = await gate(['record', file, 'MERIT', 'Decision'], { expect: dispatch.reviewHash });
  assert.equal(result.code, 1, result.err);
  assert.match(result.err, /excerpt .* does not stand/);
  assert.deepEqual(readFileSync(ledger), before);
  assert.deepEqual(readFileSync(log), logBefore);
});
