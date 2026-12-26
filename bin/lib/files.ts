// File discovery shared by check, gate and the hooks: one set of directories never walked.
import { globSync, realpathSync, statSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { resolve, basename, dirname, sep } from 'node:path';

export const SKIP_DIRS: Set<string> = new Set(['.git', 'node_modules', '.idea', '_obsidian', '_index', '_attachments']);

export type SkippedDirectoryPredicate = (absoluteDirectory: string) => boolean;
export const noExtraDirectoryExclusion: SkippedDirectoryPredicate = () => false;

// Expand patterns to sorted absolute file paths under cwd, pruning SKIP_DIRS and caller exclusions.
export function expandFiles(patterns: readonly string[], cwd: string, isSkippedDirectory: SkippedDirectoryPredicate): string[] {
  return globSync(patterns, { cwd, withFileTypes: true, exclude: (entry: Dirent): boolean =>
    SKIP_DIRS.has(basename(entry.name)) || (entry.isDirectory() && isSkippedDirectory(resolve(cwd, entry.parentPath, entry.name))),
  })
    .map((entry: Dirent): string => resolve(cwd, entry.parentPath, entry.name))
    .filter((abs: string): boolean => !isSkippedDirectory(dirname(abs)) && statSync(abs).isFile())
    .sort();
}

// Filter existing matches by resolved location, keeping their original paths for ledger keys.
export function insideFileFilter(root: string): (file: string) => boolean {
  let realRoot: string;
  try { realRoot = realpathSync.native(resolve(root)); } catch { return () => false; }
  const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  return (file: string) => {
    try {
      const realFile = realpathSync.native(file);
      return realFile === realRoot || realFile.startsWith(prefix);
    } catch { return false; }
  };
}
