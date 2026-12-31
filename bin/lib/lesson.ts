// research-teach lesson parser and the `teach lint` checks for lessons, reference docs and the
// workspace store (spec 12 "Lesson lint"). Pure over files; the verb lives in bin/commands/teach.ts.
import { compareText } from './ordering.ts';
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseFrontmatter } from './frontmatter.ts';
import { matchRows } from './manifest.ts';
import type { buildManifest } from './manifest.ts';
import { checkCitations, extractCitations, SPAN_RE } from './citations.ts';
import { isInside, mayBeInside } from './containment.ts';
import { isFitScratchPath } from './fit-store.ts';
import { traverse } from './graph.ts';
import { extractCites, LESSON_ID_RE, RECORD_ID_RE, FOLLOWUP, CONNECT_LEAD, lessonClass, lessonPage, lessonPathLine, builtLessonPath, DRAFT_PATH_UNASSIGNED, publishedPagePath, LESSONS_DIR, DRAFTS_DIR, lessonBodyAttr, lessonShape, openingTags, parseBlocks, blockSpans, parseQuiz, readPath, attrOf, attrNames, imgAttr, isProject, isReviewLesson, README_SECTIONS, uniq, lessonIdOf, lessonNumberOf, taskBlocksWithVisiblePre, taskRequirementsBlock, visibleLessonText } from './lesson-format.ts';
import { escapeRegExp } from './escape.ts';
import { imageTarget } from './serve-file.ts';
import { findSecrets, lineOf, secretExamples, secretSafe } from './secrets.ts';
import { DECIMAL_RADIX, HEX_RADIX, MIB } from './units.ts';
import { validateEntry, missionPrefs, isReadingCourse, listedPages, KNOWN_TOOLS_HEADING, missionKnownTools, readMissionList } from './teach.ts';
import { answerLengthSpread } from '../../skills/research-teach/assets/quiz.js';
import { checkPinnedScript, labScripts, readLabs, checkLessonLabPin, labSecretValues, lessonLab, LAB_MANIFEST } from './labs.ts';
import { sha256Hex } from './hash.ts';
import { scanCast, PLAYER_FILES, PLAYER_VERSION } from './cast.ts';
import { readBrand, BRAND_DEFAULTS, contrast } from './brand.ts';
import { buildRubric, decideCodeLines, rubricEvidence, taskHints } from './rubric.ts';
import { readRequirements, missingTaskFiles, TASK_EVIDENCE_FILES, TASK_REQUIREMENTS_FILE } from './task-requirements.ts';
import { errorCode, isRecord } from './unknowns.ts';
import { builtPages, courseFindings, pageNumber } from './short-course.ts';
import { bodyText } from './stored-body.ts';
import { lintShortFolder, SHORT_DIR } from './short-lesson.ts';
import { learnerChecks, learnerParts } from './short-advice.ts';
import type { ReadLedger } from './gate-ledger.ts';
import { ledgerReader, ledgerRoot, ledgerRows } from './gate-ledger.ts';
import { teachGate } from './teach-gate.ts';
import type { StoredTexts } from './short-lesson.ts';
import { readEntry, TYPE_FOLDER } from './fsutil.ts';
import { normalizeUrlSafe } from './ids.ts';

export { lessonClass, readPath, CONNECT_LEAD, imageTarget, KNOWN_TOOLS_HEADING, missionKnownTools };

export type Finding = { code: string; file: string; message: string; warning: boolean; ledgerError?: boolean };

type Blocks = ReturnType<typeof parseBlocks>;
type Block = NonNullable<ReturnType<Blocks['get']>>;
type BlockSpan = ReturnType<typeof blockSpans>[number];
type Quiz = ReturnType<typeof parseQuiz>;
type PathLine = NonNullable<ReturnType<typeof readPath>>[number];
type AddFinding = (code: string, message: string, warning?: boolean) => void;
type FindingsForFile = (file: string) => AddFinding;
type LabConfig = { docs: readonly string[]; uses: readonly string[]; bypass: readonly string[] };
type BrandResult = ReturnType<typeof readBrand>;
type LintContext = {
  entries: ReturnType<typeof buildManifest>['entries'];
  schema: Parameters<typeof checkCitations>[2];
  teachSchema: Parameters<typeof validateEntry>[1];
  now: Parameters<typeof checkCitations>[3];
  vaultPath?: string | null | undefined;
  ledger?: ReadLedger;
  lab?: LabConfig | undefined;
  env?: Parameters<typeof labSecretValues>[1] | undefined;
};
type ReplayScan = { files: ReadonlyMap<string, number>; examples: ReadonlySet<string>; paths: Set<string> };
type LabManifest = ReturnType<typeof readLabs> | Error;
type LessonContext = LintContext & { workspaceDir: string; brand?: BrandResult | null | undefined; manifest?: LabManifest | undefined; replayScan?: ReplayScan | undefined };
type ParsedLesson = { blocks: Blocks; quiz: Quiz; cites: string[]; links: string[] };
type LessonClass = NonNullable<ReturnType<typeof lessonClass>>;
type LessonPageInput = ParsedLesson & { raw: string; publishedPath: string; spans: readonly BlockSpan[] };
type LessonShapeChecks = { shape: string; reading: boolean; taught: string[] };
type TaskCheckBlock = { text: string; blockName: string; required: boolean };
type MissionFloor = { knownTerms: Set<string> | null; newTerms: Set<string> | null };
type PathUse = { term: string; via: 'uses' | 'runs' | 'names' };
type PathProposal = PathUse & { after: number; by: PathLine };
type PathEdgeGroup = { line: PathLine; proposals: PathProposal[] };
type CandidateEntry = {
  id: string;
  topics: readonly unknown[];
  type?: unknown;
  title?: unknown;
  summary?: unknown;
  status?: unknown;
};
type CandidateOptions = {
  lines: readonly PathLine[];
  floor: MissionFloor;
  cites: readonly string[];
  manifest: Omit<Parameters<typeof traverse>[0], 'entries'> & { entries: readonly CandidateEntry[] };
  topics: readonly string[];
  aliases?: Readonly<Record<string, unknown>>;
  readBody?: (id: string) => unknown;
};
type CandidateHit = { id: string; type: unknown; title: unknown; queries: string[] };
type CandidateReason = 'uncited' | 'linked';
type Candidate = CandidateHit & { reasons: CandidateReason[] };
type Candidates = {
  poolTopics: [unknown, number][];
  pool: number;
  cited: string[];
  groups: { line: PathLine; candidates: Candidate[] }[];
  noLine: Candidate[];
  uncovered: { term: string; hits: CandidateHit[] }[];
};
type QueryHit = { q: string; body: boolean };
type FigureRect = { x: number; y: number; w: number; h: number };
type ProseMetric = { file: string; block: string; paragraphs: number; sentences: number; avg: number; longest: number };

export const QUIZ_MIN_ITEMS: number = 3;
export const QUIZ_SPREAD_MAX: number = 1.6;
const QUIZ_OPTIONS_MIN = 3;
const QUIZ_OPTIONS_MAX = 4;
const QUIZ_SPREAD_DECIMALS = 2;
const EXAMPLE_PROMPT_LENGTH = 2;
const FIGURE_LABEL_ADVANCE_RATIO = 0.5;
const CENTERED_LABEL_DIVISOR = 2;
const FIGURE_BOX_LABEL_INSET = 4;
const FINDING_EXCERPT_MAX_CHARS = 60;
const PROJECT_PREREQUISITES_MIN = 2;
const CANDIDATE_LINK_DEPTH = 2;
const TOOL_TERM_RANK = 2;
const PROSE_AVERAGE_ROUNDING_SCALE = 10;
const CONTRAST_MIN = 4.5;
const CONTRAST_DECIMALS = 2;
// Figure constants (spec 22 D4): lesson.css sets min-width 27.5rem (440px) so 440 units draw at scale 1.
export const FIGURE_VIEWBOX_MAX: number = 440;
export const FIGURE_LABEL_MIN: number = 14;
export const FIGURE_LABEL_MAX: number = 40;
// Spec 22 D1: a lesson is the frame (prereq optional) around its shape's middle, in this one table.
// D3: a project's scaffold is optional (the mission's first project carries one), so it is not listed.
const FRAME = ['mission', 'sources', 'followup'];
export const SHAPES: Readonly<Partial<Record<string, readonly string[]>>> = {
  concept: ['model', 'fact', 'quiz', 'connect'],
  tool: ['model', 'example', 'complete', 'step'],
  diagnose: ['predict', 'model', 'fact', 'quiz'],
  project: ['step'],
  task: ['model', 'task', 'debrief'],
};
// A lesson with no data-shape is a concept lesson with the list it had before shapes (D0.3); review
// lessons and reference docs keep their own lists.
const UNSHAPED = {
  lesson: [...FRAME, 'model', 'fact', 'example', 'quiz', 'step'],
  review: [...FRAME, 'quiz'],
  reference: ['note', 'sources'],
};
const ASKING_BLOCKS = new Set(['quiz', 'predict', 'connect', 'complete', 'step', 'task']);
const WITHHELD = /<mark\b[^>]*\baria-label\s*=\s*(["'])withheld\1[^>]*>[\s\S]*?<\/mark>/i;

const textOf = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
// Spec 37: the time-relative phrases teach lint warns on (LESSON-FORMAT.md, Prose).
export const TIME_WORDS: string[] = ['currently', 'recently', 'nowadays', 'at the moment', 'as of now', 'as of today'];
const listDir = (dir: string, ext: string) => (existsSync(dir) ? readdirSync(dir).filter((fileName: string) => fileName.endsWith(ext)).sort() : []);

function captured(value: string | undefined, where: string): string {
  if (value === undefined) throw new Error(`${where}: expected a capture`);
  return value;
}

const HREF_VALUE_GROUP = 2;
export function parseLesson(html: string): ParsedLesson {
  const blocks = parseBlocks(html);
  return {
    blocks,
    quiz: parseQuiz(blocks.get('quiz')?.html ?? html),
    cites: extractCites(html),
    links: [...html.matchAll(/\bhref\s*=\s*(["'])(.*?)\1/gi)].map((match: RegExpExecArray) => captured(match[HREF_VALUE_GROUP], 'parseLesson')),
  };
}

// GitHub-style heading slug: lowercase, punctuation other than hyphens dropped, spaces to hyphens.
const slug = (heading: string) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}_\- ]/gu, '').replace(/ /g, '-');

function linkResolves(ws: string, fromDir: string, href: string, currentPage: string) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('#') || href === '') return true;
  const [url] = href.split('?');
  if (url === undefined) throw new Error('linkResolves: expected the URL before the query');
  const [pathPart, frag] = url.split('#');
  if (pathPart === undefined) throw new Error('linkResolves: expected the path before the fragment');
  const target = resolve(fromDir, pathPart);
  if (target === join(ws, 'GLOSSARY.md')) {
    if (!existsSync(target)) return false;
    if (!frag) return true;
    const text = readFileSync(target, 'utf8');
    return [...text.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)].some((match: RegExpExecArray) => slug(captured(match[1], 'linkResolves')) === frag) ||
      new RegExp(`\\bid\\s*=\\s*["']${escapeRegExp(frag)}["']`).test(text);
  }
  const parent = dirname(target);
  if (parent !== join(ws, 'lessons') && parent !== join(ws, 'reference')) return true; // not checked
  return target === currentPage || existsSync(target);
}

function hasQuizOptions(item: unknown): item is Record<string, unknown> & { options: unknown[] } {
  return isRecord(item) && Array.isArray(item.options);
}

function quizFindings(quiz: Quiz, cls: 'lesson' | 'review', ws: string, add: AddFinding) {
  if (quiz.error !== undefined) { add('QUIZ_JSON_INVALID', quiz.error); return; }
  const { items } = quiz;
  if (items.length < QUIZ_MIN_ITEMS) add('QUIZ_TOO_FEW', `quiz has ${items.length} item(s), need at least ${QUIZ_MIN_ITEMS}`);
  items.forEach((it: unknown, itemIndex: number) => {
    if (!hasQuizOptions(it)) throw new Error('quizFindings: expected an item with an options array');
    const options: unknown[] = it.options;
    const correct = it.correct;
    const optionCount = options.length;
    const optionsOk = (optionCount === QUIZ_OPTIONS_MIN || optionCount === QUIZ_OPTIONS_MAX) && options.every((option: unknown) => typeof option === 'string') && options.every((option: string) => option.trim());
    if (!optionsOk) add('QUIZ_OPTION_COUNT', `item ${itemIndex} has ${optionCount} option(s), need ${QUIZ_OPTIONS_MIN} or ${QUIZ_OPTIONS_MAX} non-empty strings`);
    if (!(typeof correct === 'number' && Number.isInteger(correct) && correct >= 0 && correct < optionCount)) add('QUIZ_CORRECT_RANGE', `item ${itemIndex} correct ${JSON.stringify(correct)} is not an option index`);
    if (optionsOk) {
      const spread = answerLengthSpread({ options });
      if (spread > QUIZ_SPREAD_MAX) add('QUIZ_ANSWER_SPREAD', `item ${itemIndex} answer length spread ${spread.toFixed(QUIZ_SPREAD_DECIMALS)} (max ${QUIZ_SPREAD_MAX})`);
    }
    if (!(Array.isArray(it.why) && it.why.length === optionCount && it.why.every((explanation: unknown) => typeof explanation === 'string' && explanation.trim()))) {
      add('QUIZ_WHY_MISSING', `item ${itemIndex} needs one non-empty why per option`);
    }
    if (cls === 'review') {
      if (it.record === undefined || it.record === null || it.record === '') add('QUIZ_RECORD_UNRESOLVED', `item ${itemIndex} has no record`);
      else if (!RECORD_ID_RE.test(String(it.record)) || !existsSync(join(ws, 'learning-records', `${it.record}.md`))) {
        add('QUIZ_RECORD_UNRESOLVED', `item ${itemIndex} record ${it.record} has no learning record`);
      }
    }
  });
}

function quizScriptOffsets(html: string) {
  const offsets = [];
  for (const { name, attrs, offset, complete } of openingTags(html)) {
    if (name === 'script' && complete && attrOf(attrs, 'data-quiz') !== null) offsets.push(offset);
  }
  return offsets;
}

function quizScriptFindings(html: string, spans: readonly BlockSpan[], add: AddFinding) {
  const quiz = spans.find((block: BlockSpan) => block.name === 'quiz');
  const predict = spans.find((block: BlockSpan) => block.name === 'predict');
  if (!quiz && !predict) return;
  const offsets = quizScriptOffsets(html);
  const inside = (offset: number, block: BlockSpan | undefined) => block && block.start <= offset && offset < block.end;
  for (const block of [quiz, predict]) {
    if (!block) continue;
    const count = offsets.filter((offset: number) => inside(offset, block)).length;
    if (count > 1) add('LESSON_QUIZ_SCRIPT_EXTRA', `${block.name} block has ${count} data-quiz scripts; the browser reads them all and the server reads at most one`);
  }
  const outside = offsets.filter((offset: number) => !inside(offset, quiz) && !inside(offset, predict)).length;
  if (outside) add('LESSON_QUIZ_SCRIPT_EXTRA', `${outside} data-quiz script(s) outside the quiz and predict blocks; the browser reads them and the server ignores them`);
}

// --- Scripts that are not the plugin's ---
// Name scripts the learner may want to read before opening the page. Each
// one that is not the plugin's shipped file is named. A lesson may still carry its own scripts.
const SHIPPED_TEACH_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'research-teach');
// The type values a browser runs: none, module, importmap and the JavaScript MIME types of the HTML standard.
const SCRIPT_TYPES = new Set(['', 'module', 'importmap', 'application/ecmascript', 'application/javascript', 'application/x-ecmascript', 'application/x-javascript',
  'text/ecmascript', 'text/javascript', 'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2', 'text/javascript1.3', 'text/javascript1.4', 'text/javascript1.5',
  'text/jscript', 'text/livescript', 'text/x-ecmascript', 'text/x-javascript']);
const ADDRESS_ATTRS = ['href', 'src', 'action', 'formaction', 'xlink:href', 'data'];
const MAX_CODE_POINT = 0x10ffff;
// A browser decodes character references and drops controls and spaces before it reads the scheme.
const scriptAddress = (value: string): boolean => /^javascript:/i.test(value
  .replace(/&#x([0-9a-f]+);?/gi, (_reference: string, hex: string) => String.fromCodePoint(Math.min(Number.parseInt(hex, HEX_RADIX), MAX_CODE_POINT)))
  .replace(/&#(\d+);?/g, (_reference: string, digits: string) => String.fromCodePoint(Math.min(Number.parseInt(digits, DECIMAL_RADIX), MAX_CODE_POINT)))
  .replace(/&(?:Tab|NewLine);/g, '').replace(/&colon;/g, ':')
  .replace(/[\p{Cc} ]/gu, ''));
const OWN_SCRIPT_TAIL = '; read it before you show this page';
const PICTURE_DIRS = ['lessons', 'reference', 'assets'];
const STATIC_DIRS = [...PICTURE_DIRS, 'brand'];
const OTHER_ADDRESS_RE = /^[a-z][a-z0-9+.-]*:|^\/\//i;

function isShippedScript(ws: string, page: string, src: string): boolean {
  const target = imageTarget(ws, dirname(page), src, { bytes: false, dirs: STATIC_DIRS });
  // A path that leaves the workspace, as written or through a link, is named whatever is there.
  if (relative(ws, resolve(ws, target.path)).startsWith('..') || !isInside(ws, join(ws, target.path))) return false;
  // A file the workspace does not hold is not served, so it cannot run.
  if (!existsSync(join(ws, target.path))) return true;
  if (!target.ok) return false;
  try { return readFileSync(join(ws, target.path)).equals(readFileSync(join(SHIPPED_TEACH_DIR, target.path))); } catch { return false; }
}

function ownScriptFindings(html: string, ws: string, page: string, add: AddFinding) {
  const handlers: string[] = [];
  const addresses: string[] = [];
  // One line for each different message, so a page that repeats a script does not repeat the work or the line.
  const said = new Set<string>();
  const warn = (message: string) => {
    if (said.has(message)) return false;
    said.add(message);
    add('WARN_LESSON_OWN_SCRIPT', message + OWN_SCRIPT_TAIL);
    return true;
  };
  const checked = new Map<string, boolean>();
  for (const { name, attrs, complete } of openingTags(html)) {
    if (!complete) continue;
    const names = attrNames(attrs);
    for (const attr of names) if (/^on[a-z]+$/.test(attr)) handlers.push(`${attr} on <${name}>`);
    for (const attr of ADDRESS_ATTRS) if (names.includes(attr) && scriptAddress(attrOf(attrs, attr) ?? '')) addresses.push(`${attr} on <${name}>`);
    if (name === 'base') warn('a <base> element, which changes where the page loads its scripts from');
    if (name === 'iframe' && names.includes('srcdoc')) warn('an <iframe> with srcdoc, whose markup can hold a script');
    if (name !== 'script' || !SCRIPT_TYPES.has((attrOf(attrs, 'type') ?? '').trim().toLowerCase())) continue;
    // The file a script names, without the query or fragment a page can vary to repeat one file.
    const src = (attrOf(attrs, 'src') ?? attrOf(attrs, 'href') ?? attrOf(attrs, 'xlink:href'))?.trim().replace(/[?#].*/s, '');
    if (!src) warn('an inline script');
    else if (OTHER_ADDRESS_RE.test(src)) warn(`script ${src} is loaded from another address`);
    else {
      // One look for each file, however a page spells its path.
      const file = imageTarget(ws, dirname(page), src, { bytes: false, dirs: STATIC_DIRS }).path;
      if (checked.has(file)) continue;
      checked.set(file, isShippedScript(ws, page, src));
      if (checked.get(file) === false) warn(`script ${src} is not the plugin's shipped copy`);
    }
  }
  if (handlers.length) warn(`${handlers.length} event-handler attribute(s), the first ${handlers[0]}`);
  if (addresses.length) warn(`${addresses.length} javascript: address(es), the first ${addresses[0]}`);
}

// --- Floor and path (spec 12, "one new tool or term set per lesson") ---
export const MAX_INTRODUCES: number = 3;

// The mission's Floor: terms they can define, terms they named as new (tools: missionKnownTools).
export function missionFloor(workspaceDir: string): MissionFloor {
  return {
    knownTerms: readMissionList(workspaceDir, /^#{1,6}\s+known terms\b/i, 'whole term'),
    newTerms: readMissionList(workspaceDir, /^#{1,6}\s+new to me\b/i, 'whole term'),
  };
}

const BODY_ATTR_VALUE_GROUP = 2;
const bodyAttrList = (html: string, attr: string) => {
  const match = new RegExp(`<body\\b[^>]*\\b${attr}\\s*=\\s*(["'])([^"']*)\\1`, 'i').exec(html);
  return match ? captured(match[BODY_ATTR_VALUE_GROUP], 'bodyAttrList').split(',').map((term: string) => term.trim().toLowerCase()).filter(Boolean) : [];
};

// Terms declared by `data-introduces` on every lesson numbered at or below `lessonId`.
export function introducedTerms(workspaceDir: string, lessonId: string): Set<string> {
  const out = new Set<string>();
  for (const lessonFile of listDir(join(workspaceDir, 'lessons'), '.html')) {
    const id = lessonIdOf(lessonFile);
    if (!LESSON_ID_RE.test(id) || lessonNumberOf(id) > lessonNumberOf(lessonId)) continue;
    for (const term of bodyAttrList(readFileSync(join(workspaceDir, 'lessons', lessonFile), 'utf8'), 'data-introduces')) out.add(term);
  }
  return out;
}

// Every term the workspace tracks: the Floor's "New to me" plus every lesson's data-introduces.
export function trackedTerms(workspaceDir: string): Set<string> {
  const out = new Set(missionFloor(workspaceDir).newTerms ?? []);
  for (const lessonFile of listDir(join(workspaceDir, 'lessons'), '.html')) {
    if (!LESSON_ID_RE.test(lessonIdOf(lessonFile))) continue;
    for (const term of bodyAttrList(readFileSync(join(workspaceDir, 'lessons', lessonFile), 'utf8'), 'data-introduces')) out.add(term);
  }
  return out;
}

// The prose a term rule reads: every block except sources and followup, with <pre> blocks removed
// (output and YAML name things before the lesson defines them) and the predict and quiz items included.
// With `noCode` (BRAND_VOICE, spec 50 D7) <code> elements are removed too.
function proseOf(blocks: Blocks, quiz: Quiz, noCode: boolean = false) {
  let text = '';
  for (const [name, block] of blocks) {
    if (name === 'sources' || name === 'followup') continue;
    const html = block.html.replace(/<pre\b[\s\S]*?<\/pre>/gi, ' ').replace(/<script\b[\s\S]*?<\/script>/gi, ' ');
    text += ' ' + textOf(noCode ? html.replace(/<code\b[\s\S]*?<\/code>/gi, ' ') : html);
  }
  const predict = blocks.get('predict');
  const items = predict ? parseQuiz(predict.html).items ?? [] : [];
  for (const it of [...items, ...(quiz.items ?? [])]) {
    if (!hasQuizOptions(it)) throw new Error('proseOf: expected an item with an options array');
    const why = it.why;
    const explanations: unknown[] = Array.isArray(why) ? why : [];
    text += ' ' + [it.q, ...(it.options ?? []), ...explanations].join(' ');
  }
  return text;
}

const termRe = (term: string, flags: string = 'iu') => new RegExp(`(^|[^\\p{L}\\p{N}_-])${escapeRegExp(term)}(?![\\p{L}\\p{N}_-])`, flags);

const unescapeHtml = (escaped: string) => escaped.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

const teachesList = (html: string) => (lessonBodyAttr(html, 'data-teaches') ?? '').split(',').map((tool: string) => tool.trim().toLowerCase()).filter(Boolean);

// Tools declared by `data-teaches="a,b"` on the <body> of every lesson numbered at or below `lessonId`.
// A lesson may use the tool it teaches; later lessons inherit it.
export function taughtTools(workspaceDir: string, lessonId: string): Set<string> {
  const out = new Set<string>();
  for (const lessonFile of listDir(join(workspaceDir, 'lessons'), '.html')) {
    const id = lessonIdOf(lessonFile);
    if (!LESSON_ID_RE.test(id) || lessonNumberOf(id) > lessonNumberOf(lessonId)) continue;
    for (const tool of teachesList(readFileSync(join(workspaceDir, 'lessons', lessonFile), 'utf8'))) out.add(tool);
  }
  return out;
}

const preLines = (html: string) => [...html.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi)]
  .flatMap((pre: RegExpExecArray) => unescapeHtml(captured(pre[1], 'preLines').replace(/<[^>]*>/g, '')).split('\n').map((line: string) => line.trim()));
// The commands an example block runs: its `$ ` lines, without the prompt.
const exampleCommands = (blocks: Blocks) => preLines(blocks.get('example')?.html ?? '').filter((line: string) => line.startsWith('$ ')).map((line: string) => line.slice(EXAMPLE_PROMPT_LENGTH).trim());

// The tools a lesson's commands invoke, as a Map of tool -> block name. In `example`, a command is a <pre>
// line starting with `$ `; in `step`, every non-empty, non-comment <pre> line is a command. One tool per
// pipe, `&&` or `;` segment, skipping VAR=value prefixes. Tokens with a path separator are not tools, and the
// workspace's ./check wrapper is none (issue 79 D9).
export function commandTools(blocks: Blocks): Map<string, string> {
  const tools = new Map<string, string>();
  for (const name of ['example', 'step']) {
    const block = blocks.get(name);
    if (!block) continue;
    const lines = name === 'example' ? exampleCommands(blocks) : preLines(block.html).filter((stepLine: string) => stepLine && !stepLine.startsWith('#'));
    for (const line of lines) {
      for (const seg of line.split(/\s\|\s|\s&&\s|\s;\s/)) {
        const words = seg.trim().split(/\s+/).filter((word: string) => word && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
        if (words[0] === './check') continue;
        const tool = words[0]?.replace(/^\.\//, '').toLowerCase();
        if (tool && /^[a-z0-9._-]+$/.test(tool) && !tools.has(tool)) tools.set(tool, name);
      }
    }
  }
  return tools;
}

// Spec 22 D1: the complete block's command, its withheld part as a wildcard, must be one the example ran.
function completeFindings(complete: Block, blocks: Blocks, add: AddFinding) {
  const pre = [...complete.html.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi)].map((match: RegExpExecArray) => captured(match[1], 'completeFindings')).find((html: string) => WITHHELD.test(html));
  const line = unescapeHtml((pre ?? '').replace(WITHHELD, '\0').replace(/<[^>]*>/g, '')).split('\n').map((commandLine: string) => commandLine.trim()).find((commandLine: string) => commandLine.includes('\0'));
  if (line === undefined) { add('LESSON_COMPLETE_NOT_WORKED', 'complete block has no <pre> command with <mark aria-label="withheld">'); return; }
  const cmd = line.replace(/^\$ /, '');
  const re = new RegExp(`^${cmd.split('\0').map(escapeRegExp).join('.+')}$`);
  if (!exampleCommands(blocks).some((command: string) => re.test(command))) add('LESSON_COMPLETE_NOT_WORKED', `complete command "${cmd.replace('\0', '____')}" with the withheld part filled is no command the example block ran`);
}

const PAIR_CONTENT_GROUP = 2;
// Spec 22 D4: advisory checks on each inline <svg> in a <figure>, one finding per code per figure.
// A label's size is the nearest font-size attribute on the <text> or an ancestor; none is unknown and warns.
// Issue #56: a float wraps only the content after it, so a pair puts its figure first; a paragraph-first pair is advisory.
function pairFindings(html: string, add: AddFinding) {
  const late = [...html.matchAll(/<div\b[^>]*\bclass\s*=\s*(["'])pair\1[^>]*>([\s\S]*?)<\/div>/gi)].filter((match: RegExpExecArray) => {
    const inner = captured(match[PAIR_CONTENT_GROUP], 'pairFindings');
    const paragraphAt = inner.search(/<p\b/i);
    const figureAt = inner.search(/<figure\b/i);
    return paragraphAt !== -1 && figureAt !== -1 && paragraphAt < figureAt;
  }).length;
  if (late) add('WARN_PAIR_FIGURE_LAST', `${late} pair(s) put the paragraph before the figure; put the figure first so the text wraps around it on a wide screen`);
}

const SVG_ATTR_VALUE_GROUP = 2;
const VIEWBOX_WIDTH_PART = 2;
const SVG_PAINT_VALUE_GROUP = 2;
// With a brand/ folder (spec 50 D7) a figure colour is the error BRAND_OFF_PALETTE in place of WARN_FIGURE_COLOR.
function figureFindings(html: string, add: AddFinding, branded: boolean) {
  [...html.matchAll(/<figure\b[\s\S]*?<\/figure>/gi)].flatMap((figureMatch: RegExpExecArray) => [...figureMatch[0].matchAll(/<svg\b([^>]*)>([\s\S]*?)<\/svg>/gi)]).forEach((svg: RegExpExecArray, figureIndex: number) => {
    const [, attrs, inner] = svg;
    if (attrs === undefined || inner === undefined) throw new Error('figureFindings: expected SVG attributes and contents');
    const at = (attributes: string, name: string) => new RegExp(`\\s${name}\\s*=\\s*(["'])(.*?)\\1`, 'i').exec(attributes)?.[SVG_ATTR_VALUE_GROUP];
    const float = (literal: string | undefined) => literal === undefined ? NaN : parseFloat(literal);
    const figurePrefix = `figure ${figureIndex + 1}`;
    if (at(attrs, 'width') !== undefined || at(attrs, 'height') !== undefined) add('WARN_FIGURE_FIXED_SIZE', `${figurePrefix}: <svg> has a width or height attribute; size it from viewBox alone`);
    const viewBoxWidth = Number(at(attrs, 'viewBox')?.trim().split(/[\s,]+/)[VIEWBOX_WIDTH_PART]);
    if (viewBoxWidth > FIGURE_VIEWBOX_MAX) add('WARN_FIGURE_VIEWBOX_WIDE', `${figurePrefix}: viewBox width ${viewBoxWidth} (max ${FIGURE_VIEWBOX_MAX})`);
    if (!/\srole\s*=\s*(["'])img\1/i.test(attrs) || !at(attrs, 'aria-label')?.trim()) add('WARN_FIGURE_NO_ALT', `${figurePrefix}: <svg> needs role="img" and an aria-label`);
    const colors = new Set<string>();
    const small = [];
    const long = [];
    const overflow = [];
    let nofill = 0;
    // ponytail: text width is estimated as characters x font size x 0.5 (an average sans-serif advance; 0.55 flagged a label that fits), no font metrics; a real measure needs a renderer.
    const rects = [...inner.matchAll(/<rect\b([^>]*)>/gi)].map((rectMatch: RegExpExecArray) => {
      const rectAttrs = captured(rectMatch[1], 'figureFindings');
      return { x: float(at(rectAttrs, 'x')) || 0, y: float(at(rectAttrs, 'y')) || 0, w: float(at(rectAttrs, 'width')), h: float(at(rectAttrs, 'height')) };
    }).filter((rect: FigureRect) => rect.w > 0 && rect.h > 0);
    const stack = [attrs];
    for (const tagMatch of inner.matchAll(/<(\/?)([a-z][\w:-]*)\b([^>]*?)(\/?)>/gi)) {
      const [, close, tag, tagAttrs, self] = tagMatch;
      if (close) { stack.pop(); continue; }
      if (tag === undefined || tagAttrs === undefined) throw new Error('figureFindings: expected an SVG tag and attributes');
      for (const paintMatch of tagAttrs.matchAll(/\s(?:fill|stroke)\s*=\s*(["'])(.*?)\1/gi)) colors.add(captured(paintMatch[SVG_PAINT_VALUE_GROUP], 'figureFindings'));
      if (tag.toLowerCase() === 'text') {
        if (![tagAttrs, ...stack].some((fillAttrs: string) => at(fillAttrs, 'fill') !== undefined)) nofill++;
        const size = [tagAttrs, ...stack.slice().reverse()].map((sizeAttrs: string) => at(sizeAttrs, 'font-size')).find((sizeValue: string | undefined) => sizeValue !== undefined);
        if (size === undefined || !(parseFloat(size) >= FIGURE_LABEL_MIN)) small.push(size ?? 'unknown');
        const end = inner.indexOf('</text>', tagMatch.index);
        const label = unescapeHtml(textOf(inner.slice(tagMatch.index, end === -1 ? undefined : end)));
        if (label.length > FIGURE_LABEL_MAX) long.push(label.length);
        else {
          const textX = float(at(tagAttrs, 'x')); const textY = float(at(tagAttrs, 'y')); const fontSize = float(size);
          if (Number.isFinite(textX) && Number.isFinite(textY) && Number.isFinite(fontSize)) {
            const labelWidth = label.length * fontSize * FIGURE_LABEL_ADVANCE_RATIO;
            const anchor = [tagAttrs, ...stack.slice().reverse()].map((anchorAttrs: string) => at(anchorAttrs, 'text-anchor')).find((anchorValue: string | undefined) => anchorValue !== undefined);
            const left = anchor === 'middle' ? textX - labelWidth / CENTERED_LABEL_DIVISOR : anchor === 'end' ? textX - labelWidth : textX;
            const box = rects.find((rect: FigureRect) => textX >= rect.x && textX <= rect.x + rect.w && textY >= rect.y && textY <= rect.y + rect.h);
            const [lo, hi]: [number, number] = box ? [box.x + FIGURE_BOX_LABEL_INSET, box.x + box.w - FIGURE_BOX_LABEL_INSET] : [0, viewBoxWidth];
            if (left < lo || left + labelWidth > hi) overflow.push(label);
          }
        }
      }
      if (!self) stack.push(tagAttrs);
    }
    for (const rootPaint of [at(attrs, 'fill'), at(attrs, 'stroke')]) if (rootPaint !== undefined) colors.add(rootPaint);
    const bad = [...colors].filter((paint: string) => !/^\s*(currentColor|none|var\(--muted\))\s*$/i.test(paint));
    if (bad.length) add(branded ? 'BRAND_OFF_PALETTE' : 'WARN_FIGURE_COLOR', `${figurePrefix}: fill or stroke ${bad.join(', ')}; use currentColor, none or var(--muted)`);
    if (nofill) add('WARN_FIGURE_TEXT_NO_FILL', `${figurePrefix}: ${nofill} label(s) with no fill on the <text> or an ancestor in the <svg>; set fill="currentColor" so the label follows the theme`);
    if (small.length) add('WARN_FIGURE_LABEL_SMALL', `${figurePrefix}: ${small.length} label(s) under ${FIGURE_LABEL_MIN} units or of unknown size (${[...new Set(small)].join(', ')})`);
    if (overflow.length) add('WARN_FIGURE_TEXT_OVERFLOW', `${figurePrefix}: ${overflow.length} label(s) estimated wider than the shape holding them (${overflow.map((label: string) => `"${label}"`).join(', ')}); widen the box, shorten the label or break the line`);
    if (long.length) add('WARN_FIGURE_LABEL_LONG', `${figurePrefix}: ${long.length} label(s) over ${FIGURE_LABEL_MAX} characters (longest ${Math.max(...long)}); a label names, the paragraph explains`);
  });
}

// Issue #58: each <img>, in page order. An error when alt is empty or missing, when no <figcaption> sits in its
// enclosing <figure> (none at all counts), or when src (resolved as `teach serve` does) is no file under lessons/, reference/ or assets/;
// advisory when the data-block holding it has no data-cite (an image in no block warns).
// ponytail: the block is found by its html containing the tag text, so an identical <img> tag in a cited and an uncited block is silent;
// a commented-out <figcaption> counts as a caption. Upgrade to offsets from parseBlocks and a comment strip if either bites.
function imageFindings(html: string, blocks: Blocks, ws: string, fromDir: string, add: AddFinding) {
  const figures = [...html.matchAll(/<figure\b[\s\S]*?<\/figure>/gi)].map((match: RegExpExecArray) => ({ at: match.index, end: match.index + match[0].length, cap: /<figcaption\b/i.test(match[0]) }));
  [...html.matchAll(/<img\b([^>]*)>/gi)].forEach((imageMatch: RegExpExecArray, imageIndex: number) => {
    const attrs = captured(imageMatch[1], 'imageFindings');
    const at = (name: string) => imgAttr(attrs, name);
    const imagePrefix = `image ${imageIndex + 1}`;
    if (!at('alt')?.trim()) add('LESSON_IMG_NO_ALT', `${imagePrefix}: <img> has an empty or missing alt; describe what is visible`);
    if (!figures.some((figure: { at: number; end: number; cap: boolean }) => figure.at < imageMatch.index && imageMatch.index < figure.end && figure.cap)) add('LESSON_IMG_NO_CAPTION', `${imagePrefix}: no <figcaption> in the <figure> holding the <img>`);
    const src = at('src') ?? '';
    const target = imageTarget(ws, fromDir, src, { bytes: false, dirs: PICTURE_DIRS });
    let served = target.ok;
    if (served) try { accessSync(join(ws, target.path), constants.R_OK); } catch { served = false; } // teach serve answers 404 for a file it cannot read
    if (!served) add('LESSON_IMG_MISSING', `${imagePrefix}: src ${src} is no file under lessons/, reference/ or assets/ that teach serve returns`);
    if (![...blocks.values()].some((block: Block) => block.html.includes(imageMatch[0]) && /\bdata-cite\s*=/i.test(block.html))) add('WARN_IMG_UNCITED', `${imagePrefix}: no data-cite in the block holding the <img>`);
  });
}

// Issue 65: each element carrying data-cast (a replay). Its cast must be a file under assets/ that teach serve returns
// (LESSON_CAST_MISSING), parse (LESSON_CAST_INVALID) and match none of the scan's token shapes (LESSON_CAST_SECRET), and
// the element must be followed, after whitespace only, by its transcript in a <pre> (LESSON_CAST_TRANSCRIPT_MISSING).
function castFindings(html: string, ws: string, fromDir: string, add: AddFinding, scan?: ReplayScan) {
  let replayCount = 0;
  let afterReplay = 0;
  for (const { name, attrs, offset, end, complete } of openingTags(html)) {
    if (offset < afterReplay || !complete) continue;
    const cast = attrOf(attrs, 'data-cast');
    if (cast === null) continue;
    const close = new RegExp(`</${escapeRegExp(name)}>\\s*(<pre\\b)?`, 'gi');
    close.lastIndex = end;
    const closing = close.exec(html);
    if (!closing) continue;
    afterReplay = close.lastIndex;
    const replayPrefix = `replay ${++replayCount}`;
    if (!closing[1]) add('LESSON_CAST_TRANSCRIPT_MISSING', `${replayPrefix}: no <pre> transcript right after the element naming ${cast}`);
    const target = imageTarget(ws, fromDir, cast, { bytes: false, dirs: PICTURE_DIRS });
    if (scan && target.ok && target.path.startsWith('assets/')
      && overSecretCap(scan.files.get(target.path) ?? statSync(join(ws, target.path), { throwIfNoEntry: false })?.size)) continue;
    const castTarget = imageTarget(ws, fromDir, cast, { dirs: PICTURE_DIRS });
    if (!castTarget.ok || !castTarget.path.startsWith('assets/')) { add('LESSON_CAST_MISSING', `${replayPrefix}: data-cast ${cast} is no file under assets/ that teach serve returns`); continue; }
    if (castTarget.body === undefined) throw new Error('castFindings: expected the served cast body');
    scan?.paths.add(castTarget.path);
    let hits;
    try { hits = scanCast(castTarget.body.toString('utf8'), [], scan?.examples); }
    catch { add('LESSON_CAST_INVALID', `${replayPrefix}: ${castTarget.path} is not an asciicast v2 or v3 file`); continue; }
    for (const hit of hits) add('LESSON_CAST_SECRET', `${replayPrefix}: ${castTarget.path} matches ${hit.kind} at ${hit.at === 'header' ? 'the header' : `event ${hit.at}`}; record it again with the value masked`);
  }
}

// Issue 4 (spec 46 D3 rule 2): the Checked task section's read-only verbs per tool (a two-word entry is the
// verb and the next word), its deny list of first words, and the flags whose value precedes the verb.
const TASK_READ_ONLY: Partial<Record<string, string[]>> = {
  kubectl: ['get', 'describe', 'wait', 'logs', 'top', 'events', 'explain', 'diff', 'version', 'api-resources', 'api-versions', 'cluster-info',
    'auth can-i', 'config view', 'config current-context', 'config get-contexts', 'rollout status', 'rollout history', 'kustomize'],
  docker: ['ps', 'inspect', 'logs', 'images', 'version', 'info', 'port', 'top', 'diff', 'stats', 'network ls', 'network inspect', 'volume ls', 'volume inspect'],
  kind: ['get', 'version'],
};
const TASK_DENY = ['rm', 'mv', 'cp', 'tee', 'sed', 'mkdir', 'touch', 'chmod', 'chown'];
const TASK_VALUE_FLAGS = ['-n', '--namespace', '--context', '--kubeconfig', '--host', '-o', '--output'];

// The offending word of a checker line, or undefined: a disallowed tool verb names the tool, a denied first
// word names itself, a redirect to a file names `>`. Quoted strings read as `""`, so a `|`, `;` or `>` inside one
// splits or redirects nothing. Blind to $(...), [[ a > b ]], heredocs and called scripts.
const blankQuotes = (line: string) => line.replace(/"[^"]*"|'[^']*'/g, '""');
function checkMutates(line: string): string | undefined {
  for (const seg of blankQuotes(line).split(/\|\|?|&&|;/)) {
    const words = seg.trim().split(/\s+/).filter((token: string) => token && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token));
    while (words[0] !== undefined && ['sudo', 'timeout', 'time', 'if', '!', 'then', 'do', 'else'].includes(words[0])) {
      if (words.shift() !== 'timeout') continue;
      while (words[0]?.startsWith('-')) {
        const flag = words.shift();
        if (flag !== undefined && ['-s', '-k', '--signal', '--kill-after'].includes(flag)) words.shift();
      }
      words.shift(); // the duration
    }
    const [word, ...rest] = words;
    const allowed = word !== undefined && Object.hasOwn(TASK_READ_ONLY, word) ? TASK_READ_ONLY[word] : undefined;
    if (allowed) {
      const i = rest.findIndex((argument: string, j: number) => {
        const prev = rest[j - 1];
        return !argument.startsWith('-') && (prev === undefined || !TASK_VALUE_FLAGS.includes(prev));
      });
      if (i < 0 || !allowed.some((verb: string) => verb === rest.slice(i, i + verb.split(' ').length).join(' '))) return word;
    }
    if (word !== undefined && TASK_DENY.includes(word)) return word;
    if (/>>?(?!&|>|\s*\/dev\/null\b)/.test(seg)) return '>';
  }
  return undefined;
}

// Issue 60: with the binding's `lab` block, each `.sh` under labs/, evidence/ and lessons/ is on the lab when a
// non-comment, non-echo line holds a `uses` string (raw line, since a library is sourced through a quoted path);
// else the first non-comment line holding a `bypass` string (quoted strings read as empty) is one advisory finding,
// unless evidence/NNNN/PLAN.md (NNNN from evidence/NNNN/ or lessons/files/NNNN-) has an `own environment: <reason>` line.
// Reads each line as written: a quoted `bypass` string is blanked, an unquoted $(...) and a heredoc body are
// read as lines, and a called script counts only when it is itself a .sh under the three trees.
function lintLab(ws: string, lab: LabConfig): Finding[] {
  const findings: Finding[] = [];
  for (const dir of ['labs', 'evidence', 'lessons']) {
    if (!existsSync(join(ws, dir))) continue;
    for (const rel of readdirSync(join(ws, dir), { recursive: true, encoding: 'utf8' }).filter((relPath: string) => relPath.endsWith('.sh') && statSync(join(ws, dir, relPath), { throwIfNoEntry: false })?.isFile()).sort()) {
      const file = `${dir}/${rel.split(/[\\/]/).join('/')}`;
      if (isFitScratchPath(dirname(realpathSync.native(join(ws, file))))) continue;
      const lines = readFileSync(join(ws, file), 'utf8').split(/\r?\n/).map((rawLine: string, i: number): [number, string] => [i + 1, rawLine]).filter(([, numberedLine]: [number, string]) => numberedLine.trim() && !numberedLine.trim().startsWith('#'));
      if (lines.some(([, scriptLine]: [number, string]) => !/^\s*echo\b/.test(scriptLine) && lab.uses.some((use: string) => scriptLine.includes(use)))) continue;
      const hit = lines.flatMap(([lineNumber, bypassLine]: [number, string]) => lab.bypass.filter((marker: string) => blankQuotes(bypassLine).includes(marker)).map((marker: string): [number, string] => [lineNumber, marker]))[0];
      if (!hit) continue;
      const lessonNumber = file.match(/^(?:evidence\/|lessons\/files\/)(\d{4})[\/-]/)?.[1];
      const plan = lessonNumber && join(ws, 'evidence', lessonNumber, 'PLAN.md');
      if (plan && existsSync(plan) && /^own environment:[ \t]*\S/m.test(readFileSync(plan, 'utf8'))) continue;
      findings.push({ code: 'WARN_LAB_BYPASSED', file, message: `line ${hit[0]}: ${hit[1]}; the binding's lab is ${lab.docs[0]}`, warning: true });
    }
  }
  return findings;
}

// Spec 49 D3: labs/labs.json, never run. LAB_MANIFEST_INVALID per problem readLabs reports; else for each script the
// manifest names, LAB_SCRIPT_NOT_RUNNABLE (no owner executable bit, or no #! first line) and LAB_HASH_MISMATCH.
function lintLabManifest(ws: string, manifest: LabManifest): Finding[] {
  const findings: Finding[] = [];
  const add = (code: string, message: string) => findings.push({ code, file: LAB_MANIFEST, message, warning: false });
  if (manifest instanceof Error) {
    const problems: unknown[] = errorCode(manifest) === 'LAB_MANIFEST_INVALID' && isRecord(manifest) && Array.isArray(manifest.problems)
      ? manifest.problems : [manifest.message];
    for (const problem of problems) if (typeof problem === 'string') add('LAB_MANIFEST_INVALID', problem);
    return findings;
  }
  const seen = new Set<string>();
  for (const lab of Object.values(manifest.labs)) {
    for (const scriptPin of labScripts(lab)) {
      if (seen.has(`${scriptPin.script}\0${scriptPin.sha256}`)) continue;
      seen.add(`${scriptPin.script}\0${scriptPin.sha256}`);
      const script = checkPinnedScript(ws, scriptPin);
      if (script === null) { add('LAB_HASH_MISMATCH', `${scriptPin.script} cannot be read`); continue; }
      if (!script.ownerExecutable) add('LAB_SCRIPT_NOT_RUNNABLE', `${scriptPin.script} has no owner executable bit`);
      if (!script.hasShebang) add('LAB_SCRIPT_NOT_RUNNABLE', `${scriptPin.script} does not start with #!`);
      if (!script.matchesPin) add('LAB_HASH_MISMATCH', `${scriptPin.script} changed: read the change, then copy sha256 ${script.hash} into labs.json`);
    }
  }
  return findings;
}

// Spec 49 D3: a lesson's lab section. LAB_SECTION_DUPLICATE and LAB_OUTPUT_MISSING always; with a valid manifest,
// LAB_UNKNOWN, LAB_PIN_STALE and, for the checked-task shapes, LAB_VERIFY_MISSING.
const LAB_OPEN_RE = /<[a-z][a-z0-9]*\b[^>]*\bdata-block\s*=\s*(["'])lab\1[^>]*>/i;
const checkedTaskShape = (shape: string) => shape === 'task' || shape === 'project';

function labSectionFindings(ws: string, raw: string, blocks: Blocks, shape: string, ctx: LessonContext, add: AddFinding) {
  const opens = (raw.match(new RegExp(LAB_OPEN_RE.source, 'gi')) ?? []).length;
  if (opens > 1) add('LAB_SECTION_DUPLICATE', `${opens} opening tags whose data-block is lab; a lesson has one lab section`);
  if ([...raw.matchAll(/<!--[\s\S]*?-->/g)].some((match: RegExpExecArray) => LAB_OPEN_RE.test(match[0]))) add('LAB_SECTION_DUPLICATE', 'a lab section inside an HTML comment');
  const section = blocks.get('lab');
  if (!section) return;
  if (shape !== 'task' && !/<pre\b/i.test(section.html)) add('LAB_OUTPUT_MISSING', "lab section has no <pre> of the author's run");
  if (!extractCites(section.html).some((cite: string) => ctx.entries.find((entry: LintContext['entries'][number]) => entry.id === cite)?.type === 'experiment')) add('LAB_OUTPUT_MISSING', 'lab section cites no experiment entry');
  const manifest = ctx.manifest ?? readLabManifest(ws);
  if (manifest instanceof Error) return; // LAB_MANIFEST_INVALID says why
  const { labs } = manifest;
  const labRef = lessonLab(raw);
  if (labRef === null) throw new Error('labSectionFindings: expected a lab section');
  if (!labRef.id) { add('LAB_UNKNOWN', 'lab section has no data-lab'); return; }
  if (!Object.hasOwn(labs, labRef.id)) { add('LAB_UNKNOWN', `data-lab ${labRef.id} is not in ${LAB_MANIFEST}`); return; }
  const lab = labs[labRef.id];
  if (lab === undefined) throw new Error('labSectionFindings: expected an own lab entry');
  const { pin, matchesPin } = checkLessonLabPin(labRef.id, lab, labRef.pin);
  if (labRef.pin === null) add('LAB_PIN_STALE', `lab section has no lab-pin element; the lab's pin is ${pin}`);
  else if (!matchesPin) add('LAB_PIN_STALE', `the stored pin is ${labRef.pin}; the lab's pin is ${pin}`);
  if (checkedTaskShape(shape) && !lab.verify) add('LAB_VERIFY_MISSING', `lab ${labRef.id} has no verify; a ${shape} lesson's lab needs one`);
}

function taskBlockFindings(spans: readonly BlockSpan[], add: AddFinding) {
  const task = spans.find(({ name }) => name === 'task');
  if (!task) return;
  const debrief = spans.find(({ name }) => name === 'debrief');
  if (debrief && debrief.start < task.start) add('LESSON_TASK_ORDER', 'debrief stands before task');
  const lab = spans.find(({ name }) => name === 'lab');
  if (lab && lab.offset < task.end) add('LESSON_TASK_ORDER', 'lab stands before task');
  if (lab && debrief && lab.end > debrief.offset) add('LESSON_TASK_ORDER', 'lab stands after debrief');
  const solutions = [...openingTags(task.html)].filter(({ name, attrs, complete }) =>
    name === 'details' && complete && attrOf(attrs, 'data-solution') !== null);
  if (solutions.length !== 1 || solutions.some(({ attrs }) => attrOf(attrs, 'open') !== null)) {
    add('LESSON_TASK_SOLUTION', 'task needs exactly one closed <details data-solution>');
  }
  for (const id of taskHints(task.html).invalid) add('LESSON_TASK_SOLUTION', `task hint ${id} is open or repeated`);
}

const SOURCE_LINK_CITE_GROUP = 2;
const SOURCE_LINK_NUMBER_GROUP = 3;
const STYLE_VALUE_GROUP = 2;
function readLessonPage(filePath: string): LessonPageInput {
  const raw = readFileSync(filePath, 'utf8');
  const publishedPath = publishedPagePath(filePath);
  const parsed = parseLesson(raw);
  return { ...parsed, raw, publishedPath, spans: blockSpans(raw) };
}

function repeatedBlockFindings(spans: readonly BlockSpan[], add: AddFinding): void {
  const occurrences = new Map<string, number>();
  for (const { name } of spans) occurrences.set(name, (occurrences.get(name) ?? 0) + 1);
  for (const [name, count] of occurrences) if (count > 1) add('LESSON_BLOCK_REPEATED', `block ${name} occurs ${count} times`);
}

function shapeFindings({ raw, blocks }: LessonPageInput, pageClass: LessonClass, workspaceDir: string, add: AddFinding): LessonShapeChecks {
  const shape = pageClass === 'lesson' ? (lessonShape(raw) ?? '') : '';
  const shaped = Object.hasOwn(SHAPES, shape);
  if (shape && !shaped) add('LESSON_SHAPE_UNKNOWN', `data-shape ${shape} is not one of ${Object.keys(SHAPES).join(', ')}`);
  const middle = shaped ? SHAPES[shape] : undefined;
  if (shaped && middle === undefined) throw new Error('lintLesson: expected blocks for an own shape');
  const shapeRequired = middle ? [...FRAME, ...middle] : shape ? FRAME : UNSHAPED[pageClass];
  const reading = pageClass !== 'reference' && isReadingCourse(workspaceDir);
  const required = reading ? shapeRequired.filter((name) => !ASKING_BLOCKS.has(name)) : shapeRequired;
  for (const blockName of required) if (!blocks.has(blockName)) add('LESSON_SHAPE_BLOCK_MISSING', `missing block: ${blockName}${shape ? ` (shape ${shape})` : ''}`);
  const taught = teachesList(raw);
  if (shaped && shape !== 'task' && (shape === 'tool') !== (taught.length > 0)) add('LESSON_SHAPE_MISMATCH', shape === 'tool' ? 'shape tool needs data-teaches naming the tool it teaches' : `shape ${shape} carries data-teaches; only a tool or task lesson does`);
  return { shape, reading, taught };
}

function exerciseBlockFindings({ raw, blocks, spans }: LessonPageInput, shape: string, add: AddFinding): void {
  if (shape === 'task') {
    for (const name of taskBlocksWithVisiblePre(raw, spans)) add('LESSON_TASK_COMMAND', `${name} has a visible <pre>`);
    taskBlockFindings(spans, add);
  }
  const complete = blocks.get('complete');
  if (complete) completeFindings(complete, blocks, add);
  const predict = blocks.get('predict');
  if (predict) {
    const predictionQuiz = parseQuiz(predict.html);
    if (!/<pre\b/i.test(predict.html) || predictionQuiz.error !== undefined || predictionQuiz.items.length !== 1) add('LESSON_PREDICT_INVALID', `predict block needs one <pre> output and a data-quiz with one item${predictionQuiz.error ? ` (${predictionQuiz.error})` : ''}`);
  }
}

function followupAndConnectFindings(blocks: Blocks, add: AddFinding): void {
  const followup = blocks.get('followup');
  if (followup && !textOf(followup.html).includes(FOLLOWUP)) add('LESSON_FOLLOWUP_MISSING', `followup block lacks: ${FOLLOWUP}`);
  const connect = blocks.get('connect');
  if (connect && !textOf(connect.html).startsWith(CONNECT_LEAD)) add('WARN_CONNECT_LEAD', `connect block does not open with: ${CONNECT_LEAD}`);
}

const paragraphs = (html: string): IterableIterator<RegExpExecArray> => html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi);

function claimCitationFindings(blocks: Blocks, pageClass: LessonClass, add: AddFinding): void {
  const fact = blocks.get('fact');
  if (fact) {
    [...paragraphs(fact.html)].forEach((factMatch: RegExpExecArray, i: number) => {
      const paragraph = captured(factMatch[1], 'lintLesson');
      if (!/<a\b[^>]*\bdata-cite\s*=/i.test(paragraph)) add('LESSON_CLAIM_UNCITED', `fact paragraph ${i} has no data-cite: ${textOf(paragraph).slice(0, FINDING_EXCERPT_MAX_CHARS)}`);
    });
  }
  const note = blocks.get('note');
  if (pageClass === 'reference' && note && !/\bdata-cite\s*=/i.test(note.attrs)) add('LESSON_CLAIM_UNCITED', 'note block has no data-cite');
}

function timeWordFindings(blocks: Blocks, add: AddFinding): void {
  // Spec 37: a time-relative word asserts currency the vault already carries as last_verified. Advisory;
  // a quoted source sentence may hold one. <pre> and <code> are excluded; one warning per paragraph.
  for (const [name, proseBlock] of blocks) {
    if (name === 'sources') continue;
    [...paragraphs(proseBlock.html)].forEach((proseMatch: RegExpExecArray, i: number) => {
      const text = textOf(captured(proseMatch[1], 'lintLesson').replace(/<pre\b[\s\S]*?<\/pre>/gi, ' ').replace(/<code\b[\s\S]*?<\/code>/gi, ' '));
      const hit = TIME_WORDS.find((timeWord: string) => new RegExp(`(^|[^\\p{L}\\p{N}])${timeWord}(?![\\p{L}\\p{N}])`, 'iu').test(text));
      if (hit) add('WARN_LESSON_TIME_WORD', `${name} paragraph ${i} says "${hit}": ${text.slice(0, FINDING_EXCERPT_MAX_CHARS)}; take a version or date from the cited entry instead`);
    });
  }
}

function vaultCitationFindings(cites: readonly string[], { entries, schema, now }: Pick<LintContext, 'entries' | 'schema' | 'now'>, add: AddFinding): void {
  // Stale and superseded entries resolve; freshness is the claims gate's job.
  for (const citationCheck of checkCitations(cites.map((value: string) => ({ type: 'id', value })), entries, schema, now)) {
    if (citationCheck.status === 'uncovered') add('LESSON_CITE_UNRESOLVED', `data-cite ${citationCheck.value} has no vault entry`);
  }
}

function sourceNumberFindings(blocks: Blocks, add: AddFinding): string[] {
  // Spec 22 D6.3: an authored [n] is the cited id's position in the sources list, as teach serve numbers it.
  const sourceOrder = extractCites(blocks.get('sources')?.html ?? '');
  for (const [name, citedBlock] of blocks) {
    if (name === 'sources') continue;
    for (const sourceMatch of citedBlock.html.matchAll(/<a\b[^>]*\bdata-cite\s*=\s*(["'])([^"']+)\1[^>]*>\s*\[(\d+)\]\s*<\/a>/gi)) {
      const cite = captured(sourceMatch[SOURCE_LINK_CITE_GROUP], 'lintLesson');
      const sourceNumber = captured(sourceMatch[SOURCE_LINK_NUMBER_GROUP], 'lintLesson');
      const sourceIndex = sourceOrder.indexOf(cite);
      const sourceIsAbsent = sourceIndex === -1;
      const writtenNumber = Number(sourceNumber);
      if (sourceIsAbsent || writtenNumber !== sourceIndex + 1) {
        const sourceDescription = sourceIsAbsent ? 'not' : `source ${sourceIndex + 1}`;
        add('LESSON_CITE_NUMBER', `data-cite ${cite} is numbered [${sourceNumber}] but is ${sourceDescription} in the sources list`);
      }
    }
  }
  return sourceOrder;
}

function pageBrandFindings({ raw, blocks, quiz }: LessonPageInput, pageClass: LessonClass, brand: BrandResult, add: AddFinding): void {
  // Spec 50 D7: a colour literal in a style attribute or in a <style> element's declaration blocks (not its selectors).
  const styles = [...raw.matchAll(/\sstyle\s*=\s*(["'])(.*?)\1/gis)].map((attributeMatch: RegExpExecArray) => captured(attributeMatch[STYLE_VALUE_GROUP], 'lintLesson'))
    .concat([...raw.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].flatMap((styleMatch: RegExpExecArray) => [...captured(styleMatch[1], 'lintLesson').matchAll(/\{([^{}]*)\}/g)].map((declarationMatch: RegExpExecArray) => captured(declarationMatch[1], 'lintLesson'))));
  const colours = new Set(styles.flatMap((style: string) => style.match(/(?<!&)#[0-9a-f]{3,8}(?![\w-])|\b(?:rgb|hsl)a?\([^)]*\)/gi) ?? []));
  for (const colour of colours) add('BRAND_OFF_PALETTE', `colour ${colour} in a style attribute or <style> element; use a var(--token) the brand sets`);
  if (pageClass !== 'reference' && brand.brand?.voice) {
    const prose = proseOf(blocks, quiz, true);
    for (const { term, use } of brand.brand.voice.avoid) {
      if (termRe(term, 'u').test(prose)) add('BRAND_VOICE', `uses "${term}"${use !== undefined ? `; use "${use}"` : ''} (brand voice.avoid)`);
    }
  }
}

function linkFindings(links: readonly string[], workspaceDir: string, publishedPath: string, add: AddFinding): void {
  for (const href of new Set(links)) {
    if (!linkResolves(workspaceDir, dirname(publishedPath), href, publishedPath)) add('LESSON_LINK_DANGLING', `href ${href} does not resolve`);
  }
}

function modelFindings(model: Block, entries: LintContext['entries'], add: AddFinding): void {
  if (!/\bdata-cite\s*=/i.test(model.html)) add('LESSON_CLAIM_UNCITED', 'model block has no data-cite');
  if (!/<figure\b/i.test(model.html) && !/\bdata-no-figure\b/i.test(model.attrs)) add('LESSON_MODEL_NO_FIGURE', 'model block has no <figure> (add a diagram, or data-no-figure with a reason in PLAN.md)');
  const types = new Set(extractCites(model.html).map((cite: string) => entries.find((entry: LintContext['entries'][number]) => entry.id === cite)?.type).filter(Boolean));
  if (types.size && [...types].every((entryType: unknown) => entryType === 'experiment' || entryType === 'snippet')) add('WARN_MODEL_LAB_ONLY', 'model block cites only experiment or snippet entries; a model is a "the docs say" claim, cite a source or note');
}

function definitionFindings(raw: string, add: AddFinding): string[] {
  const introduces = bodyAttrList(raw, 'data-introduces');
  if (introduces.length > MAX_INTRODUCES) add('LESSON_INTRODUCES_TOO_MANY', `data-introduces names ${introduces.length} terms (max ${MAX_INTRODUCES})`);
  const definitions = [...raw.matchAll(/<dfn\b[^>]*>([\s\S]*?)<\/dfn>/gi)].map((definitionMatch: RegExpExecArray) => textOf(captured(definitionMatch[1], 'lintLesson')).toLowerCase());
  for (const introducedTerm of introduces) if (!definitions.includes(introducedTerm)) add('LESSON_DFN_MISSING', `data-introduces names ${introducedTerm} but no <dfn>${introducedTerm}</dfn> defines it`);
  return introduces;
}

function termFindings({ blocks, quiz }: ParsedLesson, workspaceDir: string, lessonId: string, introduces: readonly string[], add: AddFinding): void {
  const floor = missionFloor(workspaceDir);
  if (floor.newTerms !== null || floor.knownTerms !== null) {
    const allowed = new Set([...(floor.knownTerms ?? []), ...introducedTerms(workspaceDir, lessonId), ...introduces]);
    const prose = proseOf(blocks, quiz);
    for (const trackedTerm of trackedTerms(workspaceDir)) {
      if (!allowed.has(trackedTerm) && termRe(trackedTerm).test(prose)) add('LESSON_TERM_NOT_INTRODUCED', `uses the term "${trackedTerm}" before this or an earlier lesson introduces it (data-introduces) and it is not in the Floor's known terms`);
    }
  }
}

function pathAssignmentFindings(raw: string, filePath: string, workspaceDir: string, lessonId: string, introduces: readonly string[], taught: readonly string[], add: AddFinding): void {
  const line = lessonPathLine(workspaceDir, lessonId);
  const draft = lessonPage(filePath)?.draft;
  if (!line && draft) add('LESSON_PATH_UNASSIGNED', DRAFT_PATH_UNASSIGNED);
  if (line) {
    const evidence = rubricEvidence(workspaceDir, lessonId);
    const rubric = buildRubric(workspaceDir, line, evidence);
    for (const { id: rubricId, met } of decideCodeLines(rubric, raw, evidence)) {
      if (!met) add('LESSON_RUBRIC_UNMET', `${rubricId} [${rubric.find(({ id: lineId }) => lineId === rubricId)?.from ?? ''}]`, !draft);
    }
    const sameTerms = (firstTerms: readonly string[], secondTerms: readonly string[]) => firstTerms.length === secondTerms.length && firstTerms.every((term: string) => secondTerms.includes(term));
    if (!sameTerms(line.terms, introduces) || (line.tool ?? null) !== (taught[0] ?? null)) add('LESSON_PATH_MISMATCH', `PATH.md line ${line.n} says terms: ${line.terms.join(', ') || 'none'}; tool: ${line.tool ?? 'none'}, the lesson declares data-introduces ${introduces.join(', ') || 'none'}; data-teaches ${taught.join(', ') || 'none'}`);
  }
}

function commandToolFindings(blocks: Blocks, workspaceDir: string, lessonId: string, taught: readonly string[], add: AddFinding): void {
  const usedTools = commandTools(blocks);
  if (usedTools.size) {
    const known = missionKnownTools(workspaceDir);
    if (known === null) add('WARN_MISSION_KNOWN_TOOLS_MISSING', 'MISSION.md has no "Known tools" section, so LESSON_TOOL_NOT_INTRODUCED cannot run');
    else {
      const availableTools = new Set([...taughtTools(workspaceDir, lessonId), ...taught]);
      for (const [tool, block] of usedTools) {
        if (!known.has(tool) && !availableTools.has(tool)) add('LESSON_TOOL_NOT_INTRODUCED', `${block} runs ${tool}, which is neither in MISSION.md "Known tools" nor taught by this or an earlier lesson (data-teaches)`);
      }
    }
  }
}

// Spec 22 D2: a lesson that declares data-shape postdates the Elements part, so its plan must carry one.
function planFindings(workspaceDir: string, filePath: string, shape: string, add: AddFinding): void {
  const evidenceDir = join(workspaceDir, 'evidence', lessonNumberOf(basename(filePath)));
  const plan = join(evidenceDir, 'PLAN.md');
  if (!existsSync(evidenceDir)) add('WARN_EVIDENCE_FOLDER_MISSING', `no evidence/${basename(evidenceDir)}/ folder (lesson predates plan-before-probe)`);
  else if (!existsSync(plan)) add('EVIDENCE_PLAN_MISSING', `evidence/${basename(evidenceDir)}/ has no PLAN.md`);
  else if (shape && !/^#{1,6}\s+elements\b/im.test(readFileSync(plan, 'utf8'))) add('LESSON_PLAN_NO_ELEMENTS', `evidence/${basename(evidenceDir)}/PLAN.md has no Elements part`);
}

function taskRequirementFindings(workspaceDir: string, lessonNumber: string, publishedPath: string, entries: LintContext['entries'], checkBlock: TaskCheckBlock, add: AddFinding, addForFile: FindingsForFile): void {
  const { text, blockName, required } = checkBlock;
  const { requirements, problems } = readRequirements(workspaceDir, lessonNumber);
  const addProblem = addForFile(`evidence/${lessonNumber}/requirements.json`);
  const reportProblem = (message: string) => addProblem('TASK_REQUIREMENTS_INVALID', message);
  problems.forEach(reportProblem);
  // With problems, `requirements` holds only the entries whose id, text and read are valid; each still gets both checks.
  for (const requirement of requirements) {
    if (!isRecord(requirement)) throw new Error('lintLesson: expected a usable requirement');
    const { id, text: requirementText, read } = requirement;
    if (typeof id !== 'string' || typeof requirementText !== 'string' || typeof read !== 'string') throw new Error('lintLesson: expected requirement id, text and read');
    if (required && !text.includes(requirementText.replace(/\s+/g, ' '))) add('LESSON_TASK_INCOMPLETE', `${blockName} does not hold the text of requirement ${id}`);
    const named = !read.includes('/') && (['lessons', 'reference'].some((folder: string) => statSync(join(workspaceDir, folder, read), { throwIfNoEntry: false })?.isFile()) || read === basename(publishedPath));
    if (!named && !entries.some((entry: LintContext['entries'][number]) => entry.id === read)) reportProblem(`requirement ${id}: read ${read} names no file of lessons/ or reference/ and no vault entry`);
  }
}

// Issue 79 D9 (after issue 3, spec 46 D4): a checked task is three scripts and requirements.json under evidence/NNNN/,
// a `./check N` instruction, each requirement's text, and an experiment in sources.
// A project opts in with one of the files or a step line starting `./check `.
function taskEvidenceFindings({ blocks, publishedPath }: LessonPageInput, lessonNumber: string, { shape, reading }: LessonShapeChecks, sourceOrder: readonly string[], { workspaceDir, entries }: Pick<LessonContext, 'workspaceDir' | 'entries'>, add: AddFinding, addForFile: FindingsForFile): void {
  const evidenceDir = join(workspaceDir, 'evidence', lessonNumber);
  const missing = missingTaskFiles((name) => existsSync(join(evidenceDir, name)));
  const hasRequirements = !missing.includes(TASK_REQUIREMENTS_FILE);
  const blockName = taskRequirementsBlock(shape);
  const block = blocks.get(blockName);
  const inner = block?.html ?? '';
  const taskShape = blockName === 'task';
  const stepLines = taskShape ? [] : preLines(inner).filter((line) => line && !line.startsWith('#'));
  const checked = taskShape || missing.length < TASK_EVIDENCE_FILES.length || stepLines.some((line) => line.startsWith('./check '));
  if (!checked) return;
  for (const name of missing) add('LESSON_TASK_INCOMPLETE', `evidence/${lessonNumber}/${name} is missing`);
  const text = taskShape ? visibleLessonText(inner) : unescapeHtml(inner.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ');
  const checkNumbers = taskShape ? [...text.matchAll(/(?<![\w./-])\.\/check (\d{1,4})(?![\w-]|\.\d)/g)].map((match) => match[1])
    : stepLines.map((line) => /^\.\/check (\d{1,4})$/.exec(line)?.[1]);
  const checkBlockRequired = !(taskShape && reading && !block);
  if (checkBlockRequired && !checkNumbers.some((number) => Number(number) === Number(lessonNumber))) {
    add('LESSON_TASK_INCOMPLETE', `${blockName} has no line ./check ${Number(lessonNumber)}`);
  }
  if (!sourceOrder.some((cite: string) => entries.find((entry: LintContext['entries'][number]) => entry.id === cite)?.type === 'experiment')) add('LESSON_TASK_INCOMPLETE', 'sources cites no experiment');
  if (hasRequirements) {
    taskRequirementFindings(workspaceDir, lessonNumber, publishedPath, entries, { text, blockName, required: checkBlockRequired }, add, addForFile);
  }
}

function checkScriptFindings(workspaceDir: string, lessonNumber: string, add: AddFinding): void {
  const check = join(workspaceDir, 'evidence', lessonNumber, 'check.sh');
  if (existsSync(check)) readFileSync(check, 'utf8').split(/\r?\n/).forEach((checkLine: string, i: number) => {
    const word = checkLine.trim() && !checkLine.trim().startsWith('#') && checkMutates(checkLine);
    if (word) add('WARN_TASK_CHECK_MUTATES', `check.sh line ${i + 1}: ${word}`);
  });
}

export function lintLesson(filePath: string, ctx: LessonContext): Finding[] {
  const pageClass = lessonClass(filePath);
  if (!pageClass) return [];

  const { workspaceDir } = ctx;
  const file = relative(workspaceDir, filePath).replace(/\\/g, '/');
  const findings: Finding[] = [];
  const addForFile: FindingsForFile = (findingFile) => (code, message, warning = code.startsWith('WARN_')) => {
    findings.push({ code, file: findingFile, message, warning });
  };
  const add = addForFile(file);
  const page = readLessonPage(filePath);
  const { raw, blocks, quiz, cites, links, spans, publishedPath } = page;

  repeatedBlockFindings(spans, add);
  quizScriptFindings(raw, spans, add);
  ownScriptFindings(raw, workspaceDir, publishedPath, add);
  const shapeChecks = shapeFindings(page, pageClass, workspaceDir, add);
  const { shape, taught } = shapeChecks;
  exerciseBlockFindings(page, shape, add);
  followupAndConnectFindings(blocks, add);
  claimCitationFindings(blocks, pageClass, add);
  timeWordFindings(blocks, add);
  vaultCitationFindings(cites, ctx, add);
  const sourceOrder = sourceNumberFindings(blocks, add);

  figureFindings(raw, add, !!ctx.brand);
  if (ctx.brand) pageBrandFindings(page, pageClass, ctx.brand, add);
  const pageDir = dirname(publishedPath);
  imageFindings(raw, blocks, workspaceDir, pageDir, add);
  castFindings(raw, workspaceDir, pageDir, add, ctx.replayScan);
  pairFindings(raw, add);
  linkFindings(links, workspaceDir, publishedPath, add);

  if (pageClass !== 'reference' && blocks.has('quiz')) quizFindings(quiz, pageClass, workspaceDir, add);
  if (pageClass !== 'reference' && LAB_OPEN_RE.test(raw)) labSectionFindings(workspaceDir, raw, blocks, shape, ctx, add);

  if (pageClass === 'lesson') {
    const lessonId = lessonIdOf(basename(filePath));
    const model = blocks.get('model');
    if (model) modelFindings(model, ctx.entries, add);
    const introduces = definitionFindings(raw, add);
    termFindings(page, workspaceDir, lessonId, introduces, add);
    pathAssignmentFindings(raw, filePath, workspaceDir, lessonId, introduces, taught, add);
    commandToolFindings(blocks, workspaceDir, lessonId, taught, add);
    if (blocks.has('fact') || shape) planFindings(workspaceDir, filePath, shape, add);
  }
  if (checkedTaskShape(shape)) {
    const lessonNumber = lessonNumberOf(basename(filePath));
    taskEvidenceFindings(page, lessonNumber, shapeChecks, sourceOrder, ctx, add, addForFile);
    checkScriptFindings(workspaceDir, lessonNumber, add);
  }
  return findings;
}

// The vault lint's store codes, over learning-records/ and attempts/.
export function lintStore(workspaceDir: string, ctx: Pick<LintContext, 'teachSchema'>): Finding[] {
  const ws = workspaceDir;
  const { teachSchema } = ctx;
  const findings: Finding[] = [];
  // A parked lesson (parked/<id>.html) still resolves: its attempts and records keep their history. So does a short
  // lesson (short/<id>.html), which a learning record can name.
  const exists = { lessons: (id: string) => LESSON_ID_RE.test(id) && ['lessons', 'parked', SHORT_DIR].some(folder => existsSync(join(ws, folder, `${id}.html`))),
    records: (id: string) => RECORD_ID_RE.test(id) && existsSync(join(ws, 'learning-records', `${id}.md`)) };
  const target = { superseded_by: exists.records, records: exists.records, lesson: exists.lessons };
  for (const folder of ['learning-records', 'attempts']) {
    for (const name of listDir(join(ws, folder), '.md')) {
      const file = `${folder}/${name}`;
      const add = (code: string, message: string) => findings.push({ code, file, message, warning: code.startsWith('WARN_') });
      const raw = readFileSync(join(ws, folder, name), 'utf8');
      if (folder === 'learning-records' && !/^\uFEFF?---/.test(raw)) {
        add('WARN_RECORD_FRONTMATTER_MISSING', 'no frontmatter; run teach lint --fix');
        continue;
      }
      let data;
      try { ({ data } = parseFrontmatter(raw)); } catch (caught) {
        if (!(caught instanceof Error)) throw new Error('lintStore: expected a frontmatter parse error');
        add('PARSE', caught.message);
        continue;
      }
      for (const { code, message } of validateEntry(data, teachSchema)) {
        if (code === undefined) throw new Error('lintStore: expected a validation finding code');
        add(code, message);
      }
      const folders = teachSchema.taxonomy.type_folder;
      const typeKey = String(data.type);
      const want = Object.hasOwn(folders, typeKey) ? folders[typeKey] : undefined; // own key only (S-13)
      if (data.type && want !== folder) add('TYPE_FOLDER', `type ${data.type} in folder ${folder}`);
      for (const [refField, resolves] of Object.entries(target)) {
        const val = data[refField];
        if (val === undefined || val === null || val === '') continue;
        for (const ref of Array.isArray(val) ? val : [val]) {
          if (!resolves(String(ref))) add('DANGLING_REF', `${refField} -> missing id ${ref}`);
        }
      }
      if (data.type === 'learning-record') {
        if (data.status === 'superseded' && !data.superseded_by) add('SUPERSEDE', 'superseded without superseded_by');
        if (data.status === 'active' && data.superseded_by) add('SUPERSEDE', 'superseded_by on an active record');
      }
    }
  }
  return findings;
}

// Spec 17 D1, over PATH.md and its built lessons: a line is taken when the page its lesson: names is in lessons/, or
// short/ has a page with its number, whether or not that page has passed its checks.
// `shortOnly`: lines are taken, all by pages of short/. `fringe`: every untaken line whose after: values are all `floor` or a taken line's number, file order (the first is the default). `inner`: every taken
// line whose lesson is not a review and that no other such line names in after:, most recently built first.
// Spec 22 D3: a `Project:` line counts as a review here, so a built project keeps the lines it names inner.
export function pathFringe(workspace: string, lines: readonly PathLine[]): { fringe: PathLine[]; inner: PathLine[]; complete: boolean; shortOnly: boolean } {
  const shortIds = new Map(builtPages(workspace).map((page: string) => [pageNumber(page), lessonIdOf(page)]));
  const long = new Set(lines.filter((line) => builtLessonPath(workspace, line) !== null));
  const built = new Map(lines.flatMap((line): [PathLine, string][] => {
    const id = long.has(line) ? line.lesson : shortIds.get(line.n);
    return id ? [[line, id]] : [];
  }));
  const taken = new Set([...built.keys()].map(({ n }) => String(n)));
  const fringe = lines.filter((line) => !built.has(line) && line.after.every((prerequisite) => prerequisite === 'floor' || taken.has(prerequisite)));
  const items = [...built].filter(([line, id]) => !isReviewLesson(id) && !isProject(line));
  const needed = new Set(items.flatMap(([line]) => line.after));
  const inner = items.filter(([line]) => !needed.has(String(line.n))).sort(([, left], [, right]) => (left < right ? 1 : -1)).map(([line]) => line);
  return { fringe, inner, complete: built.size === lines.length, shortOnly: built.size > 0 && long.size === 0 };
}

// Spec 17 D2. PATH_AFTER_FORWARD per after: value naming a missing, later or own line (a prerequisite has a
// smaller number); PATH_AFTER_CYCLE once per loop, written from its smallest line. Both are violations.
// Spec 22 D3: PATH_PROJECT_AFTER when a `Project:` line's after: names fewer than two lines.
export function lintPath(lines: readonly Pick<PathLine, 'n' | 'title' | 'after'>[]): Finding[] {
  const findings: Finding[] = [];
  const add = (code: string, message: string) => findings.push({ code, file: 'PATH.md', message, warning: false });
  const byN = new Map(lines.map((pathLine: Pick<PathLine, 'n' | 'title' | 'after'>) => [String(pathLine.n), pathLine]));
  for (const pathLine of lines) {
    const named = pathLine.after.filter((prerequisite: string) => prerequisite !== 'floor').length;
    if (isProject(pathLine) && named < PROJECT_PREREQUISITES_MIN) add('PATH_PROJECT_AFTER', `line ${pathLine.n} is a Project: line whose after: names ${named} line(s); a project integrates at least two`);
    for (const prerequisite of pathLine.after) {
      if (prerequisite === 'floor') continue;
      if (!byN.has(prerequisite)) add('PATH_AFTER_FORWARD', `line ${pathLine.n} after: ${prerequisite} names no line`);
      else if (Number(prerequisite) === pathLine.n) add('PATH_AFTER_FORWARD', `line ${pathLine.n} after: ${prerequisite} names itself`);
      else if (Number(prerequisite) > pathLine.n) add('PATH_AFTER_FORWARD', `line ${pathLine.n} after: ${prerequisite} names a later line`);
    }
  }
  const state = new Map<number, 'gray' | 'black'>(); // 'gray' on the stack, 'black' done; a gray hit is one simple cycle
  const walk = (lineNumber: number, stack: number[]): void => {
    if (state.get(lineNumber) === 'black') return;
    if (state.get(lineNumber) === 'gray') {
      const loop = stack.slice(stack.indexOf(lineNumber));
      const cycleStart = loop.indexOf(Math.min(...loop));
      const rot = [...loop.slice(cycleStart), ...loop.slice(0, cycleStart)];
      add('PATH_AFTER_CYCLE', `lines ${[...rot, rot[0]].join(' -> ')} form an after: cycle`);
      return;
    }
    state.set(lineNumber, 'gray');
    const line = byN.get(String(lineNumber));
    if (!line) throw new Error('lintPath: expected a path line for the number being visited');
    for (const prerequisite of line.after) if (byN.has(prerequisite)) walk(Number(prerequisite), [...stack, lineNumber]);
    state.set(lineNumber, 'black');
  };
  for (const pathLine of lines) walk(pathLine.n, []);
  return findings;
}

// Spec 19 D2: the introducer terms a lesson's prose uses, read as the term rule reads a lesson (proseOf, termRe).
export function lessonUses(html: string, terms: Iterable<string>): string[] {
  const { blocks, quiz } = parseLesson(html);
  const prose = proseOf(blocks, quiz);
  return [...new Set(terms)].filter((term: string) => termRe(term).test(prose));
}

// Spec 19 D3. `uses` maps a line number to [{ term, via }] (via: uses | runs | names). One proposal per
// (line, introducer line, term) when the introducer is an earlier line the line's after: does not reach.
// Spec 22 D3: no proposals for a `Project:` line; it uses every term it integrates.
export function pathEdges({ lines, uses }: { lines: readonly PathLine[]; uses: ReadonlyMap<number, readonly PathUse[]> }): PathEdgeGroup[] {
  const byN = new Map(lines.map((pathLine: PathLine) => [String(pathLine.n), pathLine]));
  const introducer = new Map<string, PathLine>();
  for (const sourceLine of lines) for (const introducedTerm of [...sourceLine.terms, ...(sourceLine.tool ? [sourceLine.tool] : [])]) {
    const previous = introducer.get(introducedTerm);
    if (!previous || previous.n > sourceLine.n) introducer.set(introducedTerm, sourceLine);
  }
  const reach = (line: PathLine) => {
    const seen = new Set<string>();
    const stack = [...line.after];
    while (stack.length) {
      const prerequisite = stack.pop();
      if (prerequisite === undefined || seen.has(prerequisite)) continue;
      const next = byN.get(prerequisite);
      if (!next) continue;
      seen.add(prerequisite);
      stack.push(...next.after);
    }
    return seen;
  };
  const out = [];
  for (const line of lines) {
    if (isProject(line)) continue;
    const reachable = reach(line);
    const proposals: PathProposal[] = [];
    for (const { term, via } of uses.get(line.n) ?? []) {
      const introducingLine = introducer.get(term);
      if (!introducingLine || introducingLine.n >= line.n || reachable.has(String(introducingLine.n)) || proposals.some((proposal: PathProposal) => proposal.term === term)) continue;
      proposals.push({ after: introducingLine.n, term, via, by: introducingLine });
    }
    if (proposals.length) out.push({ line: line, proposals: proposals.sort((left: PathProposal, right: PathProposal) => left.after - right.after || (left.term < right.term ? -1 : left.term > right.term ? 1 : 0)) });
  }
  return out;
}

// Spec 20 D5. One advisory per `New to me` term that no line's terms: names; the term becomes a
// violation only when a lesson uses it (LESSON_TERM_NOT_INTRODUCED). Known terms need no lesson.
export function lintPathTerms(lines: readonly Pick<PathLine, 'terms'>[], newTerms: Iterable<string>): Finding[] {
  const planned = new Set(lines.flatMap((line: Pick<PathLine, 'terms'>) => line.terms));
  return [...newTerms].filter((term: string) => !planned.has(term)).map((term: string) => ({
    code: 'WARN_PATH_TERM_UNPLANNED', file: 'PATH.md', warning: true,
    message: `New to me term "${term}" is on no line's terms: (PATH-FORMAT: every New to me term appears on a line); teach path candidates lists the vault's entries for it`,
  }));
}

// Spec 20 D2-D3: `teach path candidates`, pure over readPath's lines, missionFloor's sets, the cited ids,
// the manifest, the topic list and the taxonomy's topic_aliases; `readBody(id)` returns an entry's body
// (pool entries only are read). Candidates come from the vault's own filters (matchRows) and traverse.
export const topicSlug = (topic: unknown): string => String(topic).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
export function pathCandidates({ lines, floor, cites, manifest, topics, aliases = {}, readBody = () => '' }: CandidateOptions): Candidates {
  const expand = (topic: unknown) => {
    const key = String(topic);
    return Object.hasOwn(aliases, key) ? aliases[key] : topic; // S-13: a topic is not an Object.prototype member
  };
  const rows = manifest.entries.filter((row: CandidateEntry) => row.status !== 'superseded');
  // Topic and text filters do not need domain.
  const searchable = (entries: readonly CandidateEntry[]) => entries.map((row: CandidateEntry) => ({
    row, domain: [], topics: row.topics, title: row.title, summary: row.summary,
  }));
  const vocab = new Map<unknown, number>();
  for (const row of rows) for (const topic of row.topics.map(expand)) vocab.set(topic, (vocab.get(topic) ?? 0) + 1);
  const missionTerms = uniq([...(floor.knownTerms ?? []), ...(floor.newTerms ?? [])]);
  const terms = uniq([...missionTerms, ...lines.flatMap((pathLine: PathLine) => [...pathLine.terms, ...(pathLine.tool ? [pathLine.tool] : [])])]);
  // Pool topics: the given ones, plus a term's slug (or its plural) when the vocabulary has it.
  const poolTopics = uniq([...topics.map(expand), ...terms.map(topicSlug).flatMap((termSlug: string) => [termSlug, `${termSlug}s`]).filter((topic: string) => vocab.has(topic))]);
  const pool = new Map<string, { row: CandidateEntry; topics: unknown[] }>(); // id -> { row, topics }
  const searchRows = searchable(rows);
  for (const topic of poolTopics) for (const { row: matchedEntry } of matchRows(searchRows, { topic: topic }, aliases)) {
    let entry = pool.get(matchedEntry.id);
    if (!entry) pool.set(matchedEntry.id, entry = { row: matchedEntry, topics: [] });
    entry.topics.push(topic);
  }
  const poolRows = [...pool.values()].map((poolRecord: { row: CandidateEntry }) => poolRecord.row);
  const searchPool = searchable(poolRows);
  // Term hits: term -> Map(id -> queries), each query in the CLI's own words so the author can rerun it.
  const query = (id: string, flag: '--text' | '--body', needle: string) => {
    const entry = pool.get(id);
    if (!entry) throw new Error('pathCandidates: expected the row of a candidate');
    return `search --topic ${entry.topics[0]} ${flag} "${needle}"`;
  };
  const hits = new Map<string, Map<string, QueryHit[]>>(); // term -> Map(id -> [{ q, body }])
  for (const term of terms) {
    const termHits = new Map<string, QueryHit[]>();
    const add = (id: string, queryText: string, body: boolean) => {
      let queries = termHits.get(id);
      if (!queries) termHits.set(id, queries = []);
      queries.push({ q: queryText, body });
    };
    for (const { row: matchedEntry } of matchRows(searchPool, { text: term }, aliases)) add(matchedEntry.id, query(matchedEntry.id, '--text', term), false);
    const termSlug = topicSlug(term);
    if (termSlug !== term) for (const { row: matchedEntry } of matchRows(searchPool, { text: termSlug }, aliases)) add(matchedEntry.id, query(matchedEntry.id, '--text', termSlug), false);
    for (const poolRow of poolRows) if (String(readBody(poolRow.id)).toLowerCase().includes(term)) add(poolRow.id, query(poolRow.id, '--body', term), true);
    hits.set(term, termHits);
  }
  const cited = new Set(cites);
  const cands = new Map<string, { row: CandidateEntry; reasons: CandidateReason[]; queries: string[] }>(); // id -> { row, reasons, queries }
  const cand = (row: CandidateEntry) => {
    let storedCandidate = cands.get(row.id);
    if (!storedCandidate) cands.set(row.id, storedCandidate = { row, reasons: [], queries: [] });
    return storedCandidate;
  };
  for (const { row, topics: ts } of pool.values()) {
    if (cited.has(row.id)) continue;
    const uncitedCandidate = cand(row);
    uncitedCandidate.reasons.push('uncited');
    uncitedCandidate.queries.push(...ts.map((topic: unknown) => `search --topic ${topic}`));
  }
  const byId = new Map(rows.map((row: CandidateEntry) => [row.id, row]));
  for (const citedId of cites) {
    for (const reachedNode of traverse(manifest, citedId, { depth: CANDIDATE_LINK_DEPTH, direction: 'both' }).nodes) {
      const linkedEntry = byId.get(reachedNode.id);
      if (!linkedEntry || reachedNode.distance === 0 || cited.has(reachedNode.id) || (linkedEntry.type !== 'note' && linkedEntry.type !== 'synthesis')) continue;
      const linkedCandidate = cand(linkedEntry);
      linkedCandidate.reasons.push('linked');
      linkedCandidate.queries.push(`related ${citedId} --depth ${CANDIDATE_LINK_DEPTH}`);
    }
  }
  // Grouping: a candidate follows the line one of whose terms it is a --text hit for (title, topics and
  // summary; body hits are evidence, not grouping), the line's terms: before a mission term in its title
  // before its tool: (the tool is often the product's name), the highest-numbered line among equals.
  const lineTerms = (pathLine: PathLine): [number, string][] => {
    const ranked: [number, string[]][] = [[0, pathLine.terms], [1, missionTerms.filter((missionTerm: string) => topicSlug(pathLine.title).includes(topicSlug(missionTerm)))], [TOOL_TERM_RANK, pathLine.tool ? [pathLine.tool] : []]];
    return ranked.flatMap(([rank, ts]: [number, string[]]) => ts.map((rankedTerm: string): [number, string] => [rank, rankedTerm]));
  };
  const groups = new Map<number, Candidate[]>(lines.map((pathLine: PathLine) => [pathLine.n, []]));
  const noLine = [];
  for (const candidate of [...cands.values()].sort((left: { row: CandidateEntry }, right: { row: CandidateEntry }) => compareText(left.row.id, right.row.id))) {
    let best: { line: PathLine; rank: number; qs: string[] } | null = null;
    for (const pathLine of lines) {
      for (const [rank, rankedTerm] of lineTerms(pathLine)) {
        const qs = (hits.get(rankedTerm)?.get(candidate.row.id) ?? []).filter((hit: QueryHit) => !hit.body).map((hit: QueryHit) => hit.q);
        if (qs.length && (!best || rank < best.rank || (rank === best.rank && pathLine.n > best.line.n))) best = { line: pathLine, rank, qs };
      }
    }
    const out = { id: candidate.row.id, type: candidate.row.type, title: candidate.row.title ?? candidate.row.id, reasons: uniq(candidate.reasons), queries: uniq([...candidate.queries, ...(best?.qs ?? [])]) };
    if (best) {
      const candidates = groups.get(best.line.n);
      if (!candidates) throw new Error('pathCandidates: expected a group for the best line');
      candidates.push(out);
    } else noLine.push(out);
  }
  // Uncovered mission terms: every New to me term, and a Known term only when the pool holds an entry for it
  // (the Floor needs no lesson; an entry on a known term that no line teaches is still worth a look).
  const covered = (term: string) => lines.some((pathLine: PathLine) => pathLine.terms.includes(term) || pathLine.tool === term || topicSlug(pathLine.title).includes(topicSlug(term)));
  const known = new Set(floor.knownTerms ?? []);
  const uncovered = missionTerms.filter((term: string) => !covered(term) && (!known.has(term) || hits.get(term)?.size)).map((uncoveredTerm: string) => ({
    term: uncoveredTerm, hits: [...(hits.get(uncoveredTerm) ?? [])].sort(([leftId]: [string, QueryHit[]], [rightId]: [string, QueryHit[]]) => compareText(leftId, rightId)).map(([id, hs]: [string, QueryHit[]]) => {
      const entry = pool.get(id);
      if (!entry) throw new Error('pathCandidates: expected the term hit in the pool');
      const hitEntry = entry.row;
      return { id, type: hitEntry.type, title: hitEntry.title ?? id, queries: uniq(hs.map((hit: QueryHit) => hit.q)) };
    }),
  }));
  return {
    poolTopics: poolTopics.map((topic: unknown) => [topic, vocab.get(topic) ?? 0]), pool: pool.size, cited: [...cited],
    groups: lines.flatMap((pathLine: PathLine) => {
      const candidates = groups.get(pathLine.n);
      if (!candidates) throw new Error('pathCandidates: expected a group for each path line');
      return candidates.length ? [{ line: pathLine, candidates }] : [];
    }), noLine, uncovered,
  };
}

// Spec 39: prose numbers per block, for the reader round and the GATE-LOG record; no threshold.
// The text is the one spec 37 scans; a sentence ends at . ! or ? before a space or the paragraph's end.
const PROSE_BLOCKS = ['mission', 'model', 'fact', 'example', 'note'];
export function proseMetrics(workspaceDir: string): ProseMetric[] {
  const rows = [];
  for (const dir of [LESSONS_DIR, 'reference', DRAFTS_DIR]) {
    const folder = join(workspaceDir, dir);
    const files = dir === DRAFTS_DIR ? listedPages(workspaceDir, folder, (name) => lessonPage(join(folder, name)) !== null) : listDir(folder, '.html');
    for (const file of files) {
      const { blocks } = parseLesson(readFileSync(join(workspaceDir, dir, file), 'utf8'));
      for (const block of PROSE_BLOCKS) {
        const section = blocks.get(block);
        if (!section) continue;
        const paras = [...section.html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
          .map((paragraphMatch: RegExpExecArray) => textOf(captured(paragraphMatch[1], 'proseMetrics').replace(/<pre\b[\s\S]*?<\/pre>/gi, ' ').replace(/<code\b[\s\S]*?<\/code>/gi, ' ')));
        const sentences = paras.flatMap((paragraph: string) => [...paragraph.matchAll(/(\S[^.!?]*?[.!?])(?=\s|$)/g)].map((sentenceMatch: RegExpExecArray) => captured(sentenceMatch[1], 'proseMetrics').trim()));
        const counts = sentences.map((sentence: string) => sentence.split(/\s+/).filter((word: string) => /[\p{L}\p{N}]/u.test(word)).length);
        const words = counts.reduce((total: number, count: number) => total + count, 0);
        rows.push({ file: `${dir}/${file}`, block, paragraphs: paras.length, sentences: sentences.length, avg: sentences.length ? Math.round((words / sentences.length) * PROSE_AVERAGE_ROUNDING_SCALE) / PROSE_AVERAGE_ROUNDING_SCALE : 0, longest: counts.length ? Math.max(...counts) : 0 });
      }
    }
  }
  return rows;
}

// Issue 66: the workspace README.md, read before any lesson. README_SECTIONS are README-FORMAT.md's `##` headings in
// order; teach readme prints the last two. A New to me term or one a lesson introduces (trackedTerms) that the Floor's known terms do not
// hold is a finding, as in a lesson; fenced code and inline link targets are not read for terms. A cited vault id, an inline
// link into evidence/ or the vault outside code (each target once), and a missing section are advisory.
function lintReadme(ws: string, ctx: Pick<LintContext, 'entries' | 'vaultPath'>): Finding[] {
  const text = readFileSync(join(ws, 'README.md'), 'utf8');
  const findings: Finding[] = [];
  const add = (code: string, message: string) => findings.push({ code, file: 'README.md', message, warning: code.startsWith('WARN_') });
  const prose = text.replace(/^ {0,3}(`{3,}|~{3,})[\s\S]*?^ {0,3}\1/gm, ' ');
  const known = new Set(missionFloor(ws).knownTerms ?? []);
  const words = prose.replace(/\]\([^)]*\)/g, ']');
  for (const term of trackedTerms(ws)) {
    if (!known.has(term) && termRe(term).test(words)) add('README_TERM_NOT_INTRODUCED', `uses the term "${term}", which is New to me or a lesson's data-introduces and not among the Floor's known terms`);
  }
  const ids = new Set(ctx.entries.map((entry: LintContext['entries'][number]) => entry.id));
  for (const citation of extractCitations(text)) if (citation.type === 'id' && ids.has(citation.value)) add('WARN_README_EVIDENCE_LINK', `cites the vault entry ${citation.value}, which is for the author`);
  for (const href of new Set([...prose.replace(SPAN_RE, ' ').matchAll(/\]\(\s*<?([^)\s>]+)/g)].map((linkMatch: RegExpExecArray) => captured(linkMatch[1], 'lintReadme')))) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('#')) continue;
    const [pathPart] = href.split(/[?#]/);
    if (pathPart === undefined) throw new Error('lintReadme: expected the link path');
    const target = resolve(ws, pathPart);
    if (mayBeInside(join(ws, 'evidence'), target)) add('WARN_README_EVIDENCE_LINK', `links ${href}, which is under evidence/ and for the author`);
    else if (ctx.vaultPath && mayBeInside(ctx.vaultPath, target)) add('WARN_README_EVIDENCE_LINK', `links ${href}, which is in the vault and for the author`);
  }
  const heads = new Set([...text.matchAll(/^##\s+(.+?)\s*#*\s*$/gm)].map((headingMatch: RegExpExecArray) => captured(headingMatch[1], 'lintReadme').toLowerCase()));
  for (const section of README_SECTIONS) if (!heads.has(section.toLowerCase())) add('WARN_README_SECTION_MISSING', `no "## ${section}" section (README-FORMAT.md)`);
  return findings;
}

// Spec 50 D7: the pairs BRAND_CONTRAST checks, text token on background token, at 4.5:1 in each scheme.
const CONTRAST_PAIRS: [string, string][] = [['--ink', '--bg'], ['--ink', '--card'], ['--ink', '--chip'], ['--ink', '--ok-bg'], ['--ink', '--bad-bg'], ['--ink', '--mark'],
  ['--muted', '--bg'], ['--muted', '--card'], ['--link', '--bg'], ['--link', '--card'], ['--code-ink', '--code-bg']];

// Spec 50 D7: readBrand's problems, then for a valid brand its named files, the logo's alt and the contrast pairs.
function lintBrand(ws: string, { brand, problems }: BrandResult): Finding[] {
  const findings: Finding[] = [];
  const add = (code: string, message: string) => findings.push({ code, file: 'brand/brand.json', message, warning: false });
  for (const problem of problems) add(problem.code, problem.message);
  if (!brand) return findings;
  for (const [key, assetPath] of [['logo.light', brand.logo?.light], ['logo.dark', brand.logo?.dark], ['favicon', brand.favicon], ['dividers.image', brand.dividers?.image]] satisfies [string, string | undefined][]) {
    if (assetPath !== undefined && !statSync(join(ws, 'brand', assetPath), { throwIfNoEntry: false })?.isFile()) add('BRAND_FILE_MISSING', `${key}: brand/${assetPath} is not a regular file`);
  }
  if (brand.logo && !brand.logo.alt) add('BRAND_ALT_MISSING', 'logo has no non-empty alt; set logo.alt to the text the logo shows');
  if (brand.dividers && !brand.dividers.alt) add('BRAND_ALT_MISSING', 'dividers has no non-empty alt; set dividers.alt to the text the image shows');
  const schemes: ('light' | 'dark')[] = ['light', 'dark'];
  for (const scheme of schemes) {
    const colors = { ...BRAND_DEFAULTS[scheme], ...brand.color?.[scheme] };
    for (const [fg, bg] of CONTRAST_PAIRS) {
      const foreground = colors[fg];
      const background = colors[bg];
      if (foreground === undefined || background === undefined) throw new Error('lintBrand: expected foreground and background colours');
      const ratio = contrast(foreground, background);
      if (ratio < CONTRAST_MIN) add('BRAND_CONTRAST', `${scheme}: ${fg} ${foreground} on ${bg} ${background} is ${ratio.toFixed(CONTRAST_DECIMALS)}:1, under ${CONTRAST_MIN}:1`);
    }
  }
  return findings;
}

export const COURSE_SECRET_PLACES = {
  dirs: [...STATIC_DIRS, DRAFTS_DIR, SHORT_DIR, 'labs', 'evidence', 'attempts', 'learning-records'],
  files: ['MISSION.md', 'GLOSSARY.md', 'NOTES.md', 'GATE-LOG.md', 'PATH.md', 'README.md'],
};
const COURSE_SECRET_MAX_MIB = 8;
const COURSE_SECRET_MAX = COURSE_SECRET_MAX_MIB * MIB;
const overSecretCap = (size = 0): boolean => size > COURSE_SECRET_MAX;
const MARKED_TAG_NAME_GROUP = 2;

function courseSecretFiles(ws: string, unreadable: (path: string) => void): Map<string, number> {
  const files = new Map<string, number>();
  function visit(path: string, descend: boolean, fileAllowed: boolean) {
    try {
      const st = lstatSync(join(ws, path), { throwIfNoEntry: false });
      if (fileAllowed && st?.isFile()) files.set(path, st.size);
      if (!descend || !st?.isDirectory()) return;
      for (const name of readdirSync(join(ws, path))) if (!name.startsWith('.')) visit(path + '/' + name, true, true);
    } catch { unreadable(path); }
  }
  for (const dir of COURSE_SECRET_PLACES.dirs) visit(dir, true, false);
  for (const file of COURSE_SECRET_PLACES.files) visit(file, false, true);
  return files;
}

// Marked elements in authored pages only. Count nested tags of the same name and take their text,
// omitting markup and comments. openingTags keeps a mark in a comment or attribute from opening an example.
export function courseSecretExamples(pages: Iterable<string>): Set<string> {
  function* markedTexts() {
    for (const html of pages) for (const { name, attrs, end, complete } of openingTags(html)) {
      if (!complete || attrOf(attrs, 'data-example-secret') === null) continue;
      const tags = /<!--[\s\S]*?(?:--!?>|$)|<(\/?)([a-z][^\t\n\f\r />]*)(?:"[^"]*"|'[^']*'|[^"'<>])*>/gi;
      tags.lastIndex = end;
      let start = end;
      let depth = 1;
      let body = '';
      for (let match; (match = tags.exec(html));) {
        body += html.slice(start, match.index);
        if (match[MARKED_TAG_NAME_GROUP]?.toLowerCase() === name) depth += match[1] ? -1 : 1;
        if (depth === 0) { yield unescapeHtml(body); break; }
        start = tags.lastIndex;
      }
    }
  }
  return secretExamples(markedTexts());
}

function readLabManifest(ws: string, lintNames?: Record<string, { env: string[] }>): LabManifest {
  try { return readLabs(ws, { lintNames }); } catch (caught) { return caught instanceof Error ? caught : new Error('cannot read ' + LAB_MANIFEST); }
}

// The stored texts a short page's advice is checked against. An entry that cannot be read holds nothing.
export function storedTexts({ entries, vaultPath, ledger = ledgerReader() }: Pick<LintContext, 'entries' | 'vaultPath' | 'ledger'>) {
  const texts = (folder: string, ids: readonly string[], captures?: Map<string, unknown>) => ids.flatMap((id: string) => {
    if (!vaultPath) return [];
    try {
      const { body, data } = readEntry(join(vaultPath, folder, `${id}.md`));
      captures?.set(id, (data.verifications || []).find((item) => item.method === 'captured')?.date);
      return [{ id, text: folder === TYPE_FOLDER.source ? bodyText(body) : body.replace(/^\s*# .*/, '') }];
    } catch { return []; }
  });
  const idsOf = (type: string, holds: (entry: LintContext['entries'][number]) => boolean): string[] => entries.filter((entry) => entry.type === type && entry.status === 'active' && holds(entry)).map(({ id }) => id);
  // Resolve only local file names. Never open the target of a stored URL.
  const namesMission = (file: string) => {
    const real = realpathSync.native(file);
    const known = [file, real].flatMap((path) => [`file://${path}`, pathToFileURL(path).href]).map(normalizeUrlSafe);
    return (address: unknown) => {
      if (typeof address !== 'string' || !address.startsWith('file:///')) return false;
      try {
        if (realpathSync.native(fileURLToPath(address)) === real) return true;
      } catch { /* A broken link or unescaped percent still gets the original comparison. */ }
      return known.includes(address);
    };
  };
  return {
    experiments: (cites) => texts(TYPE_FOLDER.experiment, idsOf('experiment', ({ id }) => cites.includes(id))).map(({ text }) => text),
    learner: (missionFile: string) => {
      const matches = namesMission(missionFile);
      const statementIds = idsOf('source', ({ source_url: address }) => matches(address));
      const captures = new Map<string, unknown>(statementIds.map((id) => [id, undefined]));
      const statements = texts(TYPE_FOLDER.source, statementIds, captures);
      const mission = readFileSync(missionFile, 'utf8');
      const root = vaultPath ? ledgerRoot(missionFile, vaultPath, { workspaceDir: dirname(missionFile) }) : null;
      const file = root ? teachGate.ledgerKey(root, missionFile) : null;
      const sha256 = sha256Hex(learnerParts(mission));
      const event = 'learner-confirmed';
      let confirmed = false;
      let ledgerCause: Error | undefined;
      try {
        confirmed = root !== null && ledgerRows(root, ledger).some((row) => row.event === event && row.file === file && row.sha256 === sha256);
      } catch (error) {
        ledgerCause = error instanceof Error ? error : new Error('cannot read the mission ledger');
      }
      return { captures, checks: learnerChecks(mission, statements, statementIds.length, confirmed),
        ledgerError: ledgerCause !== undefined, ledgerCause, root, row: { event, file, sha256 } };
    },
  } satisfies StoredTexts;
}

export function lintWorkspace(workspaceDir: string, ctx: LintContext & { workspaceDir?: string | undefined }): Finding[] {
  // Spec 50 D7: the brand is read once, and only a workspace with a brand/ folder gets the BRAND_ codes.
  const brand = existsSync(join(workspaceDir, 'brand')) ? readBrand(workspaceDir) : null;
  const findings: Finding[] = [];
  const unreadable = (file: string) => findings.push({
    code: 'WARN_SECRET_FILE_UNREADABLE', file, message: 'cannot be read by the secret check', warning: true,
  });
  const read = (file: string): string | undefined => {
    try { return readFileSync(join(workspaceDir, file), 'utf8'); }
    catch { unreadable(file); return undefined; }
  };
  const files = courseSecretFiles(workspaceDir, unreadable);
  const pages = new Map<string, string | undefined>();
  for (const [path, size] of files) {
    if (!overSecretCap(size) && dirname(dirname(path)) === '.' && lessonClass(path)) {
      pages.set(path, read(path));
    }
  }
  const readablePages = [...pages.values()].filter((page) => page !== undefined);
  const replayScan: ReplayScan = { files, examples: courseSecretExamples(readablePages), paths: new Set() };
  const lintNames: Record<string, { env: string[] }> = {};
  const manifest = readLabManifest(workspaceDir, lintNames);
  const workspaceContext = { ...ctx, workspaceDir, brand, manifest, replayScan };
  const draftDir = join(workspaceDir, DRAFTS_DIR);
  const drafts = listedPages(workspaceDir, draftDir, (file) => lessonPage(join(draftDir, file)) !== null);
  for (const draft of drafts) {
    const file = join(draftDir, draft);
    if (lstatSync(publishedPagePath(file), { throwIfNoEntry: false })) {
      findings.push({ code: 'LESSON_DRAFT_DUPLICATE', file: `${DRAFTS_DIR}/${draft}`, message: `the same lesson exists in ${LESSONS_DIR}/`, warning: false });
    }
    findings.push(...lintLesson(file, workspaceContext));
  }
  for (const folder of ['lessons', 'reference']) {
    for (const file of listDir(join(workspaceDir, folder), '.html')) findings.push(...lintLesson(join(workspaceDir, folder, file), workspaceContext));
  }
  const values = labSecretValues(lintNames, ctx.env ?? {});
  const shortDir = join(workspaceDir, SHORT_DIR);
  const ledger = ctx.ledger ?? ledgerReader();
  findings.push(...lintShortFolder(workspaceDir, listedPages(workspaceDir, shortDir, (file) => file.endsWith('.html')), storedTexts({ ...ctx, ledger }), values), ...courseFindings(workspaceDir, ctx.vaultPath, { ledger }));
  for (const [file, size] of files) {
    if (overSecretCap(size)) {
      findings.push({ code: 'WARN_SECRET_FILE_TOO_LARGE', file, message: `over ${COURSE_SECRET_MAX_MIB} MiB and skipped by the secret check`, warning: true });
      continue;
    }
    const body = pages.has(file) ? pages.get(file) : read(file);
    if (body === undefined) continue;
    // lintLesson checks scripts on the long pages separately.
    if (dirname(file) === SHORT_DIR && file.endsWith('.html')) {
      ownScriptFindings(body, workspaceDir, join(workspaceDir, file), (code, message) => findings.push({ code, file, message, warning: true }));
    }
    const shapeText = replayScan.paths.has(file) ? null : body;
    let fromIndex = 0, line = 1;
    const hits = findSecrets(body, values, replayScan.examples, { shapeText }).sort((left, right) => left.index - right.index);
    for (const { kind, index } of hits) {
      line = lineOf(body, index, fromIndex, line);
      fromIndex = index;
      findings.push({ code: 'LESSON_SECRET', file, message: `line ${line}: ${kind}`, warning: false });
    }
  }
  if (brand) findings.push(...lintBrand(workspaceDir, brand));
  findings.push(...lintStore(workspaceDir, workspaceContext));
  // Issue 79 D1: a preference bullet that is not read.
  for (const message of missionPrefs(workspaceDir).invalid) findings.push({ code: 'MISSION_PREF_INVALID', file: 'MISSION.md', message, warning: false });
  findings.push(...lintLabManifest(workspaceDir, manifest));
  // Issue 65 (spec 47 D1): a player file in assets/ must be the pinned release's.
  for (const [name, want] of Object.entries(PLAYER_FILES)) {
    const playerFile = join(workspaceDir, 'assets', name);
    const got = existsSync(playerFile) ? sha256Hex(readFileSync(playerFile)) : want;
    if (got !== want) findings.push({ code: 'LESSON_CAST_PLAYER_HASH', file: `assets/${name}`, message: `sha256 ${got} is not the pinned asciinema-player ${PLAYER_VERSION} value ${want}`, warning: false });
  }
  if (workspaceContext.lab) findings.push(...lintLab(workspaceDir, workspaceContext.lab));
  if (statSync(join(workspaceDir, 'README.md'), { throwIfNoEntry: false })?.isFile()) findings.push(...lintReadme(workspaceDir, workspaceContext));
  const path = readPath(workspaceDir);
  if (path !== null) {
    findings.push(...lintPath(path));
    const newTerms = missionFloor(workspaceDir).newTerms;
    if (newTerms !== null) findings.push(...lintPathTerms(path, newTerms));
  } else if (drafts.length || listDir(join(workspaceDir, 'lessons'), '.html').length) {
    findings.push({ code: 'WARN_PATH_MISSING', file: 'PATH.md', message: 'no PATH.md; teach next cannot name the next lesson (PATH-FORMAT.md)', warning: true });
  }
  return findings.map((finding) => ({ ...finding, file: secretSafe(finding.file, values), message: secretSafe(finding.message, values) }))
    .sort((left: Finding, right: Finding) => (left.file < right.file ? -1 : left.file > right.file ? 1 : left.code < right.code ? -1 : left.code > right.code ? 1 : 0));
}
