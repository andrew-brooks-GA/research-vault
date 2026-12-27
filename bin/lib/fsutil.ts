import { compareText } from './ordering.ts';
import { traceEntry, tracePhase } from './trace.ts';
import { readdirSync, readFileSync, writeFileSync, lstatSync, renameSync, linkSync, unlinkSync, openSync, closeSync, copyFileSync, constants } from 'node:fs';
import type { Dirent } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, sep, relative } from 'node:path';
import { parseFrontmatter, serializeFrontmatter } from './frontmatter.ts';
import { assertInsideVault, isInside, escapePathControls } from './containment.ts';
import { errorCode } from './unknowns.ts';
import { assertFieldShapes } from './validate.ts';
import type { ShapedFields } from './validate.ts';

export const UTF16_BOM = 0xFEFF;
const ENTRY_FOLDER_FROM_END = 2;
const FILE_PERMISSIONS_MASK = 0o7777;

type ReadEntryOptions = { folderChecked?: boolean; vaultPath?: string; validateShapes?: boolean | undefined; includeRaw?: boolean };
type Entry = ReturnType<typeof parseFrontmatter> & { id: string; folder: string | undefined; hasBom: boolean; hasCrlf: boolean; raw?: string };
export type ShapedEntry = Entry & { data: ShapedFields };
type EntryData = Parameters<typeof serializeFrontmatter>[0];
type WriteAtomicOptions = { exclusive?: boolean; vaultPath?: string; mode?: number };

export const TYPE_FOLDER: Record<'source' | 'note' | 'synthesis' | 'snippet' | 'experiment' | 'question', string> = { source:'sources', note:'notes', synthesis:'synthesis', snippet:'snippets', experiment:'experiments', question:'questions' };
export const FOLDER_TYPE: Record<string, string> = Object.fromEntries(Object.entries(TYPE_FOLDER).map(([type, folder]: [string, string]) => [folder, type]));
export const ENTRY_FOLDERS: string[] = Object.values(TYPE_FOLDER);

const TEMPORARY_NAME = /^(?<prefix>\.rv-atomic-|.+\.md\.)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/s;

export function atomicTemporaryKind(name: string): 'atomic' | 'operation' | null {
  const prefix = TEMPORARY_NAME.exec(name)?.groups?.prefix;
  return prefix === undefined ? null : prefix === '.rv-atomic-' ? 'atomic' : 'operation';
}

export function walkEntries(vaultPath: string, { onSkippedLink }: { onSkippedLink?: (path: string) => void } = {}): string[] {
  const files = [];
  for (const folder of ENTRY_FOLDERS) {
    const dir = join(vaultPath, folder);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink() && !isInside(vaultPath, dir)) {
      onSkippedLink?.(dir);
      continue;
    }
    const entries = readdirSync(dir, { withFileTypes: true });
    entries.sort((left: Dirent, right: Dirent) => compareText(left.name, right.name));
    for (const entry of entries) {
      if (!entry.name.endsWith('.md') || entry.name === 'INDEX.md') continue;
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink() && !isInside(vaultPath, abs)) {
        onSkippedLink?.(abs);
        continue;
      }
      files.push(abs);
    }
  }
  return files;
}

// For the refusal of an id that no entry has: the entries, of one type when it is given, whose id differs from it in the date
// only, as text to end the message with; empty when there is none. An id made late in the day west of Greenwich can have the next day's date.
const DATED_ID = /^\d{4}-\d{2}-\d{2}-(?<words>.+)$/;
export function sameWords(vaultPath: string, id: string, type?: keyof typeof TYPE_FOLDER): string {
  const words = DATED_ID.exec(id)?.groups?.words;
  const found = words === undefined ? [] : walkEntries(vaultPath)
    .filter((path: string) => type === undefined || basename(dirname(path)) === TYPE_FOLDER[type])
    .map((path: string) => basename(path, '.md'))
    .filter((other: string) => other !== id && DATED_ID.exec(other)?.groups?.words === words);
  return found.length ? `; the vault has ${found.map(escapePathControls).join(', ')} (capture dates an id by the UTC day, which can be the day after or before the local one)` : '';
}

// Pass folderChecked only for paths returned by walkEntries in the same synchronous call.
export function readEntry(absPath: string, options: ReadEntryOptions & { validateShapes?: true | undefined; includeRaw: true }): ShapedEntry & { raw: string };
export function readEntry(absPath: string, options?: ReadEntryOptions & { validateShapes?: true | undefined }): ShapedEntry;
export function readEntry(absPath: string, options?: ReadEntryOptions): Entry;
export function readEntry(absPath: string, { folderChecked = false, vaultPath, validateShapes = true, includeRaw = false }: ReadEntryOptions = {}): Entry {
  let phase = 'ENTRY_READ';
  try {
    const folderPath = dirname(absPath);
    if ((!folderChecked && lstatSync(folderPath).isSymbolicLink()) || lstatSync(absPath).isSymbolicLink()) {
      assertInsideVault(dirname(folderPath), absPath);
    }
    const raw = tracePhase('entry-read', () => readFileSync(absPath, 'utf8'));
    traceEntry(Buffer.byteLength(raw));
    const hasBom = raw.charCodeAt(0) === UTF16_BOM;
    const hasCrlf = /\r/.test(raw);
    phase = 'ENTRY_PARSE';
    const { data, body } = parseFrontmatter(raw);
    if (validateShapes) assertFieldShapes(data);
    const parts = absPath.split(sep);
    const folder = parts[parts.length - ENTRY_FOLDER_FROM_END];
    const id = parts.slice(-1).join('').replace(/\.md$/, '');
    return { id, folder, data, body, hasBom, hasCrlf, ...(includeRaw ? { raw } : {}) };
  } catch (cause) {
    if (!(cause instanceof Error)) throw cause;
    const path = escapePathControls(vaultPath ? relative(vaultPath, absPath) : absPath);
    const error: Error & { code?: unknown; entryCode?: string } = new Error(`${path}: ${escapePathControls(cause.message)}`, { cause });
    error.code = ('code' in cause ? cause.code : undefined) ?? phase;
    error.entryCode = phase;
    throw error;
  }
}

// Compare the parser's data model: scalar types matter, list order matters, map order
// and the parser's non-enumerable RAW metadata do not. Dates are strings, not Date objects.
function firstDifference(want: unknown, got: unknown, field: string = ''): string | null {
  if (want === got) return null;
  const isIndexable = (value: unknown): value is Readonly<Record<string, unknown>> => value !== null && typeof value === 'object';
  if (!isIndexable(want) || !isIndexable(got) ||
      Array.isArray(want) !== Array.isArray(got)) return field;
  for (const key of new Set([...Object.keys(want), ...Object.keys(got)])) {
    const path = Array.isArray(want) ? `${field}[${key}]` : field ? `${field}.${key}` : key;
    if (!Object.hasOwn(want, key) || !Object.hasOwn(got, key)) return path;
    const difference = firstDifference(want[key], got[key], path);
    if (difference !== null) return difference;
  }
  return null;
}

export function checkFrontmatter(absPath: string, data: EntryData, text: string): void {
  let parsed;
  try { parsed = parseFrontmatter(text).data; }
  catch {
    // Diagnose the first unparseable field without exposing literal control characters.
    let field = '<frontmatter>';
    for (const key of Object.keys(data)) {
      try { parseFrontmatter(serializeFrontmatter({ [key]: data[key] }, '')); }
      catch { field = key; break; }
    }
    throw new Error(`frontmatter write refused for ${JSON.stringify(escapePathControls(absPath))} at ${JSON.stringify(escapePathControls(field))}: serialized text would not parse`);
  }
  const field = firstDifference(data, parsed);
  if (field !== null) throw new Error(`frontmatter write refused for ${JSON.stringify(escapePathControls(absPath))} at ${JSON.stringify(escapePathControls(field))}: value does not round-trip`);
}

export function writeEntry(absPath: string, data: EntryData, body: string, order?: readonly string[] | null, vaultPath: string = dirname(dirname(absPath)), options: WriteAtomicOptions = {}): void {
  const text = serializeFrontmatter(data, body, order);
  checkFrontmatter(absPath, data, text);
  writeAtomic(absPath, text, { ...options, vaultPath });
}

// Same-directory publication; only remove a temporary file this call created.
export function writeAtomic(path: string, text: string, { exclusive = false, vaultPath = dirname(path), mode }: WriteAtomicOptions = {}): void {
  const tmp = join(dirname(path), `.rv-atomic-${randomUUID()}.tmp`);
  let created = false;
  assertInsideVault(vaultPath, path);
  try {
    assertInsideVault(vaultPath, tmp);
    // Opening separately lets cleanup cover a partial/failed write without deleting an existing file.
    if (!exclusive && mode === undefined) {
      const destination = lstatSync(path, { throwIfNoEntry: false });
      if (destination?.isFile()) mode = destination.mode & FILE_PERMISSIONS_MASK;
    }
    const fd = openSync(tmp, 'wx', mode);
    created = true;
    try { writeFileSync(fd, text, 'utf8'); } finally { closeSync(fd); }
    assertInsideVault(vaultPath, tmp);
    assertInsideVault(vaultPath, path);
    if (exclusive) {
      try { linkSync(tmp, path); }
      catch (caught) {
        const code = errorCode(caught);
        if (code === undefined || !['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS'].includes(code)) throw caught;
        // Without hard links, content is not published atomically.
        // A failed copy cannot prove destination ownership; leave any destination it leaves.
        copyFileSync(tmp, path, constants.COPYFILE_EXCL);
      }
    }
    else renameSync(tmp, path);
  } finally {
    if (created) {
      try { assertInsideVault(vaultPath, tmp); unlinkSync(tmp); } catch {}
    }
  }
}
