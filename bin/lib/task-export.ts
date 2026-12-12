// Declared task dependencies are checked in memory before export writes anything.
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readLabScript } from './labs.ts';
import { isRecord, parseJson } from './unknowns.ts';

const MANIFEST_VERSION = 1;
const HASH_RE = /^[0-9a-f]{64}$/;
const PATH_RE = /^[A-Za-z0-9_-][A-Za-z0-9._/-]*$/;
const PRIVATE_ROOTS = ['attempts', 'learning-records', 'runtime'];
const PRIVATE_FILES = ['check', 'reset', 'quiz-classic.js', 'checker-failures.json', 'verify-failures.json', 'export.json', 'MISSION.md', 'NOTES.md', 'GATE-LOG.md'];
type TaskExport = { files: Map<string, Buffer>; executable: Set<string>; tools: string[]; runtimes: string[]; problems: string[] };

export function taskExportPath(ws: string, path: string): boolean {
  if (!PATH_RE.test(path) || path.split('/').some(part => !part || part.startsWith('.')) ||
      PRIVATE_ROOTS.includes((path.split('/')[0] ?? '').toLowerCase()) || PRIVATE_FILES.some(name => name.toLowerCase() === (path.split('/').at(-1) ?? '').toLowerCase())) return false;
  return regularPath(ws, path);
}

function regularPath(ws: string, path: string): boolean {
  const parts = path.split('/');
  try {
    for (let i = 0; i < parts.length; i++) {
      const stat = lstatSync(join(ws, ...parts.slice(0, i + 1)));
      if (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) return false;
    }
    return true;
  } catch { return false; }
}

export function readTaskExport(ws: string, number: string): TaskExport {
  const empty = (message: string): TaskExport => ({ files: new Map(), executable: new Set(), tools: [], runtimes: [], problems: [message] });
  if (!/^\d{4}$/.test(number)) return empty('invalid task identity');
  const manifestPath = `evidence/${number}/export.json`;
  if (!regularPath(ws, manifestPath)) return empty('export.json must be a regular file without linked ancestors');
  let doc: unknown;
  let bytes: Buffer;
  try { bytes = readFileSync(join(ws, manifestPath)); doc = parseJson(bytes.toString('utf8')); }
  catch { return empty('export.json must contain valid JSON'); }
  if (!isRecord(doc) || Object.keys(doc).sort().join(',') !== 'files,runtimes,version' || doc.version !== MANIFEST_VERSION ||
      !Array.isArray(doc.files) || !Array.isArray(doc.runtimes) || !doc.runtimes.length ||
      !doc.runtimes.every(runtime => typeof runtime === 'string' && /^[a-z][a-z0-9 .>=-]*$/.test(runtime))) return empty('export.json has an invalid schema');
  const files = new Map<string, Buffer>();
  const executable = new Set<string>();
  const tools: string[] = [];
  const names = new Set<string>();
  const components = new Map<string, string>();
  for (const entry of doc.files) {
    if (!isRecord(entry) || Object.keys(entry).sort().join(',') !== 'executable,path,sha256' || typeof entry.path !== 'string' ||
        typeof entry.sha256 !== 'string' || !HASH_RE.test(entry.sha256) || typeof entry.executable !== 'boolean') return empty('export.json has an invalid file entry');
    const name = entry.path;
    const folded = name.toLowerCase();
    if (names.has(folded)) return empty('export.json has a duplicate or case-colliding path');
    names.add(folded);
    const parts = name.split('/');
    for (let i = 0; i < parts.length; i++) {
      const prefix = parts.slice(0, i + 1).join('/');
      const previous = components.get(prefix.toLowerCase());
      if (previous !== undefined && previous !== prefix) return empty('export.json has case-colliding path components');
      components.set(prefix.toLowerCase(), prefix);
    }
    if (!taskExportPath(ws, name)) return empty('export.json names a missing, private, linked or disallowed file');
    // Root files must be explicitly declared executable stand-ins. Never grant a general root allowlist.
    if (!name.includes('/') && !entry.executable) return empty('root dependencies must be executable tool stand-ins');
    const file = readLabScript(ws, name, entry.sha256, { declaredExport: true });
    if (!file?.matchesPin || file.ownerExecutable !== entry.executable || (entry.executable && !file.hasShebang)) return empty('export.json dependency bytes or executable permission do not match');
    files.set(name, file.bytes);
    if (entry.executable) executable.add(name);
    if (!name.includes('/')) tools.push(name);
  }
  for (const name of ['check.sh', 'setup.sh', 'requirements.json']) {
    const path = `evidence/${number}/${name}`;
    if (!files.has(path) || (name.endsWith('.sh') && !executable.has(path))) return empty('export.json must list executable check.sh and setup.sh and requirements.json');
  }
  files.set(manifestPath, bytes);
  return { files, executable, tools, runtimes: doc.runtimes.filter((runtime: unknown): runtime is string => typeof runtime === 'string'), problems: [] };
}
