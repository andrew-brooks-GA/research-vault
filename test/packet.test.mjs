import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, readFileSync, existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { REPO_ROOT, tmpVault, put, testEnv, noNetworkArgs } from './helpers.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkQuotes } from '../bin/lib/quotes.mjs';
import { buildPacket } from '../bin/lib/packet.mjs';
import { readEntry } from '../bin/lib/fsutil.ts';

const NOW = { now: '2026-06-12', repoRoot: REPO_ROOT };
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

test('gate evidence --packet: the command prints the list and the packet line, and prints nothing when the packet is refused', async () => {
  const { run } = await import('../bin/commands/gate.mjs');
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
  assert.match(ok.out, new RegExp(`^2026-01-01-${BIG} \\[source, active\\]\\n2026-01-02-s \\[synthesis, active\\]\\npacket: .* \\(1 of 2 entries cut .*cannot pass it\\)\\nreview hash: [0-9a-f]{64}\\n$`));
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
