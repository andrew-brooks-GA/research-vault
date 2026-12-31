// research-teach workspace store: learning records, mission and workspace folders.
// Pure logic over a workspace directory; the verbs live in bin/commands/teach.ts.
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync, lstatSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter, serializeFrontmatter } from './frontmatter.ts';
import { writeEntry } from './fsutil.ts';
import { loadTeachSchema } from './schema.ts';
import { isAllowedValue } from './validate.ts';
import { slugify } from './ids.ts';
import { assertInsideWorkspaceFolder, isInside, isInsideWorkspaceFolder, realLocation } from './containment.ts';
import { RECORD_ID_RE, LESSON_NUMBER_DIGITS, LESSONS_DIR } from './lesson-format.ts';
import { isoDay } from './time.ts';

const MARKDOWN_EXT_LENGTH = '.md'.length;

export type TeachSchema = ReturnType<typeof loadTeachSchema>;
type Frontmatter = Record<string, unknown>;
type ControlledField = 'status' | 'kind' | 'type';
type Finding = { code: string | undefined; message: string };
type StoredRow = Frontmatter & { id: string };
type Dated = Pick<Date, 'toISOString'>;
type RecordOptions = {
  title?: unknown;
  kind?: unknown;
  lesson?: unknown;
  body?: { trimEnd(): string } | null | undefined;
  now: Dated;
};
type PathResult = { path: string };
type WriteResult = PathResult & { id: string };
// The workspace paths checked by teach lint outside the record store.
export const WORKSPACE_READS: readonly string[] = ['MISSION.md', 'PATH.md', 'GLOSSARY.md', 'short'];

export function refusedPath(ws: string, name: string): string | null {
  const path = join(ws, name);
  if (!lstatSync(path, { throwIfNoEntry: false })) return null;
  const file = name.endsWith('.md');
  const kind = file ? 'file' : 'folder';
  if (realLocation(path) === null) return `${name} cannot be resolved; put the ${kind} itself there`;
  if (file ? isInside(ws, path) : isInsideWorkspaceFolder(ws, path)) return null;
  const where = file ? 'outside the workspace' : 'in another place';
  return `${name} is a link to a ${kind} ${where}, which teach does not read; put the ${kind} itself there`;
}

const TEACH_SCHEMA = loadTeachSchema(fileURLToPath(new URL('../..', import.meta.url)));

// The controlled fields and their lint codes, as CONTROLLED_FIELDS is for the vault.
const TEACH_CONTROLLED_FIELDS: Record<ControlledField, ControlledField> = { status: 'status', kind: 'kind', type: 'type' };
const ENUM_CODES: Record<ControlledField, string> & Partial<Record<string, string>> = { status: 'ENUM_STATUS', kind: 'ENUM_KIND', type: 'ENUM_TYPE' };

const empty = (value: unknown) => value === undefined || value === null || value === '';
const order = (schema: TeachSchema, type: string) => {
  const fields = Object.hasOwn(schema.by_type, type) ? schema.by_type[type] : [];
  if (fields === undefined) throw new Error('order: expected an own field list');
  return [...schema.common, ...fields];
};
const mdFiles = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((filename) => filename.endsWith('.md')).sort() : []);

function pageNames(ws: string, dir: string): string[] {
  return isInsideWorkspaceFolder(ws, dir) && statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(dir).sort() : [];
}

export function listedPages(ws: string, dir: string, nameMatches: (name: string) => boolean) {
  return pageNames(ws, dir).filter((filename) => {
    if (!nameMatches(filename)) return false;
    const file = join(dir, filename);
    return isInside(dir, file) && statSync(file, { throwIfNoEntry: false })?.isFile();
  });
}

export const LONG_LESSONS_NOTICE: string = 'the long lesson format was removed: teach no longer checks, serves or exports these pages, and the gate no longer adds them. Move pages that a learning record names to parked/ under the same file name; you can delete the others';

export function retiredLessonFolders(ws: string): string[] {
  return [LESSONS_DIR, 'drafts'].filter((folder) => {
    try { return listedPages(ws, join(ws, folder), (name) => /\.html$/i.test(name)).length > 0; }
    catch { return false; }
  });
}

export function validateEntry(data: Frontmatter, schema: TeachSchema & { required_by_type: Record<PropertyKey, string[]> }): Finding[] {
  const findings = [];
  // Keep property-key coercion for older records. `constructor` needs an own field list (S-13).
  const type = typeof data.type === 'symbol' ? data.type : `${data.type}`;
  const required = Object.hasOwn(schema.required_by_type, type) ? schema.required_by_type[type] : ['type'];
  if (required === undefined) throw new Error('validateEntry: expected an own required field list');
  for (const requiredField of required) {
    if (empty(data[requiredField])) findings.push({ code: 'MISSING_REQUIRED', message: `missing required field: ${requiredField}` });
  }
  for (const [field, key] of Object.entries(TEACH_CONTROLLED_FIELDS)) {
    if (!empty(data[field]) && !isAllowedValue(schema, key, data[field])) findings.push({ code: ENUM_CODES[field], message: `unknown ${field}: ${data[field]}` });
  }
  for (const forbiddenField of schema.derived_forbidden) if (forbiddenField in data) findings.push({ code: 'STORED_DERIVED', message: `stored derived field: ${forbiddenField}` });
  return findings;
}

function assertValid(data: Frontmatter, schema: TeachSchema) {
  const findings = validateEntry(data, schema);
  if (findings.length) throw new Error(findings.map(({ message }) => message).join('; '));
}

export function nextRecordId(workspaceDir: string, slug: string): string {
  const dir = join(workspaceDir, 'learning-records');
  assertInsideWorkspaceFolder(workspaceDir, dir);
  const nums = mdFiles(dir).map((filename) => /^(\d{4})-/.exec(filename)).filter((match) => match !== null).map((match) => Number(match[1]));
  const next = (nums.length ? Math.max(...nums) : 0) + 1;
  return `${String(next).padStart(LESSON_NUMBER_DIGITS, '0')}-${slug}`;
}

export function writeRecord(workspaceDir: string, { title, kind, lesson, body, now }: RecordOptions, schema: TeachSchema): WriteResult {
  const dir = join(workspaceDir, 'learning-records');
  const id = nextRecordId(workspaceDir, slugify(title ?? ''));
  if (!RECORD_ID_RE.test(id)) throw new Error(`title gives no valid record id: ${id} (the slug must start with a letter)`);
  const data = { title, type: 'learning-record', date: isoDay(now), status: 'active', ...(lesson ? { lesson } : {}), kind };
  assertValid(data, schema);
  assertInsideWorkspaceFolder(workspaceDir, dir);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.md`);
  const text = `# ${title}\n` + (body ? `\n${body.trimEnd()}\n` : '');
  const record = serializeFrontmatter(data, text, order(schema, 'learning-record'));
  assertInsideWorkspaceFolder(workspaceDir, dir, path);
  writeFileSync(path, record, { flag: 'wx' });
  return { id, path };
}

function assertRecordWrite(workspaceDir: string, dir: string, path: string) {
  assertInsideWorkspaceFolder(workspaceDir, dir, path, { regular: true });
}

export function supersedeRecord(workspaceDir: string, id: string, byId: string, reason: unknown, schema: TeachSchema): PathResult {
  const dir = join(workspaceDir, 'learning-records');
  assertInsideWorkspaceFolder(workspaceDir, dir);
  for (const recordId of [id, byId]) {
    if (!RECORD_ID_RE.test(String(recordId))) throw new Error(`no learning record: ${recordId}`);
    const entry = join(dir, `${recordId}.md`);
    assertInsideWorkspaceFolder(workspaceDir, dir, entry, { regular: true });
    if (!existsSync(entry)) throw new Error(`no learning record: ${recordId}`);
  }
  if (id === byId) throw new Error(`a record cannot supersede itself: ${id}`);
  const path = join(dir, `${id}.md`);
  const { data, body }: { data: Frontmatter; body: string } = parseFrontmatter(readFileSync(path, 'utf8'));
  if (data.status === 'superseded') throw new Error(`already superseded: ${id} (by ${data.superseded_by})`);
  data.status = 'superseded';
  data.superseded_by = byId;
  assertValid(data, schema);
  const line = reason ? `Superseded by ${byId}: ${reason}` : `Superseded by ${byId}.`;
  assertRecordWrite(workspaceDir, dir, path);
  writeEntry(path, data, `${body}${body.endsWith('\n') || body === '' ? '' : '\n'}\n${line}\n`, order(schema, 'learning-record'), workspaceDir);
  return { path };
}

// `teach lint --fix` upgrade for a legacy record: no frontmatter, or frontmatter without `type`
// (the old `Status:` line). Malformed frontmatter is left alone (the lint reports PARSE) and a
// record that carries `type` is untouched. The date is the mtime.
function recordFrontmatterFix(workspaceDir: string, file: string) {
  const dir = join(workspaceDir, 'learning-records');
  const path = resolve(dir, file);
  assertInsideWorkspaceFolder(workspaceDir, dir, path, { regular: true });
  let text = readFileSync(path, 'utf8');
  let old: Frontmatter = {};
  if (/^\uFEFF?---\r?\n/.test(text)) {
    try { ({ data: old, body: text } = parseFrontmatter(text)); } catch { return false; }
    if (!empty(old.type)) return false;
  }
  const slug = basename(path, '.md').replace(/^\d{4}-/, '');
  const data: Frontmatter = {
    title: empty(old.title) ? (/^#\s+(.+?)\s*$/m.exec(text)?.[1] ?? slug) : old.title,
    type: 'learning-record',
    date: isoDay(lstatSync(path).mtime),
    status: 'active',
    kind: 'understanding',
  };
  const lr = /superseded by LR-(\d{4})/i.exec(String(old.Status ?? old.status ?? '')) ?? /Status:\s*superseded by LR-(\d{4})/.exec(text);
  const target = lr && mdFiles(dir).find((filename) => filename.startsWith(`${lr[1]}-`));
  if (target) {
    data.status = 'superseded';
    data.superseded_by = target.slice(0, -MARKDOWN_EXT_LENGTH);
  }
  assertRecordWrite(workspaceDir, dir, path);
  return () => {
    assertRecordWrite(workspaceDir, dir, path);
    writeEntry(path, data, text, order(TEACH_SCHEMA, 'learning-record'), workspaceDir);
    return true;
  };
}

export function fixRecordFrontmatter(workspaceDir: string, file: string): boolean {
  const fix = recordFrontmatterFix(workspaceDir, file);
  return fix ? fix() : false;
}

export function fixRecordFrontmatters(workspaceDir: string, files: readonly string[]): number {
  const fixes = files.map((file) => recordFrontmatterFix(workspaceDir, file)).filter((fix) => fix !== false);
  for (const fix of fixes) fix();
  return fixes.length;
}

export function* missionLines(source: string) {
  let fence = '';
  let inComment = false;
  let blankBefore = false;
  for (const [lineIndex, written] of source.split(/\r?\n/).entries()) {
    if (fence) {
      const closing = /^\s*(`{3,}|~{3,})\s*$/.exec(written)?.[1];
      if (closing?.startsWith(fence)) fence = '';
      continue;
    }
    const opening = !inComment && /^\s*(`{3,}(?!`)(?=[^`]*$)|~{3,})/.exec(written)?.[1];
    if (opening) {
      fence = opening;
      continue;
    }
    if (!written.trim()) {
      blankBefore = true;
      continue;
    }
    // Comments inside a fence are literal. Mask only those outside, preserving indentation.
    let visible = written;
    let start = inComment ? 0 : written.indexOf('<!--');
    while (start >= 0) {
      const end = written.indexOf('-->', inComment ? start : start + '<!--'.length);
      inComment = end < 0;
      const after = inComment ? written.length : end + '-->'.length;
      visible = visible.slice(0, start) + ' '.repeat(after - start) + written.slice(after);
      start = written.indexOf('<!--', after);
    }
    if (!visible.trim()) continue;
    // Markdown reads a heading with up to three spaces before it.
    const line = visible.replace(/^ {1,3}(?=#{1,6}\s)/, '');
    yield { line, lineIndex, blankBefore };
    blankBefore = false;
  }
}

export function* missionBullets(workspaceDir: string, heading: RegExp, { continuations = false, stopAtParagraph = false } = {}): Generator<{ text: string; lineNumber: number }> {
  const missionFile = join(workspaceDir, 'MISSION.md');
  if (!isInside(workspaceDir, missionFile) || !existsSync(missionFile)) return;
  let inSection = false;
  let bullet: { text: string; lineNumber: number } | undefined;
  let indent = 0;
  for (const { line, lineIndex, blankBefore } of missionLines(readFileSync(missionFile, 'utf8'))) {
    const isHeading = /^#{1,6}\s/.test(line);
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.+?)\s*$/.exec(line);
    const [, padding = '', marker = '', content] = item ?? [];
    const spaces = padding.length;
    if (continuations && bullet && !isHeading && (item ? spaces > indent : !stopAtParagraph || !blankBefore || /^\s/.test(line))) {
      bullet.text += ` ${line.trim()}`;
      continue;
    }
    if (bullet) yield bullet;
    indent = spaces;
    // Keep unfamiliar markers visible to readers checking for ambiguous answers.
    const text = inSection && (/[+)]$/.test(marker) ? continuations && line.trim() : content);
    bullet = text ? { text, lineNumber: lineIndex + 1 } : undefined;
    if (isHeading) inSection = heading.test(line);
  }
  if (bullet) yield bullet;
}

export function missionCriteria(workspaceDir: string) {
  return Array.from(missionBullets(workspaceDir, /^#{1,6}\s+success looks like\b/i), ({ text }) => text);
}

export const CONSTRAINTS_HEADING = /^#{1,6}\s+constraints\b/i;

// Older missions may combine session length and preference in one bullet.
export function diagramFirst(workspaceDir: string): boolean {
  let found = false;
  for (const { text } of missionBullets(workspaceDir, CONSTRAINTS_HEADING, { continuations: true, stopAtParagraph: true })) {
    const content = text.replace(/^(?:\+|\d+\))\s+/, '');
    const last = content.replace(/[*`"'“”‘’]/g, '').split(/[:,;]/).at(-1) ?? '';
    const answer = last.trim().replace(/\.$/, '').toLowerCase();
    if (answer === 'diagram first') {
      if (found) return false;
      found = true;
    } else if (/^(example first|try and predict|read)$/.test(answer)) return false;
  }
  return found;
}

export const KNOWN_TOOLS_HEADING: RegExp = /^#{1,6}\s+known tools\b/i;

// Read lowercased terms from matching MISSION.md sections. An absent file or heading returns null.
export function readMissionList(workspaceDir: string, heading: RegExp): Set<string> | null {
  const missionFile = join(workspaceDir, 'MISSION.md');
  if (!isInside(workspaceDir, missionFile) || !existsSync(missionFile)) return null;
  const bulletPattern = /^\s*(?:[-*]|\d+\.)\s+(.+?)\s*$/;
  let found = false;
  let inSection = false;
  const terms = new Set<string>();
  for (const { line } of missionLines(readFileSync(missionFile, 'utf8'))) {
    if (/^#{1,6}\s/.test(line)) {
      inSection = heading.test(line);
      if (inSection) found = true;
      continue;
    }
    if (!inSection) continue;
    const term = bulletPattern.exec(line)?.[1];
    if (term !== undefined) terms.add(term.replace(/`/g, '').toLowerCase());
  }
  return found ? terms : null;
}

function recordRows(ws: string): StoredRow[] {
  const dir = join(ws, 'learning-records');
  if (!isInside(ws, dir)) return [];
  const rows = [];
  for (const filename of mdFiles(dir)) {
    const id = filename.slice(0, -MARKDOWN_EXT_LENGTH);
    const file = join(dir, filename);
    if (!isInside(ws, file)) continue;
    try {
      const row = { id, ...parseFrontmatter(readFileSync(file, 'utf8')).data };
      row.id = id;
      rows.push(row);
    } catch { /* the lint reports it */ }
  }
  return rows;
}

export function teachIndex(workspaceDir: string) {
  return { criteria: missionCriteria(workspaceDir), records: recordRows(workspaceDir) };
}
