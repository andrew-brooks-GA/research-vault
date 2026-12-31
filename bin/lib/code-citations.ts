// Repository code named as <path>:<first>[-<last>]@<full commit id>.
import { runGit } from './git.ts';
import { MIB } from './units.ts';

type CodeCitation = { path: string; first: number; last: number; commit: string };
type CodeState = { state: 'same' } | { state: 'moved'; first: number; last: number } | { state: 'changed' | 'gone' | 'unavailable' };

// The path starts at the repository's top. Do not match a suffix of an absolute or colon-separated name.
const CITATION = /(?<![^\s"'`<>()[\]])([^\s:"'`<>()[\]/][^\s:"'`<>()[\]]*):(\d{1,7})(?:-(\d{1,7}))?@([0-9a-f]{40})\b/g;
const FILE_MIB_MAX = 16;

export function codeCitations(text: string): CodeCitation[] {
  return Array.from(text.matchAll(CITATION), ([, path = '', first = '', last = first, commit = '']) => ({
    path, first: Number(first), last: Number(last), commit,
  }));
}

// Compare with HEAD of the repository that holds the workspace. Read each blob once per lint run.
export function codeStateReader(workspace: string): (citation: CodeCitation) => CodeState {
  const files = new Map<string, string[] | null>();
  const git = (args: readonly string[]) => runGit(args, { cwd: workspace, repositoryFromPath: true, maxBuffer: FILE_MIB_MAX * MIB });
  const linesAt = (revision: string, path: string): string[] | null => {
    const name = `${revision}:${path}`;
    let lines = files.get(name);
    if (lines === undefined) {
      try {
        const text = git(['cat-file', 'blob', name]);
        lines = text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/);
      } catch { lines = null; }
      files.set(name, lines);
    }
    return lines;
  };
  // A failed blob read alone cannot tell whether the file is absent.
  const isGone = (path: string): boolean => {
    try { return git(['--literal-pathspecs', 'ls-tree', '--full-tree', '--name-only', 'HEAD', '--', path]) === ''; }
    catch { return false; }
  };

  return ({ path, first, last, commit }) => {
    if (first < 1 || last < first) return { state: 'unavailable' };
    const passage = linesAt(commit, path)?.slice(first - 1, last) ?? [];
    if (passage.length !== last - first + 1) return { state: 'unavailable' };
    const now = linesAt('HEAD', path);
    if (now === null) return { state: isGone(path) ? 'gone' : 'unavailable' };
    const standsAt = (start: number) => passage.every((line, offset) => now[start + offset] === line);
    if (standsAt(first - 1)) return { state: 'same' };
    let place: number | undefined;
    for (const start of now.keys()) {
      if (!standsAt(start)) continue;
      if (place !== undefined) return { state: 'changed' };
      place = start;
    }
    return place === undefined ? { state: 'changed' } : { state: 'moved', first: place + 1, last: place + passage.length };
  };
}
