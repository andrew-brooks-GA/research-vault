import { designSnapshot } from './design-inputs.ts';
import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isInsideWorkspaceFolder } from './containment.ts';
import { FIT_PATH_LINE_BREAK_RE, fitReplies, removeRubric, restartFitReaders, rubricMatches, rubricPath, storeRubric } from './fit-store.ts';
import type { FitReply } from './fit-store.ts';
import { appendLedgerRow, contentHash, ledgerKey, ledgerRoot, ledgerRows } from './ledger.ts';
import { attrOf, openingTags, isFormat2, isLessonWorkspace, lessonPage, lessonPathLine, lessonSourceQuoteText, visibleLessonText } from './lesson-format.ts';
import { buildRubric, decideCodeLines, rubricEvidence } from './rubric.ts';
import type { RubricLine } from './rubric.ts';
import { screenName, screenText } from './screen.ts';
import { procedureEvidence } from './teach.ts';

const FIT_READER = fileURLToPath(new URL('../../agents/fit-reader.md', import.meta.url));
const REQUIRED_READERS = 2;
export const FIT_HASH_DISPLAY_DIGITS = 12;
export const FIT_UNSUPPORTED_REFERENCE = 'FIT_UNSUPPORTED_REFERENCE';
const DIAGNOSTIC_MAX = 4096;

export function fitSubject(page: string) {
  const abs = resolve(page);
  const lesson = lessonPage(abs);
  if (!lesson || !isInsideWorkspaceFolder(lesson.workspace, dirname(abs), abs) || (lesson.review && !isFormat2(readFileSync(abs, 'utf8')))) return null;
  if (!isLessonWorkspace(lesson.workspace)) return null;
  const line = lessonPathLine(lesson.workspace, lesson.id);
  return line ? { ...lesson, abs, line } : null;
}

type Subject = NonNullable<ReturnType<typeof fitSubject>>;
type Verdict = 'FITS' | 'MISFIT';
type Answer = { id: string; answer: 'MET' | 'MISSED' | 'CANNOT TELL' };
type ReaderRow = { agent: string; lines: Answer[]; verdict: Verdict | null };
type ReaderResult = { row: ReaderRow } & (
  { kind: 'negative'; misses: string[] } | { kind: 'positive' } | { kind: 'unusable'; defect: string }
);
const ANSWER_STATUS = /^([a-z][a-z0-9-]*): (MET|MISSED|CANNOT TELL)(?=\s|$)/;
const ANSWER_EVIDENCE = /^ - "(.+)" - (\S.*)$/;
const NEGATIVE_WORDS = /(?<![\p{L}\p{N}])(?:MISSED|MISFIT|CANNOT\s+TELL)(?![\p{L}\p{N}])/iu;
const QUOTED_PHRASE = /"(?:\\.|[^"\\])*"|“[^”]*”/gu;

type FitRefusal = { refusal: string[] };

function recordedFitVerdict(root: string, page: string, hash: string): Verdict | null {
  const key = ledgerKey(root, page);
  const rows = ledgerRows(root).filter(({ event, fit }) => event === 'fit' && fit === hash);
  if (rows.some(({ verdict }) => verdict === 'MISFIT')) return 'MISFIT';
  return rows.findLast(({ file }) => file === key)?.verdict === 'FITS' ? 'FITS' : null;
}

function closedFit(root: string, page: string, hash: string): FitRefusal | null {
  return recordedFitVerdict(root, page, hash) === 'MISFIT'
    ? { refusal: ["this content was judged MISFIT; change the page, or the learner's answer in MISSION.md, then run gate rubric."] }
    : null;
}

function fitSnapshot({ workspace, id, abs, line }: Subject, agentBytes?: Buffer, legacy = false) {
  if (!statSync(abs, { throwIfNoEntry: false })?.isFile()) throw new Error(`${screenName(abs)}: no regular lesson page`);
  const page = readFileSync(abs);
  const files = rubricEvidence(workspace, id);
  const lines = buildRubric(workspace, line, files, legacy);
  // A length and name frame each input; null is distinct from an empty file.
  const inputs: [string, Buffer | null][] = [
    ['rubric', Buffer.from(JSON.stringify(lines))], ['page', page], ['reader', agentBytes ?? readFileSync(FIT_READER)], ...files,
  ];
  if (!legacy) {
    const demonstrated = new Set([...openingTags(page.toString('utf8'))].filter(tag => attrOf(tag.attrs, 'data-block') === 'example').map(tag => attrOf(tag.attrs, 'data-procedure')));
    inputs.push(['procedures', Buffer.from(JSON.stringify(line.procedures ?? null))], ...procedureEvidence(workspace, (line.procedures ?? []).filter(procedure => !demonstrated.has(procedure))));
    if (isFormat2(page.toString('utf8'))) inputs.push(['rubric.ts', readFileSync(new URL('./rubric.ts', import.meta.url))], ['repair', Buffer.from(designSnapshot(workspace, relative(workspace, abs).replaceAll('\\', '/')).repairHash)]);
  }
  const orderedInputs = isFormat2(page.toString('utf8')) ? inputs.toSorted(([left], [right]) => left < right ? -1 : left > right ? 1 : 0) : inputs;
  const fit = contentHash(Buffer.concat(orderedInputs.flatMap(([name, bytes]) => [
    Buffer.from(JSON.stringify([name, bytes?.length ?? null]) + '\n'), ...(bytes ? [bytes] : []),
  ])));
  return { page, files, lines, fit };
}

export const fitHash = (subject: Subject, agentBytes?: Buffer): string => fitSnapshot(subject, agentBytes).fit;

function rubricOutput(path: string): string {
  if (FIT_PATH_LINE_BREAK_RE.test(path)) throw new Error('the rubric path contains a line break and cannot be used in a reader prompt');
  return `rubric: ${path}`;
}

function checkedLessonText(html: string): string {
  const unsupported = new Set<string>();
  const text = visibleLessonText(html, unsupported);
  if (unsupported.size) {
    const references = [...unsupported].join(', ');
    const message = unsupported.size === 1
      ? `unsupported named character reference ${references}. Write the character itself in the UTF-8 lesson page.`
      : `unsupported named character references ${references}. Write the characters themselves in the UTF-8 lesson page.`;
    throw Object.assign(new Error(message), { code: FIT_UNSUPPORTED_REFERENCE });
  }
  return text;
}

function renderRubric(lines: readonly RubricLine[]): string {
  const body = lines.map(({ id, from, text, absence }) => `- ${id} [${from}]${absence ? ' (absence)' : ''} ${text.replace(/\n/g, '\n  ')}`);
  return ['# Lesson fit rubric', '', 'Each line comes from an answer in the opening interview.', '', ...body, ''].join('\n');
}

export function prepareRubric(root: string, subject: Subject): { lines: string[] } | FitRefusal {
  const { page, lines, fit } = fitSnapshot(subject);
  const closed = closedFit(root, subject.abs, fit);
  if (closed) return closed;
  checkedLessonText(page.toString('utf8'));
  const reader = lines.filter(({ by }) => by === 'reader');
  if (!reader.length) return { lines: ['readers: none needed', `fit hash: ${fit}`] };
  const path = rubricPath(subject.workspace, fit);
  const output = rubricOutput(path);
  const text = renderRubric(reader);
  storeRubric(subject.workspace, path, text);
  restartFitReaders(fit, subject.workspace, subject.abs, contentHash(text));
  return { lines: [output, `fit hash: ${fit}`] };
}

function normalizeQuote(text: string): string {
  // The low marks are opening punctuation, outside the initial/final punctuation categories.
  return text.replace(/[‘’‚‛‹›]/gu, "'").replace(/[\p{Pi}\p{Pf}„⹂]/gu, '"')
    .replace(/\\(["'])/g, '$1').replace(/…/g, '...').replace(/\s+/g, ' ').trim();
}
const show = (text: string) => screenText(text, DIAGNOSTIC_MAX);

function classifyReply(reply: FitReply, lines: readonly RubricLine[], pageText: string): ReaderResult {
  const text = reply.text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const firstLine = text[0] ?? '';
  const last = text.at(-1);
  const verdict = last === 'VERDICT: FITS' ? 'FITS' : last === 'VERDICT: MISFIT' ? 'MISFIT' : null;
  if (verdict) text.pop();
  const row: ReaderRow = { agent: reply.agent, lines: [], verdict };
  const agent = screenName(reply.agent);
  const rubric = new Map(lines.map((line) => [line.id, line]));
  const met = new Map<string, string>();
  const misses: string[] = [];
  let invalid = '';
  for (const line of text) {
    const [prefix, id, answer] = ANSWER_STATUS.exec(line) ?? [];
    const [, quote, reason] = prefix ? ANSWER_EVIDENCE.exec(line.slice(prefix.length)) ?? [] : [];
    const criterion = id && rubric.get(id);
    if (!criterion) {
      invalid ||= `invalid answer line - ${show(line)}`;
      continue;
    }
    const label = `${id} [${show(criterion.from)}] ${agent}`;
    if (answer === 'MET' && quote && reason) {
      row.lines.push({ id, answer });
      met.set(id, quote);
      const negative = NEGATIVE_WORDS.exec(reason.replace(QUOTED_PHRASE, '"'))?.[0];
      if (negative) misses.push(`${label}: MET reason contains ${show(negative.toUpperCase())}`);
    } else if (answer === 'MISSED' || answer === 'CANNOT TELL') {
      row.lines.push({ id, answer });
      const details = quote && reason ? ` - "${show(quote)}" - ${show(reason)}` : '';
      misses.push(`${label}: ${answer}${details}`);
    } else {
      invalid ||= `invalid answer line - ${show(line)}`;
    }
  }
  const excerpt = show(firstLine);
  const noAnswers = `reader gave no answer lines${excerpt ? ` - ${excerpt}` : ''}`;
  if (verdict !== 'FITS' || invalid || misses.length) {
    const summary = !row.lines.length ? noAnswers : verdict === 'MISFIT' ? 'reader returned MISFIT'
      : invalid || 'reader did not end with VERDICT: FITS';
    if (!misses.length) misses.push(`${agent}: ${summary}`);
    return { row, kind: 'negative', misses };
  }
  let defect = reply.cut ? 'reply was cut' : met.size ? '' : noAnswers;
  for (const { id, absence } of lines) {
    if (defect) break;
    const quote = met.get(id);
    if (quote === undefined) {
      defect = `missing answer (${id})`;
      break;
    }
    const plain = normalizeQuote(quote);
    if (plain === 'nothing on the page') {
      if (!absence) defect = `MET needs a quoted phrase on this line (${id}) - "${show(quote)}"`;
    } else if (!plain || !pageText.includes(plain)) {
      // Try source markup after checking the literal quote, which can itself be visible page text.
      const shown = normalizeQuote(lessonSourceQuoteText(quote));
      if (!shown || !pageText.includes(shown)) defect = `quoted phrase is absent from the page (${id}) - "${show(quote)}"`;
    }
  }
  return defect ? { row, kind: 'unusable', defect: `${agent}: ${defect}` } : { row, kind: 'positive' };
}

export function recordFit(root: string, subject: Subject, now = new Date()) {
  const { page, files, lines, fit } = fitSnapshot(subject);
  const closed = closedFit(root, subject.abs, fit);
  if (closed) return closed;
  const path = rubricPath(subject.workspace, fit);
  const html = page.toString('utf8');
  const pageText = normalizeQuote(checkedLessonText(html));
  const readerLines = lines.filter(({ by }) => by === 'reader');
  let replies: FitReply[] = [];
  let output = '';
  if (readerLines.length) {
    output = rubricOutput(path);
    const expected = Buffer.from(renderRubric(readerLines));
    const changed = { refusal: ['gate fit: the rubric file was changed or is missing. Run gate rubric again and dispatch new readers.'] };
    if (!rubricMatches(subject.workspace, path, expected)) return changed;
    const stored = fitReplies(fit, subject.workspace, subject.abs, contentHash(expected), now.getTime());
    if (stored.pending) return { refusal: ['gate fit: a reader has not replied yet. Run gate fit again when it has.'] };
    if (stored.rubricChanged) return changed;
    replies = stored.replies;
  }
  const code = decideCodeLines(lines, html, files);
  const readers = replies.map((reply) => classifyReply(reply, readerLines, pageText));
  const misses = [
    ...code.filter(({ met }) => !met).map(({ id }) => `${id} [${show(lines.find((line) => line.id === id)?.from ?? '')}]`),
    ...readers.flatMap((reader) => reader.kind === 'negative' ? reader.misses : []),
  ];
  const positives = new Set(readers.filter(({ kind }) => kind === 'positive').map(({ row }) => row.agent));
  if (!misses.length && readerLines.length && positives.size < REQUIRED_READERS) {
    return { refusal: [
      `gate fit: ${positives.size} of ${REQUIRED_READERS} valid positive reader replies for the current fit hash`,
      ...readers.flatMap((reader) => reader.kind === 'unusable' ? [reader.defect] : []),
      output,
      'Dispatch one more fresh reader with the same three-line prompt and run gate fit again.',
    ] };
  }
  const verdict: Verdict = misses.length ? 'MISFIT' : 'FITS';
  const file = ledgerKey(root, subject.abs);
  appendLedgerRow(root, { ts: now.toISOString(), event: 'fit', file, sha256: contentHash(page), fit, ...(isFormat2(html) ? { inputHash: fit, repairHash: designSnapshot(subject.workspace, relative(subject.workspace, subject.abs).replaceAll('\\', '/')).repairHash } : {}), verdict, code, readers: readers.map(({ row }) => row) });
  let cleanupWarning;
  try { removeRubric(subject.workspace, path); }
  catch (err) { cleanupWarning = `gate fit: could not remove rubric scratch: ${show(err instanceof Error ? err.message : 'unknown error')}`; }
  return { verdict, lines: [`recorded fit ${verdict} for ${screenName(file)} @ ${fit.slice(0, FIT_HASH_DISPLAY_DIGITS)}`, ...misses], cleanupWarning };
}

export function fitStatus(root: string, subject: Subject): { hash: string; verdict: Verdict | null } {
  const hash = fitHash(subject);
  const verdict = recordedFitVerdict(root, subject.abs, hash);
  if (verdict || basename(dirname(subject.abs)) !== 'lessons' || isFormat2(readFileSync(subject.abs, 'utf8'))) return { hash, verdict };
  const baseline = fitSnapshot(subject, undefined, true).fit;
  return { hash: baseline, verdict: recordedFitVerdict(root, subject.abs, baseline) };
}

export function lessonFits(page: string, vaultPath: string): boolean {
  try {
    const subject = fitSubject(page);
    const root = subject && ledgerRoot(subject.abs, vaultPath, { workspaceDir: subject.workspace });
    return Boolean(subject && root && fitStatus(root, subject).verdict === 'FITS');
  } catch { return false; }
}
