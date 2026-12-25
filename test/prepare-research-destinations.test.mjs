// Spec 58 part one, plan step 1, after plan review nine (finding 155): prepareResearchEntries judges each planned
// destination by its type and raw bytes before it walks the vault, and says where each fault comes from.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { put, testEnv } from './helpers.mjs';
import { prepareResearchEntries } from '../bin/lib/capture-operation.ts';

const NOW = '2026-11-13';
const SOURCE = '2026-11-12-cache-manual';
const NOTE_ID = '2026-11-13-cache-size-limit-defaults-100-entries';
const NOTE_PATH = `notes/${NOTE_ID}.md`;
const tags = { domain: ['software-engineering'], topics: ['caching'], byId: 'research-plan' };
const NOTE = { type: 'note', title: 'Cache size limit defaults to 100 entries', summary: 'The default size limit is 100 entries.',
  confidence: 'medium', sources: [SOURCE], body: 'The manual gives the default.', ...tags };
const OTHER_NOTE = { ...NOTE, title: 'Cache evicts least recently used entries' };
const CONFLICT = { code: 'DESTINATION_CONFLICT', index: 0, retryable: false, error: `destination conflict: ${NOTE_ID}`, kind: 'destination' };
const CHILD_LIMIT_MS = 60_000;

function vaultWithSource(t) {
  const root = mkdtempSync(join(tmpdir(), 'rv-destinations-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  mkdirSync(vault);
  put(vault, 'source', SOURCE, { source_url: 'https://example.org/cache-manual' });
  mkdirSync(join(vault, 'notes'));
  return { root, vault };
}
// Names, kinds and bytes of everything under a folder. A FIFO is named and not opened.
function everyFile(folder) {
  return readdirSync(folder, { recursive: true }).sort().map(name => {
    const path = join(folder, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return [name, 'link', readlinkSync(path)];
    if (stat.isFIFO()) return [name, 'fifo'];
    return stat.isFile() ? [name, readFileSync(path).toString('hex')] : [name];
  });
}
function refused(t, build, specs = [NOTE]) {
  const { root, vault } = vaultWithSource(t);
  build(vault, root);
  const before = everyFile(root);
  const prepared = prepareResearchEntries(vault, specs, { now: NOW });
  assert.deepEqual(everyFile(root), before);
  return prepared;
}

test('a folder at a planned path is a destination conflict, and nothing is thrown', t => {
  const prepared = refused(t, vault => mkdirSync(join(vault, NOTE_PATH)));
  assert.deepEqual(prepared, { entries: [], schemaDigest: prepared.schemaDigest, errors: [CONFLICT] });
});

test('a link at a planned path that leads nowhere is a destination conflict', t => {
  const prepared = refused(t, (vault, root) => symlinkSync(join(root, 'no-such-file.md'), join(vault, NOTE_PATH)));
  assert.deepEqual(prepared.errors, [CONFLICT]);
});

test('a file at a planned path whose frontmatter does not parse is a destination conflict', t => {
  const prepared = refused(t, vault => writeFileSync(join(vault, NOTE_PATH), '---\ntitle: [unclosed\n  - : :\n---\n'));
  assert.deepEqual(prepared.errors, [CONFLICT]);
});

// The call runs in a child process with a time limit: a preparation that opened the FIFO would wait for a writer
// that never comes, and a synchronous read cannot be timed out from inside the process.
test('a FIFO at a planned path is a destination conflict, and the call returns', t => {
  const { root, vault } = vaultWithSource(t);
  execFileSync('mkfifo', [join(vault, NOTE_PATH)], { env: testEnv() });
  const before = everyFile(root);
  const module = fileURLToPath(new URL('../bin/lib/capture-operation.ts', import.meta.url));
  const script = `import { prepareResearchEntries } from ${JSON.stringify(module)};
    const prepared = prepareResearchEntries(${JSON.stringify(vault)}, [${JSON.stringify(NOTE)}], { now: ${JSON.stringify(NOW)} });
    console.log(JSON.stringify(prepared.errors));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: CHILD_LIMIT_MS, env: testEnv() });
  assert.equal(child.error, undefined, 'the child returned within its time limit');
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [CONFLICT]);
  assert.deepEqual(everyFile(root), before);
});

test('with one destination in conflict the vault is not walked, so an unreadable entry elsewhere is not met', t => {
  const prepared = refused(t, vault => {
    mkdirSync(join(vault, NOTE_PATH));
    mkdirSync(join(vault, 'notes', '2026-11-01-a-folder-named-like-an-entry.md'));
  }, [OTHER_NOTE, NOTE]);
  assert.deepEqual(prepared.entries, []);
  assert.deepEqual(prepared.errors, [{ ...CONFLICT, index: 1 }]);
});

test('a vault walk that fails is the fault vault-read for every spec, and nothing is thrown', t => {
  const prepared = refused(t, vault => mkdirSync(join(vault, 'notes', '2026-11-01-a-folder-named-like-an-entry.md')), [OTHER_NOTE, NOTE]);
  assert.deepEqual(prepared.entries, []);
  assert.deepEqual(prepared.errors.map(({ code, index, kind }) => ({ code, index, kind })),
    [{ code: 'INPUT_INVALID', index: 0, kind: 'vault-read' }, { code: 'INPUT_INVALID', index: 1, kind: 'vault-read' }]);
});

test('a second entry with a cited id is the fault ambiguous-reference, and a value outside the taxonomy is invalid-value', t => {
  const duplicated = refused(t, vault => {
    mkdirSync(join(vault, 'snippets'));
    writeFileSync(join(vault, 'snippets', `${SOURCE}.md`), readFileSync(join(vault, 'sources', `${SOURCE}.md`)));
  });
  assert.deepEqual(duplicated.errors.map(({ index, kind }) => ({ index, kind })), [{ index: 0, kind: 'ambiguous-reference' }]);
  const unknownValue = refused(t, () => {}, [{ ...NOTE, confidence: 'certain-beyond-doubt' }]);
  assert.deepEqual(unknownValue.errors.map(({ index, kind }) => ({ index, kind })), [{ index: 0, kind: 'invalid-value' }]);
});
