// capture --excerpt: cuts passages out of a stored source into an entry of their own (excerpt.ts). It reads the stored
// text only and fetches nothing.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { cutText, excerptBody, inheritedChecks, paragraphAround, rangeText, sourceFile, storedLines } from './excerpt.ts';
import type { LineRange } from './excerpt.ts';
import { readEntry, sameWords, TYPE_FOLDER, writeEntry } from './fsutil.ts';
import { sha256Tagged } from './hash.ts';
import { entryIdOrNull, makeId } from './ids.ts';
import { buildManifest } from './manifest.ts';
import { rebuildManifest } from './manifest-stamp.ts';
import { matchText, quoteRefusal, quoteText } from './quotes.ts';
import type { HeldVault } from './writer-lock.ts';
import { manifestRepair } from './capture-entry.ts';
import type { SavedCapture } from './capture-entry.ts';
import { fieldOrder, loadSchema } from './schema.ts';
import { screenText } from './screen.ts';
import { bodyText, MIN_BODY_CHARS } from './stored-body.ts';
import { isoDay } from './time.ts';
import { errorCode, isRecord } from './unknowns.ts';

type ExcerptOptions = { title: string; summary?: string | undefined; now?: Date | undefined; pluginRoot: string };
type ExcerptResult = { state: 'failed' | 'conflict'; refused: string[] } |
  (SavedCapture & { id: string; path: string; parent: string; lines: string[]; cutBytes: number; storedBytes: number });
type Stored = ReturnType<typeof storedLines>;
// The entry's file as a person sees it: its name, and how many lines stand in it before the body.
type SeenLines = { file: string; before: number };

// The paragraph a passage stands in, by lines of the body, so that none is kept without the rest of its paragraph; and
// that of the heading it is said to stand under, the nearest whole line above it that reads so. Or why it is refused.
// `line`, and the lines a refusal names, count from the first line of the entry's file; ranges are lines of the body.
function paragraphOf(item: unknown, stored: Stored, seen: SeenLines): LineRange[] | string {
  const quote = quoteText(item);
  const short = quoteRefusal(quote);
  if (short) return short;
  const find = (from: number) => matchText(stored.lines.slice(from - 1, stored.to))(quote);
  const hits = find(stored.from)?.lines.map((line: number) => line + stored.from - 1) ?? [];
  if (!hits.length) return 'not in the stored text, on one line or over adjacent lines';
  const line = isRecord(item) ? item.line : undefined;
  const places = hits.map((hit: number) => hit + seen.before).join(', ');
  if (line === undefined && hits.length > 1) return `stands more than once, at lines ${places} of ${seen.file}; give it as {"quote": "...", "line": <one of them>}`;
  const at = line === undefined ? hits[0] : hits.find((hit: number) => hit + seen.before === line);
  if (at === undefined) return `does not stand at line ${screenText(String(line))} of ${seen.file}, counted from the first line of the file, but at ${places}`;
  const length = find(at)?.end ?? 1;
  const kept = paragraphAround(stored, { from: at, to: at + length - 1 });
  const under = isRecord(item) && item.under !== undefined ? quoteText(String(item.under)) : null;
  if (under === null) return [kept];
  const heading = under ? stored.lines.slice(0, kept.from - 1).findLastIndex((text: string, i: number) => i >= stored.from - 1 && quoteText(text) === under) + 1 : 0;
  return heading ? [paragraphAround(stored, { from: heading, to: heading }), kept] : `no line above it reads ${screenText(under)}`;
}

function merged(ranges: readonly LineRange[]): LineRange[] {
  const out: LineRange[] = [];
  for (const range of [...ranges].sort((left: LineRange, right: LineRange) => left.from - right.from)) {
    const last = out.at(-1);
    if (last && range.from <= last.to) last.to = Math.max(last.to, range.to);
    else out.push({ ...range });
  }
  return out;
}

function newestChecks(checks: Parameters<typeof inheritedChecks>[1]) {
  const rows = checks || [];
  const newest = new Map<string, number>();
  for (const [index, row] of rows.entries()) {
    const key = JSON.stringify([row.method, row.result]);
    const previous = rows[newest.get(key) ?? -1];
    if (!previous || String(row.date) >= String(previous.date)) newest.set(key, index);
  }
  const kept = new Set(newest.values());
  return rows.filter((_, index) => kept.has(index));
}

export function captureExcerpt(vaultPath: HeldVault, parentId: string, passages: unknown, { title, summary, now = new Date(), pluginRoot }: ExcerptOptions): ExcerptResult {
  const refuse = (reason: string, state: 'failed' | 'conflict' = 'failed'): ExcerptResult => ({ state, refused: [reason] });
  const parentFile = sourceFile(vaultPath, parentId);
  const parent = parentFile && readEntry(parentFile, { vaultPath, includeRaw: true });
  if (!parent || parent.data.type !== 'source') return refuse(`not a source entry of this vault: ${screenText(parentId)}${sameWords(vaultPath, parentId, 'source')}`);
  if (parent.data.excerpt_of) return refuse(`${parentId} is itself an excerpt; cut from ${screenText(parent.data.excerpt_of)}`);
  if ((parent.data.status || 'active') !== 'active') return refuse(`${parentId} is ${screenText(parent.data.status)}`);
  if (bodyText(parent.body).length < MIN_BODY_CHARS) return refuse(`${parentId} holds no stored text; store it first (capture --fill)`);
  if (!Array.isArray(passages) || !passages.length) return refuse('--passages takes a file holding a JSON array of passages');

  const stored = storedLines(parent.body);
  const lineBreaks = (text: string) => text.split('\n').length;
  const seen: SeenLines = { file: `${TYPE_FOLDER.source}/${parentId}.md`, before: lineBreaks(parent.raw) - lineBreaks(parent.body) };
  const found = passages.map((item: unknown) => paragraphOf(item, stored, seen));
  const refused = found.flatMap((ranges: LineRange[] | string, i: number) => typeof ranges === 'string' ? [`passage ${i + 1}: ${ranges}`] : []);
  if (refused.length) return { state: 'failed', refused };
  const ranges = merged(found.flatMap((ranges: LineRange[] | string) => typeof ranges === 'string' ? [] : ranges));
  const cut = ranges.map((range: LineRange) => cutText(stored.lines, range)).join('\n');
  if (cut.trim().length < MIN_BODY_CHARS) return refuse(`the passages and their paragraphs hold fewer than ${MIN_BODY_CHARS} characters; add the text around them`);

  const day = isoDay(now);
  const id = entryIdOrNull(makeId(day, title));
  if (id === null) return refuse('the title gives no valid entry id');
  const taken = () => refuse(`id taken: ${id}; give the excerpt a title with other first words`, 'conflict');
  if (Object.values(TYPE_FOLDER).some((folder: string) => existsSync(join(vaultPath, folder, `${id}.md`)))) return taken();

  // Keep the parent's identity and the latest check for each method and result.
  const { updated: _updated, attachments: _attachments, ...inherited } = parent.data;
  const lines = ranges.map(rangeText);
  const data = {
    ...inherited, title, created: day, status: 'active', related: [], summary: summary ?? `Passages of ${parentId}.`,
    content_hash: sha256Tagged(parent.body), excerpt_of: parentId, excerpt_lines: lines,
    verifications: inheritedChecks(parentId, newestChecks(parent.data.verifications)),
  };
  const path = join(vaultPath, TYPE_FOLDER.source, `${id}.md`);
  buildManifest(vaultPath, now); // An entry that cannot be read stops the command here, before a file is written.
  try {
    writeEntry(path, data, excerptBody(title, parentId, parent, ranges), fieldOrder(loadSchema(pluginRoot, { vaultPath }), 'source'), vaultPath, { exclusive: true });
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return taken();
    throw error;
  }
  const shown = ranges.map(({ from, to }: LineRange) => rangeText({ from: from + seen.before, to: to + seen.before }));
  const result = { id, path, parent: seen.file, lines: shown, cutBytes: Buffer.byteLength(cut), storedBytes: Buffer.byteLength(cutText(stored.lines, stored)) };
  try { rebuildManifest(vaultPath, now); }
  catch (error) { return { ...result, ...manifestRepair(error) }; }
  return { ...result, state: 'created' };
}
