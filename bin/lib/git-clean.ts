import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { runGit } from './git.ts';
import type { GitOptions } from './git.ts';
import { isRecord } from './unknowns.ts';

const MAX_BATCH_PATHS = 200;
const MAX_BATCH_CHARACTERS = 24_000;
const STATUS_PATH_OFFSET = 3;
type RunGit = (args: readonly string[], options: GitOptions) => string | Buffer;
type WorktreeFile = { file: string; path: string };

function realFolder(file: string): string | null {
  try { return realpathSync.native(dirname(file)); } catch { return null; }
}

function owningWorktree(folder: string): string | null {
  try {
    for (let current = folder; ; current = dirname(current)) {
      const marker = statSync(join(current, '.git'), { throwIfNoEntry: false });
      if (marker?.isFile() || marker?.isDirectory()) return current;
      if (dirname(current) === current) return null;
    }
  } catch { return null; }
}

function* batches(files: readonly WorktreeFile[]) {
  let batch: WorktreeFile[] = [];
  let characters = 0;
  for (const file of files) {
    if (file.path.length > MAX_BATCH_CHARACTERS) continue;
    if (batch.length === MAX_BATCH_PATHS || characters + file.path.length > MAX_BATCH_CHARACTERS) {
      yield batch;
      batch = [];
      characters = 0;
    }
    batch.push(file);
    characters += file.path.length;
  }
  if (batch.length) yield batch;
}

function nulRecords(output: string | Buffer): string[] {
  if (!output.length) return [];
  const records = output.toString().split('\0');
  if (records.pop() !== '') throw new Error('incomplete git path list');
  return records;
}

function changedPaths(records: readonly string[], asked: ReadonlySet<string>): Set<string> {
  const changed = new Set<string>();
  for (let i = 0; i < records.length; i++) {
    const row = records[i] ?? '';
    const path = row.slice(STATUS_PATH_OFFSET);
    if (!asked.has(path)) throw new Error('unmatched git status path');
    changed.add(path);
    if (/[RC]/.test(row.slice(0, STATUS_PATH_OFFSET - 1))) {
      const previous = records[++i];
      if (previous === undefined || !asked.has(previous)) throw new Error('unmatched git rename or copy path');
      changed.add(previous);
    }
  }
  return changed;
}

function cleanPaths(cwd: string, paths: readonly string[], run: RunGit): string[] {
  const options = { cwd, repositoryFromPath: true };
  const status = run(['--literal-pathspecs', 'status', '--porcelain', '-z', '--ignored', '--untracked-files=all', '--', ...paths], options);
  const changed = changedPaths(nulRecords(status), new Set(paths));
  const tracked = new Set(nulRecords(run(['--literal-pathspecs', 'ls-files', '-z', '--', ...paths], options)));
  return paths.filter(path => !changed.has(path) && tracked.has(path));
}

function cleanOne(file: string, run: RunGit): boolean {
  const folder = realFolder(file);
  if (folder === null) return false;
  try { return cleanPaths(folder, [basename(file)], run).length !== 0; } catch { return false; }
}

export function cleanInGit(repoRoot: string, file: string): boolean {
  return cleanOne(resolve(repoRoot, file), runGit);
}

function cleanBatch(cwd: string, batch: readonly WorktreeFile[], run: RunGit): string[] {
  try {
    const clean = new Set(cleanPaths(cwd, [...new Set(batch.map(({ path }) => path))], run));
    return batch.filter(({ path }) => clean.has(path)).map(({ file }) => file);
  } catch (error) {
    if (isRecord(error) && error.code === 'ETIMEDOUT') return [];
    return batch.filter(({ file }) => cleanOne(file, run)).map(({ file }) => file);
  }
}

export function cleanFiles(files: readonly string[], run: RunGit = runGit): Set<string> {
  const worktrees = new Map<string, WorktreeFile[]>();
  for (const file of files) {
    const folder = realFolder(file);
    if (folder === null) continue;
    const worktree = owningWorktree(folder);
    if (worktree === null) continue;
    const path = relative(worktree, join(folder, basename(file))).split(sep).join('/');
    const group = worktrees.get(worktree) ?? [];
    group.push({ file, path });
    worktrees.set(worktree, group);
  }
  const clean = new Set<string>();
  for (const [worktree, group] of worktrees) {
    for (const batch of batches(group)) {
      for (const file of cleanBatch(worktree, batch, run)) clean.add(file);
    }
  }
  return clean;
}
