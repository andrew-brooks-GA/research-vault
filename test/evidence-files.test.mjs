import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { evidenceFileDeclarations } from '../bin/lib/citations.ts';
import { readEvidenceFiles } from '../bin/lib/evidence-files.ts';
import { createGateFiles } from '../bin/lib/gate-files.ts';
import { findWorkspaces, WORKSPACE_GATE_FILES } from '../bin/lib/gate-html.ts';
import { loadSchema } from '../bin/lib/schema.ts';
import { REPO_ROOT, tmpVault } from './helpers.mjs';

const line = path => `<!-- evidence-file: source ${path} -->`;
const schema = loadSchema(REPO_ROOT);
const markUpProblem = 'write <!-- evidence-file: source|snippet|experiment <path> --> on a line of its own';
const draftProblem = 'evidence-file: only a Markdown draft of a bound repository, outside the vault, can name a repository file';
const neverEvidence = 'is a file that is never evidence';
const gatedDraft = 'is a gated draft, which is no evidence';
const relativePath = 'must be relative to the folder of .research-vault.json, with no .. segment';
const regularFile = 'must be a regular file of at most 1000000 bytes';

const { gatedDraftRule } = createGateFiles({
  pluginRoot: REPO_ROOT,
  files: { workspace: { find: findWorkspaces, globs: WORKSPACE_GATE_FILES } },
});

function fixture(t) {
  const folder = tmpVault('rv-evidence-files-');
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const root = join(folder, 'repo');
  const vault = join(root, 'vault');
  const draft = join(root, 'draft.md');
  const outside = join(folder, 'outside');
  const put = (path, body = 'Recorded facts.\n') => {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
    return path;
  };
  put('.research-vault.json', JSON.stringify({ vault: 'vault', gates: { globs: ['draft.md', 'drafts/*.md'] } }));
  put('vault/notes/ordinary.md');
  put('draft.md');
  put('.research-vault-ledger.jsonl', '{"untouched":true}\n');
  mkdirSync(outside);
  writeFileSync(join(outside, 'facts.md'), 'Outside facts.');
  const read = (text, page = draft) => {
    writeFileSync(page, text);
    return () => readEvidenceFiles(text, page, vault, schema, (repo, file, config) => gatedDraftRule(repo, vault, config)(file));
  };
  return { folder, root, vault, draft, outside, put, read };
}

function snapshot(folder) {
  return Object.fromEntries(readdirSync(folder, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path, entry.isDirectory() ? null : entry.isSymbolicLink() ? readlinkSync(path) : readFileSync(path)];
  }));
}

function refused(folder, read, message) {
  const before = snapshot(folder);
  assert.deepEqual(read(), { files: [], problems: [message] });
  assert.deepEqual(snapshot(folder), before);
}

test('repository evidence accepts trailing spaces and keeps the bytes of the file', t => {
  const { root, put, read } = fixture(t);
  put('facts.md');
  assert.deepEqual(read(`  ${line('facts.md')}  \t\n`)(), {
    files: [{
      id: 'repository-file-1', type: 'source', path: 'facts.md', file: join(root, 'facts.md'),
      sha256: '70c9bc03732cfd67708d6bfa80798d7c84efff9f17f96177ee3674bf72286f8b',
      bytes: Buffer.from('Recorded facts.\n'),
    }],
    problems: [],
  });
});

test('a repeated repository evidence declaration counts once', () => {
  assert.deepEqual(evidenceFileDeclarations(`${line('facts.md')}\n${line('facts.md')}  \n`), [
    { type: 'source', path: 'facts.md' },
  ]);
});

test('a nested draft names repository evidence relative to the binding', t => {
  const { root, put, read } = fixture(t);
  put('facts.md');
  put('drafts/example.md');
  const result = read(line('facts.md'), join(root, 'drafts/example.md'))();
  assert.deepEqual(result.problems, []);
  assert.equal(result.files[0]?.file, join(root, 'facts.md'));
});

test('a snippet can name a file through a directory link inside the repository', t => {
  const { root, put, read } = fixture(t);
  put('code/example.js', 'export const version = 1;\n');
  symlinkSync('code', join(root, 'linked'), 'dir');
  const result = read('<!-- evidence-file: snippet linked/example.js -->')();
  assert.deepEqual(result.problems, []);
  assert.equal(result.files[0]?.type, 'snippet');
  assert.deepEqual(result.files[0]?.bytes, Buffer.from('export const version = 1;\n'));
});

test('a fenced repository evidence declaration is code', () => {
  assert.deepEqual(evidenceFileDeclarations(`~~~md\n${line('facts.md')}\n~~~\n`), []);
});

test('an inline code span with a repository evidence declaration is code', () => {
  assert.deepEqual(evidenceFileDeclarations('Type `<!-- evidence-file: source facts.md -->`.'), []);
});

test('repository evidence refuses a malformed declaration', t => {
  const { folder, read } = fixture(t);
  const text = '<!-- evidence-file: other facts.md -->';
  refused(folder, read(text), `evidence-file: ${text}: ${markUpProblem}`);
});

test('repository evidence refuses a declaration following prose', t => {
  const { folder, read } = fixture(t);
  const text = `See ${line('facts.md')}`;
  refused(folder, read(text), `evidence-file: ${text}: ${markUpProblem}`);
});

test('repository evidence refuses a declaration followed by prose', t => {
  const { folder, read } = fixture(t);
  const text = `${line('facts.md')} See the appendix.`;
  refused(folder, read(text), `evidence-file: ${text}: ${markUpProblem}`);
});

for (const [description, prepare, problem, printedPath] of [
  ['a missing file', () => 'missing.md', 'does not exist'],
  ['an absolute path', ({ outside }) => join(outside, 'facts.md'), relativePath],
  ['a parent segment', ({ put }) => { put('cases/facts.md'); return 'cases/../cases/facts.md'; }, relativePath],
  ['a folder link leading outside', ({ root, outside }) => {
    symlinkSync(outside, join(root, 'alias'), 'dir');
    return 'alias/facts.md';
  }, 'is outside the repository'],
  ['an entry in the vault', () => 'vault/notes/ordinary.md', 'is in the vault: cite the id of the entry'],
  ['the draft itself', () => 'draft.md', 'is the draft itself'],
  ['a file selected by gates.globs', ({ put }) => put('drafts/other.md'), gatedDraft],
  ['a link to a gated folder', ({ root, put }) => {
    put('drafts/other.md');
    symlinkSync('drafts', join(root, 'alias'), 'dir');
    return 'alias/other.md';
  }, gatedDraft],
  ['a teaching workspace page', ({ put }) => {
    put('course/MISSION.md');
    return put('course/short/0001-example.html');
  }, gatedDraft],
  ...['NOTES.md', 'MISSION.md', 'GATE-LOG.md', 'learning-records/session.md'].map(path =>
    [path, ({ put }) => put(path), neverEvidence]),
  ['a link to learning-records', ({ root, put }) => {
    put('learning-records/session.md');
    symlinkSync('learning-records', join(root, 'alias'), 'dir');
    return 'alias/session.md';
  }, neverEvidence],
  ['a dot name', ({ put }) => put('.hidden/facts.md'), 'is hidden: a name in its path begins with a dot'],
  ['the ledger', () => '.research-vault-ledger.jsonl', 'is hidden: a name in its path begins with a dot'],
  ['a link to a dot name', ({ root, put }) => {
    put('.hidden/facts.md');
    symlinkSync('.hidden', join(root, 'alias'), 'dir');
    return 'alias/facts.md';
  }, 'is hidden: a name in its path begins with a dot'],
  ['a directory', ({ put }) => { put('cases/facts.md'); return 'cases'; }, regularFile],
  ['a final link', ({ root, put }) => {
    put('facts.md');
    symlinkSync('facts.md', join(root, 'alias.md'), 'file');
    return 'alias.md';
  }, regularFile],
  ['a file over the size limit', ({ put }) => put('large.md', Buffer.alloc(1_000_001, 'x')), regularFile],
  ['invalid UTF-8', ({ put }) => put('facts.md', Buffer.from([0xff])), 'is not UTF-8 text'],
  ['a NUL byte', ({ put }) => put('facts.md', Buffer.from([0])), 'is not UTF-8 text'],
  ['a hidden character', ({ put }) => put('fa\u200bcts.md'), 'cannot be printed as written: rename the file', '"facts.md" [name screened]'],
]) {
  test(`repository evidence refuses ${description}`, t => {
    const context = fixture(t);
    const path = prepare(context);
    refused(context.folder, context.read(line(path)), `evidence-file: ${printedPath ?? path}: ${problem}`);
  });
}

for (const [description, page] of [
  ['a prose draft in another format', ({ root }) => join(root, 'draft.txt')],
  ['a draft in the vault', ({ vault }) => join(vault, 'notes', 'draft.md')],
  ['a draft outside the binding', ({ outside }) => join(outside, 'draft.md')],
]) {
  test(`repository evidence requires a bound Markdown draft outside the vault, refusing ${description}`, t => {
    const context = fixture(t);
    refused(context.folder, context.read(line('facts.md'), page(context)), draftProblem);
  });
}
