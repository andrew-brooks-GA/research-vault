// Read recorded quotations without taking the lock or reading a page.
import { dirname, join } from 'node:path';
import { closesFence, openingFence } from './citations.ts';
import { sourceFile, storedLines } from './excerpt.ts';
import type { LineRange } from './excerpt.ts';
import { passageFinder, passageParagraphs, readExcerptSource } from './excerpt-capture.ts';
import { readEntry, TYPE_FOLDER, walkEntries } from './fsutil.ts';
import type { ShapedEntry } from './fsutil.ts';
import { matchText, quoteText, readQuoteRow } from './quotes.ts';
import { QUOTE_SOURCE } from './research-plan.ts';
import { hasScreenedCharacters, screenText } from './screen.ts';
import { MIN_BODY_CHARS, unescapeLiteralMarkdown } from './stored-body.ts';

const ADVISORY = 'An excerpt holds only these paragraphs. Check that they carry everything the draft takes from the source.';
// An escaped backtick in prose cannot open a span. Inside a span, backslashes are literal.
const CODE_SPAN = /(?<![\\`])(?:\\\\)*(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;
const DOUBLE_QUOTE = /"(?<straight>[^"\n]+)"|“(?<curly>[^“”\n]+)”/g;
const HTML_CODE_OPEN = /<(pre|code)\b/gi;
const HTML_CODE_CLOSE = /<\/(pre|code)\s*>/gi;

type Candidate = { quote: string; origin: string; otherSources?: string[] };
type Found = { quote: string; words: string; ranges: LineRange[] };

function withoutHtmlCode(text: string): string {
  const lastClose = new Map(Array.from(text.matchAll(HTML_CODE_CLOSE), match => [match[1]?.toLowerCase(), match.index]));
  if (!lastClose.size) return text;
  const closer = new RegExp(HTML_CODE_CLOSE);
  const prose: string[] = [];
  let end = 0;
  let openingEnd = -1;
  for (const open of text.matchAll(HTML_CODE_OPEN)) {
    if (open.index < end) continue;
    if (openingEnd < open.index) openingEnd = text.indexOf('>', open.index);
    if (openingEnd === -1) break;
    const tag = open[1]?.toLowerCase();
    // Search only when a closer of this kind follows the opening tag's end.
    if ((lastClose.get(tag) ?? -1) <= openingEnd) continue;
    closer.lastIndex = openingEnd + 1;
    for (let close = closer.exec(text); close; close = closer.exec(text)) {
      if (close[1]?.toLowerCase() !== tag) continue;
      prose.push(text.slice(end, open.index), '\n');
      end = closer.lastIndex;
      break;
    }
  }
  prose.push(text.slice(end));
  return prose.join('');
}

function* proseQuotes(lines: string[]): Generator<string> {
  const prose = withoutHtmlCode(lines.join('\n')).replace(CODE_SPAN, '\n');
  for (const line of prose.split('\n')) {
    for (const match of unescapeLiteralMarkdown(line).matchAll(DOUBLE_QUOTE)) {
      const quote = match.groups?.straight ?? match.groups?.curly;
      if (quote !== undefined) yield quote;
    }
  }
}

function* noteQuotes(note: ShapedEntry, related: (id: string) => boolean): Generator<Candidate> {
  const sources = note.data.sources || [];
  if ((note.data.status || 'active') !== 'active' || !sources.some(related)) return;
  const otherSources = sources.filter(id => !related(id));
  const origin = `note ${screenText(note.id)}`;
  const lines = note.body.split('\n');
  let prose: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const fence = openingFence(line);
    if (fence === undefined) {
      prose.push(line);
      continue;
    }
    for (const quote of proseQuotes(prose)) yield { quote, origin, otherSources };
    prose = [];
    const from = i + 1;
    while (++i < lines.length && !closesFence(lines[i] ?? '', fence)) { /* find the closing fence */ }
    const marker = lines[i + 1]?.trim();
    if (marker?.startsWith(QUOTE_SOURCE) && related(marker.slice(QUOTE_SOURCE.length).trim())) {
      yield { quote: lines.slice(from, i).join('\n'), origin };
    }
  }
  for (const quote of proseQuotes(prose)) yield { quote, origin, otherSources };
}

function sourceReader(vaultPath: string) {
  const sources = new Map<string, ShapedEntry | null>();
  return (id: string) => {
    const cached = sources.get(id);
    if (cached !== undefined) return cached;
    const file = sourceFile(vaultPath, id);
    const entry = file === null ? null : readEntry(file, { vaultPath });
    const source = entry?.data.type === 'source' ? entry : null;
    sources.set(id, source);
    return source;
  };
}

function otherSourceFinder(readSource: ReturnType<typeof sourceReader>) {
  const finders = new Map<string, ReturnType<typeof matchText>>();
  return (id: string, quote: string) => {
    let find = finders.get(id);
    if (!find) {
      const source = readSource(id);
      if (!source) return false;
      const { lines, from, to } = storedLines(source.body);
      find = matchText(lines.slice(from - 1, to));
      finders.set(id, find);
    }
    return find(quote) !== undefined;
  };
}

function* candidates(vaultPath: string, parent: ShapedEntry, readSource: ReturnType<typeof sourceReader>): Generator<Candidate> {
  const related = (id: string) => id === parent.id || readSource(id)?.data.excerpt_of === parent.id;
  const notes = join(vaultPath, TYPE_FOLDER.note);
  for (const path of walkEntries(vaultPath)) {
    if (dirname(path) !== notes) continue;
    const note = readEntry(path, { vaultPath });
    if (note.data.type === 'note') yield* noteQuotes(note, related);
  }
  for (const [index, verification] of (parent.data.verifications || []).entries()) {
    const row = readQuoteRow(verification);
    if (row) yield { quote: row.quote, origin: `quote-matched row ${index + 1} of ${parent.id}` };
  }
}

export function suggestExcerpts(vaultPath: string, id: string): { passages: string[] | null; report: string[] } {
  const source = readExcerptSource(vaultPath, id);
  if (source.reason !== undefined) return { passages: null, report: [screenText(source.reason, Infinity)] };
  const { parent, stored, seen } = source;
  const search = passageFinder(stored, seen);
  const readSource = sourceReader(vaultPath);
  const inOtherSource = otherSourceFinder(readSource);
  const reported = new Set<string>();
  const screened = new Set<string>();
  const found: Found[] = [];
  const diagnostics: string[] = [];
  for (const { quote, origin, otherSources } of candidates(vaultPath, parent, readSource)) {
    const shown = () => `${origin}, "${screenText(quote)}"`;
    if (hasScreenedCharacters(quote.replace(/[\t\n\r \u00a0]/g, ''))) {
      if (!screened.has(quote)) diagnostics.push(`${shown()}: contains screened characters`);
      screened.add(quote);
      continue;
    }
    const words = quoteText(quote);
    if (reported.has(words)) continue;
    const hit = search(quote);
    if (hit.kind === 'short' && otherSources !== undefined) continue;
    if (hit.kind === 'missing' && otherSources?.some(other => inOtherSource(other, words))) continue;
    reported.add(words);
    if (hit.kind === 'found') found.push({ quote, words, ranges: hit.ranges });
    else diagnostics.push(`${shown()}: ${hit.reason}`);
  }
  // Only a quotation that will be printed can cover a shorter one.
  const kept = found.filter(({ words }) => !found.some(other => other.words.length > words.length && other.words.includes(words)));
  const { ranges, short, cutBytes, storedBytes } = passageParagraphs(stored, kept.flatMap(item => item.ranges));
  const count = (length: number, noun: string) => `${length} ${noun}${length === 1 ? '' : 's'}`;
  const report = [`${count(kept.length, 'passage')}, ${count(ranges.length, 'paragraph')}, ${cutBytes} of ${storedBytes} bytes`, ...diagnostics];
  if (short) report.push(`capture --excerpt will refuse paragraphs holding fewer than ${MIN_BODY_CHARS} characters.`);
  report.push(ADVISORY);
  return { passages: kept.map(item => item.quote), report };
}
