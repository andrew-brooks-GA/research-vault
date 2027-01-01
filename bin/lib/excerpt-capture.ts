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

export function readExcerptSource(vaultPath: string, parentId: string) {
  const parentFile = sourceFile(vaultPath, parentId);
  const parent = parentFile && readEntry(parentFile, { vaultPath, includeRaw: true });
  if (!parent || parent.data.type !== 'source') return { reason: `not a source entry of this vault: ${screenText(parentId)}${sameWords(vaultPath, parentId, 'source')}` };
  if (parent.data.excerpt_of) return { reason: `${parentId} is itself an excerpt; cut from ${screenText(parent.data.excerpt_of)}` };
  if ((parent.data.status || 'active') !== 'active') return { reason: `${parentId} is ${screenText(parent.data.status)}` };
  if (bodyText(parent.body).length < MIN_BODY_CHARS) return { reason: `${parentId} holds no stored text; store it first (capture --fill)` };
  const before = parent.raw.split('\n').length - parent.body.split('\n').length;
  const seen: SeenLines = { file: `${TYPE_FOLDER.source}/${parentId}.md`, before };
  return { parent, seen, stored: storedLines(parent.body) };
}

type Passage = { kind: 'found'; ranges: LineRange[] } |
  { kind: 'ambiguous'; lines: number[]; reason: string } |
  { kind: 'short' | 'missing' | 'line' | 'heading'; reason: string };

// Input and diagnostic line numbers count from the first line of the file. Ranges count from the first line of its body.
export function passageFinder(stored: Stored, seen: SeenLines): (item: unknown) => Passage {
  const find = (from: number) => matchText(stored.lines.slice(from - 1, stored.to));
  const first = find(stored.from);
  return item => {
    const quote = quoteText(item);
    const short = quoteRefusal(quote);
    if (short) return { kind: 'short', reason: short };
    const match = first(quote);
    if (!match) return { kind: 'missing', reason: 'not in the stored text, on one line or over adjacent lines' };
    const lines = match.lines.map(line => line + stored.from - 1 + seen.before);
    const line = isRecord(item) ? item.line : undefined;
    const places = lines.join(', ');
    if (line === undefined && lines.length > 1) {
      return { kind: 'ambiguous', lines, reason: `stands more than once, at lines ${places} of ${seen.file}; give it as {"quote": "...", "line": <one of them>}` };
    }
    const at = line === undefined ? lines[0] : lines.find(hit => hit === line);
    if (at === undefined) return { kind: 'line', reason: `does not stand at line ${screenText(String(line))} of ${seen.file}, counted from the first line of the file, but at ${places}` };
    const from = at - seen.before;
    const to = at === lines[0] ? match.end + stored.from - 1 : from + (find(from)(quote)?.end ?? 1) - 1;
    const kept = paragraphAround(stored, { from, to });
    const under = isRecord(item) && item.under !== undefined ? quoteText(String(item.under)) : null;
    if (under === null) return { kind: 'found', ranges: [kept] };
    const heading = under ? stored.lines.slice(0, kept.from - 1).findLastIndex((text, i) => i >= stored.from - 1 && quoteText(text) === under) + 1 : 0;
    return heading ? { kind: 'found', ranges: [paragraphAround(stored, { from: heading, to: heading }), kept] }
      : { kind: 'heading', reason: `no line above it reads ${screenText(under)}` };
  };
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

export function passageParagraphs(stored: Stored, passages: readonly LineRange[]) {
  const ranges = merged(passages);
  const cut = ranges.map(range => cutText(stored.lines, range)).join('\n');
  return {
    ranges, cutBytes: Buffer.byteLength(cut), storedBytes: Buffer.byteLength(cutText(stored.lines, stored)),
    short: cut.trim().length < MIN_BODY_CHARS,
  };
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
  const source = readExcerptSource(vaultPath, parentId);
  if (source.reason !== undefined) return refuse(source.reason);
  if (!Array.isArray(passages) || !passages.length) return refuse('--passages takes a file holding a JSON array of passages');

  const { parent, stored, seen } = source;
  const found = passages.map(passageFinder(stored, seen));
  const refused = found.flatMap((passage, i) => passage.kind === 'found' ? [] : [`passage ${i + 1}: ${passage.reason}`]);
  if (refused.length) return { state: 'failed', refused };
  const { ranges, short, cutBytes, storedBytes } = passageParagraphs(stored, found.flatMap(passage => passage.kind === 'found' ? passage.ranges : []));
  if (short) return refuse(`the passages and their paragraphs hold fewer than ${MIN_BODY_CHARS} characters; add the text around them`);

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
  const result = { id, path, parent: seen.file, lines: shown, cutBytes, storedBytes };
  try { rebuildManifest(vaultPath, now); }
  catch (error) { return { ...result, ...manifestRepair(error) }; }
  return { ...result, state: 'created' };
}
