import { storeLintReceipt } from './fit-store.ts';
import { lessonLintSnapshot } from './lesson-inputs.ts';
export { lessonLintSnapshot } from './lesson-inputs.ts';
import { appendLedgerRow, ledgerKey, ledgerRoot } from './ledger.ts';
import { readTaskExport } from './task-export.ts';
import { taskDiagnosisProblem, checkerEvidenceProblem, CHECKER_VERSION } from './task.ts';
// research-teach lesson parser and the `teach lint` checks for lessons, reference docs and the
// workspace store (spec 12 "Lesson lint"). Pure over files; the verb lives in bin/commands/teach.ts.
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter } from './frontmatter.ts';
import { matchRows } from './manifest.ts';
import type { buildManifest } from './manifest.ts';
import { checkCitations, extractCitations, SPAN_RE } from './citations.ts';
import { isInsideWorkspaceFolder, isInside, mayBeInside } from './containment.ts';
import { isFitScratchPath } from './files.ts';
import { traverse } from './graph.ts';
import { labFollowsUse, commandElements, commandFindings, isFormat2, parseSegments, lessonElements, lessonItems, LOCAL_ID_RE, extractCites, LESSON_ID_RE, RECORD_ID_RE, FOLLOWUP, CONNECT_LEAD, lessonClass, lessonPage, lessonPathLine, builtLessonPath, DRAFT_PATH_UNASSIGNED, publishedPagePath, LESSONS_DIR, DRAFTS_DIR, lessonBodyAttr, lessonShape, openingTags, parseBlocks, blockSpans, parseQuiz, readPath, attrOf, attrNames, imgAttr, isProject, isReviewLesson, README_SECTIONS, uniq, lessonIdOf, lessonNumberOf, taskBlocksWithVisiblePre, taskRequirementsBlock, visibleLessonText } from './lesson-format.ts';
import { markdownHtml } from './teach-pages.ts';
import { decodeHtmlEntities } from './extract.ts';
import { escapeRegExp } from './escape.ts';
import { imageTarget, STATIC_DIRS } from './serve-file.ts';
import { findSecrets, lineOf, secretExamples, secretSafe } from './secrets.ts';
import { DECIMAL_RADIX, HEX_RADIX, MIB } from './units.ts';
import { validateEntry, missionPrefs, missionProof, successProof, isReadingCourse, listedPages, newProcedures, KNOWN_TOOLS_HEADING, missionKnownTools } from './teach.ts';
import { answerLengthSpread } from '../../skills/research-teach/assets/quiz.js';
import { checkPinnedScript, labScripts, readLabs, checkLessonLabPin, labSecretValues, lessonLab, LAB_MANIFEST } from './labs.ts';
import { TEACH_BUNDLE, teachAssetIssues } from './teach-assets.ts';
import { sha256Hex } from './hash.ts';
import { parseCast, scanCast, PLAYER_FILES, PLAYER_VERSION } from './cast.ts';
import { readBrand, BRAND_DEFAULTS, contrast } from './brand.ts';
import { buildRubric, decideCodeLines, rubricEvidence, taskHints } from './rubric.ts';
import { readRequirements, readRequirementsFile, requirementShape, parseRequirementsDocument, missingTaskFiles, TASK_EVIDENCE_FILES, TASK_REQUIREMENTS_FILE } from './task-requirements.ts';
import { errorCode, isRecord, parseJson } from './unknowns.ts';
import { deferrals, parseInventory, readPlan, readResearch } from './inventory.ts';

export { lessonClass, readPath, CONNECT_LEAD, imageTarget, KNOWN_TOOLS_HEADING, missionKnownTools };

export type Finding = { code: string; file: string; message: string; warning: boolean };

type Blocks = ReturnType<typeof parseBlocks>;
type Block = NonNullable<ReturnType<Blocks['get']>>;
type BlockSpan = ReturnType<typeof blockSpans>[number];
type Quiz = ReturnType<typeof parseQuiz>;
type PathLine = NonNullable<ReturnType<typeof readPath>>[number];
type AddFinding = (code: string, message: string) => void;
type LabConfig = { docs: readonly string[]; uses: readonly string[]; bypass: readonly string[] };
type BrandResult = ReturnType<typeof readBrand>;
type LintContext = {
  recordReceipts?: boolean;
  entries: ReturnType<typeof buildManifest>['entries'];
  schema: Parameters<typeof checkCitations>[2];
  teachSchema: Parameters<typeof validateEntry>[1];
  now: Parameters<typeof checkCitations>[3];
  vaultPath?: string | null | undefined;
  lab?: LabConfig | undefined;
  env?: Parameters<typeof labSecretValues>[1] | undefined;
};
type ReplayScan = { files: ReadonlyMap<string, number>; examples: ReadonlySet<string>; paths: Set<string> };
type LabManifest = ReturnType<typeof readLabs> | Error;
type LessonContext = LintContext & { workspaceDir: string; brand?: BrandResult | null | undefined; manifest?: LabManifest | undefined; replayScan?: ReplayScan | undefined };
type ParsedLesson = { stepMap?: { target: string; current: boolean }[]; steps?: (ReturnType<typeof lessonElements>[number] & { completedControl: boolean })[]; segments?: ReturnType<typeof parseSegments>; blocks: Blocks; quiz: Quiz; cites: string[]; links: string[] };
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
  concept: ['model', 'fact', 'quiz'],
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
  const segments = isFormat2(html) ? parseSegments(html) : [];
  if (isFormat2(html)) {
    // Aggregate prose for the existing whole-lesson consumers; local rules use segments.
    blocks.clear();
    for (const block of blockSpans(html)) {
      const previous = blocks.get(block.name);
      blocks.set(block.name, previous ? { ...previous, html: previous.html + '\n' + block.html } : block);
    }
  }
  return {
    ...(isFormat2(html) ? {
      segments,
      stepMap: lessonElements(html, 'data-step-map').flatMap(map => [...openingTags(map.html)]
        .filter(tag => tag.name === 'a').map(tag => ({ target: (attrOf(tag.attrs, 'href') ?? '').replace(/^#/, ''), current: attrOf(tag.attrs, 'aria-current') === 'step' }))),
      steps: lessonElements(html, 'data-step').map(step => ({ ...step,
        completedControl: [...openingTags(step.html)].some(tag => tag.name === 'input' && attrOf(tag.attrs, 'type') === 'checkbox' && attrOf(tag.attrs, 'data-completed') !== null),
      })),
    } : {}),
    blocks,
    quiz: isFormat2(html) ? lessonItems(html) : parseQuiz(blocks.get('quiz')?.html ?? html),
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

function quizFindings(quiz: Quiz, cls: 'lesson' | 'review', ws: string, add: AddFinding, format2 = false) {
  if (quiz.error !== undefined) { add('QUIZ_JSON_INVALID', quiz.error); return; }
  const { items } = quiz;
  const graded = format2 ? items.filter(item => isRecord(item) && item.role !== 'opening') : items;
  if (graded.length < QUIZ_MIN_ITEMS) add('QUIZ_TOO_FEW', `quiz has ${graded.length} item(s), need at least ${QUIZ_MIN_ITEMS}`);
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

// Stage D (P11), advisory: an item's `tests` names the fact paragraph it tests, `fact:N` as the claims gate numbers the
// units of the fact block (unitHashes: its <p> elements, from 0). One warning names the items without the key, in a lesson
// whose shape lists a quiz; a `tests` that names no paragraph warns in any lesson. Review items name a `record` instead.
function quizTestsFindings(items: readonly unknown[], required: boolean, paragraphs: number, add: AddFinding) {
  const missing: number[] = [];
  items.forEach((item: unknown, itemIndex: number) => {
    const tests = isRecord(item) ? item.tests : undefined;
    if (tests === undefined) { missing.push(itemIndex); return; }
    const paragraph = typeof tests === 'string' ? /^fact:(\d+)$/.exec(tests)?.[1] : undefined;
    if (paragraph === undefined || Number(paragraph) >= paragraphs) add('WARN_QUIZ_TESTS_UNKNOWN', `quiz item ${itemIndex} tests ${JSON.stringify(tests)}, which names no paragraph of the fact block (${paragraphs} paragraphs, counted from fact:0)`);
  });
  if (required && missing.length) add('WARN_QUIZ_TESTS_MISSING', `quiz item${missing.length > 1 ? 's' : ''} ${missing.join(', ')} ${missing.length > 1 ? 'have' : 'has'} no "tests" naming the fact paragraph each tests ("tests": "fact:N")`);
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
  const questionBlocks = isFormat2(html) ? spans.filter(block => block.name === 'quiz' || block.name === 'predict') : [quiz, predict];
  for (const block of questionBlocks) {
    if (!block) continue;
    const count = offsets.filter((offset: number) => inside(offset, block)).length;
    if (count > 1) add('LESSON_QUIZ_SCRIPT_EXTRA', `${block.name} block has ${count} data-quiz scripts; the browser reads them all and the server reads at most one`);
  }
  const outside = offsets.filter((offset: number) => !questionBlocks.some(block => inside(offset, block))).length;
  if (outside) add('LESSON_QUIZ_SCRIPT_EXTRA', `${outside} data-quiz script(s) outside the quiz and predict blocks; the browser reads them and the server ignores them`);
}

// --- Scripts that are not the plugin's ---
// With --terminal or --labs a script in a served page can use the shell and lab routes, so each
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
const OWN_SCRIPT_TAIL = '; read it before you serve this page with --terminal or --labs';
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

// Bullets under a heading (any level) whose text matches `headingRe`, lower-cased.
// null when the heading is absent.
function missionList(workspaceDir: string, headingRe: RegExp) {
  const missionFile = join(workspaceDir, 'MISSION.md');
  if (!existsSync(missionFile)) return null;
  let found = false;
  let inSection = false;
  const out = new Set<string>();
  for (const line of readFileSync(missionFile, 'utf8').split(/\r?\n/)) {
    if (/^#{1,6}\s/.test(line)) { inSection = headingRe.test(line); if (inSection) found = true; continue; }
    const match = inSection && /^\s*(?:[-*]|\d+\.)\s+(.+?)\s*$/.exec(line);
    if (match) out.add(captured(match[1], 'missionList').replace(/`/g, '').toLowerCase());
  }
  return found ? out : null;
}

// The mission's Floor: terms they can define, terms they named as new (tools: missionKnownTools).
export function missionFloor(workspaceDir: string): MissionFloor {
  return {
    knownTerms: missionList(workspaceDir, /^#{1,6}\s+known terms\b/i),
    newTerms: missionList(workspaceDir, /^#{1,6}\s+new to me\b/i),
  };
}

const BODY_ATTR_VALUE_GROUP = 2;
const bodyAttrList = (html: string, attr: string) => {
  const match = new RegExp(`<body\\b[^>]*\\b${attr}\\s*=\\s*(["'])([^"']*)\\1`, 'i').exec(html);
  return match ? captured(match[BODY_ATTR_VALUE_GROUP], 'bodyAttrList').split(',').map((term: string) => term.trim().toLowerCase()).filter(Boolean) : [];
};

// Terms declared by `data-introduces` on published lessons at or below `lessonId`, or strictly earlier when requested.
export function introducedTerms(workspaceDir: string, lessonId: string, earlierOnly = false): Set<string> {
  const out = new Set<string>();
  for (const lessonFile of listDir(join(workspaceDir, 'lessons'), '.html')) {
    const id = lessonIdOf(lessonFile);
    if (!LESSON_ID_RE.test(id) || lessonNumberOf(id) > lessonNumberOf(lessonId) || earlierOnly && lessonNumberOf(id) === lessonNumberOf(lessonId)) continue;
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
function proseOf(blocks: Blocks, quiz: Quiz, noCode: boolean = false, format2 = false) {
  let text = '';
  for (const [name, block] of blocks) {
    if (name === 'sources' || name === 'followup') continue;
    const html = block.html.replace(/<pre\b[\s\S]*?<\/pre>/gi, ' ').replace(/<script\b[\s\S]*?<\/script>/gi, ' ');
    text += ' ' + textOf(noCode ? html.replace(/<code\b[\s\S]*?<\/code>/gi, ' ') : html);
  }
  const predict = blocks.get('predict');
  const items = predict && !format2 ? parseQuiz(predict.html).items ?? [] : [];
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

// Tools a lesson gives without teaching them: commands the learner needs only to get around (issue 158).
const givesList = (html: string) => (lessonBodyAttr(html, 'data-gives') ?? '').split(',').map((tool: string) => tool.trim().toLowerCase()).filter(Boolean);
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

// The tools a lesson's commands invoke, as a Map of tool -> block name. Format 2 reads
// explicit commands in every block occurrence; the following heuristics are for format 1. In `example`, a command is a <pre>
// line starting with `$ `; in `step`, every non-empty, non-comment <pre> line is a command, read after a `$ ` prompt
// (LESSON_STEP_PROMPT reports the prompt). One tool per
// pipe, `&&` or `;` segment, skipping VAR=value prefixes. Tokens with a path separator are not tools, and the
// workspace's ./check and ./reset wrappers are none (issue 79 D9).
export function commandTools(source: Blocks | string): Map<string, string> {
  const format2 = typeof source === 'string' && isFormat2(source);
  const blocks = typeof source === 'string' ? parseBlocks(source) : source;
  const entries = format2 ? blockSpans(source).map(block => [block.name, block] satisfies [string, Block]) : ['example', 'step'].flatMap(name => {
    const block = blocks.get(name);
    return block ? [[name, block] satisfies [string, Block]] : [];
  });
  const tools = new Map<string, string>();
  for (const [name, block] of entries) {
    if (!format2 && !['example', 'step'].includes(name)) continue;
    const lines = format2 ? commandElements(block.html).map(command => command.text) : name === 'example' ? exampleCommands(blocks) : preLines(block.html).filter((stepLine: string) => stepLine && !stepLine.startsWith('#')).map((stepLine: string) => stepLine.replace(/^\$ /, ''));
    for (const line of lines) {
      for (const seg of line.split(/\s\|\s|\s&&\s|\s;\s/)) {
        const words = seg.trim().split(/\s+/).filter((word: string) => word && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
        if (words[0] === './check' || words[0] === './reset') continue;
        const tool = words[0]?.replace(/^\.\//, '').toLowerCase();
        if (tool && /^[a-z0-9._-]+$/.test(tool) && !tools.has(tool)) tools.set(tool, name);
      }
    }
  }
  return tools;
}

// Spec 22 D1: the complete block's command, its withheld part as a wildcard, must be one the example ran.
function completeFindings(complete: Block, blocks: Blocks, add: AddFinding, raw?: string) {
  if (raw !== undefined) {
    const commands = commandElements(complete.html);
    const workedCommands = commandElements(raw);
    const examples = blockSpans(raw).filter(block => block.name === 'example');
    if (!commands.length || commands.some(command => {
      const worked = workedCommands.find(element => element.id === attrOf(command.attrs, 'data-worked'));
      return !worked || worked.offset >= complete.start || !examples.some(example => example.start <= worked.offset && worked.end <= example.end);
    })) add('LESSON_COMPLETE_NOT_WORKED', 'completion must refer to an earlier worked command with data-worked');
    return;
  }
  const pres = [...complete.html.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi)].map((match: RegExpExecArray) => captured(match[1], 'completeFindings'));
  const pre = pres.find((html: string) => WITHHELD.test(html));
  const line = unescapeHtml((pre ?? '').replace(WITHHELD, '\0').replace(/<[^>]*>/g, '')).split('\n').map((commandLine: string) => commandLine.trim()).find((commandLine: string) => commandLine.includes('\0'));
  if (line === undefined) { add('LESSON_COMPLETE_NOT_WORKED', 'complete block has no <pre> command with <mark aria-label="withheld">'); return; }
  const cmd = line.replace(/^\$ /, '');
  const re = new RegExp(`^${cmd.split('\0').map(escapeRegExp).join('.+')}$`);
  if (!exampleCommands(blocks).some((command: string) => re.test(command))) add('LESSON_COMPLETE_NOT_WORKED', `complete command "${cmd.replace('\0', '____')}" with the withheld part filled is no command the example block ran`);
  // Advisory: some commands print nothing.
  if (pre !== undefined && pres.indexOf(pre) === pres.length - 1) add('WARN_COMPLETE_NO_OUTPUT', 'complete block has no output <pre> after its command <pre>; show the expected output unless the command prints nothing');
}

// Format 2 validates command/output links across a page; format 1 retains its advisory:
// an example <pre> whose non-empty lines are all `$ ` commands shows no output; some commands print nothing.
function exampleOutputFindings(example: Block, add: AddFinding, format2 = false) {
  if (format2) {
    for (const finding of commandFindings(example.html, commandElements(example.html))) add(finding.code, finding.message);
    return;
  }
  for (const pre of example.html.match(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi) ?? []) {
    const lines = preLines(pre).filter(Boolean);
    const [command] = lines;
    if (command !== undefined && lines.every((line: string) => line.startsWith('$ '))) add('WARN_EXAMPLE_NO_OUTPUT', `example <pre> "${command}" has no output line; show the output unless the command prints nothing`);
  }
}

// The ids requirements.json states, valid or not (TASK_REQUIREMENTS_INVALID judges them); null when it does not parse.
function authoredRequirementIds(file: string): Set<string> | null {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  const data = parseRequirementsDocument(text);
  if ('problem' in data) return null;
  return new Set(data.requirements.flatMap((requirement: unknown) => (isRecord(requirement) && typeof requirement.id === 'string' ? [requirement.id] : [])));
}

// A <details> without open or an element with hidden, in page order. A checked task's <details data-solution> and a
// <details data-hint> naming one of the lesson's requirement ids stay closed (LESSON_TASK_SOLUTION); with `hintIds` null
// (requirements.json is reported missing or unreadable) no hint is judged. Stage D (P20): a <details data-answer> inside
// a connect block, the prompt's model answer, stays closed too.
function procedureFindings(ws: string, id: string, raw: string, add: AddFinding) {
  const line = lessonPathLine(ws, id);
  const listed = line?.procedures?.filter(procedure => procedure !== 'none') ?? [];
  const nodes = lessonElements(raw, 'data-procedure');
  for (const activity of lessonElements(raw, 'data-step')) if (!nodes.some(node => node.offset <= activity.offset && node.end >= activity.end)) {
    add('LESSON_PROCEDURE_UNKNOWN', 'activity needs data-procedure on itself or its procedure wrapper');
  }
  const blocks = lessonElements(raw, 'data-block');
  const examples = blocks.filter(node => attrOf(node.attrs, 'data-block') === 'example');
  const firstAttempt = (procedure: string) => nodes.find(node => attrOf(node.attrs, 'data-procedure') === procedure &&
    !examples.some(example => example.offset <= node.offset && example.end >= node.end));
  for (const example of examples) if (attrOf(example.attrs, 'data-procedure') === null) add('LESSON_PROCEDURE_UNKNOWN', 'worked example needs data-procedure');
  if (!line?.procedures) add('LESSON_PROCEDURE_UNKNOWN', 'the path line needs procedures: ids or procedures: none');
  for (const node of nodes) if (!listed.includes(attrOf(node.attrs, 'data-procedure') ?? '')) {
    add('LESSON_PROCEDURE_UNKNOWN', 'data-procedure must name a procedure on the lesson path line');
  }
  for (const procedure of listed) if (!nodes.some(node => attrOf(node.attrs, 'data-procedure') === procedure)) {
    add('LESSON_PROCEDURE_UNKNOWN', `path procedure ${procedure} has no activity or worked example`);
  }
  for (const procedure of newProcedures(ws, listed)) {
    const worked = examples.filter(node => attrOf(node.attrs, 'data-procedure') === procedure);
    const first = firstAttempt(procedure);
    if (!worked.length) add('LESSON_EXAMPLE_MISSING', `new procedure ${procedure} needs a worked example`);
    else if (first && !worked.some(node => node.end < first.offset)) add('LESSON_EXAMPLE_ORDER', `worked example must precede the first attempt at ${procedure}`);
  }
  const links = lessonElements(raw, 'data-skip-example');
  const targets = lessonElements(raw, 'id');
  const concealed = [...lessonElements(raw, 'hidden'), ...lessonElements(raw, 'aria-hidden').filter(node => attrOf(node.attrs, 'aria-hidden') === 'true'),
    ...lessonElements(raw, 'style').filter(node => /display\s*:\s*none|visibility\s*:\s*hidden/i.test(attrOf(node.attrs, 'style') ?? ''))];
  for (const example of examples) {
    const procedure = attrOf(example.attrs, 'data-procedure');
    const first = procedure ? firstAttempt(procedure) : undefined;
    const laterAttempt = first && first.offset > example.end;
    const block = laterAttempt ? blocks.filter(node => node.offset <= first.offset && node.end >= first.end).at(-1) : undefined;
    const previous = examples.filter(node => node.end < example.offset).at(-1);
    const valid = links.some(link => link.name === 'a' && link.offset > (previous?.end ?? -1) && link.offset < example.end &&
      textOf(link.html).trim() && !concealed.some(node => node.offset <= link.offset && node.end >= link.end) &&
      targets.some(target => `#${target.id}` === attrOf(link.attrs, 'href') && target.offset > example.end &&
        (!laterAttempt || (block?.id && target.offset === block.offset))));
    if (!valid) add('LESSON_EXAMPLE_SKIP', laterAttempt
      ? `the skip link must name the id of the block that starts the first attempt at ${procedure}: ${block?.id ? block.id : 'the block needs an id'}`
      : 'worked example needs a visible skip link naming a target after the example');
  }
}

function closedContentFindings(html: string, solutionAllowed: boolean, hintIds: ReadonlySet<string> | null, connects: readonly BlockSpan[], add: AddFinding) {
  const activities = isFormat2(html) ? new Set([...lessonElements(html, 'data-step').map(node => node.id),
    ...(lessonItems(html).items ?? []).flatMap(item => isRecord(item) && typeof item.id === 'string' ? [item.id] : [])]) : new Set<string>();
  for (const { name, attrs, offset, complete } of openingTags(html)) {
    if (!complete) continue;
    const answer = attrOf(attrs, 'data-answer') !== null && connects.some(({ start, end }) => start <= offset && offset < end);
    if (attrOf(attrs, 'hidden') !== null) add('LESSON_CONTENT_CLOSED', `<${name}> has the hidden attribute; content must be in the open. Keeping teaching text open is the owner's rule.`);
    else if (name === 'details' && attrOf(attrs, 'open') === null && !answer && !((solutionAllowed || activities.has(attrOf(attrs, 'data-for') ?? '')) && attrOf(attrs, 'data-solution') !== null) && !activities.has(attrOf(attrs, 'data-hint') ?? '') && !(hintIds ? hintIds.has(attrOf(attrs, 'data-hint') ?? '') : attrOf(attrs, 'data-hint') !== null)) {
      add('LESSON_CONTENT_CLOSED', "<details> is closed; content must be in the open (only a task's solution, a hint for one of its requirement ids and the model answer inside a connect block may be closed). Keeping teaching text open is the owner's rule.");
    }
  }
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
    const target = imageTarget(ws, fromDir, src, { bytes: false });
    let served = target.ok;
    if (served) try { accessSync(join(ws, target.path), constants.R_OK); } catch { served = false; } // teach serve answers 404 for a file it cannot read
    if (!served) add('LESSON_IMG_MISSING', `${imagePrefix}: src ${src} is no file under lessons/, reference/ or assets/ that teach serve returns`);
    if (![...blocks.values()].some((block: Block) => block.html.includes(imageMatch[0]) && /\bdata-cite\s*=/i.test(block.html))) add('WARN_IMG_UNCITED', `${imagePrefix}: no data-cite in the block holding the <img>`);
  });
}

// Pause identities share the page namespace with authored HTML and question IDs.
function castPauseFindings(value: string | null, duration: number, identities: Set<string>, add: AddFinding, prefix: string) {
  let pauses;
  try { pauses = parseJson(decodeHtmlEntities(value ?? '')); } catch { pauses = null; }
  const invalid = () => add('LESSON_CAST_PAUSES', `${prefix}: provide a non-empty pause array with unique local IDs, action labels and increasing positive times within the recording`);
  if (!Array.isArray(pauses) || !pauses.length) { invalid(); return; }
  let previous = 0;
  for (const pause of pauses) {
    if (!isRecord(pause) || typeof pause.id !== 'string' || !LOCAL_ID_RE.test(pause.id) || identities.has(pause.id)
      || typeof pause.action !== 'string' || !pause.action.trim() || typeof pause.at !== 'number'
      || !Number.isFinite(pause.at) || pause.at <= previous || pause.at > duration) { invalid(); return; }
    identities.add(pause.id);
    previous = pause.at;
  }
}

// Issue 65: each element carrying data-cast (a replay). Its cast must be a file under assets/ that teach serve returns
// (LESSON_CAST_MISSING), parse (LESSON_CAST_INVALID) and match none of the scan's token shapes (LESSON_CAST_SECRET), and
// the element must be followed, after whitespace only, by its transcript in a <pre> (LESSON_CAST_TRANSCRIPT_MISSING).
function castFindings(html: string, ws: string, fromDir: string, add: AddFinding, scan?: ReplayScan, requirePauses = false) {
  const identities = new Set(lessonElements(html, 'id').flatMap(element => element.id ? [element.id] : []));
  for (const item of lessonItems(html).items ?? []) if (isRecord(item) && typeof item.id === 'string') identities.add(item.id);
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
    const target = imageTarget(ws, fromDir, cast, { bytes: false });
    if (scan && target.ok && target.path.startsWith('assets/')
      && overSecretCap(scan.files.get(target.path) ?? statSync(join(ws, target.path), { throwIfNoEntry: false })?.size)) continue;
    const castTarget = imageTarget(ws, fromDir, cast);
    if (!castTarget.ok || !castTarget.path.startsWith('assets/')) { add('LESSON_CAST_MISSING', `${replayPrefix}: data-cast ${cast} is no file under assets/ that teach serve returns`); continue; }
    if (castTarget.body === undefined) throw new Error('castFindings: expected the served cast body');
    scan?.paths.add(castTarget.path);
    let hits;
    try { hits = scanCast(castTarget.body.toString('utf8'), [], scan?.examples); }
    catch { add('LESSON_CAST_INVALID', `${replayPrefix}: ${castTarget.path} is not an asciicast v2 or v3 file`); continue; }
    if (requirePauses) {
      const { header, events } = parseCast(castTarget.body.toString('utf8'));
      const ASCIICAST_V3 = 3;
      const duration = header.version === ASCIICAST_V3 ? events.reduce((total, event) => total + event[0], 0) : events.at(-1)?.[0] ?? 0;
      castPauseFindings(attrOf(attrs, 'data-cast-pauses'), duration, identities, add, replayPrefix);
    }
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

function labSectionFindings(ws: string, raw: string, blocks: Blocks, shape: string, ctx: LessonContext, add: AddFinding, lessonNumber: string, draft: boolean) {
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
  if ((isFormat2(raw) || draft) && lab.verify) {
    if (lab.verify.checkerVersion !== CHECKER_VERSION || !lab.verify.requirements) add('LAB_VERIFY_DIAGNOSIS', 'verify needs checkerVersion: 2 and an explicit requirements file');
    else {
      const definition = readRequirementsFile(ws, join(ws, lab.verify.requirements));
      const problem = definition.problems.length || definition.checkerVersion !== CHECKER_VERSION ? 'verify needs valid protocol 2 requirements' :
        checkerEvidenceProblem(ws, join(ws, lab.verify.script), definition.requirements.filter(requirementShape), join(ws, 'evidence', lessonNumber, 'verify-failures.json'));
      if (problem) add('LAB_VERIFY_DIAGNOSIS', String(problem));
      if (checkedTaskShape(shape) && lab.verify.requirements !== `evidence/${lessonNumber}/requirements.json`) add('LAB_VERIFY_DIAGNOSIS', 'a checked-task verify must refer to its task requirements');
    }
  }
  if (checkedTaskShape(shape) && !lab.verify) add('LAB_VERIFY_MISSING', `lab ${labRef.id} has no verify; a ${shape} lesson's lab needs one`);
}

function taskBlockFindings(spans: readonly BlockSpan[], add: AddFinding) {
  const task = spans.find(({ name }) => name === 'task');
  if (!task) return;
  const debrief = spans.find(({ name }) => name === 'debrief');
  if (debrief && debrief.start < task.start) add('LESSON_TASK_ORDER', 'debrief stands before task');
  const solutions = [...openingTags(task.html)].filter(({ name, attrs, complete }) =>
    name === 'details' && complete && attrOf(attrs, 'data-solution') !== null);
  if (solutions.length !== 1 || solutions.some(({ attrs }) => attrOf(attrs, 'open') !== null)) {
    add('LESSON_TASK_SOLUTION', 'task needs exactly one closed <details data-solution>');
  }
  for (const id of taskHints(task.html).invalid) add('LESSON_TASK_SOLUTION', `task hint ${id} is open or repeated`);
}

// Format 2 checks every numbered procedure, including disclosures. The legacy branch
// checks the numbered steps of a task block (LESSON-FORMAT.md, Checked task): each <li> of an <ol> outside the closed hints and
// solution holds one action and a data-expect element with what the learner sees. An item is overloaded when, with its
// data-expect element and the contents of its <code> elements left out, a `.`, `?` or `!` is followed by whitespace and
// a capital letter (a second sentence), or when it holds more than one <code data-command>.
// ponytail: regex over the block, so a data-expect element that nests its own tag name ends early and an inner list's
// items are read as the outer item's text; parse elements if a lesson needs either.
const SECOND_SENTENCE_RE = /[.?!]["')\]]*\s+\p{Lu}/u;
function taskStepFindings(taskHtml: string, add: AddFinding, format2 = false) {
  if (format2) {
    const elements = lessonElements(taskHtml);
    const inside = (outer: typeof elements[number], inner: typeof elements[number]) => outer.start <= inner.offset && inner.end <= outer.end;
    const lists = elements.filter(element => element.name === 'ol' && !elements.some(parent => attrOf(parent.attrs, 'data-step-map') !== null && inside(parent, element)));
    const items = elements.filter(element => element.name === 'li' && lists.some(list => inside(list, element)));
    for (const item of items) {
      if (attrOf(item.attrs, 'data-step') === null || !LOCAL_ID_RE.test(item.id)) add('LESSON_PROCEDURE_LIST', 'each numbered procedure item needs li[data-step] and an id');
      const children = lessonElements(item.html);
      const omitted = children.filter(child => ['code', 'pre', 'details', 'label', 'ol', 'ul'].includes(child.name) || attrOf(child.attrs, 'data-expect') !== null);
      let action = item.html;
      for (const child of omitted.filter(child => !omitted.some(parent => parent !== child && inside(parent, child))).sort((left, right) => right.offset - left.offset)) {
        const close = action.indexOf('>', child.end);
        action = action.slice(0, child.offset) + ' ' + action.slice(close === -1 ? child.end : close + 1);
      }
      const commands = commandElements(item.html).filter(command => !children.some(child => ['details', 'li'].includes(child.name) && inside(child, command)));
      const prose = textOf(action);
      if (commands.length > 1 || SECOND_SENTENCE_RE.test(prose) || /\b(?:and|then)\s+(?:run|write|create|open|save|check|start|stop|reset|install|type|copy)\b/i.test(prose)) add('LESSON_STEP_OVERLOADED', 'give each procedure step one action');
      const results = children.filter(child => attrOf(child.attrs, 'data-expect') !== null && textOf(child.html).trim());
      if (!results.some(result => attrOf(result.attrs, 'data-expect') === item.id || commands.some(command => command.id === attrOf(result.attrs, 'data-expect')))) add('LESSON_STEP_NO_EXPECT', 'each procedure step needs a nonempty expected result');
    }
    const minimumProcedureActions = 3;
    for (const procedure of elements.filter(element => element.name !== 'ol' && attrOf(element.attrs, 'data-procedure') !== null)) {
      if (elements.filter(element => element.name === 'li' && inside(procedure, element) && !lists.some(list => inside(list, element))).length >= minimumProcedureActions) {
        add('LESSON_PROCEDURE_LIST', 'put three or more procedure actions in a numbered list');
      }
    }
    for (const block of blockSpans(taskHtml)) {
      const local = lessonElements(block.html);
      const steps = local.filter(element => attrOf(element.attrs, 'data-step') !== null);
      const actions = [...steps, ...commandElements(block.html).filter(command => !steps.some(step => inside(step, command)))].filter(action => !local.some(parent => parent.name === 'ol' && inside(parent, action)));
      if (actions.length >= minimumProcedureActions) add('LESSON_PROCEDURE_LIST', 'put three or more procedure actions in a numbered list');
    }
    return;
  }
  const open = taskHtml.replace(/<details\b[\s\S]*?<\/details>/gi, '');
  const items = [...open.matchAll(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi)].flatMap((list: RegExpExecArray) => [...captured(list[1], 'taskStepFindings').matchAll(/<li\b[^>]*>([\s\S]*?)(?=<li\b|<\/li>|$)/gi)]);
  for (const [i, item] of items.entries()) {
    const html = captured(item[1], 'taskStepFindings');
    const action = html.replace(/<([a-z][a-z0-9]*)\b[^>]*\sdata-expect\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
    const commands = action.match(/<code\b[^>]*\sdata-command\b/gi)?.length ?? 0;
    const text = unescapeHtml(action.replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, 'code').replace(/<[^>]*>/g, ''));
    if (commands > 1 || SECOND_SENTENCE_RE.test(text)) add('LESSON_STEP_OVERLOADED', `task step ${i + 1} holds more than one sentence or more than one command; give each step one action`);
    if (action === html) add('LESSON_STEP_NO_EXPECT', `task step ${i + 1} has no data-expect element saying what the learner sees when the step worked`);
  }
}

const SOURCE_LINK_CITE_GROUP = 2;
const SOURCE_LINK_NUMBER_GROUP = 3;
const STYLE_VALUE_GROUP = 2;
// Format 2 checks use page offsets for order and segment maps for local multiplicity.
function segmentFindings(raw: string, review: boolean, add: AddFinding) {
  const segments = parseSegments(raw);
  const spans = blockSpans(raw);
  const tags = [...openingTags(raw)];
  const elements = lessonElements(raw, 'id');
  const identities = new Set<string>();
  const identity = (id: unknown, local = true) => {
    if (typeof id !== 'string' || (local && !LOCAL_ID_RE.test(id)) || identities.has(id)) {
      add('LESSON_ID_INVALID', `invalid or repeated local id: ${String(id)}`);
    }
    if (typeof id === 'string') identities.add(id);
  };
  const targets = new Set((lessonItems(raw).items ?? []).flatMap(item => isRecord(item) && typeof item.tests === 'string' ? [item.tests] : []));
  for (const element of elements) identity(element.id, targets.has(element.id) ||
    ['data-segment', 'data-step', 'data-command'].some(attribute => attrOf(element.attrs, attribute) !== null));
  if (!segments.length) add('LESSON_SEGMENT_MISSING', 'use section[data-segment] for the lesson segments');
  const containing = (offset: number) => segments.find(segment => segment.start <= offset && offset < segment.end);
  const frame = new Set([...FRAME, 'prereq']);
  if (tags.some(tag => /^(?:p|pre|ol|ul|figure|table)$/.test(tag.name) && !containing(tag.offset) &&
      !spans.some(block => (frame.has(block.name) || block.name === 'lab') && block.start <= tag.offset && tag.offset < block.end) &&
      !lessonElements(raw, 'data-step-map').some(map => map.start <= tag.offset && tag.offset < map.end))) {
    add('LESSON_SEGMENT_MISSING', 'teaching content belongs inside a segment');
  }
  const seen = new Set<string>();
  for (const block of spans) {
    const segment = containing(block.offset);
    const key = frame.has(block.name) || block.name === 'lab' ? block.name : `${segment?.offset ?? 'outside'}/${block.name}`;
    if (seen.has(key)) add('LESSON_BLOCK_REPEATED', `repeated block: ${key}`);
    seen.add(key);
    if (block.name !== 'lab' && (frame.has(block.name) ? segment !== undefined : segment === undefined)) add('LESSON_BLOCK_ORDER', `${block.name} is outside its frame or segment scope`);
  }
  const maps = lessonElements(raw, 'data-step-map');
  const map = maps[0];
  const mapLinks = map ? lessonElements(map.html).filter(tag => tag.name === 'a') : [];
  const mapLists = map ? lessonElements(map.html).filter(tag => tag.name === 'ol') : [];
  const mapList = mapLists[0];
  const mapItems = map ? lessonElements(map.html).filter(tag => tag.name === 'li') : [];
  if (mapLists.length !== 1 || !mapList || mapItems.length !== segments.length ||
      mapLinks.some(link => /^\s*\d+[.)]?\s/.test(textOf(link.html)) ||
        !mapItems.some(item => mapList.start <= item.offset && item.end <= mapList.end && item.start <= link.offset && link.end <= item.end)) ||
      maps.length !== 1 || !map || map.offset > (segments[0]?.offset ?? -1) ||
      mapLinks.map(tag => attrOf(tag.attrs, 'href')).join() !== segments.map(segment => '#' + segment.id).join() ||
      mapLinks.filter(tag => attrOf(tag.attrs, 'aria-current') === 'step').length !== 1) {
    add('LESSON_SEGMENT_MAP', 'one ordered-list step map before the segments must link every segment in order with unnumbered labels and mark one current step');
  }
  const headings = tags.filter(tag => /^h[1-6]$/.test(tag.name));
  let level = 0;
  let badOutline = headings.filter(tag => tag.name === 'h1').length !== 1;
  const SEGMENT_HEADING_LEVEL = 2;
  for (const heading of headings) {
    const next = Number(heading.name.slice(1));
    if (next > level + 1) badOutline = true;
    const segment = containing(heading.offset);
    if (next === 1 && segment || next === SEGMENT_HEADING_LEVEL && !segment) badOutline = true;
    level = next;
  }
  for (const segment of segments) {
    if (!segment.id) identity(segment.id);
    if (!segment.heading || headings.filter(tag => tag.name === 'h2' && containing(tag.offset) === segment).length !== 1 ||
        segments.some(other => other !== segment && other.offset > segment.offset && other.end <= segment.end)) badOutline = true;
  }
  if (badOutline) add('LESSON_HEADING_OUTLINE', 'use one h1, one h2 per segment, and no skipped heading levels');
  const questions: { item: Record<string, unknown>; block: BlockSpan }[] = [];
  for (const block of spans.filter(block => block.name === 'quiz' || block.name === 'predict')) {
    const parsed = parseQuiz(block.html, true);
    for (const item of parsed.items ?? []) {
      if (!isRecord(item)) continue;
      identity(item.id);
      questions.push({ item, block });
      if (!['opening', 'retrieval', 'final'].includes(String(item.role)) ||
          (block.name === 'predict') !== (item.role === 'opening')) add('QUIZ_ROLE_INVALID', `question ${String(item.id)} needs the role of its predict or quiz block`);
      if (!review && (typeof item.tests !== 'string' || !LOCAL_ID_RE.test(item.tests) || !elements.some(element => element.id === item.tests))) {
        add('QUIZ_TARGET_INVALID', `question ${String(item.id)} must name a content HTML id in tests`);
      }
      const target = elements.find(element => element.id === item.tests);
      if (target && item.role !== 'opening' && target.offset >= block.offset) add('LESSON_BLOCK_ORDER', `retrieval ${String(item.id)} precedes its target`);
    }
  }
  for (const segment of segments) {
    const local = spans.filter(block => containing(block.offset) === segment);
    const localQuestions = questions.filter(question => containing(question.block.offset) === segment);
    const content = tags.filter(tag => containing(tag.offset) === segment &&
      /^(?:p|pre|ol|ul|figure|table|dfn)$/.test(tag.name) &&
      !local.some(block => (block.name === 'predict' || block.name === 'quiz') && block.start <= tag.offset && tag.offset < block.end));
    const teaching = local.filter(block => !['predict', 'quiz'].includes(block.name));
    const first = Math.min(...teaching.map(block => block.offset), ...content.map(tag => tag.offset));
    const last = Math.max(...teaching.map(block => block.end), ...content.map(tag => tag.end));
    const hasContent = first !== Infinity;
    const checks = tags.some(tag => containing(tag.offset) === segment && attrOf(tag.attrs, 'data-expect') !== null);
    if (!localQuestions.length && !checks) add('LESSON_SEGMENT_CHECK', `segment ${segment.id} has no check`);
    const openings = localQuestions.filter(question => question.item.role === 'opening');
    if (hasContent && (openings.length !== 1 || (openings[0]?.block.offset ?? Infinity) >= first)) add('LESSON_OPENING_MISSING', `segment ${segment.id} needs one opening before teaching`);
    if (hasContent && !localQuestions.some(question => question.item.role === 'retrieval' && question.block.offset >= last)) add('LESSON_RETRIEVAL_MISSING', `segment ${segment.id} needs retrieval after its content and actions`);
    if (lessonShape(raw) === 'diagnose' && openings.some(question => !/<pre\b/i.test(question.block.html))) add('LESSON_PREDICT_INVALID', 'a diagnose opening includes output to interpret');
    for (const [before, after] of [['model', 'fact'], ['task', 'debrief']]) {
      const prior = (before === undefined ? undefined : segment.blocks.get(before)) ??
        spans.find(block => block.name === before && block.end <= segment.offset);
      const later = after === undefined ? undefined : segment.blocks.get(after);
      if (later && (!prior || prior.start > later.start)) add('LESSON_BLOCK_ORDER', `${before} must precede ${after} in segment ${segment.id}`);
    }
    if (segment === segments.at(-1) && (hasContent || !localQuestions.some(question => question.item.role === 'final') ||
        attrOf(segment.attrs, 'data-retrieval') !== 'lesson')) add('LESSON_FINAL_RETRIEVAL_MISSING', 'the final segment must contain only navigation and final retrieval');
    if (segment !== segments.at(-1) && localQuestions.some(question => question.item.role === 'final')) add('LESSON_FINAL_RETRIEVAL_MISSING', 'final retrieval must follow all teaching segments');
  }
  if (!segments.length) add('LESSON_FINAL_RETRIEVAL_MISSING', 'the lesson needs a final retrieval segment');
  const firstSegment = segments[0]?.offset ?? Infinity;
  const lastSegment = segments.at(-1)?.end ?? -1;
  const mission = spans.find(block => block.name === 'mission');
  const sources = spans.find(block => block.name === 'sources');
  const followup = spans.find(block => block.name === 'followup');
  const prereq = spans.find(block => block.name === 'prereq');
  if ((headings.find(heading => heading.name === 'h1')?.offset ?? Infinity) >= (prereq?.offset ?? mission?.offset ?? -1) ||
      (mission?.offset ?? Infinity) >= firstSegment || (mission && map && mission.end > map.offset) ||
      (sources?.offset ?? -1) <= lastSegment || (followup?.offset ?? -1) <= (sources?.end ?? Infinity) ||
      (prereq && prereq.offset >= (mission?.offset ?? -1))) add('LESSON_BLOCK_ORDER', 'order the frame as prereq, mission, step map, segments, sources, followup');
  const procedures = lessonElements(raw, 'data-procedure');
  for (const activity of procedures) {
    const procedure = attrOf(activity.attrs, 'data-procedure');
    const example = spans.find(block => block.name === 'example' && block.offset <= activity.offset && activity.end <= block.end);
    if (example) continue;
    const worked = spans.filter(block => block.name === 'example' && attrOf(block.attrs, 'data-procedure') === procedure);
    // Whether a procedure needs an example is P2; P1a checks the order when an example is present.
    if (worked.length && !worked.some(block => block.end <= activity.offset)) add('LESSON_BLOCK_ORDER', `worked example follows the attempt at ${procedure}`);
  }
  for (const block of spans.filter(block => block.name === 'complete' || block.name === 'scaffold')) completeFindings(block, new Map(), add, raw);
  for (const step of lessonElements(raw, 'data-step')) {
    if (!step.id) identity(step.id);
    const controls = [...openingTags(step.html)].filter(tag => attrOf(tag.attrs, 'data-completed') !== null);
    if (controls.length !== 1 || controls.some(tag => tag.name !== 'input' || attrOf(tag.attrs, 'type') !== 'checkbox' || attrOf(tag.attrs, 'checked') !== null)) {
      add('LESSON_STEP_COMPLETED_MISSING', `step ${step.id} needs one initially clear completed checkbox`);
    }
  }
}

// Asset membership is read from real tags, including drafts at their published URL.
function assetFindings(html: string, workspace: string, page: string, add: AddFinding): void {
  const bundle = lessonBodyAttr(html, 'data-asset-bundle');
  if (!isFormat2(html) || bundle !== TEACH_BUNDLE) add('LESSON_ASSET_VERSION', 'format 2 requires data-asset-bundle="teach-2" on the body');
  const base = new URL(relative(workspace, page).replaceAll('\\', '/'), 'http://teach.local/');
  const paths = (tagName: string, attribute: string) => [...openingTags(html)]
    .filter(tag => tag.name === tagName && (tagName !== 'script' || SCRIPT_TYPES.has((attrOf(tag.attrs, 'type') ?? '').trim().toLowerCase())) && (tagName !== 'link' || (attrOf(tag.attrs, 'rel') ?? '').toLowerCase().split(/\s+/).includes('stylesheet')))
    .flatMap(tag => {
      const value = attrOf(tag.attrs, attribute);
      if (value === null) return [];
      try {
        const url = new URL(value, base);
        return [{ local: !OTHER_ADDRESS_RE.test(value.trim()) && url.origin === base.origin, path: decodeURIComponent(url.pathname) }];
      } catch { return [{ local: false, path: value }]; }
    });
  const styles = paths('link', 'href');
  const scripts = paths('script', 'src');
  for (const [name, loaded] of [['lesson.css', styles], ['quiz.js', scripts]] satisfies [string, typeof styles][]) {
    const members = loaded.filter(item => item.path.endsWith('/' + name));
    const expected = `/assets/${TEACH_BUNDLE}/${name}`;
    if (members.length !== 1 || members.some(item => !item.local || item.path !== expected)) {
      add('LESSON_ASSET_VERSION', `load exactly one ${name} from ${expected}`);
    }
  }
  if (styles.some(item => !item.local)) add('LESSON_ASSET_VERSION', 'additional stylesheets must be local');
  for (const issue of teachAssetIssues(workspace)) add(issue.code, issue.message);
}


function keyPointMissingFindings(raw: string, add: AddFinding): void {
  for (const segment of parseSegments(raw)) {
    const blocks = blockSpans(segment.html);
    const tags = [...openingTags(segment.html)];
    const teaching = blocks.some(block => !['predict', 'quiz'].includes(block.name)) ||
      tags.some(tag => /^(?:p|pre|ol|ul|figure|table|dfn)$/.test(tag.name) &&
        !blocks.some(block => ['predict', 'quiz'].includes(block.name) && block.start <= tag.offset && tag.offset < block.end));
    if (teaching && !tags.some(tag => attrOf(tag.attrs, 'data-key-point') !== null)) {
      add('LESSON_KEY_POINT_MISSING', `segment ${segment.id} needs a key-point mark on a short phrase, relation or step`);
    }
  }
}

function keyPointTestFindings(raw: string, add: AddFinding): void {
  const elements = lessonElements(raw);
  const targets = new Set((lessonItems(raw).items ?? []).flatMap(item => isRecord(item) &&
    (item.role === 'retrieval' || item.role === 'final') && !('record' in item) && typeof item.tests === 'string' ? [item.tests] : []));
  for (const mark of elements.filter(element => attrOf(element.attrs, 'data-key-point') !== null)) {
    const ancestors = elements.filter(element => element.id && element.offset <= mark.offset && element.end >= mark.end);
    if (!ancestors.some(element => targets.has(element.id))) {
      add('LESSON_KEY_POINT_UNTESTED', `key point ${ancestors.at(-1)?.id ?? 'has no ancestor-or-self id'}: a retrieval or final question must name it in tests`);
    }
  }
}

// Static screening, not a browser cascade: conditional rules remain relevant. Complex selectors
// are conservatively checked rather than claiming that an unparsed selector cannot affect a mark.
function keyPointMotionFindings(raw: string, workspace: string, page: string, add: AddFinding): void {
  const elements = lessonElements(raw);
  const marks = elements.filter(element => attrOf(element.attrs, 'data-key-point') !== null);
  if (!marks.length) return;
  const affected = elements.filter(element => marks.some(mark => element.offset <= mark.offset && mark.end <= element.end));
  const cssAsciiMax = 127;
  const normalize = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\\([0-9a-f]{1,6})\s?|\\([^\n])/gi,
    (whole: string, hex: string | undefined, escaped: string | undefined) => {
      if (!hex) return escaped ?? '';
      const point = parseInt(hex, HEX_RADIX);
      return point <= cssAsciiMax ? String.fromCodePoint(point) : whole;
    });
  const motion = (declarations: string) => [...normalize(declarations).matchAll(/(?:^|;)\s*(?:-webkit-)?(?:animation|transition)(?:-[a-z-]+)?\s*:\s*([^;{}]+)/gi)]
    .some(match => !/^(?:none|0s|0ms|0)(?:\s*!important)?$/i.test(captured(match[1], 'keyPointMotionFindings').trim()));
  const couldMatch = (selector: string) => {
    // Simple compounds can be excluded precisely. Pseudo classes, combinators and nesting may
    // depend on runtime state; screen them conservatively when motion is declared.
    if (/[\\:>+~&|]/.test(selector) || /\s/.test(selector.replace(/\[[^\]]*\]/g, '').trim())) return true;
    const attributes = [...selector.matchAll(/\[([\w-]+)(?:\s*=\s*["']?([^\]"']+)["']?)?\]/g)];
    const plain = selector.replace(/\[[^\]]*\]/g, '');
    const tag = /^[a-z][\w-]*/i.exec(plain)?.[0];
    const id = /#([\w-]+)/.exec(plain)?.[1];
    const classes = [...plain.matchAll(/\.([\w-]+)/g)].map(match => match[1]);
    if (tag === 'html' || selector === '*') return true;
    return affected.some(element => (!tag || tag.toLowerCase() === element.name) && (!id || id === element.id) &&
      classes.every(name => (attrOf(element.attrs, 'class') ?? '').split(/\s+/).includes(name ?? '')) &&
      attributes.every(match => {
        const value = attrOf(element.attrs, captured(match[1], 'keyPointMotionFindings'));
        return value !== null && (match[STYLE_VALUE_GROUP] === undefined || value === match[STYLE_VALUE_GROUP]);
      }));
  };
  for (const element of affected) if (motion(attrOf(element.attrs, 'style') ?? '')) {
    add('LESSON_KEY_POINT_ANIMATED', 'remove animation and transition from a key-point mark or its ancestor');
  }
  const visited = new Set<string>();
  function stylesheet(source: string, from: string): void {
    const target = imageTarget(workspace, dirname(from), source, { dirs: STATIC_DIRS });
    if (!target.ok || target.body == null) {
      add('LESSON_ASSET_MISSING', `cannot inspect key-point styles: ${source}`);
      return;
    }
    if (visited.has(target.path)) return;
    visited.add(target.path);
    inspect(target.body.toString('utf8'), join(workspace, target.path));
  }
  function inspect(source: string, from: string): void {
    const css = normalize(source);
    for (const imported of css.matchAll(/@import\s+(?:url\(\s*)?["']([^"']+)["']\s*\)?|@import\s+url\(\s*([^\s)]+)\s*\)/gi)) {
      stylesheet(imported[1] ?? captured(imported[STYLE_VALUE_GROUP], 'keyPointMotionFindings'), from);
    }
    for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (motion(captured(rule[STYLE_VALUE_GROUP], 'keyPointMotionFindings')) &&
          captured(rule[1], 'keyPointMotionFindings').split(',').some(selector => couldMatch(selector.trim()))) {
        add('LESSON_KEY_POINT_ANIMATED', `remove animation and transition that may affect a key-point mark or its ancestor (${relative(workspace, from)})`);
      }
    }
  }
  for (const element of elements) {
    if (element.name === 'style') inspect(element.html, page);
    if (element.name === 'link' && (attrOf(element.attrs, 'rel') ?? '').toLowerCase().split(/\s+/).includes('stylesheet')) {
      stylesheet(attrOf(element.attrs, 'href') ?? '', page);
    }
  }
}

// D1: one ephemeral index joins this lesson's inventory with authored links, targets and citations.
function lessonIndex(raw: string, inventory: ReturnType<typeof parseInventory>) {
  const elements = lessonElements(raw);
  const contains = (outer: typeof elements[number], inner: typeof elements[number]) => outer.offset <= inner.offset && inner.end <= outer.end;
  const closed = elements.filter(element => attrOf(element.attrs, 'hidden') !== null || element.name === 'details' && attrOf(element.attrs, 'open') === null);
  const blocks = elements.filter(element => attrOf(element.attrs, 'data-block') !== null);
  const ids = (attrs: string, name: string) => [...new Set((attrOf(attrs, name) ?? '').split(/\s+/).filter(Boolean))];
  const links = elements.map(element => {
    const block = blocks.filter(block => contains(block, element)).at(-1);
    const citations = elements.filter(link => link.name === 'a' && attrOf(link.attrs, 'data-cite') !== null &&
      (contains(element, link) || block && contains(block, link))).flatMap(link => extractCites(raw.slice(link.offset, link.start)));
    return { element, teaches: ids(element.attrs, 'data-teaches-item'), needs: ids(element.attrs, 'data-needs'),
      closed: closed.filter(outer => contains(outer, element)), citations };
  });
  const items = (inventory?.items ?? []).map(item => {
    const declared = links.filter(link => link.teaches.includes(item.id) && ['p', 'li', 'figure'].includes(link.element.name));
    const open = declared.filter(link => !link.closed.length);
    const locations = declared.filter(link => !link.closed.length || item.kind === 'step' && lessonShape(raw) === 'task' &&
      link.closed.every(outer => outer.name === 'details' && attrOf(outer.attrs, 'data-solution') !== null && attrOf(outer.attrs, 'hidden') === null));
    return { ...item, open, locations };
  });
  const questions = (lessonItems(raw).items ?? []).filter(isRecord).map(item => {
    const target = elements.find(element => element.id === item.tests);
    return { id: item.id, role: item.role, target, teaches: target && links.some(link => link.teaches.length && contains(target, link.element)) };
  });
  return { elements, links, items, questions };
}

function itemIndexFindings(raw: string, ws: string, id: string, draft: boolean, review: boolean, entries: LintContext['entries'], add: AddFinding) {
  const plan = readPlan(ws, lessonNumberOf(id));
  const inventory = plan === null ? null : parseInventory(plan);
  const index = lessonIndex(raw, inventory);
  for (const link of index.links) {
    const { element } = link;
    const label = element.id || `<${element.name}>`;
    for (const item of new Set([...link.teaches, ...link.needs])) {
      if (!index.items.some(known => known.id === item)) add('LESSON_ITEM_UNKNOWN', `${label} names unknown inventory item ${item}`);
    }
    if (!draft || !inventory) continue;
    if (attrOf(element.attrs, 'data-teaches-item') !== null && !['p', 'li', 'figure'].includes(element.name) ||
        attrOf(element.attrs, 'data-needs') !== null && !(element.name === 'p' || element.name === 'li' && attrOf(element.attrs, 'data-step') !== null)) {
      add('LESSON_ITEM_ELEMENT', `${label} has a teaching or need attribute on an unsupported element`);
    }
    if (link.teaches.length && (!link.citations.length || link.citations.some(cite => !entries.some(entry => entry.id === cite)))) {
      add('LESSON_TEACHING_CITE', `${label} teaching ${link.teaches.join(' ')} needs resolving data-cite links in the element or its enclosing block`);
    }
  }
  if (!draft) return;
  if (inventory) {
    for (const item of index.items.filter(item => item.mark === 'here')) {
      if (item.open.length > 1) add('LESSON_ITEM_DUPLICATE', `${item.id} has more than one declared open teaching location`);
      if (!item.locations.length) add('LESSON_ITEM_MISSING', `${item.id} has no declared teaching location outside closed content`);
      const first = item.locations[0];
      for (const link of index.links) if (first && link.needs.includes(item.id) && link.element.offset < first.element.offset) {
        add('LESSON_NEED_BEFORE_TEACHING', `${link.element.id || `<${link.element.name}>`} needs ${item.id} before its first declared teaching location`);
      }
    }
    if (!review) for (const question of index.questions) {
      if (['retrieval', 'final'].includes(String(question.role)) && !question.teaches) add('LESSON_TEACHING_TARGET', `question ${String(question.id)} has no target carrying or containing data-teaches-item`);
    }
  }
  // Read each block in page order through the same prose reader as term availability. The prefix
  // of the definition's sentence is allowed; completed sentences and earlier blocks are not.
  const known = new Set([...(missionFloor(ws).knownTerms ?? []), ...introducedTerms(ws, id, true)]);
  const introduces = bodyAttrList(raw, 'data-introduces');
  for (const term of trackedTerms(ws)) {
    if (known.has(term) || !introduces.includes(term)) continue;
    const definition = index.elements.find(element => element.name === 'dfn' && textOf(element.html).toLowerCase() === term);
    if (!definition) continue; // LESSON_DFN_MISSING owns missing definitions.
    let before = '';
    for (const block of blockSpans(raw)) {
      if (block.offset >= definition.offset) break;
      const holdsDefinition = block.start <= definition.offset && definition.offset < block.end;
      const html = holdsDefinition ? raw.slice(block.start, definition.offset) : block.html;
      const quiz = ['predict', 'quiz'].includes(block.name) && !holdsDefinition ? parseQuiz(html, true) : { items: [] };
      const prose = proseOf(new Map([[block.name, { ...block, html }]]), quiz, true, true);
      const sentenceEnd = [...prose.matchAll(/[.!?](?=\s|$)/g)].at(-1);
      before += ' ' + (holdsDefinition ? prose.slice(0, (sentenceEnd?.index ?? -1) + 1) : prose);
    }
    if (termRe(term).test(before)) add('LESSON_TERM_BEFORE_DEFINITION', `term "${term}" is used before the sentence defining it in <dfn>`);
  }
}

export function lintLesson(filePath: string, ctx: LessonContext): Finding[] {
  const cls = lessonClass(filePath);
  if (!cls) return [];
  const ws = ctx.workspaceDir;
  const file = relative(ws, filePath).replace(/\\/g, '/');
  const findings: Finding[] = [];
  const add = (code: string, message: string, warning = code.startsWith('WARN_')) => findings.push({ code, file, message, warning });
  // The severity of LESSON_RUBRIC_UNMET: a violation in drafts/, a warning on a published page.
  const draft = lessonPage(filePath)?.draft === true;
  const addByDraft: AddFinding = (code, message) => add(code, message, !draft);
  const raw = readFileSync(filePath, 'utf8');
  const format2 = cls !== 'reference' && isFormat2(raw);
  if (cls !== 'reference' && !format2) add(draft ? 'LESSON_FORMAT_REQUIRED' : 'LESSON_FORMAT_OLD', 'lesson format 2 is required for drafts; published old lessons retain legacy checks', !draft);
  if (format2) segmentFindings(raw, cls === 'review', add);
  if (isFormat2(raw)) itemIndexFindings(raw, ws, lessonIdOf(basename(filePath)), draft, cls === 'review', ctx.entries, add);
  if (isFormat2(raw) || draft) {
    exampleOutputFindings({ html: raw, attrs: '', start: 0 }, add, true);
    taskStepFindings(raw, add, true);
  }
  const page = publishedPagePath(filePath);
  if (format2 || draft) {
    assetFindings(raw, ws, page, add);
    keyPointMissingFindings(raw, add);
    keyPointTestFindings(raw, add);
    keyPointMotionFindings(raw, ws, page, add);
  }
  const { blocks, quiz, cites, links } = parseLesson(raw);
  const spans = blockSpans(raw);
  const occurrences = new Map<string, number>();
  for (const { name } of spans) occurrences.set(name, (occurrences.get(name) ?? 0) + 1);
  for (const [name, count] of occurrences) if (!format2 && count > 1) add('LESSON_BLOCK_REPEATED', `block ${name} occurs ${count} times`);
  quizScriptFindings(raw, spans, add);
  ownScriptFindings(raw, ws, page, add);

  if (format2 && cls === 'review' && lessonShape(raw) !== 'review') add('LESSON_SHAPE_MISMATCH', 'a format 2 review declares data-shape="review"');
  if (format2 && cls === 'lesson' && !lessonShape(raw)) add('LESSON_SHAPE_UNKNOWN', 'a format 2 lesson declares its shape');
  const shape = cls === 'lesson' ? (lessonShape(raw) ?? '') : '';
  const shaped = Object.hasOwn(SHAPES, shape);
  if (shape && !shaped) add('LESSON_SHAPE_UNKNOWN', `data-shape ${shape} is not one of ${Object.keys(SHAPES).join(', ')}`);
  const middle = shaped ? SHAPES[shape] : undefined;
  if (shaped && middle === undefined) throw new Error('lintLesson: expected blocks for an own shape');
  const shapeRequired = middle ? [...FRAME, ...middle] : shape ? FRAME : UNSHAPED[cls];
  const reading = cls !== 'reference' && isReadingCourse(ws);
  const required = reading ? shapeRequired.filter((name) => !ASKING_BLOCKS.has(name)) : shapeRequired;
  for (const blockName of required) if (!blocks.has(blockName)) add('LESSON_SHAPE_BLOCK_MISSING', `missing block: ${blockName}${shape ? ` (shape ${shape})` : ''}`);
  const teaches = teachesList(raw);
  if (shaped && shape !== 'task' && (shape === 'tool') !== (teaches.length > 0)) add('LESSON_SHAPE_MISMATCH', shape === 'tool' ? 'shape tool needs data-teaches naming the tool it teaches' : `shape ${shape} carries data-teaches; only a tool or task lesson does`);
  if (shape === 'task') {
    for (const name of taskBlocksWithVisiblePre(raw, spans)) add('LESSON_TASK_COMMAND', `${name} has a visible <pre>`);
    taskBlockFindings(spans, add);
    if (!format2 && !draft) taskStepFindings(blocks.get('task')?.html ?? '', addByDraft);
  }
  // The shape's middle blocks that are present, in page order; an optional block has no stated place and is not compared.
  // A debrief before the task is LESSON_TASK_ORDER's.
  if (middle && !format2) {
    const debriefFirst = (blocks.get('debrief')?.start ?? Infinity) < (blocks.get('task')?.start ?? -Infinity);
    const listed = middle.filter((name) => blocks.has(name) && !(debriefFirst && name === 'debrief'));
    const found = listed.toSorted((left, right) => (blocks.get(left)?.start ?? 0) - (blocks.get(right)?.start ?? 0));
    if (found.join() !== listed.join()) addByDraft('LESSON_BLOCK_ORDER', `blocks ${found.join(', ')} are not in the order of shape ${shape}: ${listed.join(', ')}`);
  }
  const complete = blocks.get('complete');
  if (complete && !format2) completeFindings(complete, blocks, add);
  const example = blocks.get('example');
  if (example && !isFormat2(raw) && !draft) exampleOutputFindings(example, add);
  for (const line of isFormat2(raw) || draft ? [] : preLines(blocks.get('step')?.html ?? '')) {
    if (line.startsWith('$ ')) addByDraft('LESSON_STEP_PROMPT', `step line "${line}" starts with the prompt "$ "; state the command without it`);
  }
  const predict = blocks.get('predict');
  if (predict && !format2) {
    const pq = parseQuiz(predict.html);
    if (!/<pre\b/i.test(predict.html) || pq.error !== undefined || pq.items.length !== 1) add('LESSON_PREDICT_INVALID', `predict block needs one <pre> output and a data-quiz with one item${pq.error ? ` (${pq.error})` : ''}`);
  }
  const followup = blocks.get('followup');
  if (followup && !textOf(followup.html).includes(FOLLOWUP)) add('LESSON_FOLLOWUP_MISSING', `followup block lacks: ${FOLLOWUP}`);
  const connect = blocks.get('connect');
  if (connect && !textOf(connect.html).startsWith(CONNECT_LEAD)) add('WARN_CONNECT_LEAD', `connect block does not open with: ${CONNECT_LEAD}`);
  // Stage D (P20), advisory: a learner with nobody to judge the answer compares their own with the closed model answer.
  if (connect && ![...openingTags(connect.html)].some(({ name, attrs }) => name === 'details' && attrOf(attrs, 'data-answer') !== null && attrOf(attrs, 'open') === null)) {
    add('WARN_CONNECT_NO_ANSWER', 'connect block has no closed <details data-answer> holding a model answer with a citation');
  }

  const fact = blocks.get('fact');
  if (fact) {
    [...fact.html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].forEach((factMatch: RegExpExecArray, i: number) => {
      const para = captured(factMatch[1], 'lintLesson');
      if (!/<a\b[^>]*\bdata-cite\s*=/i.test(para)) add('LESSON_CLAIM_UNCITED', `fact paragraph ${i} has no data-cite: ${textOf(para).slice(0, FINDING_EXCERPT_MAX_CHARS)}`);
    });
  }
  const note = blocks.get('note');
  if (cls === 'reference' && note && !/\bdata-cite\s*=/i.test(note.attrs)) add('LESSON_CLAIM_UNCITED', 'note block has no data-cite');
  // Spec 37: a time-relative word asserts currency the vault already carries as last_verified. Advisory;
  // a quoted source sentence may hold one. <pre> and <code> are excluded; one warning per paragraph.
  for (const [name, proseBlock] of blocks) {
    if (name === 'sources') continue;
    [...proseBlock.html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].forEach((proseMatch: RegExpExecArray, i: number) => {
      const text = textOf(captured(proseMatch[1], 'lintLesson').replace(/<pre\b[\s\S]*?<\/pre>/gi, ' ').replace(/<code\b[\s\S]*?<\/code>/gi, ' '));
      const hit = TIME_WORDS.find((timeWord: string) => new RegExp(`(^|[^\\p{L}\\p{N}])${timeWord}(?![\\p{L}\\p{N}])`, 'iu').test(text));
      if (hit) add('WARN_LESSON_TIME_WORD', `${name} paragraph ${i} says "${hit}": ${text.slice(0, FINDING_EXCERPT_MAX_CHARS)}; take a version or date from the cited entry instead`);
    });
  }

  // Stale and superseded entries resolve; freshness is the claims gate's job.
  for (const citationCheck of checkCitations(cites.map((value: string) => ({ type: 'id', value })), ctx.entries, ctx.schema, ctx.now)) {
    if (citationCheck.status === 'uncovered') add('LESSON_CITE_UNRESOLVED', `data-cite ${citationCheck.value} has no vault entry`);
  }
  // Spec 22 D6.3: an authored [n] is the cited id's position in the sources list, as teach serve numbers it.
  const order = extractCites(blocks.get('sources')?.html ?? '');
  for (const [name, citedBlock] of blocks) {
    if (name === 'sources') continue;
    for (const sourceMatch of citedBlock.html.matchAll(/<a\b[^>]*\bdata-cite\s*=\s*(["'])([^"']+)\1[^>]*>\s*\[(\d+)\]\s*<\/a>/gi)) {
      const cite = captured(sourceMatch[SOURCE_LINK_CITE_GROUP], 'lintLesson');
      const sourceNumber = captured(sourceMatch[SOURCE_LINK_NUMBER_GROUP], 'lintLesson');
      const pos = order.indexOf(cite) + 1;
      if (Number(sourceNumber) !== pos) add('LESSON_CITE_NUMBER', `data-cite ${cite} is numbered [${sourceNumber}] but is ${pos ? `source ${pos}` : 'not'} in the sources list`);
    }
  }
  figureFindings(raw, add, !!ctx.brand);
  if (ctx.brand) {
    // Spec 50 D7: a colour literal in a style attribute or in a <style> element's declaration blocks (not its selectors).
    const css = [...raw.matchAll(/\sstyle\s*=\s*(["'])(.*?)\1/gis)].map((attributeMatch: RegExpExecArray) => captured(attributeMatch[STYLE_VALUE_GROUP], 'lintLesson'))
      .concat([...raw.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].flatMap((styleMatch: RegExpExecArray) => [...captured(styleMatch[1], 'lintLesson').matchAll(/\{([^{}]*)\}/g)].map((declarationMatch: RegExpExecArray) => captured(declarationMatch[1], 'lintLesson'))));
    const colours = new Set(css.flatMap((style: string) => style.match(/(?<!&)#[0-9a-f]{3,8}(?![\w-])|\b(?:rgb|hsl)a?\([^)]*\)/gi) ?? []));
    for (const col of colours) add('BRAND_OFF_PALETTE', `colour ${col} in a style attribute or <style> element; use a var(--token) the brand sets`);
    if (cls !== 'reference' && ctx.brand.brand?.voice) {
      const prose = proseOf(blocks, quiz, true, format2);
      for (const { term, use } of ctx.brand.brand.voice.avoid) {
        if (termRe(term, 'u').test(prose)) add('BRAND_VOICE', `uses "${term}"${use !== undefined ? `; use "${use}"` : ''} (brand voice.avoid)`);
      }
    }
  }
  imageFindings(raw, blocks, ws, dirname(page), add);
  castFindings(raw, ws, dirname(page), add, ctx.replayScan, format2 || draft);
  pairFindings(raw, add);
  for (const href of new Set(links)) {
    if (!linkResolves(ws, dirname(page), href, page)) add('LESSON_LINK_DANGLING', `href ${href} does not resolve`);
  }

  if (cls !== 'reference' && (format2 || blocks.has('quiz'))) quizFindings(quiz, cls, ws, add, format2);
  if (!format2 && cls === 'lesson' && blocks.has('quiz') && quiz.items) quizTestsFindings(quiz.items, middle?.includes('quiz') === true, fact?.html.match(/<p\b[^>]*>[\s\S]*?<\/p>/gi)?.length ?? 0, add);
  if (cls !== 'reference' && labFollowsUse(raw)) add('WARN_LAB_AFTER_USE', 'place the lab before its first use; an earlier instruction or runnable command may need it', true);
  if (cls !== 'reference' && LAB_OPEN_RE.test(raw)) labSectionFindings(ws, raw, blocks, shape, ctx, add, lessonNumberOf(basename(filePath)), draft);

  if (cls === 'lesson') {
    const html = raw;
    const id = lessonIdOf(basename(filePath));
    const model = blocks.get('model');
    if (model) {
      if (!/\bdata-cite\s*=/i.test(model.html)) add('LESSON_CLAIM_UNCITED', 'model block has no data-cite');
      if (!/<figure\b/i.test(model.html) && !/\bdata-no-figure\b/i.test(model.attrs)) add('LESSON_MODEL_NO_FIGURE', 'model block has no <figure> (add a diagram, or data-no-figure with a reason in PLAN.md)');
      const types = new Set(extractCites(model.html).map((cite: string) => ctx.entries.find((entry: LintContext['entries'][number]) => entry.id === cite)?.type).filter(Boolean));
      if (types.size && [...types].every((entryType: unknown) => entryType === 'experiment' || entryType === 'snippet')) add('WARN_MODEL_LAB_ONLY', 'model block cites only experiment or snippet entries; a model is a "the docs say" claim, cite a source or note');
    }
    const introduces = bodyAttrList(html, 'data-introduces');
    if (introduces.length > MAX_INTRODUCES) add('LESSON_INTRODUCES_TOO_MANY', `data-introduces names ${introduces.length} terms (max ${MAX_INTRODUCES}). The three-term cap is an untested project limit.`);
    const dfns = [...html.matchAll(/<dfn\b[^>]*>([\s\S]*?)<\/dfn>/gi)].map((definitionMatch: RegExpExecArray) => textOf(captured(definitionMatch[1], 'lintLesson')).toLowerCase());
    for (const introducedTerm of introduces) if (!dfns.includes(introducedTerm)) add('LESSON_DFN_MISSING', `data-introduces names ${introducedTerm} but no <dfn>${introducedTerm}</dfn> defines it`);
    const floor = missionFloor(ws);
    if (floor.newTerms !== null || floor.knownTerms !== null) {
      const allowed = new Set([...(floor.knownTerms ?? []), ...introducedTerms(ws, id), ...introduces]);
      const prose = proseOf(blocks, quiz, false, format2);
      for (const trackedTerm of trackedTerms(ws)) {
        if (!allowed.has(trackedTerm) && termRe(trackedTerm).test(prose)) add('LESSON_TERM_NOT_INTRODUCED', `uses the term "${trackedTerm}" before this or an earlier lesson introduces it (data-introduces) and it is not in the Floor's known terms; introduce it here (data-introduces and PATH.md terms) or reword`);
      }
    }
    const line = lessonPathLine(ws, id);
    if (!line && draft) add('LESSON_PATH_UNASSIGNED', DRAFT_PATH_UNASSIGNED);
    if (line) {
      const evidence = rubricEvidence(ws, id);
      const rubric = buildRubric(ws, line, evidence);
      for (const { id: rubricId, met } of decideCodeLines(rubric, raw, evidence)) {
        if (!met) add('LESSON_RUBRIC_UNMET', `${rubricId} [${rubric.find(({ id: lineId }) => lineId === rubricId)?.from ?? ''}]`, !draft);
      }
      const same = (firstTerms: readonly string[], secondTerms: readonly string[]) => firstTerms.length === secondTerms.length && firstTerms.every((term: string) => secondTerms.includes(term));
      if (!same(line.terms, introduces) || (line.tool ?? null) !== (teaches[0] ?? null)) add('LESSON_PATH_MISMATCH', `PATH.md line ${line.n} says terms: ${line.terms.join(', ') || 'none'}; tool: ${line.tool ?? 'none'}, the lesson declares data-introduces ${introduces.join(', ') || 'none'}; data-teaches ${teaches.join(', ') || 'none'}`);
    }
    const used = commandTools(raw);
    if (used.size) {
      const known = missionKnownTools(ws);
      if (known === null) add('WARN_MISSION_KNOWN_TOOLS_MISSING', 'MISSION.md has no "Known tools" section, so LESSON_TOOL_NOT_INTRODUCED cannot run');
      else {
        const taught = new Set([...taughtTools(ws, id), ...teaches, ...givesList(raw)]);
        for (const [tool, block] of used) {
          if (!known.has(tool) && !taught.has(tool)) add('LESSON_TOOL_NOT_INTRODUCED', `${block} runs ${tool}, which is neither in MISSION.md "Known tools" nor taught by this or an earlier lesson (data-teaches)`);
        }
      }
    }
  }

  // Spec 22 D2: a lesson that declares data-shape postdates the Elements part, so its plan must carry one.
  if (cls === 'lesson' && (fact || shape)) {
    const evidenceDir = join(ws, 'evidence', lessonNumberOf(basename(filePath)));
    const plan = join(evidenceDir, 'PLAN.md');
    if (!existsSync(evidenceDir)) add('WARN_EVIDENCE_FOLDER_MISSING', `no evidence/${basename(evidenceDir)}/ folder (lesson predates plan-before-probe)`);
    else if (!existsSync(plan)) add('EVIDENCE_PLAN_MISSING', `evidence/${basename(evidenceDir)}/ has no PLAN.md`);
    else if (shape) {
      const planText = readFileSync(plan, 'utf8');
      const planName = `evidence/${basename(evidenceDir)}/PLAN.md`;
      if (!/^#{1,6}\s+elements\b/im.test(planText)) add('LESSON_PLAN_NO_ELEMENTS', `${planName} has no Elements part`);
      // Stage E (P1): the Inventory part, its lines, and a `line N` mark that names no path line. The deferral chain
      // is read over the whole workspace (lintWorkspace).
      const inventory = parseInventory(planText);
      if (inventory === null) addByDraft('LESSON_PLAN_NO_INVENTORY', `${planName} has no Inventory part`);
      else {
        for (const { line, why } of inventory.problems) addByDraft('LESSON_INVENTORY_LINE', `${planName} inventory line "${line}": ${why}`);
        const pathLines = new Set((readPath(ws) ?? []).map(({ n }) => n));
        for (const item of inventory.items) {
          if (item.line !== null && !pathLines.has(item.line)) addByDraft('LESSON_INVENTORY_NO_LINE', `${planName} marks ${item.id} line ${item.line}, and PATH.md has no line ${item.line}`);
        }
      }
    }
  }
  // Issue 79 D9 (after issue 3, spec 46 D4): a checked task is three scripts and requirements.json under evidence/NNNN/,
  // a `./check N` instruction, each requirement's text, and an experiment in sources.
  // A project opts in with one of the files or a step line starting `./check `.
  // The requirement ids a closed hint may name; null when a checked task's requirements.json is reported missing or unreadable.
  let hintIds: Set<string> | null = new Set<string>();
  if (checkedTaskShape(shape)) {
    const lessonNumber = lessonNumberOf(basename(filePath));
    const evidenceFile = (fileName: string) => join(ws, 'evidence', lessonNumber, fileName);
    const missing = missingTaskFiles((name) => existsSync(evidenceFile(name)));
    const hasFile = !missing.includes(TASK_REQUIREMENTS_FILE);
    const blockName = taskRequirementsBlock(shape);
    const block = blocks.get(blockName);
    const inner = block?.html ?? '';
    const taskShape = blockName === 'task';
    const lines = taskShape ? [] : preLines(inner).filter((line) => line && !line.startsWith('#'));
    if (taskShape || missing.length < TASK_EVIDENCE_FILES.length || lines.some((line) => line.startsWith('./check '))) {
      for (const name of missing) add('LESSON_TASK_INCOMPLETE', `evidence/${lessonNumber}/${name} is missing`);
      hintIds = hasFile ? authoredRequirementIds(evidenceFile(TASK_REQUIREMENTS_FILE)) : null;
      const text = taskShape ? visibleLessonText(inner) : unescapeHtml(inner.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ');
      const checkNumbers = taskShape ? [...text.matchAll(/(?<![\w./-])\.\/check (\d{1,4})(?![\w-]|\.\d)/g)].map((match) => match[1])
        : lines.map((line) => /^\.\/check (\d{1,4})$/.exec(line)?.[1]);
      const checkBlockRequired = !(taskShape && reading && !block);
      if (checkBlockRequired && !checkNumbers.some((number) => Number(number) === Number(lessonNumber))) {
        add('LESSON_TASK_INCOMPLETE', `${blockName} has no line ./check ${Number(lessonNumber)}`);
      }
      if (!order.some((cite: string) => ctx.entries.find((entry: LintContext['entries'][number]) => entry.id === cite)?.type === 'experiment')) add('LESSON_TASK_INCOMPLETE', 'sources cites no experiment');
      if (hasFile) {
        const { requirements, problems } = readRequirements(ws, lessonNumber);
        const onFile = (message: string) => findings.push({ code: 'TASK_REQUIREMENTS_INVALID', file: `evidence/${lessonNumber}/requirements.json`, message, warning: false });
        problems.forEach(onFile);
        // With problems, `requirements` holds only the entries whose id, text and read are valid; each still gets both checks.
        for (const requirement of requirements) {
          if (!isRecord(requirement)) throw new Error('lintLesson: expected a usable requirement');
          const { id, text: requirementText, read } = requirement;
          if (typeof id !== 'string' || typeof requirementText !== 'string' || typeof read !== 'string') throw new Error('lintLesson: expected requirement id, text and read');
          if (checkBlockRequired && !text.includes(requirementText.replace(/\s+/g, ' '))) add('LESSON_TASK_INCOMPLETE', `${blockName} does not hold the text of requirement ${id}`);
          const named = !read.includes('/') && (['lessons', 'reference'].some((folder: string) => statSync(join(ws, folder, read), { throwIfNoEntry: false })?.isFile()) || read === basename(page));
          if (!named && !ctx.entries.some((entry: LintContext['entries'][number]) => entry.id === read)) onFile(`requirement ${id}: read ${read} names no file of lessons/ or reference/ and no vault entry`);
        }
      }
    }
    const check = join(ws, 'evidence', lessonNumber, 'check.sh');
    if (existsSync(check)) readFileSync(check, 'utf8').split(/\r?\n/).forEach((checkLine: string, i: number) => {
      const word = checkLine.trim() && !checkLine.trim().startsWith('#') && checkMutates(checkLine);
      if (word) add('WARN_TASK_CHECK_MUTATES', `check.sh line ${i + 1}: ${word}`);
    });
  }
  if (cls !== 'reference') {
    const lessonNumber = lessonNumberOf(basename(filePath));
    if ((draft || format2) && existsSync(join(ws, 'evidence', lessonNumber, 'check.sh'))) {
      for (const message of readTaskExport(ws, lessonNumber).problems) findings.push({ code: 'TASK_EXPORT_INVALID', file: `evidence/${lessonNumber}/export.json`, message, warning: false });
    }
    const diagnosisProblem = taskDiagnosisProblem(ws, lessonNumber);
    if (diagnosisProblem) findings.push({ code: 'TASK_CHECK_DIAGNOSIS', file: `evidence/${lessonNumber}/check.sh`, message: diagnosisProblem, warning: !draft && !format2 });
  }
  if (cls !== 'reference' && (format2 || draft)) procedureFindings(ws, lessonIdOf(basename(filePath)), raw, add);
  closedContentFindings(raw, checkedTaskShape(shape), hintIds, spans.filter(({ name }) => name === 'connect'), addByDraft);
  return findings;
}

// The vault lint's store codes, over learning-records/ and attempts/.
export function lintStore(workspaceDir: string, ctx: Pick<LintContext, 'teachSchema'>): Finding[] {
  const ws = workspaceDir;
  const { teachSchema } = ctx;
  const findings: Finding[] = [];
  // A parked lesson (parked/<id>.html) still resolves: its attempts and records keep their history.
  const exists = { lessons: (id: string) => LESSON_ID_RE.test(id) && (existsSync(join(ws, 'lessons', `${id}.html`)) || existsSync(join(ws, 'parked', `${id}.html`))),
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

// Spec 17 D1, over PATH.md and its published lessons. `fringe`: every untaken line whose after: values
// are all `floor` or a taken line's number, file order (the first is the default). `inner`: every taken
// line whose lesson is not a review and that no other such line names in after:, most recently built first.
// Spec 22 D3: a `Project:` line counts as a review here, so a built project keeps the lines it names inner.
export function pathFringe(workspace: string, lines: readonly PathLine[]): { fringe: PathLine[]; inner: PathLine[]; complete: boolean } {
  const built = new Set(lines.filter((line) => builtLessonPath(workspace, line) !== null));
  const taken = new Set([...built].map(({ n }) => String(n)));
  const fringe = lines.filter((line) => !built.has(line) && line.after.every((prerequisite) => prerequisite === 'floor' || taken.has(prerequisite)));
  const items = [...built].filter((line) => !isReviewLesson(line.lesson ?? '') && !isProject(line));
  const needed = new Set(items.flatMap((pathLine: PathLine) => pathLine.after));
  const inner = items.filter((pathLine: PathLine) => !needed.has(String(pathLine.n))).sort((left: PathLine, right: PathLine) => {
    if (left.lesson === null || right.lesson === null) throw new Error('pathFringe: expected built lessons');
    return left.lesson < right.lesson ? 1 : -1;
  });
  return { fringe, inner, complete: built.size === lines.length };
}

// Spec 17 D2. PATH_AFTER_FORWARD per after: value naming a missing, later or own line (a prerequisite has a
// smaller number); PATH_AFTER_CYCLE once per loop, written from its smallest line. Both are violations.
// Spec 22 D3: PATH_PROJECT_AFTER when a `Project:` line's after: names fewer than two lines.
export function lintPath(lines: readonly Pick<PathLine, 'n' | 'title' | 'after' | 'procedures'>[]): Finding[] {
  const findings: Finding[] = [];
  const add = (code: string, message: string) => findings.push({ code, file: 'PATH.md', message, warning: false });
  const byN = new Map(lines.map((pathLine: Pick<PathLine, 'n' | 'title' | 'after'>) => [String(pathLine.n), pathLine]));
  for (const pathLine of lines) {
    const procedures = pathLine.procedures;
    if (procedures && (!procedures.length || new Set(procedures).size !== procedures.length ||
      procedures.some(id => !LOCAL_ID_RE.test(id)) || (procedures.includes('none') && procedures.length !== 1))) {
      add('PATH_PROCEDURES', `line ${pathLine.n} needs unique procedure ids or exclusive none`);
    }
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
  const prose = proseOf(blocks, quiz, false, isFormat2(html));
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
  for (const candidate of [...cands.values()].sort((left: { row: CandidateEntry }, right: { row: CandidateEntry }) => left.row.id.localeCompare(right.row.id))) {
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
    term: uncoveredTerm, hits: [...(hits.get(uncoveredTerm) ?? [])].sort(([leftId]: [string, QueryHit[]], [rightId]: [string, QueryHit[]]) => leftId.localeCompare(rightId)).map(([id, hs]: [string, QueryHit[]]) => {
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
  const hasFormat2 = [LESSONS_DIR, DRAFTS_DIR].some(folder => {
    const dir = join(ws, folder);
    if (!isInside(ws, dir) || !statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
    return readdirSync(dir).some(name => name.endsWith('.html') && isInside(ws, join(dir, name)) &&
      statSync(join(dir, name), { throwIfNoEntry: false })?.isFile() && isFormat2(readFileSync(join(dir, name), 'utf8')));
  });
  if (hasFormat2) for (const finding of commandFindings(markdownHtml(text))) add(finding.code, finding.message);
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
  ['--muted', '--bg'], ['--muted', '--card'], ['--link', '--bg'], ['--link', '--card'], ['--code-ink', '--code-bg'], ['--ink', '--code-bg'], ['--muted', '--code-bg'],
  ['--code-ink', '--bg'], ['--code-ink', '--card'],
  ['--link', '--mark'], ['--code-ink', '--mark']];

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
  dirs: [...STATIC_DIRS, DRAFTS_DIR, 'labs', 'evidence', 'attempts', 'learning-records'],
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

function readLabManifest(ws: string): LabManifest {
  try { return readLabs(ws); } catch (caught) { return caught instanceof Error ? caught : new Error('cannot read ' + LAB_MANIFEST); }
}

// Stage D (P7, P19), all advisory. With PATH.md: a serves: value that names no success line, and a success line no path
// line serves. For a mission with success lines: no `## Proof` section (one warning), or with one, each bullet not read,
// each success line no bullet names, and each served line with a level that no built lesson can prove (successProof).
function lintSuccess(ws: string, path: readonly PathLine[] | null): Finding[] {
  const findings: Finding[] = [];
  const warn = (code: string, file: string, message: string) => findings.push({ code, file, message, warning: true });
  const success = successProof(ws, []);
  if (path !== null) {
    for (const line of path) for (const value of line.serves ?? []) {
      if (!success.some(({ n }) => String(n) === value)) warn('WARN_PATH_SERVES_UNKNOWN', 'PATH.md', `line ${line.n} serves: ${value} names no success line of MISSION.md`);
    }
    for (const { n, served } of success) {
      if (!served) warn('WARN_SUCCESS_UNSERVED', 'PATH.md', `success line ${n} of MISSION.md is served by no path line; add "serves: ${n}" to the line whose lesson proves it`);
    }
  }
  if (!success.length) return findings;
  const { section, levels, invalid } = missionProof(ws, success.length);
  if (!section) warn('WARN_PROOF_MISSING', 'MISSION.md', 'MISSION.md has no "Proof" section; add one with a level for each success line (MISSION-FORMAT.md)');
  else {
    for (const message of invalid) warn('WARN_PROOF_LEVEL', 'MISSION.md', message);
    for (const { n, level, served, provable } of success) {
      if (!levels.has(n)) warn('WARN_PROOF_MISSING', 'MISSION.md', `success line ${n} has no level in the Proof section`);
      if (level !== null && served && !provable) warn('WARN_PROOF_UNPROVABLE', 'MISSION.md', `success line ${n} (${level}): no built lesson whose path line serves it holds ${level === 'do' ? 'a checked task' : 'a quiz or a checked task'}`);
    }
  }
  return findings;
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
  const manifest = readLabManifest(workspaceDir);
  const workspaceContext = { ...ctx, workspaceDir, brand, manifest, replayScan };
  const draftDir = join(workspaceDir, DRAFTS_DIR);
  const drafts = listedPages(workspaceDir, draftDir, (file) => lessonPage(join(draftDir, file)) !== null);
  for (const draft of drafts) {
    const file = join(draftDir, draft);
    const published = publishedPagePath(file);
    const rebuild = isInsideWorkspaceFolder(workspaceDir, join(workspaceDir, LESSONS_DIR), published) &&
      lstatSync(published, { throwIfNoEntry: false })?.isFile() && isFormat2(readFileSync(file, 'utf8'));
    if (lstatSync(published, { throwIfNoEntry: false }) && !rebuild) {
      findings.push({ code: 'LESSON_DRAFT_DUPLICATE', file: `${DRAFTS_DIR}/${draft}`, message: `the same lesson exists in ${LESSONS_DIR}/`, warning: false });
    }
    findings.push(...lintLesson(file, workspaceContext));
  }
  for (const folder of ['lessons', 'reference']) {
    for (const file of listDir(join(workspaceDir, folder), '.html')) findings.push(...lintLesson(join(workspaceDir, folder, file), workspaceContext));
  }
  const values = manifest instanceof Error ? [] : labSecretValues(manifest.labs, ctx.env ?? {});
  for (const [file, size] of files) {
    if (overSecretCap(size)) {
      findings.push({ code: 'WARN_SECRET_FILE_TOO_LARGE', file, message: `over ${COURSE_SECRET_MAX_MIB} MiB and skipped by the secret check`, warning: true });
      continue;
    }
    const body = pages.has(file) ? pages.get(file) : read(file);
    if (body === undefined) continue;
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
  findings.push(...lintSuccess(workspaceDir, path));
  const research = readResearch(workspaceDir);
  for (const { line, why } of research?.problems ?? []) findings.push({ code: 'LESSON_INVENTORY_LINE', file: 'RESEARCH.md', message: `inventory line "${line}": ${why}`, warning: false });
  for (const item of research?.items ?? []) {
    if (item.line === null) continue;
    const target = path?.find(line => line.n === item.line);
    if (!target || /^Review of\b/i.test(target.title)) findings.push({ code: 'COURSE_RESEARCH_NO_LINE', file: 'RESEARCH.md', message: `${item.id} marks line ${item.line}, which is missing or a Review of line in PATH.md`, warning: false });
  }
  // Stage E (P1): an item one plan marks `line N` that the lesson built for line N does not carry as `here`, reported
  // on that lesson. A warning when that lesson is published and either its plan predates inventories or the lesson
  // that marked the item is published too.
  for (const { from, fromDraft, item, line, page, state } of deferrals(workspaceDir)) {
    if (!page || (state !== 'not carried' && state !== 'no inventory')) continue;
    const plan = `evidence/${lessonNumberOf(page.id)}/PLAN.md`;
    const what = `"${item.text}" (${item.note})`;
    findings.push({
      code: 'LESSON_INVENTORY_OWED', file: page.file, warning: !page.draft && (state === 'no inventory' || !fromDraft),
      message: state === 'no inventory' ? `${plan} has no Inventory part, so line ${line}'s lesson ${page.id} does not carry ${item.id} of lesson ${from}: ${what}`
        : `${plan} does not carry ${item.id} of lesson ${from} as here: line ${line}'s lesson ${page.id} owes ${what}`,
    });
  }
  if (ctx.recordReceipts && ctx.vaultPath) for (const folder of [DRAFTS_DIR, LESSONS_DIR]) {
    for (const name of listedPages(workspaceDir, join(workspaceDir, folder), name => name.endsWith('.html'))) {
      const page = join(workspaceDir, folder, name);
      if (!isFormat2(readFileSync(page, 'utf8'))) continue;
      try {
        const snapshot = lessonLintSnapshot(workspaceDir, name.slice(0, -'.html'.length), ctx.vaultPath);
        if (snapshot.page !== `${folder}/${name}`) continue;
        const root = ledgerRoot(page, ctx.vaultPath, { workspaceDir });
        if (!root) continue;
        const applicable = findings.filter(finding => snapshot.inputs.has(`workspace/${finding.file}`) || finding.file === snapshot.page);
        storeLintReceipt(workspaceDir, snapshot.inputHash, { findings: applicable }, () => appendLedgerRow(root, { event: 'teach-gate', version: 2, gate: 'lint', file: ledgerKey(root, page), sha256: snapshot.sha256,
          inputHash: snapshot.inputHash, verdict: applicable.some(finding => !finding.warning) ? 'FAIL' : 'PASS',
          ts: (ctx.now instanceof Date ? ctx.now : new Date()).toISOString(), readers: [], evidence: { findings: applicable } }));
      } catch {
        findings.push({ file: `${folder}/${name}`, code: 'LESSON_GATE_RECEIPT', message: 'cannot resolve the lesson inputs or record its receipt', warning: false });
      }
    }
  }
  return findings.map((finding) => ({ ...finding, file: secretSafe(finding.file, values), message: secretSafe(finding.message, values) }))
    .sort((left: Finding, right: Finding) => (left.file < right.file ? -1 : left.file > right.file ? 1 : left.code < right.code ? -1 : left.code > right.code ? 1 : 0));
}
