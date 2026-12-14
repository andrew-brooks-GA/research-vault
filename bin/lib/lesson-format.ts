// research-teach formats: id patterns, fixed lesson text, README headings and HTML block parsing and extraction.
// Reads PATH.md after checking that it resolves inside the workspace.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isInside, isInsideWorkspaceFolder } from './containment.ts';
import { decodeHtmlEntities, isHtmlTextBlock } from './extract.ts';
import { isRecord, parseJson } from './unknowns.ts';

export const HTML_EXT = '.html';
export const LESSON_NUMBER_DIGITS = 4;
export const LESSON_ID_RE: RegExp = /^\d{4}-[a-z][a-z0-9-]*$/;
// A record id has the form of a lesson id by design.
export const RECORD_ID_RE: RegExp = LESSON_ID_RE;

// A lesson or reference page's file name without its extension.
export const lessonIdOf = (fileName: string): string => fileName.slice(0, -HTML_EXT.length);
// The number at the start of a lesson id, lesson file name or folder name under lessons/files/.
export const lessonNumberOf = (id: string): string => id.slice(0, LESSON_NUMBER_DIGITS);

export const uniq = <Value>(xs: Iterable<Value>): Value[] => [...new Set(xs)];

// HTML extraction (regex; lessons are static HTML written by the skill).
// A slash separates names, but belongs to an unquoted value. Quotes open a value only after
// the equals sign of an attribute. The fourth capture marks a quoted value that reaches EOF.
const ATTRIBUTE = /[\t\n\f\r ]+|\/|(=?[^\t\n\f\r /=>]+|=)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|(["'])[\s\S]*$|([^\t\n\f\r >]*)))?/gy;
const UNFINISHED_QUOTE_GROUP = 4;
const HTML_VOID = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;
const HTML_BREAKOUT = /^(?:b|big|blockquote|body|br|center|code|dd|div|dl|dt|em|embed|h[1-6]|head|hr|i|img|li|listing|menu|meta|nobr|ol|p|pre|ruby|s|small|span|strike|strong|sub|sup|table|tt|u|ul|var)$/;
type TagScope = { name: string; namespace: 'html' | 'svg' | 'math'; integration: 'html' | 'math-text' | null };

// The attribute names of a tag's attribute text, lower-cased and in order, read as attrOf reads them.
export const attrNames = (attrs: string): string[] => {
  const names: string[] = [];
  for (const [, attr, , , unfinished] of attrs.matchAll(ATTRIBUTE)) {
    if (unfinished) break;
    if (attr) names.push(attr.toLowerCase());
  }
  return names;
};

// An attribute's value from a tag's attribute text, read in order with each quoted value skipped whole,
// so a name inside another attribute's value is not read; '' for a bare attribute, null when absent.
export const attrOf = (attrs: string, name: string): string | null => {
  for (const [, attr, double, single, unfinished, unquoted] of attrs.matchAll(ATTRIBUTE)) {
    if (unfinished) break;
    if (attr?.toLowerCase() === name) return double ?? single ?? unquoted ?? '';
  }
  return null;
};

type OpeningTag = { name: string; attrs: string; offset: number; end: number; complete: boolean };
type Markup = OpeningTag & { close: boolean; leaf: boolean; inTemplate: boolean; namespace?: TagScope['namespace']; rawEnd?: number; literal?: string };

function* markupTags(html: string): Generator<Markup> {
  const tags = /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<!\[CDATA\[|<[!?][^>]*(?:>|$)|<(\/?)([a-zA-Z][^\t\n\f\r />]*)/g;
  const attribute = new RegExp(ATTRIBUTE);
  // Keep track of the namespace only around SVG and MathML. CDATA uses the current
  // element's namespace, including at the integration points that admit HTML children.
  const foreign: TagScope[] = [];
  let templates = 0;
  for (let match; (match = tags.exec(html));) {
    const [token, close, tag] = match;
    const offset = match.index;
    if (token === '<![CDATA[') {
      const current = foreign.at(-1);
      const delimiter = current && current.namespace !== 'html' ? ']]>' : '>';
      const start = tags.lastIndex;
      const at = html.indexOf(delimiter, start);
      tags.lastIndex = at === -1 ? html.length : at + delimiter.length;
      const literal = current && current.namespace !== 'html' ? html.slice(start, at === -1 ? html.length : at) : '';
      yield { name: '', attrs: '', offset, end: tags.lastIndex, complete: true, close: false, leaf: true, inTemplate: templates > 0, literal };
      continue;
    }
    if (tag === undefined) {
      yield { name: '', attrs: '', offset, end: tags.lastIndex, complete: true, close: false, leaf: true, inTemplate: templates > 0 };
      continue;
    }
    const start = tags.lastIndex;
    attribute.lastIndex = start;
    let end = start;
    let selfClosing = false;
    for (let part; (part = attribute.exec(html));) {
      if (part[UNFINISHED_QUOTE_GROUP]) {
        yield { name: '', attrs: '', offset, end: html.length, complete: false, close: false, leaf: true, inTemplate: templates > 0 };
        return;
      }
      end = attribute.lastIndex;
      selfClosing = part[0] === '/';
    }
    const complete = html[end] === '>';
    tags.lastIndex = end + Number(complete);
    const name = tag.toLowerCase();
    const attrs = html.slice(start, end);
    const parent = foreign.at(-1);
    let namespace = parent?.namespace ?? 'html';
    if (namespace !== 'html') {
      if (!close && (parent?.integration === 'html' ||
        (parent?.integration === 'math-text' && name !== 'mglyph' && name !== 'malignmark') ||
        (parent?.name === 'annotation-xml' && name === 'svg'))) namespace = 'html';
      else if (close ? name === 'p' || name === 'br' : HTML_BREAKOUT.test(name) ||
        (name === 'font' && ['color', 'face', 'size'].some((attr) => attrOf(attrs, attr) !== null))) {
        while (foreign.length && foreign.at(-1)?.namespace !== 'html' && !foreign.at(-1)?.integration) foreign.pop();
        namespace = 'html';
      }
    }
    if (close) {
      const at = foreign.findLastIndex((scope) => scope.name === name);
      if (complete && at !== -1) {
        namespace = foreign[at]?.namespace ?? namespace;
        foreign.length = at;
      }
    } else {
      if (namespace === 'html' && (name === 'svg' || name === 'math')) namespace = name;
      if (complete && (namespace === 'html' ? foreign.length > 0 && !HTML_VOID.test(name) : !selfClosing)) {
        let integration: TagScope['integration'] = null;
        if (namespace === 'svg' && /^(?:desc|foreignobject|title)$/.test(name)) integration = 'html';
        if (namespace === 'math' && /^(?:mi|mn|mo|ms|mtext)$/.test(name)) integration = 'math-text';
        if (namespace === 'math' && name === 'annotation-xml' &&
          /^(?:text\/html|application\/xhtml\+xml)$/i.test(attrOf(attrs, 'encoding') ?? '')) integration = 'html';
        foreign.push({ name, namespace, integration });
      }
    }
    if (namespace === 'html' && name === 'template') templates = close ? Math.max(0, templates - 1) : templates + 1;
    const leaf = namespace === 'html' ? HTML_VOID.test(name) : selfClosing;
    const markup = { name, attrs, offset, end: tags.lastIndex, complete, close: Boolean(close), leaf, inTemplate: templates > 0, namespace };
    if (!close && namespace === 'html' && /^(?:plaintext|script|style|textarea|title|iframe|xmp|noembed|noframes|noscript)$/.test(name)) {
      const endTag = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'gi');
      endTag.lastIndex = tags.lastIndex;
      const closing = name === 'plaintext' ? null : endTag.exec(html);
      tags.lastIndex = closing?.index ?? html.length;
      yield { ...markup, rawEnd: tags.lastIndex };
    } else yield markup;
  }
}

// Scan opening tags outside comments, templates and element text. Literal markup in a <pre>
// is still markup. Lesson metadata can also read a tag at EOF if its quotes are balanced.
export function* openingTags(html: string): Generator<OpeningTag> {
  for (const { name, attrs, offset, end, complete, close, inTemplate } of markupTags(html)) {
    if (name && !close && !inTemplate) yield { name, attrs, offset, end, complete };
  }
}

export function loadsQuizScript(html: string): boolean {
  for (const { name, attrs, close, complete, inTemplate, namespace } of markupTags(html)) {
    if (name !== 'script' || close || !complete || inTemplate || namespace !== 'html') continue;
    const src = attrOf(attrs, 'src');
    const path = src?.trim().split(/[?#]/, 1)[0];
    if (/(?:^|\/)quiz\.js$/i.test(path ?? '')) return true;
  }
  return false;
}

export function lessonBodyAttr(html: string, attr: string): string | null {
  for (const { name, attrs } of openingTags(html)) {
    if (name !== 'body') continue;
    const value = attrOf(attrs, attr);
    if (value !== null) return value;
  }
  return null;
}

export function lessonShape(html: string): string | null {
  return lessonBodyAttr(html, 'data-shape')?.trim().toLowerCase() ?? null;
}

// Older lessons also pin requirements in their step, including steps without a declared shape.
export const taskRequirementsBlock = (shape: string | null) => shape === 'task' ? 'task' : 'step';

export const isReviewLesson = (id: string): boolean => /^\d{4}-review-/.test(id);

export function extractQuizJson(html: string): string | null {
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const [, attrs, json] = match;
    if (attrs === undefined || json === undefined) throw new Error('extractQuizJson: expected script attributes and contents');
    if (/\bdata-quiz\b/i.test(attrs) && /\btype\s*=\s*["']application\/json["']/i.test(attrs)) return json;
  }
  return null;
}

const CITE_VALUE_GROUP = 2;
export function extractCites(html: string): string[] {
  return uniq([...html.matchAll(/\bdata-cite\s*=\s*(["'])(.*?)\1/g)].map((match: RegExpMatchArray) => {
    const cite = match[CITE_VALUE_GROUP];
    if (cite === undefined) throw new Error('extractCites: expected a citation value');
    return cite;
  }));
}

export const FOLLOWUP: string = 'You can ask Claude follow-up questions in the terminal where this course runs.';

// Spec 48 D7: the connect block's opening sentence; `teach export` replaces it, and WARN_CONNECT_LEAD flags another.
export const CONNECT_LEAD: string = 'Type your answer to Claude Code in the terminal, in a few sentences:';

export const LESSONS_DIR = 'lessons';
export const DRAFTS_DIR = 'drafts';

// The lexical location of a lesson page. Callers check containment before doing I/O.
export function lessonPage(filePath: string) {
  const dir = dirname(resolve(filePath));
  const folder = basename(dir);
  const name = basename(filePath);
  if ((folder !== LESSONS_DIR && folder !== DRAFTS_DIR) || !name.endsWith(HTML_EXT)) return null;
  const id = lessonIdOf(name);
  return LESSON_ID_RE.test(id) ? { workspace: dirname(dir), id, draft: folder === DRAFTS_DIR, review: isReviewLesson(id) } : null;
}

export function isLessonWorkspace(workspace: string): boolean {
  const mission = join(workspace, 'MISSION.md');
  return isInside(workspace, mission) && statSync(mission, { throwIfNoEntry: false })?.isFile() === true;
}

export function publishedPagePath(filePath: string): string {
  const page = lessonPage(filePath);
  return page?.draft && isLessonWorkspace(page.workspace) ? join(page.workspace, LESSONS_DIR, basename(filePath)) : filePath;
}

export function lessonClass(filePath: string): 'reference' | 'review' | 'lesson' | null {
  if (basename(dirname(filePath)) === 'reference' && basename(filePath).endsWith(HTML_EXT)) return 'reference';
  const page = lessonPage(filePath);
  return page ? (page.review ? 'review' : 'lesson') : null;
}

type Block = { attrs: string; html: string; start: number };
type BlockSpan = Block & { name: string; offset: number; end: number };

// Each `data-block` element: its opening tag's attributes and its inner HTML, matched to the
// closing tag of the same name by depth. First occurrence of a block name wins.
export function parseBlocks(html: string): Map<string, Block> {
  const blocks = new Map<string, Block>();
  for (const { name, attrs, html: inner, start } of blockSpans(html)) {
    if (!blocks.has(name)) blocks.set(name, { attrs, html: inner, start });
  }
  return blocks;
}

// All occurrences in document order, including the exact inner-HTML offsets for the gate.
export function blockSpans(html: string): BlockSpan[] {
  if (isFormat2(html)) return lessonElements(html, 'data-block').map(element => ({
    ...element, name: attrOf(element.attrs, 'data-block') ?? '',
  }));
  const blocks: BlockSpan[] = [];
  for (const match of html.matchAll(/<([a-z][a-z0-9]*)\b([^>]*\bdata-block\s*=\s*(["'])([^"']+)\3[^>]*)>/gi)) {
    const [open, tag, attrs, , name] = match;
    if (attrs === undefined || name === undefined) throw new Error('blockSpans: expected block attributes and name');
    const start = match.index + open.length;
    const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
    re.lastIndex = start;
    let depth = 1;
    let end = html.length;
    for (let tagMatch; (tagMatch = re.exec(html));) {
      depth += tagMatch[1] ? -1 : 1;
      if (depth === 0) { end = tagMatch.index; break; }
    }
    blocks.push({ name, attrs, html: html.slice(start, end), offset: match.index, start, end });
  }
  return blocks;
}

// Format 2 local identities are shared by authored HTML and rendered questions.
export const LOCAL_ID_RE = /^[a-z][a-z0-9-]{0,63}$/;
export const isFormat2 = (html: string): boolean => lessonBodyAttr(html, 'data-lesson-format') === '2';

// Match real elements using the metadata tokenizer, including nested elements of the same name.
export function lessonElements(html: string, attribute?: string) {
  const tags = [...markupTags(html)];
  return tags.filter(tag => tag.name && !tag.close && !tag.inTemplate && tag.complete && (attribute === undefined || attrOf(tag.attrs, attribute) !== null))
    .map(tag => {
      let depth = 1;
      let end = tag.end;
      if (!tag.leaf) {
        end = html.length;
        for (const next of tags) {
          if (next.offset < tag.end || next.name !== tag.name || next.inTemplate || !next.complete) continue;
          if (!next.leaf) depth += next.close ? -1 : 1;
          if (depth === 0) { end = next.offset; break; }
        }
      }
      return { name: tag.name, attrs: tag.attrs, id: attrOf(tag.attrs, 'id') ?? '', offset: tag.offset, start: tag.end, end, html: html.slice(tag.end, end) };
    });
}

// Commands are explicit in format 2; transcripts and expected output never supply commands.
export function commandElements(html: string) {
  return lessonElements(html, 'data-command').filter(element => element.name === 'code').map(element => ({
    ...element,
    text: decodeHtmlEntities(element.html.replace(/<[^>]*>/g, '')),
    incomplete: attrOf(element.attrs, 'data-command') === 'incomplete',
  }));
}

// Shared by lesson/README lint and the in-memory export validation. A fragment is one action
// unless a nearer list item, disclosure, block or segment establishes its boundary.
export function commandFindings(html: string, commands = commandElements(html)): { code: string; message: string }[] {
  const findings: { code: string; message: string }[] = [];
  const add = (code: string, message: string) => findings.push({ code, message });
  const elements = lessonElements(html);
  const results = elements.filter(element => attrOf(element.attrs, 'data-expect') !== null);
  const contains = (outer: typeof elements[number], inner: typeof elements[number]) => outer.start <= inner.offset && inner.end <= outer.end;
  const scope = (element: typeof elements[number]) => elements.filter(parent => contains(parent, element) &&
    (parent.name === 'li' || parent.name === 'details' || attrOf(parent.attrs, 'data-block') !== null || attrOf(parent.attrs, 'data-segment') !== null))
    .sort((left, right) => right.offset - left.offset)[0];
  const text = (source: string) => decodeHtmlEntities(source.replace(/<[^>]*>/g, '')).trim();
  const ids = elements.filter(element => element.id).map(element => element.id);
  for (const element of elements.filter(element => attrOf(element.attrs, 'data-command') !== null)) {
    if (element.name !== 'code') add('LESSON_COMMAND_MARKUP', 'mark commands on code elements');
  }
  for (const pre of elements.filter(element => element.name === 'pre')) {
    const classifications = ['data-output', 'data-code', 'data-transcript', 'data-expect'].filter(attribute => attrOf(pre.attrs, attribute) !== null);
    const nested = commands.filter(command => contains(pre, command));
    const insideOutput = results.some(result => contains(result, pre));
    if ((!classifications.length && !nested.length && !insideOutput) || classifications.length > 1 || (classifications.length && nested.length)) {
      add('LESSON_COMMAND_MARKUP', 'classify displayed code as command, output, source/data, or transcript');
    }
  }
  for (const command of commands) {
    if (!LOCAL_ID_RE.test(command.id) || ids.filter(id => id === command.id).length !== 1 ||
        !['', 'incomplete'].includes(attrOf(command.attrs, 'data-command') ?? '') || !command.text.trim() ||
        ((!command.incomplete) && (/_{3,}/.test(command.text) || /aria-label=["']withheld["']/.test(command.html)))) {
      add('LESSON_COMMAND_MARKUP', 'commands need unique ids, text, and incomplete marking for a blank');
    }
    if (/^\s*\$ /m.test(command.text)) add('LESSON_STEP_PROMPT', 'a command must not contain a shell prompt');
    const linked = results.filter(result => attrOf(result.attrs, 'data-expect') === command.id);
    const described = (attrOf(command.attrs, 'aria-describedby') ?? '').split(/\s+/);
    if (linked.length !== 1 || linked.some(result => !result.id || ids.filter(id => id === result.id).length !== 1 ||
        !described.includes(result.id) || !text(result.html) || result.offset < command.end || scope(result)?.offset !== scope(command)?.offset)) {
      add('LESSON_COMMAND_EXPECT', 'each command needs a separate following nonempty result linked in both directions in the same action');
    }
  }
  for (const result of results) {
    if (commands.some(command => contains(result, command))) add('LESSON_COMMAND_EXPECT', 'an expected result must not contain another command action');
    const target = attrOf(result.attrs, 'data-expect');
    if (!commands.some(command => command.id === target) && !elements.some(step => step.id === target && attrOf(step.attrs, 'data-step') !== null && contains(step, result))) {
      add('LESSON_COMMAND_EXPECT', 'a result must name its command or containing non-command step');
    }
  }
  return findings;
}

export function parseSegments(html: string) {
  const spans = blockSpans(html);
  return lessonElements(html, 'data-segment').filter(element => element.name === 'section').map(segment => {
    const blocks = new Map<string, Block>();
    for (const block of spans.filter(block => block.offset >= segment.start && block.end <= segment.end)) {
      if (!blocks.has(block.name)) blocks.set(block.name, block);
    }
    const heading = /<h2\b[^>]*>([\s\S]*?)<\/h2>/i.exec(segment.html)?.[1] ?? '';
    return { ...segment, heading: decodeHtmlEntities(heading.replace(/<[^>]*>/g, ' ').trim()), blocks };
  });
}

type QuizResult = { items: unknown[]; error?: never } | { error: string; items?: never };

export function parseQuiz(html: string, format2 = isFormat2(html)): QuizResult {
  if (format2) {
    const script = [...markupTags(html)].find(tag => tag.name === 'script' && !tag.close && !tag.inTemplate &&
      tag.complete && tag.rawEnd !== undefined && attrOf(tag.attrs, 'data-quiz') !== null && attrOf(tag.attrs, 'type') === 'application/json');
    return script ? parseQuizJson(html.slice(script.end, script.rawEnd)) : { error: 'no quiz data block' };
  }
  const json = extractQuizJson(html);
  if (json === null) return { error: 'no quiz data block' };
  return parseQuizJson(json);
}

function parseQuizJson(json: string): QuizResult {
  let quiz: unknown;
  try { quiz = parseJson(json); } catch (caught) {
    if (!(caught instanceof Error)) throw caught;
    return { error: `quiz JSON does not parse: ${caught.message}` };
  }
  if (!isRecord(quiz) || !Array.isArray(quiz.items)) return { error: 'quiz JSON has no items array' };
  const items: unknown[] = quiz.items;
  const bad = items.findIndex((it: unknown) => !isRecord(it) || !Array.isArray(it.options));
  if (bad !== -1) return { error: `quiz item ${bad} has no options array` };
  return { items };
}

// quiz.js gives each item a question and option buttons via textContent.
function quizText(json: string): string[] {
  const { items } = parseQuizJson(json);
  const text: string[] = [];
  for (const item of items ?? []) {
    if (!isRecord(item) || !Array.isArray(item.options)) continue;
    const options: unknown[] = item.options;
    for (const value of [item.q, ...options]) if (value != null) text.push(String(value));
  }
  return text;
}

type VisibleElement = { name: string; offset: number; visible: boolean; closedDetails: boolean; summarySeen: boolean; namespace: TagScope['namespace'] };
const NONVISIBLE = /^(?:head|title|desc|defs|symbol|template|style|script|iframe|noembed|noframes|noscript)$/;
// Stop at each rule's containing element so a nested list or table cannot close an outer entry.
const OMITTED_END_TAGS = [
  { open: /^p$/, next: /^(?:address|article|aside|blockquote|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hgroup|hr|li|main|menu|nav|ol|p|pre|search|section|table|ul)$/, boundary: /^(?:button|caption|table|td|th)$/ },
  { open: /^li$/, next: /^li$/, boundary: /^(?:ol|ul|menu)$/ },
  { open: /^(?:dt|dd)$/, next: /^(?:dt|dd)$/, boundary: /^dl$/ },
  { open: /^tr$/, next: /^tr$/, boundary: /^(?:table|tbody|thead|tfoot)$/ },
  { open: /^(?:td|th)$/, next: /^(?:td|th)$/, boundary: /^(?:table|tr)$/ },
  { open: /^option$/, next: /^(?:option|optgroup)$/, boundary: /^(?:select|datalist)$/ },
];

export function visibleLessonText(html: string, unsupportedReferences?: Set<string>): string {
  return readVisibleLesson(html, unsupportedReferences);
}

// Read visibility in the full page so an enclosing disclosure or hidden element also covers blocks inside it.
export function taskBlocksWithVisiblePre(html: string, spans: readonly BlockSpan[]): Set<string> {
  const blocks = spans.filter(({ name }) => name === 'model' || name === 'task' || name === 'lab');
  const found = new Set<string>();
  readVisibleLesson(html, undefined, (offset, figureOffset) => {
    for (const { name, offset: blockOffset, start, end } of blocks) {
      if (offset < blockOffset || offset >= end) continue;
      if (name === 'model' && figureOffset !== undefined && figureOffset >= start) continue;
      found.add(name);
    }
  });
  return found;
}

// Use the same tag boundaries as the metadata reader. A fragment has an implicit body.
function readVisibleLesson(html: string, unsupportedReferences?: Set<string>,
  onPre?: (offset: number, figureOffset: number | undefined) => void): string {
  const stack: VisibleElement[] = [];
  const text: string[] = [];
  const quizLoaded = loadsQuizScript(html);
  let at = 0;
  let bodySeen = false;
  const appendDecoded = (source: string) => {
    // Check the source tokens so a literal &amp;le; or textContent is not treated as a reference.
    if (unsupportedReferences) {
      for (const [reference] of source.matchAll(/&[a-z][a-z0-9]*;/gi)) {
        if (reference && decodeHtmlEntities(reference) === reference) unsupportedReferences.add(reference);
      }
    }
    text.push(decodeHtmlEntities(source));
  };
  const endElement = (index: number) => {
    const element = stack[index];
    if (element?.visible && isHtmlTextBlock(element.name)) text.push(' ');
    stack.length = index;
  };
  const textVisible = () => {
    const parent = stack.at(-1);
    return !parent || (parent.visible && !parent.closedDetails);
  };
  for (const { name, attrs, offset, end, close, leaf, complete, rawEnd, inTemplate, literal, namespace } of markupTags(html)) {
    if (textVisible()) {
      appendDecoded(html.slice(at, offset));
      if (literal) text.push(literal);
    }
    at = rawEnd ?? end;
    if (!name || !namespace || !complete || (inTemplate && stack.at(-1)?.name === 'template')) continue;
    if (close) {
      if (name === 'body') { at = html.length; break; }
      const start = stack.findLastIndex((element) => element.name === name);
      if (start !== -1) endElement(start);
      continue;
    }
    if (name === 'body' && !bodySeen) {
      text.length = 0;
      unsupportedReferences?.clear();
      stack.length = 0;
      bodySeen = true;
    }
    if (namespace === 'html') {
      for (const { open, next, boundary } of OMITTED_END_TAGS) {
        if (!next.test(name)) continue;
        const index = stack.findLastIndex((element) => element.namespace !== 'html' || boundary.test(element.name) || open.test(element.name));
        const element = stack[index];
        if (element?.namespace === 'html' && open.test(element.name)) endElement(index);
      }
    }
    const parent = stack.at(-1);
    const summary = name === 'summary' && parent?.closedDetails === true && !parent.summarySeen;
    if (summary) parent.summarySeen = true;
    const exposed = (!parent || (parent.visible && (!parent.closedDetails || summary))) && attrOf(attrs, 'hidden') === null;
    const visible = exposed && !NONVISIBLE.test(name);
    if (onPre && visible && name === 'pre' && namespace === 'html') {
      onPre(offset, stack.findLast((element) => element.name === 'figure' && element.namespace === 'html')?.offset);
    }
    if (visible && isHtmlTextBlock(name)) text.push(' ');
    if (quizLoaded && exposed && name === 'script' && rawEnd !== undefined && attrOf(attrs, 'data-quiz') !== null &&
        attrOf(attrs, 'type')?.toLowerCase() === 'application/json') {
      text.push(' ', quizText(html.slice(end, rawEnd)).join(' '), ' ');
    } else if (visible && rawEnd !== undefined) {
      const value = html.slice(end, rawEnd);
      if (name === 'textarea') appendDecoded(value);
      else text.push(value);
    }
    if (!leaf) stack.push({ name, offset, visible, closedDetails: name === 'details' && attrOf(attrs, 'open') === null, summarySeen: false, namespace });
  }
  if (textVisible()) appendDecoded(html.slice(at));
  return text.join('');
}

// A source quote keeps all text, including hidden text, and leaves a space at each tag.
export function lessonSourceQuoteText(html: string): string {
  const text: string[] = [];
  let at = 0;
  for (const { name, offset, end, complete } of markupTags(html)) {
    if (!name || !complete) continue;
    text.push(decodeHtmlEntities(html.slice(at, offset)), ' ');
    at = end;
  }
  return text.concat(decodeHtmlEntities(html.slice(at))).join('');
}

// The items of the lesson's one attempt (spec 22 D1, D6.5): the predict block's item first, as item 0,
// then the quiz block's items (the whole page's first data-quiz when there is neither block). quiz.js
// renders the same order. `{ error }` when either part does not parse.
export function lessonItems(html: string): QuizResult {
  if (isFormat2(html)) {
    const items: unknown[] = [];
    for (const block of blockSpans(html).filter(block => block.name === 'predict' || block.name === 'quiz')) {
      const parsed = parseQuiz(block.html, true);
      if (parsed.error !== undefined) return parsed;
      items.push(...parsed.items);
    }
    return { items };
  }
  const blocks = parseBlocks(html);
  const parts = [blocks.get('predict')?.html, blocks.get('quiz')?.html ?? (blocks.has('predict') ? undefined : html)]
    .filter((markup: string | undefined) => markup !== undefined).map(markup => parseQuiz(markup));
  const items: unknown[][] = [];
  for (const part of parts) {
    if (part.error !== undefined) return part;
    items.push(part.items);
  }
  return parts.length ? { items: items.flat() } : { error: 'no quiz data block' };
}

export const DRAFT_PATH_UNASSIGNED = 'add the lesson: field in PATH.md for this draft';

type PathLine = { n: number; title: string; terms: string[]; tool: string | null; after: string[]; lesson: string | null; serves?: string[]; toolAnswer?: string; termsAnswer?: string; procedures?: string[] };

export function lessonPathLine(workspace: string, id: string): PathLine | undefined {
  return readPath(workspace, { answers: true })?.find(({ lesson }) => lesson === id);
}

// A PATH assignment becomes built when its page exists in the published folder.
export function builtLessonPath(workspace: string, { lesson }: Pick<PathLine, 'lesson'>): string | null {
  if (!lesson || basename(lesson) !== lesson) return null;
  const dir = join(workspace, LESSONS_DIR);
  const page = join(dir, lesson + HTML_EXT);
  return isInsideWorkspaceFolder(workspace, dir, page) && statSync(page, { throwIfNoEntry: false })?.isFile() ? page : null;
}

// PATH.md lines: `N. <title> | terms: a, b | tool: x | after: 1, 2 | lesson: <id> | serves: 1, 2`.
// `serves` (the numbers of the success lines the lesson serves, as written) is set only on a line that carries the field.
export function readPath(workspaceDir: string, { answers = false } = {}): PathLine[] | null {
  const pathFile = join(workspaceDir, 'PATH.md');
  if (!isInside(workspaceDir, pathFile) || !existsSync(pathFile)) return null;
  const lines: PathLine[] = [];
  for (const raw of readFileSync(pathFile, 'utf8').split(/\r?\n/)) {
    const lineMatch = /^\s*(\d+)\.\s+([^|]+?)\s*((?:\|[^|]*)*)$/.exec(raw);
    if (!lineMatch) continue;
    const [, , title, fields] = lineMatch;
    if (title === undefined || fields === undefined) throw new Error('readPath: expected a title and fields');
    const line: PathLine = { n: Number(lineMatch[1]), title: title.trim(), terms: [], tool: null, after: [], lesson: null };
    for (const part of fields.split('|').map((rawField: string) => rawField.trim()).filter(Boolean)) {
      const fieldMatch = /^([a-z]+):\s*(.*)$/i.exec(part);
      if (!fieldMatch) continue;
      const [, field, value] = fieldMatch;
      if (field === undefined || value === undefined) throw new Error('readPath: expected a field name and value');
      const key = field.toLowerCase();
      const vals = value.split(',').map((rawName: string) => rawName.trim()).filter(Boolean);
      if (key === 'terms') {
        line.terms = vals.map((term: string) => term.toLowerCase());
        if (answers) line.termsAnswer = part;
      } else if (key === 'tool') {
        line.tool = (vals[0] ?? '').toLowerCase() || null;
        if (answers) line.toolAnswer = part;
      }
      else if (key === 'after') line.after = vals.map((prerequisite: string) => prerequisite.toLowerCase());
      else if (key === 'lesson') line.lesson = vals[0] ?? null;
      else if (key === 'serves') line.serves = vals;
      else if (key === 'procedures') line.procedures = [...(line.procedures ?? []), ...vals];
    }
    lines.push(line);
  }
  return lines;
}

// An attribute's value in an <img> tag's attribute text, or undefined.
const IMG_ATTR_VALUE_GROUP = 2;
export const imgAttr = (attrs: string, name: string): string | undefined => new RegExp(`\\s${name}\\s*=\\s*(["'])(.*?)\\1`, 'i').exec(attrs)?.[IMG_ATTR_VALUE_GROUP];

export const isProject = (line: { title: string }): boolean => /^project:/i.test(line.title);

// README-FORMAT.md's five section headings, in order.
export const README_SECTIONS: readonly [string, string, string, string, string] = ['What this is for', 'Before you start', 'How to take it', 'Lesson map', 'Labs'];

// Placement warning is conservative: prose that starts/uses the lab, links to its box,
// and runnable commands can need it. Readers judge dependencies that markup cannot express.
export function labFollowsUse(html: string): boolean {
  const spans = blockSpans(html);
  const lab = spans.find(block => block.name === 'lab');
  if (!lab) return false;
  const earlier = html.slice(0, lab.offset);
  let legacyCommand = false;
  const text = readVisibleLesson(earlier, undefined, offset => {
    if (!isFormat2(html) && spans.some(block => ['step', 'example'].includes(block.name) &&
        block.start <= offset && offset < block.end)) legacyCommand = true;
  });
  const labId = attrOf(lab.attrs, 'id');
  return /\b(?:start|run|open|use|enter)\b[^.!?]*\blab\b/i.test(text) ||
    (labId !== null && lessonElements(earlier).some(element => attrOf(element.attrs, 'href') === `#${labId}`)) ||
    legacyCommand || commandElements(earlier).some(command => !command.incomplete);
}
