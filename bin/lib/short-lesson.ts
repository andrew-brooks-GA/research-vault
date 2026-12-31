// The short lesson format (SHORT-FORMAT.md): pages live in a workspace's short/ folder, which the fit
// gate does not read. teach lint checks their shape here; short-checks.ts says whether a page may be shown.
import { accessSync, constants, lstatSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { ID_RE } from './citations.ts';
import { isInside, isInsideWorkspaceFolder } from './containment.ts';
import { decodeHtmlEntities, isHtmlTextBlock } from './extract.ts';
import { attrOf, HTML_EXT, LESSON_ID_RE, lessonIdOf, openingTags } from './lesson-format.ts';
import { shellQuote } from './host-install.ts';
import { retiredPath } from './serve-file.ts';
import { screenText, WORKSPACE_TEXT_MAX } from './screen.ts';
import { REDACTED, secretSafe } from './secrets.ts';
import { replays, type ShortBlock } from './short-replay.ts';
import { CONSTRAINTS_HEADING, diagramFirst, missionBullets } from './teach.ts';
import { type learnerChecks, namesWrite, promisedTime, rewrittenFiles, versionNotRecorded } from './short-advice.ts';

export const SHORT_DIR = 'short';
export const SHORT_COURSE_PAGE = 'index.html';
export const MISSION_FILE = 'MISSION.md';
export const SHORT_STYLE = '../assets/short.css';
export const SHORT_SCRIPT = '../assets/short.js';

// Words a step may hold, and the whole page. The limits are ceilings.
export const SHORT_WORD_LIMITS: Readonly<Record<string, number>> = { open: 60, idea: 75, turn: 125, close: 105 };
export const SHORT_LESSON_WORDS: number = 450;
// The bytes a page may have. The patterns below take time by the square of a page's size: at this size the worst page
// tried took 1.4 seconds. The shipped examples have 5 KiB, and a drawing or a long output has room.
const SHORT_PAGE_MAX_KIB = 64;
const BYTES_PER_KIB = 1024;
export const overShortMax = (content: Buffer): string | null =>
  content.length > SHORT_PAGE_MAX_KIB * BYTES_PER_KIB ? `the page is over ${SHORT_PAGE_MAX_KIB} KiB, the most a short page may have` : null;
const STEP_ORDER = /^open(?: idea){2,4} turn close$/;
const CHOICES_MIN = 2;
const CHOICES_MAX = 4;
const HANDS_ON_ANSWERS = 2;
const EXCERPT_CHARS = 40;
// Text a page says about itself (rule 9). The reader judges the rest.
const SELF_DESCRIPTION = ['this lesson', 'before you start', 'what you will do', 'what you will learn', 'you will learn'];

type ShortFinding = { code: string; message: string };
type Section = { kind: string; cites: string[]; html: string };
type Tag = { attrs: string; inner: string };

const COMMENT = /<!--[\s\S]*?-->/g;
// A quoted attribute value may hold a >.
const SECTION = /<section\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/section(?:[\s/][^>]*)?>/gi;
const SCRIPT = /<script\b[^>]*>[\s\S]*?<\/script>/gi;
const DIV = /<div\b([^>]*)>([\s\S]*?)<\/div>/gi;
// rm with a recursive or force option anywhere among its arguments, on one line.
const REMOVES = /\brm\b[^\n;|&]*?\s(?:-[a-zA-Z]*[rRf][a-zA-Z]*|--recursive|--force)(?![\w-])/;
// A final newline alone needs no guard. A same-line command still does, as does a direct cd
// into the substitution, where a failed mktemp can leave cd "" to succeed in the original folder.
function unguarded(shell: string): boolean {
  if (/\bcd\s+"?\$\(mktemp/.test(shell)) return true;
  const lines = shell.replace(/[ \t\r\n]+$/, '').split(/\r?\n/);
  return lines.some((line, index) => index === lines.length - 1
    ? /\bmktemp\b.*(?:[;|]|(?<!&)&(?!&))/.test(line)
    : /\bmktemp\b/.test(line) && !/&&[ \t]*$/.test(line));
}
// A tab in a block's text as it is copied: the character, or a reference to it.
const PASTED_TAB = /\t|&Tab;|&#0*9;|&#x0*9;/i;
// A tag, as a browser reads one: < and a letter (or </). A bare < in a command, as in a redirection, is text.
const HTML_TAG = /<\/?[a-zA-Z][^>]*>/g;
const PRE = /<pre\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/pre(?:[\s/][^>]*)?>/gi;
// ponytail: a <details> inside a <details> ends at the first closing tag; lint refuses one (SHORT_NESTING). Match by
// depth if a page ever needs nesting.
const DETAILS = /<details\b([^>]*)>([\s\S]*?)<\/details(?:[\s/][^>]*)?>/gi;
const H1 = /<h1\b([^>]*)>([\s\S]*?)<\/h1(?:[\s/][^>]*)?>/gi;
const FIGURE = /<figure\b[^>]*>[\s\S]*?<\/figure(?:[\s/][^>]*)?>/gi;
// The elements a course page's entry has for its labels, and the inline ones that may stand in a label.
const LABEL = /<(small|span)\b[^>]*>([^<]*)<\/\1>/gi;
const INLINE_TAG = /<\/?(?:b|i|em|strong)\b[^>]*>/gi;
const DFN = /<dfn\b([^>]*)>([\s\S]*?)<\/dfn(?:[\s/][^>]*)?>/gi;
const NAV = /<nav\b([^>]*)>([\s\S]*?)<\/nav(?:[\s/][^>]*)?>/gi;

const tags = (html: string, pattern: RegExp): Tag[] => [...html.matchAll(pattern)].map(([, attrs = '', inner = '']: RegExpExecArray) => ({ attrs, inner }));
// HTML class tokens use ASCII whitespace. Numeric references can omit the semicolon.
function hasClass(attrs: string, name: string): boolean {
  const value = attrOf(attrs, 'class') ?? '';
  const decoded = value.replace(/&#(?:[xX][\da-fA-F]+|\d+);?|&Tab;|&NewLine;/g, (ref: string) =>
    ref.startsWith('&#') ? decodeHtmlEntities(ref.endsWith(';') ? ref : `${ref};`) : ' ');
  return decoded.split(/[ \t\n\f\r]+/).includes(name);
}
const without = (html: string, ...patterns: RegExp[]): string => patterns.reduce((rest: string, pattern: RegExp) => rest.replace(pattern, ' '), html);
// Text as a reader sees it: a block element ends a word, an inline one (<code>, <b>, <dfn>) does not.
const decodedText = (html: string): string => decodeHtmlEntities(html.replace(/<\/?([a-zA-Z][^\s/>]*)(?:[\s/][^>]*)?>/g, (_tag: string, name: string) => (isHtmlTextBlock(name) || /^(?:br|button|summary|tr)$/i.test(name) ? ' ' : '')));
const compact = (text: string): string => text.replace(/\s+/g, ' ').trim();
const textOf = (html: string): string => compact(decodedText(html));

// Check both spellings before formatting or extracting a fragment.
function safeText(raw: string, visible = raw): string {
  const checked = secretSafe(raw);
  const decoded = secretSafe(decodeHtmlEntities(checked));
  return decoded === REDACTED ? REDACTED : secretSafe(visible);
}

// The words of a step: its text split at white space. Not counted: code and recorded output (<pre>), the
// picture (<figure>), navigation (<nav>) and collapsed parts (<details>). The turn's collapsed parts are
// counted, because the answer is part of the exercise.
export function shortWords(html: string, kind: string): number {
  const text = textOf(without(html, PRE, FIGURE, NAV, ...(kind === 'turn' ? [] : [DETAILS])));
  return text ? text.split(' ').length : 0;
}

export function shortSections(html: string): Section[] {
  return tags(html.replace(COMMENT, ''), SECTION).map(({ attrs, inner }: Tag) => ({ kind: attrOf(attrs, 'data-step') ?? '', cites: [...(attrOf(attrs, 'data-cite') ?? '').match(ID_RE) ?? []], html: inner }));
}

// One step as a span of the page as it is written, with its heading as text and what the steps before it hold that it
// builds on: their commands, and each stretch from one block element to the next that defines a term (<dfn>).
export type ShortStep = { heading: string; start: number; end: number; premises: string[] };

const BLOCK_START = /(?=<(?:p|li|div|dl|dt|dd|pre|figure|details|nav|h1)\b)/i;

// The steps of a page, or none when one of them cannot be told apart: no data-step, not exactly one <h1> with text,
// or a <section> inside it. A comment is blanked and not cut out, so the positions are the page's own.
export function shortSteps(source: string): ShortStep[] {
  const html = source.replace(COMMENT, (comment: string) => ' '.repeat(comment.length));
  const steps: ShortStep[] = [];
  const premises: string[] = [];
  for (const match of html.matchAll(SECTION)) {
    const [span, attrs = '', inner = ''] = match;
    const headings = tags(inner, H1);
    const heading = textOf(headings[0]?.inner ?? '');
    if (attrOf(attrs, 'data-step') === null || headings.length !== 1 || !heading || /<section\b/i.test(inner)) return [];
    steps.push({ heading, start: match.index, end: match.index + span.length, premises: [...premises] });
    // Read as shortBlocks reads them, with comments cut out.
    const shown = source.slice(match.index, match.index + span.length).replace(COMMENT, '');
    for (const pre of tags(shown, PRE)) {
      if (hasClass(pre.attrs, 'run')) premises.push(pre.inner);
    }
    for (const stretch of shown.split(BLOCK_START)) {
      if (/<dfn\b/i.test(stretch)) premises.push(stretch);
    }
  }
  return steps;
}

// The page's commands in the order a learner meets them, each as the text a Copy button gives.
export function shortBlocks(source: string): ShortBlock[] {
  const pasted = (inner: string): string => decodeHtmlEntities(inner.replace(HTML_TAG, ''));
  return shortSections(source).flatMap(({ kind, html: inner }: Section) => {
    const pres = tags(inner, PRE);
    return pres.flatMap(({ attrs, inner: command }: Tag, index: number): ShortBlock[] => {
      if (!hasClass(attrs, 'run')) return [];
      const next = pres[index + 1];
      const shown = next && hasClass(next.attrs, 'out') ? next : null;
      return [{ step: kind, command: pasted(command), output: shown ? pasted(shown.inner) : null, silent: attrOf(attrs, 'data-silent') !== null, varies: shown !== null && attrOf(shown.attrs, 'data-varies') !== null }];
    });
  });
}

// A term a page defines with <dfn>, the number of its step, and the whole block that defines it, cut where code begins and ends.
export type TextPart = { text: string; code: boolean };
export type ShortTerm = { term: string; step: number; definition: TextPart[] };

const BLOCK_END = /<\/(?:p|li|div|dl|dt|dd|pre|figure|details|nav|h1)\b[\s\S]*$/i;
const CODE = /<code\b[^>]*>([\s\S]*?)<\/code(?:[\s/][^>]*)?>/i;

export function shortTerms(source: string): ShortTerm[] {
  return shortSections(source).filter(({ kind }) => kind).flatMap(({ html }, index) => html.split(BLOCK_START).flatMap((stretch) => {
    const block = stretch.replace(BLOCK_END, '');
    const terms = tags(block, DFN).map(({ inner }) => textOf(inner)).filter(Boolean);
    if (!terms.length) return [];
    // split() puts what the group caught, the code, at the odd places.
    const definition: TextPart[] = [];
    for (const [place, part] of block.split(CODE).entries()) {
      const spaced = decodedText(part).replace(/\s+/g, ' ');
      const text = !definition.length || definition.at(-1)?.text.endsWith(' ') ? spaced.trimStart() : spaced;
      if (text) definition.push({ text, code: (place & 1) === 1 });
    }
    const last = definition.at(-1);
    if (last) last.text = last.text.trimEnd();
    return terms.map((term) => ({ term, step: index + 1, definition }));
  }));
}

// What a built page taught: its idea steps' headings, which each state an idea, and the terms it defines.
export function shortTaught(source: string): { ideas: string[]; terms: string[] } {
  const sections = shortSections(source);
  const texts = (html: string, pattern: RegExp): string[] => tags(html, pattern).map(({ inner }: Tag) => textOf(inner)).filter(Boolean);
  return {
    ideas: sections.filter(({ kind }: Section) => kind === 'idea').flatMap(({ html }: Section) => texts(html, H1)),
    terms: sections.flatMap(({ html }: Section) => texts(html, DFN)),
  };
}

// The words a hands-on page's unaided task starts with.
const TASK_WORDS = 'Now, without opening the answer:';

// The parts of a page its reader's fixes leave as they are, each as the markup to compare, '' for one the page does not
// have. Outside <pre> any run of white space counts as one space. The commands are never '': a page without one gets none from a fix.
export function shortKeptParts(source: string): Record<string, string> {
  const html = source.replace(COMMENT, '');
  const step = (wanted: string): string => shortSections(html).filter(({ kind }: Section) => kind === wanted).map((section: Section) => section.html).join('\n');
  const found = (within: string, pattern: RegExp): string[] => within.match(pattern) ?? [];
  const oneSpace = (parts: readonly string[]): string => parts.join('\n').replace(/\s+/g, ' ').trim();
  return {
    'the commands and their outputs': JSON.stringify(found(html, PRE)),
    [`the words "${TASK_WORDS}"`]: textOf(without(step('turn'), DETAILS)).includes(TASK_WORDS) ? TASK_WORDS : '',
    'the start-over part': oneSpace([...html.matchAll(DETAILS)].filter(([, attrs = '']: RegExpExecArray) => hasClass(attrs, 'reset')).map(([whole]: RegExpExecArray) => whole)),
    'the picture': oneSpace(found(html, FIGURE)),
    'the sources': oneSpace(found(step('close'), DETAILS)),
  };
}

// Whether a path names a short lesson page: NNNN-slug.html in a folder named short.
export function isShortPage(path: string): boolean {
  return basename(dirname(path)) === SHORT_DIR && path.endsWith(HTML_EXT) && LESSON_ID_RE.test(lessonIdOf(basename(path)));
}

// Whether the workspace has a course page: a regular file (not a link) in its own short/ folder.
export function hasShortCoursePage(workspace: string): boolean {
  const folder = join(workspace, SHORT_DIR);
  const page = join(folder, SHORT_COURSE_PAGE);
  return isInsideWorkspaceFolder(workspace, folder, page) && lstatSync(page, { throwIfNoEntry: false })?.isFile() === true;
}

// The course shows the first answer. A hands-on lesson needs exactly one explicit choice.
export function taskEnvironments(workspace: string): string[] {
  const answers: string[] = [];
  for (const { text } of missionBullets(workspace, CONSTRAINTS_HEADING, { continuations: true })) {
    const value = /^task environment:\s*(.*)$/i.exec(text)?.[1];
    if (value !== undefined) answers.push(value.replace(/\.$/, ''));
    // An unsupported or nested label counts against a unique choice but supplies no course text.
    else if (/\btask environment\b/i.test(text)) answers.push('');
  }
  return answers;
}

// The one Docker choice that hands-on pages, and the course page's help with it, are for.
export const isDockerPlace = (answers: readonly string[]): boolean => answers.length === 1 && /^Docker(?: (?:or kind )?on this machine)?$/i.test(answers[0] ?? '');

function runCount(source: string): number {
  return [...openingTags(source)].filter(({ name, attrs }) => name === 'pre' && hasClass(attrs, 'run')).length;
}

export function handsOnPage(source: string): boolean {
  return runCount(source) > 0;
}

// Serve and export check the route too, even for a page with passing rows from an earlier course.
export function shortRouteFindings(source: string, workspace?: string): ShortFinding[] {
  const runs = runCount(source);
  const found: ShortFinding[] = [];
  const blocks = shortBlocks(source);
  if (runs !== blocks.length) {
    found.push({ code: 'SHORT_OUTSIDE_STEPS', message: 'put every run block inside a step so teach replay sees it' });
  }
  if (!runs) return found;
  const opening = shortSections(source).filter(({ kind }) => kind === 'open');
  if (opening.some(({ html }) => [...openingTags(html)].some(({ name }) => name === 'details'))) {
    found.push({ code: 'SHORT_OPEN_DETAILS', message: 'a hands-on opening offers one route and holds no <details>' });
  }
  if (!blocks.some(({ step }) => step === 'open')) {
    found.push({ code: 'SHORT_RUN_FIRST', message: 'a hands-on page has a command to run in its opening' });
  } else if (blocks[0]?.step !== 'open' || !replays(blocks)) {
    found.push({ code: 'SHORT_ROUTE', message: 'start with docker run --rm -it <image> sh or bash, then give teach replay another command in this or a later step' });
  }
  if (workspace !== undefined) {
    const answers = lstatSync(join(workspace, MISSION_FILE), { throwIfNoEntry: false })?.isFile() ? taskEnvironments(workspace) : [];
    if (!isDockerPlace(answers)) {
      found.push({ code: 'SHORT_TASK_ENVIRONMENT', message: 'check the Task environment: bullet under Constraints in MISSION.md. Hands-on short pages are built only for a Docker task environment for now' });
    }
  }
  return found;
}

function shortAddresses(elements: Iterable<{ attrs: string }>): Set<string> {
  return new Set(Array.from(elements).flatMap(({ attrs }) => [attrOf(attrs, 'href'), attrOf(attrs, 'src')])
    .filter((address) => address !== null));
}

function retiredShortLink(address: string): ShortFinding | null {
  const local = decodeHtmlEntities(address).trim();
  if (/^[a-z][a-z0-9+.-]*:|^\/\/|^#|^$/i.test(local)) return null;
  let path: string;
  try { path = decodeURIComponent(local.replace(/[?#].*/s, '')); } catch { return null; }
  if (!retiredPath(posix.resolve('/', SHORT_DIR, path))) return null;
  return { code: 'SHORT_LINK_RETIRED', message: `${safeText(address)} belongs to the long lesson format and is not served or exported; move what the page needs to assets/` };
}

export function retiredShortLinks(source: string): ShortFinding[] {
  return Array.from(shortAddresses(openingTags(source)), retiredShortLink).filter((finding) => finding !== null);
}

// The findings for one short page. `pageExists` answers whether a relative address of the page names a file.
function shortLessonFindings(source: string, pageExists: (address: string) => boolean, workspace?: string): ShortFinding[] {
  const html = source.replace(COMMENT, '');
  const findings: ShortFinding[] = [];
  const add = (code: string, message: string) => findings.push({ code, message });
  const sections = shortSections(html);
  const elements = [...openingTags(source)];
  const steps = elements.filter(({ name }) => name === 'section').map(({ attrs }) => attrOf(attrs, 'data-step') ?? '');
  const invalid = steps.filter((kind) => !Object.hasOwn(SHORT_WORD_LIMITS, kind));
  for (const kind of invalid) add('SHORT_ORDER', `unknown data-step ${JSON.stringify(safeText(kind))}; use open, idea, turn or close`);
  const kinds = sections.map(({ kind }: Section) => kind).join(' ');
  if (!invalid.length && !STEP_ORDER.test(kinds)) add('SHORT_ORDER', `the steps are "${safeText(kinds)}"; a page is open, two to four idea, turn, close, each a <section data-step>`);
  const of = (kind: string): Section[] => sections.filter((section: Section) => section.kind === kind);
  const handsOn = handsOnPage(source);

  const scripts = elements.filter(({ name }) => name === 'script');
  const isFormatScript = ({ attrs }: { attrs: string }): boolean => attrOf(attrs, 'src') === SHORT_SCRIPT && attrOf(attrs, 'type') === 'module';
  const styled = elements.some(({ name, attrs }) => name === 'link' && attrOf(attrs, 'rel') === 'stylesheet' && attrOf(attrs, 'href') === SHORT_STYLE);
  if (!scripts.some(isFormatScript) || !styled) add('SHORT_ASSETS', `the page loads <link rel="stylesheet" href="${SHORT_STYLE}"> and <script type="module" src="${SHORT_SCRIPT}">`);
  if (scripts.some((script) => !isFormatScript(script))) add('SHORT_SCRIPT', `a page's only script is ${SHORT_SCRIPT}`);
  // The checks read these elements by pattern, which ends one at the first closing tag.
  for (const [name, pattern] of [['pre', PRE], ['details', DETAILS], ['figure', FIGURE]] as const) {
    if (elements.filter((element) => element.name === name).length !== (html.match(pattern) ?? []).length) add('SHORT_NESTING', `a <${name}> stands inside another one or is not closed`);
  }
  for (const address of shortAddresses(elements)) {
    const retired = retiredShortLink(address);
    if (retired) findings.push(retired);
    else if (!/^[a-z][a-z0-9+.-]*:|^#|^$/i.test(address) && !pageExists(address.replace(/[?#].*$/, ''))) {
      add('SHORT_LINK_DANGLING', `${safeText(address)} names no file`);
    }
  }
  const body = html.replace(/^[\s\S]*?<body\b[^>]*>/i, '');
  if (textOf(without(body, SECTION, SCRIPT))) add('SHORT_OUTSIDE_STEPS', 'the page has text outside its steps; everything a learner reads is in a <section data-step>');

  let total = 0;
  const numbered = new Map<string, number>();
  for (const { kind, cites, html: inner } of sections) {
    const number = (numbered.get(kind) ?? 0) + 1;
    numbered.set(kind, number);
    const name = kind === 'idea' ? `idea ${number}` : safeText(kind);
    if (cites.length === 0) add('SHORT_UNCITED', `${name} names no vault entry; a step's <section> has a data-cite with the ids of the entries behind it, which the claims gate reads`);
    const headings = tags(inner, /<h1\b([^>]*)>/gi).length;
    if (headings !== 1) add('SHORT_HEADING', `${name} has ${headings} <h1> headings; a step has one, which states its idea`);
    const words = shortWords(inner, kind);
    total += words;
    const limit = SHORT_WORD_LIMITS[kind];
    if (limit !== undefined && words > limit) add('SHORT_WORDS', `${name} has ${words} words (at most ${limit}); cut, or move the rest to another lesson`);
    const terms = tags(inner, /<dfn\b([^>]*)>/gi).length;
    if (kind === 'idea' && terms > 1) add('SHORT_TERMS', `${name} defines ${terms} terms with <dfn>; a step brings at most one new term`);
    const pres = tags(inner, PRE);
    pres.forEach(({ attrs, inner: command }: Tag, index: number) => {
      if (!hasClass(attrs, 'run')) return;
      const shell = decodeHtmlEntities(command);
      if (PASTED_TAB.test(command.replace(HTML_TAG, ''))) add('SHORT_COMMAND_TAB', `${name} has a tab character in a command; a pasted tab may not reach the file, so indent with spaces`);
      if (REMOVES.test(shell)) add('SHORT_COMMAND_REMOVES', `${name} has a command that removes files with rm -r or -f; start over in a new folder instead`);
      if (unguarded(shell)) add('SHORT_COMMAND_UNGUARDED', `${name}: make the new folder as dir=$(mktemp -d) && cd "$dir" && with the next line joined on, so nothing is written if it fails`);
      const next = pres[index + 1];
      if (attrOf(attrs, 'data-silent') === null && !(next && hasClass(next.attrs, 'out'))) {
        const safe = safeText(command, decodedText(command));
        add('SHORT_OUTPUT_MISSING', `${name}: the command "${compact(safe).slice(0, EXCERPT_CHARS)}" has no recorded output after it (<pre class="out">) and is not marked data-silent`);
      }
    });
  }
  if (total > SHORT_LESSON_WORDS) add('SHORT_LESSON_WORDS', `the page has ${total} words (at most ${SHORT_LESSON_WORDS}); cut, or split it into two lessons`);

  const prose = without(body, PRE, SCRIPT);
  const shown = textOf(prose).toLowerCase();
  for (const phrase of SELF_DESCRIPTION) if (shown.includes(phrase)) add('SHORT_SELF_DESCRIPTION', safeText(prose, decodedText(prose)) === REDACTED
    ? 'remove wording that describes the lesson itself'
    : `the page says "${phrase}"; no part of a page talks about the lesson itself`);
  if ([...openingTags(without(html, DETAILS))].some(({ attrs }) => /^https?:/i.test(attrOf(attrs, 'href') ?? ''))) add('SHORT_SOURCE_IN_TEXT', 'a link to another site stands in the text; sources and further reading go in a <details>');

  for (const issue of shortRouteFindings(source, workspace)) {
    if (!findings.some(({ code }) => code === issue.code)) findings.push(issue);
  }
  for (const { html: turn } of of('turn')) {
    const collapsed = tags(turn, DETAILS);
    const answers = collapsed.length;
    if (answers === 0) add('SHORT_TURN_ANSWER', 'the turn has no collapsed answer (<details>)');
    if (collapsed.some(({ attrs }: Tag) => attrOf(attrs, 'open') !== null)) add('SHORT_TURN_ANSWER', 'an answer in the turn starts open; leave out the open attribute');
    const groups = tags(turn, DIV).filter(({ attrs }: Tag) => hasClass(attrs, 'choices'));
    const buttons = tags(groups[0]?.inner ?? '', /<button\b([^>]*)>/gi);
    const right = buttons.filter(({ attrs }: Tag) => attrOf(attrs, 'data-ok') === '1').length;
    // Every button of the turn is in the one group, and the group ends before the answer begins.
    const before = turn.split(/<details\b/i)[0] ?? '';
    const asked = groups.length === 1 && buttons.length >= CHOICES_MIN && buttons.length <= CHOICES_MAX && right === 1 &&
      tags(turn, /<button\b([^>]*)>/gi).length === buttons.length && !/<div\b/i.test(groups[0]?.inner ?? '') && tags(before, DIV).some(({ attrs }: Tag) => hasClass(attrs, 'choices'));
    if (!asked && !(handsOn && groups.length === 0 && tags(turn, /<button\b([^>]*)>/gi).length === 0)) {
      add('SHORT_TURN_CHOICES', `the turn asks one prediction: one <div class="choices"> holding only ${CHOICES_MIN} to ${CHOICES_MAX} buttons, closed before the answer, one of them data-ok="1"`);
    }
    if (tags(without(turn, DETAILS), PRE).some(({ attrs }: Tag) => hasClass(attrs, 'out'))) add('SHORT_TURN_RESULT_SHOWN', 'the turn shows recorded output outside the collapsed answer');
    if (handsOn && answers < HANDS_ON_ANSWERS) add('SHORT_TASK_MISSING', 'a hands-on turn has two collapsed answers: the prediction\'s, then the unaided task\'s');
    if (!handsOn && !/<figure\b/i.test(without(turn, DETAILS))) add('SHORT_PICTURE', 'the turn does not show the picture (<figure>)');
  }
  if (!handsOn && of('idea').length > 0 && !of('idea').some(({ html: idea }: Section) => /<figure\b/i.test(idea))) add('SHORT_PICTURE', 'no idea step shows the picture (<figure>)');
  for (const { html: close } of of('close')) {
    if (!tags(close, NAV).some(({ attrs, inner }: Tag) => hasClass(attrs, 'onward') && [...openingTags(inner)].some(({ attrs: link }) => attrOf(link, 'href') === SHORT_COURSE_PAGE))) {
      add('SHORT_CLOSE_ONWARD', `the close ends with <nav class="onward"> holding a link to ${SHORT_COURSE_PAGE}`);
    }
  }
  const resets = tags(html, DETAILS).filter(({ attrs }: Tag) => hasClass(attrs, 'reset')).length;
  if (handsOn && resets !== 1) add('SHORT_RESET', `a hands-on page has one <details class="reset"> saying how to start over; this one has ${resets}`);
  return findings;
}

// What a short page may be wrong about, as warnings: a person decides, and no check of the page waits for one.
// `experiments` holds the bodies of the experiments a step cites.
function shortPageAdvice(source: string, wantsDiagram: boolean, experiments: (cites: readonly string[]) => readonly string[]): ShortFinding[] {
  const html = source.replace(COMMENT, '');
  const sections = shortSections(html);
  const found: ShortFinding[] = [];
  if (wantsDiagram && handsOnPage(source) && !sections.some(({ kind, html: idea }) =>
    kind === 'idea' && [...openingTags(idea)].some(({ name }) => name === 'figure'))) {
    found.push({ code: 'WARN_SHORT_DIAGRAM', message: 'the learner chose diagram first. Add a <figure> in an idea step, before the commands it explains where that fits, or leave it out and say why in GATE-LOG.md' });
  }
  for (const open of sections.filter(({ kind }: Section) => kind === 'open')) {
    const opening = without(open.html, PRE);
    const promise = promisedTime(textOf(opening));
    if (promise) {
      const safe = safeText(opening, decodedText(opening));
      const quote = promisedTime(compact(safe)) ?? REDACTED;
      found.push({ code: 'WARN_SHORT_TIME', message: `the opening says "${quote}"; a lesson promises no time, so cut it unless it is a fact of the subject` });
    }
  }
  const rewritten = rewrittenFiles(shortBlocks(html).filter(({ step }: ShortBlock) => step === 'idea').map(({ command }: ShortBlock) => command));
  const reset = tags(html, DETAILS).find(({ attrs }: Tag) => hasClass(attrs, 'reset'));
  const file = reset && rewritten.find((name: string) => !namesWrite(textOf(reset.inner), name));
  if (file) found.push({ code: 'WARN_SHORT_RESET', message: safeText(html, decodedText(html)) === REDACTED
    ? 'a later step rewrites a file. Name that block in the start-over instructions and say to paste it after the first one'
    : `a later step writes ${file} again, and the start-over part does not name that block ("the block that starts with cat > ${file}"); say to paste it after the first one` });
  for (const close of sections.filter(({ kind }: Section) => kind === 'close')) {
    const shown = tags(html, PRE).filter(({ attrs }: Tag) => hasClass(attrs, 'out')).map(({ inner }: Tag) => textOf(inner));
    const version = versionNotRecorded(textOf(without(close.html, PRE)), [...shown, ...experiments(close.cites)]);
    if (version) found.push({ code: 'WARN_SHORT_VERSION', message: safeText(close.html, decodedText(close.html)) === REDACTED
      ? 'the sources give a version that no output on the page and no experiment the close cites holds; record a run that prints it and cite that'
      : `the sources give version ${version}, which no output on the page and no experiment the close cites holds; record a run that prints it and cite that` });
  }
  return found;
}

// A label of the course page that is only a time, as <span class="state">5 min</span>.
function courseAdvice(source: string): ShortFinding[] {
  const body = without(source.replace(COMMENT, '').replace(/^[\s\S]*?<body\b[^>]*>/i, ''), SCRIPT);
  const labels = [...body.replace(INLINE_TAG, '').matchAll(LABEL)].map(([, , label = '']: RegExpExecArray) => textOf(label));
  const promise = promisedTime(textOf(body), labels);
  return promise ? [{ code: 'WARN_SHORT_TIME', message: safeText(body, decodedText(body)) === REDACTED
    ? 'the course page promises a time. Cut it unless it is a fact of the subject'
    : `the course page says "${promise}"; a lesson promises no time, so cut it unless it is a fact of the subject` }] : [];
}

// What lint may ask of the vault: the bodies of the experiments among some ids, and the stored texts whose address is a file.
export type StoredTexts = {
  code: (source: string, cites: readonly string[]) => readonly ShortFinding[];
  experiments: (ids: readonly string[]) => readonly string[];
  learner: (missionFile: string) => { ledgerError: boolean; checks: ReturnType<typeof learnerChecks> };
};

const pluginAsset = (name: string): string => resolve(import.meta.dirname, '../../skills/research-teach/assets', name);

function repairAsset(workspace: string, name: string): string {
  const folder = resolve(workspace, 'assets');
  const target = shellQuote(join(folder, name));
  return `test ! -L ${shellQuote(folder)} && rm -f ${target} && cp ${shellQuote(pluginAsset(name))} ${target}`;
}

// A missing file belongs to the page's link check. Refuse symbolic links before reading.
function assetProblem(workspace: string, name: string): string | null {
  const manual = "put the plugin's copy of short.css or short.js in place by hand";
  const repair = (problem: string): string => {
    const message = `${problem}. Resolve any assets directory link or access problem first. This removes the destination entry, replacing a hard or symbolic link without writing through it. Run ${repairAsset(workspace, name)}`;
    if (screenText(message, WORKSPACE_TEXT_MAX) !== message || secretSafe(message) === REDACTED) {
      return `${problem}. The path cannot be printed safely, so ${manual}.`;
    }
    return message;
  };
  const folder = resolve(workspace, 'assets');
  const target = join(folder, name);
  try {
    if (lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink()) return repair('assets is a link');
    if (!isInsideWorkspaceFolder(workspace, folder)) return repair('cannot read assets safely');
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink()) return repair('file is a link');
    if (!stat.isFile()) {
      const kind = stat.isDirectory() ? 'directory' : stat.isFIFO() ? 'FIFO' : stat.isSocket() ? 'socket' : stat.isBlockDevice() ? 'block device' : 'character device';
      return `The entry is a ${kind}. Move it aside and ${manual}.`;
    }
    if (!isInsideWorkspaceFolder(workspace, folder, target)) return repair('cannot read assets safely');
    accessSync(target, constants.R_OK);
    const shipped = readFileSync(pluginAsset(name));
    return stat.size === shipped.length && readFileSync(target).equals(shipped) ? '' : repair('differs from the plugin copy');
  } catch {
    return repair('cannot read the file or its plugin copy');
  }
}

// teach lint's findings for a workspace's short/ folder, and for the learner's statement its pages rest on.
export function lintShortFolder(workspaceDir: string, files: readonly string[], stored: StoredTexts): { code: string; file: string; message: string; warning: boolean; ledgerError?: boolean }[] {
  const out: { code: string; file: string; message: string; warning: boolean; ledgerError?: boolean }[] = [];
  const folder = resolve(workspaceDir, SHORT_DIR);
  const advise = (file: string, found: readonly ShortFinding[]) => { for (const { code, message } of found) out.push({ code, file, message, warning: true }); };
  const mission = resolve(workspaceDir, MISSION_FILE);
  const regularMission = lstatSync(mission, { throwIfNoEntry: false })?.isFile() === true;
  let wantsDiagram: boolean | undefined;
  const assets = new Map<string, boolean>();
  let pages = 0;
  for (const name of files) {
    const file = `${SHORT_DIR}/${name}`;
    const page = resolve(folder, name);
    if (name === SHORT_COURSE_PAGE) {
      // The course page has no check of its own, so one that cannot be read gets no advice and stops nothing.
      try { advise(file, courseAdvice(readFileSync(page, 'utf8'))); } catch { /* the secret check names an unreadable file */ }
      continue;
    }
    if (!LESSON_ID_RE.test(lessonIdOf(name))) {
      out.push({ code: 'SHORT_NAME', file, message: `a short page is named NNNN-slug${HTML_EXT}`, warning: false });
      continue;
    }
    if (pages === 0) {
      for (const address of [SHORT_STYLE, SHORT_SCRIPT]) {
        const name = basename(address);
        const problem = assetProblem(workspaceDir, name);
        assets.set(address, problem !== null);
        if (problem) out.push({ code: 'SHORT_ASSET_COPY', file: `assets/${name}`, warning: false, message: problem });
      }
    }
    pages += 1;
    const exists = (address: string): boolean => {
      const present = assets.get(address);
      if (present !== undefined) return present;
      const target = resolve(dirname(page), address);
      return isInside(workspaceDir, target) && statSync(target, { throwIfNoEntry: false })?.isFile() === true;
    };
    const content = readFileSync(page);
    const tooLarge = overShortMax(content);
    if (tooLarge) {
      out.push({ code: 'SHORT_LESSON_WORDS', file, message: `${tooLarge}; move a picture to a file under assets/, or shorten recorded output. Its shape was not checked`, warning: false });
      continue;
    }
    const source = content.toString('utf8');
    for (const { code, message } of shortLessonFindings(source, exists, workspaceDir)) out.push({ code, file, message, warning: false });
    wantsDiagram ??= regularMission && diagramFirst(workspaceDir);
    advise(file, shortPageAdvice(source, wantsDiagram, stored.experiments));
    advise(file, stored.code(source, [...new Set(shortSections(source).flatMap(({ cites }) => cites))]));
  }
  if (pages > 0 && regularMission) {
    const { checks, ledgerError } = stored.learner(mission);
    const open = checks.find(({ holds }) => !holds);
    if (open) {
      const ledger = ledgerError ? 'cannot read the mission ledger; ' : '';
      const repair = ledgerError && open === checks.at(-1) ? '' : `${open.next}; `;
      out.push({ code: 'WARN_SHORT_LEARNER', file: MISSION_FILE, message: `${ledger}${repair}run teach learner <workspace>`, warning: true, ledgerError });
    }
  }
  return out;
}
