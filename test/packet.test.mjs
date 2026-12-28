import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, readFileSync, existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { REPO_ROOT, tmpVault, put, testEnv, noNetworkArgs } from './helpers.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { captureEntry } from '../bin/lib/capture-entry.ts';
import { captureOperation } from '../bin/lib/capture-operation.ts';
import { checkQuotes, sourceIdentity } from '../bin/lib/quotes.ts';
import { buildPacket } from '../bin/lib/packet.ts';
import { readEntry } from '../bin/lib/fsutil.ts';

const NOW = { now: '2026-06-12', pluginRoot: REPO_ROOT };
const RUN = 'run-abc123';
const BIG = 'big', SMALL = 'small';
const line = k => (k === 40 ? 'The quoted sentence sits on line forty of the page.' : `Line ${k} of a long stored page, with enough words to count as text.`);
const body = id => `# 2026-01-01-${id}\n\n${Array.from({ length: 160 }, (_, i) => line(i + 3)).join('\n')}\n`;
const vault = () => {
  const dir = tmpVault();
  put(dir, 'source', `2026-01-01-${BIG}`, { source_type: 'article', source_url: 'https://example.org/big' }, body(BIG));
  put(dir, 'source', `2026-01-01-${SMALL}`, { source_type: 'article', source_url: 'https://example.org/small' }, `# 2026-01-01-${SMALL}\n\n${'A small page whose one sentence is checked here. '.repeat(6)}\nThe small page says this whole sentence.\n`);
  put(dir, 'note', '2026-01-01-n', { sources: [`2026-01-01-${BIG}`] }, '# 2026-01-01-n\n\nA note that is copied whole.\n');
  put(dir, 'source', '2026-01-01-unlisted', { source_type: 'article', source_url: 'https://example.org/u' });
  return dir;
};
const listed = [BIG, SMALL, 'n'].map(x => ({ id: `2026-01-01-${x}` }));
const out = () => join(mkdtempSync(join(tmpdir(), 'rv-packet-')), 'p');

test('gate evidence --packet: a large source is cut to the lines within three of a checked quote; a small source and a note are copied whole', async () => {
  const dir = vault();
  await checkQuotes(dir, `2026-01-01-${BIG}`, ['The quoted sentence sits on line forty of the page.'], { ...NOW, runKey: RUN });
  await checkQuotes(dir, `2026-01-01-${SMALL}`, ['The small page says this whole sentence.'], { ...NOW, runKey: RUN });
  const p = out();
  const r = buildPacket(dir, listed, p, RUN, REPO_ROOT);
  assert.deepEqual({ entries: r.entries, excerpted: r.excerpted }, { entries: 3, excerpted: 1 });
  const big = readEntry(join(p, 'sources', `2026-01-01-${BIG}.md`));
  const kept = big.body.split('\n').filter(l => /^L\d+: /.test(l)).map(l => Number(/^L(\d+)/.exec(l)[1]));
  assert.deepEqual(kept, [37, 38, 39, 40, 41, 42, 43]);
  assert.ok(big.body.includes('L40: The quoted sentence sits on line forty of the page.'));
  assert.match(big.body, /cannot show that the page lacks something/);
  assert.equal(big.data.verifications.at(-1).method, 'quote-matched', 'the rows travel with the excerpt');
  assert.equal(readFileSync(join(p, 'sources', `2026-01-01-${SMALL}.md`), 'utf8'), readFileSync(join(dir, 'sources', `2026-01-01-${SMALL}.md`), 'utf8'));
  assert.equal(readFileSync(join(p, 'notes', '2026-01-01-n.md'), 'utf8'), readFileSync(join(dir, 'notes', '2026-01-01-n.md'), 'utf8'));
  assert.ok(!existsSync(join(p, 'sources', '2026-01-01-unlisted.md')), 'an entry off the list is not in the packet');
  assert.ok(existsSync(join(p, '.vault-manifest.json')));
  assert.equal(readEntry(join(dir, 'sources', `2026-01-01-${BIG}.md`)).body, body(BIG), 'the vault is unchanged');
});

test('gate evidence --packet: refused for rows of another run or none, for a body changed since its rows, with nothing to cut, inside the vault and into a directory that holds files', async () => {
  const dir = vault();
  await checkQuotes(dir, `2026-01-01-${BIG}`, ['The quoted sentence sits on line forty of the page.'], { ...NOW, runKey: 'run-other99' });
  assert.throws(() => buildPacket(dir, listed, out(), RUN, REPO_ROOT), /has a quote row of run-other99, not of run-abc123/);
  const none = vault();
  await checkQuotes(none, `2026-01-01-${BIG}`, ['The quoted sentence sits on line forty of the page.'], NOW);
  assert.throws(() => buildPacket(none, listed, out(), RUN, REPO_ROOT), /has a quote row of no run/);
  const stale = vault();
  await checkQuotes(stale, `2026-01-01-${BIG}`, ['The quoted sentence sits on line forty of the page.'], { ...NOW, runKey: RUN });
  const f = join(stale, 'sources', `2026-01-01-${BIG}.md`);
  writeFileSync(f, readFileSync(f, 'utf8') + 'One more line.\n');
  assert.throws(() => buildPacket(stale, listed, out(), RUN, REPO_ROOT), /for an earlier text of its body/);
  const bare = vault();
  await checkQuotes(bare, `2026-01-01-${SMALL}`, ['The small page says this whole sentence.'], { ...NOW, runKey: RUN });
  assert.throws(() => buildPacket(bare, listed, out(), RUN, REPO_ROOT), /nothing to cut/);
  assert.throws(() => buildPacket(bare, listed, join(bare, 'packet'), RUN, REPO_ROOT), /outside the vault/);
  assert.throws(() => buildPacket(bare, listed, bare.replace(/[^/]+$/, ''), RUN, REPO_ROOT), /is not empty|outside the vault/);
  assert.throws(() => buildPacket(bare, listed, out(), '2026-11-14-apf-k3', REPO_ROOT), /--run <key>/);
  await assert.rejects(checkQuotes(bare, `2026-01-01-${SMALL}`, ['The small page says this whole sentence.'], { ...NOW, runKey: 'nope' }), /--run/);
});

test('editing only the stored body preserves capture identity and invalidates earlier quote evidence', async t => {
  const root = tmpVault('rv-changed-body-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'vault');
  mkdirSync(dir);
  const quote = line(40);
  const spec = { type: 'source', title: 'Versioned guide', url: 'https://example.org/guide', subjectName: 'Guide', subjectVersion: '1.0',
    content: Array.from({ length: 160 }, (_, i) => line(i + 3)).join('\n'), storeBody: true };
  const options = { ...NOW, ackDataEgress: true };
  const id = '2026-06-12-versioned-guide';
  const path = join(dir, 'sources', `${id}.md`);
  assert.equal(captureEntry(dir, { ...options, ...spec }).id, id);
  const [checked] = await checkQuotes(dir, id, [quote], { ...NOW, runKey: RUN });
  assert.equal(checked.rowAdded, true);
  const original = sourceIdentity(readEntry(path));
  const recorded = readFileSync(path, 'utf8');
  writeFileSync(path, recorded.replace(line(41), 'An adjacent sentence was edited.'));
  const { sourceUrl, subjectVersion, bodySha256 } = sourceIdentity(readEntry(path));
  assert.deepEqual({ sourceUrl, subjectVersion }, { sourceUrl: spec.url, subjectVersion: '1.0' });
  assert.notEqual(bodySha256, original.bodySha256);

  const plan = join(root, 'plan.json');
  writeFileSync(plan, JSON.stringify([spec]));
  mkdirSync(join(dir, '.capture-operations'));
  const packet = join(root, 'packet');
  const before = snapshotTree(root);

  const single = captureEntry(dir, { ...options, ...spec, title: 'Recaptured guide' });
  assert.deepEqual(single.dedup, { id, kind: 'duplicate', reason: 'existing entry with same url + version' });

  const batch = await captureOperation(dir, plan, 'changed-body', { ...options, now: '2026-06-13' });
  assert.deepEqual(batch.errors, [{ code: 'DESTINATION_CONFLICT', index: 0, retryable: false, error: `unsuitable existing source: ${id}` }]);

  assert.throws(() => buildPacket(dir, [{ id }], packet, RUN, REPO_ROOT), {
    message: `no packet: ${id} has a quote row for an earlier text of its body`,
  });
  assert.deepEqual(snapshotTree(root), before);
});

test('gate evidence --packet: the command prints the list and the packet line, and prints nothing when the packet is refused', async () => {
  const { run } = await import('../bin/commands/gate.ts');
  const dir = vault();
  put(dir, 'synthesis', '2026-01-02-s', { contributing_ids: [`2026-01-01-${BIG}`], summary: 's', confidence: 'medium' }, `# 2026-01-02-s\n\nIt rests on 2026-01-01-${BIG}.\n`);
  const draft = join(dir, 'synthesis', '2026-01-02-s.md');
  const call = async extra => {
    const o = [], e = [];
    const so = process.stdout.write, se = process.stderr.write;
    process.stdout.write = s => { o.push(s); return true; };
    process.stderr.write = s => { e.push(s); return true; };
    try { return { code: await run({ _: ['gate', 'evidence', draft], vault: dir, cwd: dir, ...extra }), out: o.join(''), err: e.join('') }; } finally { process.stdout.write = so; process.stderr.write = se; }
  };
  const refused = await call({ packet: out(), run: RUN });
  assert.equal(refused.code, 1);
  assert.equal(refused.out, '');
  assert.match(refused.err, /^gate: no packet: /);
  await checkQuotes(dir, `2026-01-01-${BIG}`, ['The quoted sentence sits on line forty of the page.'], { ...NOW, runKey: RUN });
  const p = out();
  const ok = await call({ packet: p, run: RUN });
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, new RegExp(`^2026-01-01-${BIG} \\[source, active\\]\\n2026-01-02-s \\[synthesis, active\\]\\nunit sec:preamble synthesis/2026-01-02-s.md:1-21 prose u1 evidence:own\\nunit sec:2026-01-02-s synthesis/2026-01-02-s.md:22-24 prose u2 evidence:own\\nreply format:\\n[\\s\\S]*\\npacket: .* \\(1 of 2 entries cut .*cannot pass it\\)\\nreview hash: [0-9a-f]{64}\\n$`));
  assert.ok(existsSync(join(p, 'sources', `2026-01-01-${BIG}.md`)));
});

// Issue 77: the row of a sentence over two lines holds its first line, and the excerpt holds both lines.
test('gate evidence --packet: a quote over two lines is cut with both of its lines', async () => {
  const dir = tmpVault();
  put(dir, 'source', `2026-01-01-${BIG}`, { source_type: 'article', source_url: 'https://example.org/big' }, body(BIG).replace(line(40), 'The quoted sentence begins on line forty\nand ends on the line after it.'));
  await checkQuotes(dir, `2026-01-01-${BIG}`, ['The quoted sentence begins on line forty and ends on the line after it.'], { ...NOW, runKey: RUN });
  const p = out();
  buildPacket(dir, [{ id: `2026-01-01-${BIG}` }], p, RUN, REPO_ROOT);
  const big = readEntry(join(p, 'sources', `2026-01-01-${BIG}.md`));
  assert.ok(big.body.includes('L40: The quoted sentence begins on line forty\nL41: and ends on the line after it.'));
  assert.match(big.data.verifications.at(-1).notes, /^[0-9a-f]{8} L40@[0-9a-f]{8} run-abc123: /);
});

// SECURITY.md, Network refresh: gate evidence --packet opens no connection. The CLI runs with no network variable
// and with noNetworkArgs, which logs and refuses a socket connect, dns.lookup or fetch, and the log holds only its load line.
test('gate evidence --packet: the CLI writes the packet and opens no connection', { timeout: 30000 }, async () => {
  const dir = vault();
  put(dir, 'synthesis', '2026-01-02-s', { contributing_ids: [`2026-01-01-${BIG}`], summary: 's', confidence: 'medium' }, `# 2026-01-02-s\n\nIt rests on 2026-01-01-${BIG}.\n`);
  await checkQuotes(dir, `2026-01-01-${BIG}`, ['The quoted sentence sits on line forty of the page.'], { ...NOW, runKey: RUN });
  const p = out();
  const netLog = join(mkdtempSync(join(tmpdir(), 'rv-packet-net-')), 'net.log');
  const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [...noNetworkArgs, cli, 'gate', 'evidence', join(dir, 'synthesis', '2026-01-02-s.md'), '--vault', dir, '--packet', p, '--run', RUN], {
    cwd: dir, env: testEnv({ RV_TEST_NET_LOG: netLog }), encoding: 'utf8', timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^packet: /m);
  assert.ok(existsSync(join(p, 'sources', `2026-01-01-${BIG}.md`)));
  assert.equal(readFileSync(netLog, 'utf8'), 'loaded\n', 'no socket, lookup or fetch');
});

// S-13: a listed entry whose type names no entry folder (an Object.prototype member or any other name) refuses the
// packet before anything is written.
test('S-13: gate evidence --packet refuses a listed entry whose type names no entry folder and writes nothing', async () => {
  for (const type of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'plainname']) {
    const dir = vault();
    await checkQuotes(dir, `2026-01-01-${BIG}`, ['The quoted sentence sits on line forty of the page.'], { ...NOW, runKey: RUN });
    const note = join(dir, 'notes', '2026-01-01-n.md');
    writeFileSync(note, readFileSync(note, 'utf8').replace(/^type: note$/m, `type: ${type}`));
    const p = out();
    assert.throws(() => buildPacket(dir, listed, p, RUN, REPO_ROOT), { message: `no packet: 2026-01-01-n has type ${type}, which is no entry type` }, type);
    assert.equal(existsSync(p), false, type);
  }
});

async function packetFailureFixture(t) {
  const dir = vault();
  const p = out();
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dirname(p), { recursive: true, force: true });
  });
  await checkQuotes(dir, `2026-01-01-${BIG}`, ['The quoted sentence sits on line forty of the page.'], { ...NOW, runKey: RUN });
  return { dir, p };
}

function duplicateNote(dir) {
  const name = '2026-01-01-n.md';
  const note = readFileSync(join(dir, 'notes', name), 'utf8');
  writeFileSync(join(dir, 'sources', name), note.replace('A note that is copied whole.', 'Another note with the same id.'));
}

function snapshotTree(dir) {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [relative(dir, path), entry.isDirectory() ? null : readFileSync(path)];
  }));
}

test('gate evidence --packet: a write-phase failure removes the packet directory it created', async t => {
  const { dir, p } = await packetFailureFixture(t);
  duplicateNote(dir);
  const before = snapshotTree(dir);
  assert.throws(() => buildPacket(dir, listed, p, RUN, REPO_ROOT), { code: 'EEXIST' });
  assert.deepEqual(readdirSync(dirname(p)), []);
  assert.deepEqual(snapshotTree(dir), before);
});

test('buildPacket removes the parents created before recursive mkdir fails', async t => {
  const { dir, p } = await packetFailureFixture(t);
  const before = snapshotTree(dir);
  const made = join(dirname(p), 'made');
  const sibling = join(dirname(p), 'sibling');
  const bytes = Buffer.from('sibling\r\n');
  writeFileSync(sibling, bytes);
  // This relies on the 255-byte filename limit on the Linux and macOS test filesystems.
  const packet = join(made, 'also-made', 'x'.repeat(256));
  assert.throws(() => buildPacket(dir, listed, packet, RUN, REPO_ROOT), { code: 'ENAMETOOLONG' });
  assert.equal(existsSync(made), false);
  assert.deepEqual(readFileSync(sibling), bytes);
  assert.deepEqual(snapshotTree(dir), before);
});

test('gate evidence --packet: a write-phase failure leaves a pre-existing empty packet directory and its sibling intact', async t => {
  const { dir, p } = await packetFailureFixture(t);
  duplicateNote(dir);
  const before = snapshotTree(dir);
  mkdirSync(p);
  const sibling = join(dirname(p), 'sibling');
  const bytes = Buffer.from('sibling\r\n');
  writeFileSync(sibling, bytes);
  assert.throws(() => buildPacket(dir, listed, p, RUN, REPO_ROOT), { code: 'EEXIST' });
  assert.deepEqual(readdirSync(dirname(p)).sort(), ['p', 'sibling']);
  assert.deepEqual(readdirSync(p), []);
  assert.deepEqual(readFileSync(sibling), bytes);
  assert.deepEqual(snapshotTree(dir), before);
});

for (const [kind, folder, id] of [['a copy', 'notes', '2026-01-01-n'], ['an excerpt', 'sources', `2026-01-01-${BIG}`]]) {
  test(`gate evidence --packet: ${kind} refuses a target created after the emptiness check`, async t => {
    const { dir, p } = await packetFailureFixture(t);
    mkdirSync(p);
    const target = join(p, folder, `${id}.md`);
    const bytes = Buffer.from('a competing write\r\n');
    // The function first reads the listed ids after checking that the packet directory is empty.
    const entries = [{ get id() {
      mkdirSync(dirname(target));
      writeFileSync(target, bytes, { flag: 'wx' });
      return id;
    } }, ...listed];
    assert.throws(() => buildPacket(dir, entries, p, RUN, REPO_ROOT), { code: 'EEXIST' });
    assert.deepEqual(readdirSync(p), [folder]);
    assert.deepEqual(readdirSync(dirname(target)), [`${id}.md`]);
    assert.deepEqual(readFileSync(target), bytes);
  });
}

test('gate evidence --packet: a copy refuses a duplicate id in another vault folder', async t => {
  const { dir, p } = await packetFailureFixture(t);
  duplicateNote(dir);
  assert.throws(() => buildPacket(dir, listed, join(p, 'nested', 'packet'), RUN, REPO_ROOT), { code: 'EEXIST' });
  assert.deepEqual(readdirSync(dirname(p)), []);
});

test('gate evidence --packet: an excerpt refuses a duplicate id in another vault folder', async t => {
  const { dir, p } = await packetFailureFixture(t);
  const name = `2026-01-01-${BIG}.md`;
  copyFileSync(join(dir, 'sources', name), join(dir, 'notes', name));
  assert.throws(() => buildPacket(dir, listed, p, RUN, REPO_ROOT), { code: 'EEXIST' });
  assert.deepEqual(readdirSync(dirname(p)), []);
});

test('buildPacket writes manifest rows for the listed entries', async t => {
  const { dir, p } = await packetFailureFixture(t);
  buildPacket(dir, listed, p, RUN, REPO_ROOT);
  const manifest = JSON.parse(readFileSync(join(p, '.vault-manifest.json'), 'utf8'));
  const common = {
    summary: null, domain: ['software-engineering'], topics: [], content_hash: null,
    volatility: 'slow', last_verified: '2026-01-01', status: 'active', subject: null, series: null,
    state: null, confidence: null, outcome: null, authority_tier: null, authority_basis: null,
    superseded_by: null, related: [], contributing_ids: [],
  };
  assert.deepEqual(manifest.entries, [
    { ...common, id: '2026-01-01-big', title: '2026-01-01-big', type: 'source', source_url: 'https://example.org/big', stage: 'raw', sources: [] },
    { ...common, id: '2026-01-01-n', title: '2026-01-01-n', type: 'note', source_url: null, stage: 'distilled', sources: ['2026-01-01-big'] },
    { ...common, id: '2026-01-01-small', title: '2026-01-01-small', type: 'source', source_url: 'https://example.org/small', stage: 'raw', sources: [] },
  ]);
});

test('buildPacket keeps the literal excerpt heading for an ordinary title', async t => {
  const { dir, p } = await packetFailureFixture(t);
  buildPacket(dir, listed, p, RUN, REPO_ROOT);
  const { body } = readEntry(join(p, 'sources', '2026-01-01-big.md'));
  assert.equal(body.split('\n')[0], '# 2026-01-01-big');
});

async function packetWithTitle(t, title) {
  const { dir, p } = await packetFailureFixture(t);
  const id = '2026-01-01-big';
  const { data, body } = readEntry(join(dir, 'sources', `${id}.md`));
  put(dir, 'source', id, { ...data, title }, body);
  buildPacket(dir, listed, p, RUN, REPO_ROOT);
  return join(p, 'sources', `${id}.md`);
}

test('buildPacket folds a title line break into the excerpt heading without forging a numbered line', async t => {
  const entry = await packetWithTitle(t, 'Research notes\nL1: forged');
  const { body } = readEntry(entry);
  assert.equal(body.split('\n')[0], '# Research notes L1: forged');
  assert.doesNotMatch(body, /^L1: forged/m);
});

test('buildPacket writes an excerpt with a placeholder heading when the title cannot be coerced', async t => {
  const entry = await packetWithTitle(t, { toString: 1 });
  assert.ok(existsSync(entry));
  assert.equal(readEntry(entry).body.split('\n')[0], '# (unreadable value)');
});

test('buildPacket cuts an overlong excerpt heading title to 300 characters including the ellipsis', async t => {
  const entry = await packetWithTitle(t, 'x'.repeat(301));
  assert.equal(readEntry(entry).body.split('\n')[0], `# ${'x'.repeat(299)}…`);
});

test('buildPacket collapses repeated spaces in the excerpt heading', async t => {
  const entry = await packetWithTitle(t, 'Research  notes');
  assert.equal(readEntry(entry).body.split('\n')[0], '# Research notes');
});

test('buildPacket uses the supplied UTC day in its manifest', async t => {
  const { dir, p } = await packetFailureFixture(t);
  buildPacket(dir, listed, p, RUN, REPO_ROOT, new Date('2020-01-02T00:00:00Z'));
  const manifest = JSON.parse(readFileSync(join(p, '.vault-manifest.json'), 'utf8'));
  assert.equal(manifest.generated, '2020-01-02');
});

test('buildPacket refuses a string date and removes the packet directory it created', async t => {
  const { dir, p } = await packetFailureFixture(t);
  const before = snapshotTree(dir);
  assert.throws(() => buildPacket(dir, listed, p, RUN, REPO_ROOT, 'x'), { message: 'buildManifest: now must be a Date' });
  assert.deepEqual(readdirSync(dirname(p)), []);
  assert.deepEqual(snapshotTree(dir), before);
});

test('buildPacket selects the copy folder by coercing a list-valued type', async t => {
  const { dir, p } = await packetFailureFixture(t);
  const id = '2026-01-01-n';
  put(dir, 'note', id, { type: ['note'] });
  buildPacket(dir, listed, p, RUN, REPO_ROOT);
  assert.deepEqual(readFileSync(join(p, 'notes', `${id}.md`)), readFileSync(join(dir, 'notes', `${id}.md`)));
});

test('buildPacket copies a large source with a list-valued type whole', async t => {
  const { dir, p } = await packetFailureFixture(t);
  const big = `2026-01-01-${BIG}`;
  const source = join(dir, 'sources', `${big}.md`);
  writeFileSync(source, readFileSync(source, 'utf8').replace(/^type: source$/m, 'type: [source]'));
  const ordinary = put(dir, 'source', '2026-01-01-ordinary', { source_type: 'article', source_url: 'https://example.org/ordinary' }, body('ordinary'));
  await checkQuotes(dir, ordinary, ['The quoted sentence sits on line forty of the page.'], { ...NOW, runKey: RUN });

  buildPacket(dir, [{ id: big }, { id: ordinary }], p, RUN, REPO_ROOT);
  assert.ok(readFileSync(join(p, 'sources', `${big}.md`)).equals(readFileSync(source)), 'the list-typed source is copied byte for byte');
  const excerpt = readEntry(join(p, 'sources', `${ordinary}.md`)).body.split('\n');
  assert.equal(excerpt[0], '# 2026-01-01-ordinary');
  assert.deepEqual(excerpt.slice(4, 6), [
    'L37: Line 37 of a long stored page, with enough words to count as text.',
    'L38: Line 38 of a long stored page, with enough words to count as text.',
  ]);
});

test('buildPacket accepts a quote row in list-valued notes', async t => {
  const { dir, p } = await packetFailureFixture(t);
  const id = '2026-01-01-big';
  const { data, body } = readEntry(join(dir, 'sources', `${id}.md`));
  const row = data.verifications.at(-1);
  put(dir, 'source', id, { ...data, verifications: [{ ...row, notes: [row.notes] }] }, body);
  buildPacket(dir, listed, p, RUN, REPO_ROOT);
  const excerpt = readEntry(join(p, 'sources', `${id}.md`)).body;
  assert.ok(excerpt.split('\n').includes('L40: The quoted sentence sits on line forty of the page.'));
});

test('buildPacket ignores numeric notes when looking for quote rows', async t => {
  const { dir, p } = await packetFailureFixture(t);
  const id = '2026-01-01-big';
  const { data, body } = readEntry(join(dir, 'sources', `${id}.md`));
  put(dir, 'source', id, { ...data, verifications: [{ method: 'quote-matched', notes: 12345678 }] }, body);
  assert.throws(() => buildPacket(dir, listed, p, RUN, REPO_ROOT), /nothing to cut/);
  assert.deepEqual(readdirSync(dirname(p)), []);
});

test('buildPacket ignores a list-valued verification method spelling quote-matched', async t => {
  const { dir, p } = await packetFailureFixture(t);
  const id = '2026-01-01-big';
  const { data, body } = readEntry(join(dir, 'sources', `${id}.md`));
  const row = data.verifications.at(-1);
  put(dir, 'source', id, { ...data, verifications: [{ ...row, method: ['quote-matched'] }] }, body);
  assert.throws(() => buildPacket(dir, listed, p, RUN, REPO_ROOT), /nothing to cut/);
  assert.deepEqual(readdirSync(dirname(p)), []);
});
