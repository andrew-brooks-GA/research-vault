// An excerpt: a source entry that holds passages of another source entry, its parent, for a claims review that needs
// those and not the whole document. `excerpt_of` names the parent, `excerpt_lines` the lines cut from its stored text,
// `content_hash` that text. The body is a function of those (excerptBody), so whether an excerpt still stands is
// found by building it again and comparing. capture --excerpt makes one (excerpt-capture.ts).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readEntry, TYPE_FOLDER } from './fsutil.ts';
import { sha256Tagged } from './hash.ts';
import { screenText, WORKSPACE_TEXT_MAX } from './screen.ts';
import { fencedBlock, MIN_BODY_CHARS, sourceHeading } from './stored-body.ts';
import { isRecord } from './unknowns.ts';
import type { ShapedFields } from './validate.ts';

type Entry = Pick<ReturnType<typeof readEntry>, 'data' | 'body'>;
type CheckedEntry = Entry & { data: ShapedFields };
export type LineRange = { from: number; to: number };

const SOURCE_ID = /^[a-z0-9][a-z0-9-]*$/;
const RANGE = /^([1-9]\d*)-([1-9]\d*)$/;
export const rangeText = ({ from, to }: LineRange): string => `${from}-${to}`;

export function sourceFile(vaultPath: string, id: string): string | null {
  const file = join(vaultPath, TYPE_FOLDER.source, `${id}.md`);
  return SOURCE_ID.test(id) && existsSync(file) ? file : null;
}

// The lines of a source's body, and which of them (counted from 1) are its stored text: what follows the title line,
// without the fence capture and fill put around it.
export function storedLines(body: string): LineRange & { lines: string[] } {
  const lines = body.split('\n');
  const title = lines.findIndex((line: string) => line.startsWith('# '));
  let first = title + 1, last = lines.length - 1;
  while (first < last && !lines[first]?.trim()) first++;
  while (last > first && !lines[last]?.trim()) last--;
  if (last > first && /^`{3,}$/.test(lines[first] ?? '') && lines[first] === lines[last]) { first++; last--; }
  return { lines, from: first + 1, to: last + 1 };
}

export function cutText(lines: readonly string[], { from, to }: LineRange): string {
  return lines.slice(from - 1, to).join('\n');
}

// The paragraph around some lines: out to the nearest blank line on each side, or the end of the stored text.
export function paragraphAround({ lines, from, to }: ReturnType<typeof storedLines>, held: LineRange): LineRange {
  let first = held.from, last = held.to;
  while (first > from && lines[first - 1 - 1]?.trim()) first--;
  while (last < to && lines[last]?.trim()) last++;
  return { from: first, to: last };
}

// What an excerpt says of its document as its parent does, so that it claims no other address, version or authority.
export const IDENTITY: readonly string[] = ['type', 'source_url', 'subject', 'source_type', 'source_author', 'authority_tier', 'authority_basis'];
const identity = (data: Entry['data']): string => JSON.stringify(IDENTITY.map((field: string) => data[field] ?? null));

// The checks of the parent as its excerpt carries them.
export function inheritedChecks(parentId: string, checks: ShapedFields['verifications']): Record<string, unknown>[] {
  return (checks || []).map((row: Readonly<Record<string, unknown>>) => ({ ...row, notes: `of ${parentId}${row.notes ? `: ${row.notes}` : ''}` }));
}

export function excerptBody(title: string, parentId: string, parent: Entry, ranges: readonly LineRange[]): string {
  const { lines } = storedLines(parent.body);
  const subject = isRecord(parent.data.subject) ? parent.data.subject : {};
  // One line each: a line break in a value could forge a passage.
  const line = (value: unknown): string => screenText(value, WORKSPACE_TEXT_MAX);
  const version = line([subject.name, subject.version].filter(Boolean).join(' '));
  return `${sourceHeading(title)}
Passages of the document at ${line(parent.data.source_url)}, copied by the program from the text stored in the source entry ${parentId}: whole paragraphs, under their line numbers in that text. Version: ${version || 'none recorded'}. Stored text: ${sha256Tagged(parent.body)}.

The rest of the document is left out. So this entry cannot show that the document lacks something, or that no exception to a passage stands elsewhere in it.

${ranges.map((range: LineRange) => `Lines ${rangeText(range)}:\n\n${fencedBlock(cutText(lines, range))}\n`).join('\n')}`;
}

// A check as text, whatever the order of its fields in the file.
const checkText = (row: Readonly<Record<string, unknown>>): string => JSON.stringify(Object.entries(row).filter(([, value]: [string, unknown]) => value !== '' && value != null).map(([field, value]: [string, unknown]) => [field, String(value)]).sort());

// The recorded ranges, when each is one whole paragraph of the stored text and they are in order.
function rangesOf(value: unknown, stored: ReturnType<typeof storedLines>): LineRange[] | null {
  if (!Array.isArray(value) || !value.length) return null;
  const ranges = value.map((item: unknown): LineRange => {
    const [, first, last] = RANGE.exec(String(item)) ?? [];
    return { from: Number(first ?? 0), to: Number(last ?? 0) };
  });
  const whole = ({ from, to }: LineRange) => from <= to && to <= stored.to && rangeText(paragraphAround(stored, { from, to: from })) === rangeText({ from, to });
  return ranges.every((range: LineRange, i: number) => range.from > (ranges[i - 1]?.to ?? stored.from - 1) && whole(range)) ? ranges : null;
}

export function isExcerpt(vaultPath: string, id: string): boolean {
  const file = sourceFile(vaultPath, id);
  return file !== null && Boolean(readEntry(file, { vaultPath }).data.excerpt_of);
}

const activeStatus = (data: Entry['data']): string | null => (data.status || 'active') === 'active' ? null : String(data.status);

// Why an excerpt does not stand, or null when it does: it and its parent are active sources, the parent's stored text,
// address, version and authority are those it was cut from, it has no check the parent has not, and its own text is
// the paragraphs it names of that text, MIN_BODY_CHARS or more.
function problemOf(id: string, readSource: (id: string) => CheckedEntry | undefined, onUnread?: (id: string) => void): string | null {
  try {
    const entry = readSource(id);
    if (!entry) {
      onUnread?.(id);
      return `the excerpt ${id} is gone`;
    }
    const { data, body } = entry;
    const parentId = data.excerpt_of;
    if (typeof parentId !== 'string' || !parentId) return `${id} is not an excerpt`;
    const own = activeStatus(data);
    if (own) return `the excerpt ${id} is ${own}`;
    const parent = readSource(parentId);
    if (!parent) {
      onUnread?.(parentId);
      return `its source ${parentId} is gone`;
    }
    const status = activeStatus(parent.data);
    if (status) return `its source ${parentId} is ${status}`;
    if (parent.data.excerpt_of) return `its source ${parentId} is itself an excerpt`;
    if (sha256Tagged(parent.body) !== data.content_hash) return `the stored text of ${parentId} changed`;
    if (identity(parent.data) !== identity(data)) return `the address, version or authority of ${parentId} changed`;
    const checks = new Set(inheritedChecks(parentId, parent.data.verifications).map(checkText));
    if ((data.verifications || []).some((row: Readonly<Record<string, unknown>>) => !checks.has(checkText(row)))) return `it has a check that ${parentId} has not`;
    const stored = storedLines(parent.body);
    const ranges = rangesOf(data.excerpt_lines, stored);
    if (!ranges || excerptBody(String(data.title), parentId, parent, ranges) !== body) return `its text is not the paragraphs it names of ${parentId}`;
    if (ranges.map((range: LineRange) => cutText(stored.lines, range)).join('\n').trim().length < MIN_BODY_CHARS) return `it holds fewer than ${MIN_BODY_CHARS} characters of ${parentId}`;
    return null;
  } catch {
    onUnread?.(id);
    return `the excerpt ${id} or its source cannot be read`;
  }
}

// The reason holds values of the entry, and commands print it.
export function excerptProblem(vaultPath: string, id: string, entry?: CheckedEntry, onUnread?: (id: string) => void): string | null {
  return excerptProblemFrom(id, key => {
    const file = sourceFile(vaultPath, key);
    return file === null ? undefined : key === id && entry ? entry : readEntry(file, { vaultPath });
  }, onUnread);
}

export function excerptProblemFrom(id: string, readSource: (id: string) => CheckedEntry | undefined, onUnread?: (id: string) => void): string | null {
  const problem = problemOf(id, key => SOURCE_ID.test(key) ? readSource(key) : undefined, onUnread);
  return problem === null ? null : screenText(problem);
}

export type ExcerptProblems = { problemOf: (id: string) => string | null; unread: ReadonlySet<string> };

export function excerptProblems(vaultPath: string): ExcerptProblems {
  const problems = new Map<string, string | null>();
  const unread = new Set<string>();
  return {
    problemOf(id) {
      const known = problems.get(id);
      if (known !== undefined) return known;
      const problem = excerptProblem(vaultPath, id, undefined, key => unread.add(key));
      problems.set(id, problem);
      return problem;
    },
    unread,
  };
}

// What a verdict keeps of an excerpt it rests on: a hash of its text, which names the hash of the text it was cut from;
// null when it does not stand. Each is found once for a command, in the reader this returns.
export type ExcerptPrints = (id: string) => string | null;
export function excerptPrints(vaultPath: string | undefined): ExcerptPrints {
  const known = new Map<string, string | null>();
  return (id: string) => {
    const seen = known.get(id);
    if (seen !== undefined) return seen;
    const file = vaultPath === undefined || excerptProblem(vaultPath, id) !== null ? null : sourceFile(vaultPath, id);
    const print = file === null ? null : sha256Tagged(readEntry(file, { vaultPath: vaultPath ?? '' }).body);
    known.set(id, print);
    return print;
  };
}
