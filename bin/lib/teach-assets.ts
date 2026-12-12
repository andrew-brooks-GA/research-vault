// Immutable teaching assets. Old workspace assets remain at their original paths.
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertInsideWorkspaceFolder } from './containment.ts';
import { sha256Hex } from './hash.ts';
import { isRecord } from './unknowns.ts';

export const TEACH_BUNDLE = 'teach-2';
const BUNDLE_FORMAT = 2;
const BUNDLE_FILES = ['lesson.css', 'quiz.js', 'reading.html'];
const SHIPPED = join(dirname(fileURLToPath(import.meta.url)), '../../skills/research-teach/assets', TEACH_BUNDLE);
const MANIFEST = 'bundle.json';
const REGENERATE = 'Regenerate bundle.json with node scripts/teach-bundle.mjs';
type AssetIssue = { code: 'LESSON_ASSET_VERSION' | 'LESSON_ASSET_HASH' | 'LESSON_ASSET_MISSING'; message: string };

function shippedBundle(): Map<string, Buffer> {
  const files = new Map([...BUNDLE_FILES, MANIFEST].map(name => [name, readFileSync(join(SHIPPED, name))]));
  const manifest = files.get(MANIFEST);
  if (!manifest) throw new Error(REGENERATE);
  const parsed: unknown = JSON.parse(manifest.toString('utf8'));
  if (!isRecord(parsed) || parsed.format !== BUNDLE_FORMAT || parsed.bundle !== TEACH_BUNDLE || !isRecord(parsed.files)) throw new Error(REGENERATE);
  const hashes = parsed.files;
  if (Object.keys(hashes).length !== BUNDLE_FILES.length || BUNDLE_FILES.some(name => {
    const bytes = files.get(name);
    return !bytes || hashes[name] !== sha256Hex(bytes);
  })) throw new Error(REGENERATE);
  return files;
}

function checkDestination(workspace: string, target: string): void {
  assertInsideWorkspaceFolder(workspace, join(workspace, 'assets'), target);
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error(`${TEACH_BUNDLE}: bundle must be a regular directory`);
}

export function upgradeTeachAssets(workspace: string): void {
  const files = shippedBundle();
  const root = realpathSync(workspace);
  const assets = join(root, 'assets');
  const target = join(assets, TEACH_BUNDLE);
  const existing = () => {
    checkDestination(root, target);
    if (!lstatSync(target, { throwIfNoEntry: false })) return false;
    const names = readdirSync(target);
    if (names.length !== files.size || names.some(name => !files.has(name))) throw new Error(`${TEACH_BUNDLE}: differing or partial bundle`);
    for (const [name, bytes] of files) {
      const file = join(target, name);
      assertInsideWorkspaceFolder(root, assets, file, { regular: true });
      if (!lstatSync(file, { throwIfNoEntry: false })?.isFile() || !readFileSync(file).equals(bytes)) throw new Error(`${TEACH_BUNDLE}: differing or partial bundle`);
    }
    return true;
  };
  if (existing()) return;
  const createdAssets = !lstatSync(assets, { throwIfNoEntry: false });
  if (createdAssets) mkdirSync(assets);
  let staging: string | undefined;
  try {
    checkDestination(root, target);
    staging = mkdtempSync(join(assets, '.teach-2-'));
    for (const [name, bytes] of files) {
      const file = join(staging, name);
      assertInsideWorkspaceFolder(root, assets, file, { regular: true });
      writeFileSync(file, bytes, { flag: 'wx' });
    }
    if (!existing()) renameSync(staging, target);
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true });
    if (createdAssets) {
      try { rmdirSync(assets); } catch { /* keep the installed bundle or another writer's files */ }
    }
  }
}

export function teachAssetIssues(workspace: string): AssetIssue[] {
  const issues: AssetIssue[] = [];
  const add = (code: AssetIssue['code'], message: string) => { issues.push({ code, message }); };
  const target = join(workspace, 'assets', TEACH_BUNDLE);
  try { checkDestination(workspace, target); }
  catch { return [{ code: 'LESSON_ASSET_MISSING', message: `${TEACH_BUNDLE}: bundle is not a contained directory` }]; }
  const files = shippedBundle();
  for (const [name, expected] of files) {
    const file = join(target, name);
    let bytes: Buffer;
    try {
      assertInsideWorkspaceFolder(workspace, join(workspace, 'assets'), file, { regular: true });
      if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('missing');
      bytes = readFileSync(file);
    } catch {
      add('LESSON_ASSET_MISSING', `${TEACH_BUNDLE}/${name}: missing or not a contained regular file`);
      continue;
    }
    if (name !== MANIFEST) {
      if (!bytes.equals(expected)) add('LESSON_ASSET_HASH', `${TEACH_BUNDLE}/${name}: SHA-256 differs from the shipped bundle`);
      continue;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(bytes.toString('utf8')); } catch { /* reported as an invalid manifest */ }
    if (!isRecord(parsed) || parsed.format !== BUNDLE_FORMAT || parsed.bundle !== TEACH_BUNDLE) {
      add('LESSON_ASSET_VERSION', `${TEACH_BUNDLE}: invalid bundle manifest identity`);
    } else {
      const hashes = parsed.files;
      if (!isRecord(hashes) || Object.keys(hashes).length !== BUNDLE_FILES.length || BUNDLE_FILES.some(member => {
        const content = files.get(member);
        return !content || hashes[member] !== sha256Hex(content);
      })) add('LESSON_ASSET_HASH', `${TEACH_BUNDLE}: manifest hashes differ from the shipped bundle`);
    }
  }
  return issues;
}
