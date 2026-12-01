// research-teach formats: id patterns, fixed lesson text, README headings and HTML block parsing and extraction.
// Reads PATH.md after checking that it resolves inside the workspace.
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isInside } from './containment.ts';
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

// An attribute's value from a tag's attribute text, read in order with each quoted value skipped whole,
// so a name inside another attribute's value is not read; '' for a bare attribute, null when absent.
export const attrOf = (attrs: string, name: string): string | null => {
  for (const [, attr, double, single, unfinished, unquoted] of attrs.matchAll(ATTRIBUTE)) {
    if (unfinished) break;
    if (attr?.toLowerCase() === name) return double ?? single ?? unquoted ?? '';
  }
  return null;
};

// Scan opening tags outside comments, templates and element text. Literal markup in a <pre>
// is still markup. Lesson metadata can also read a tag at EOF if its quotes are balanced.
export function* openingTags(html: string): Generator<{ name: string; attrs: string; offset: number; end: number; complete: boolean }> {
  const tags = /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<!\[CDATA\[|<[!?][^>]*(?:>|$)|<(\/?)([a-zA-Z][^\t\n\f\r />]*)/g;
  const attribute = new RegExp(ATTRIBUTE);
  // Keep track of the namespace only around SVG and MathML. CDATA uses the current
  // element's namespace, including at the integration points that admit HTML children.
  const foreign: TagScope[] = [];
  let templates = 0;
  for (let match; (match = tags.exec(html));) {
    const [token, close, tag] = match;
    if (token === '<![CDATA[') {
      const current = foreign.at(-1);
      const delimiter = current && current.namespace !== 'html' ? ']]>' : '>';
      const at = html.indexOf(delimiter, tags.lastIndex);
      if (at === -1) break;
      tags.lastIndex = at + delimiter.length;
    }
    if (tag === undefined) continue;
    const start = tags.lastIndex;
    attribute.lastIndex = start;
    let end = start;
    let selfClosing = false;
    for (let part; (part = attribute.exec(html));) {
      if (part[UNFINISHED_QUOTE_GROUP]) return;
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
    if (close) continue;
    if (!templates) yield { name, attrs, offset: match.index, end: tags.lastIndex, complete };
    if (namespace !== 'html') continue;
    if (name === 'plaintext') break;
    if (!/^(?:script|style|textarea|title|iframe|xmp|noembed|noframes|noscript)$/.test(name)) continue;
    const endTag = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'gi');
    endTag.lastIndex = tags.lastIndex;
    const closing = endTag.exec(html);
    if (!closing) break;
    tags.lastIndex = closing.index;
  }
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

export const FOLLOWUP: string = 'You can ask follow-up questions in the terminal.';

// Spec 48 D7: the connect block's opening sentence; `teach export` replaces it, and WARN_CONNECT_LEAD flags another.
export const CONNECT_LEAD: string = 'Type your answer to Claude Code in the terminal, in a few sentences:';

export function lessonClass(filePath: string): 'reference' | 'review' | 'lesson' | null {
  const parent = basename(dirname(filePath));
  const name = basename(filePath);
  if (!name.endsWith(HTML_EXT)) return null;
  if (parent === 'reference') return 'reference';
  const id = lessonIdOf(name);
  if (parent !== 'lessons' || !LESSON_ID_RE.test(id)) return null;
  return /^\d{4}-review-/.test(id) ? 'review' : 'lesson';
}

type Block = { attrs: string; html: string; start: number };
type BlockSpan = Block & { name: string; end: number };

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
    blocks.push({ name, attrs, html: html.slice(start, end), start, end });
  }
  return blocks;
}

type QuizResult = { items: unknown[]; error?: never } | { error: string; items?: never };

export function parseQuiz(html: string): QuizResult {
  const json = extractQuizJson(html);
  if (json === null) return { error: 'no quiz data block' };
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

// The items of the lesson's one attempt (spec 22 D1, D6.5): the predict block's item first, as item 0,
// then the quiz block's items (the whole page's first data-quiz when there is neither block). quiz.js
// renders the same order. `{ error }` when either part does not parse.
export function lessonItems(html: string): QuizResult {
  const blocks = parseBlocks(html);
  const parts = [blocks.get('predict')?.html, blocks.get('quiz')?.html ?? (blocks.has('predict') ? undefined : html)]
    .filter((markup: string | undefined) => markup !== undefined).map(parseQuiz);
  const items: unknown[][] = [];
  for (const part of parts) {
    if (part.error !== undefined) return part;
    items.push(part.items);
  }
  return parts.length ? { items: items.flat() } : { error: 'no quiz data block' };
}

type PathLine = { n: number; title: string; terms: string[]; tool: string | null; after: string[]; lesson: string | null };

// PATH.md lines: `N. <title> | terms: a, b | tool: x | after: 1, 2 | lesson: <id>`.
export function readPath(workspaceDir: string): PathLine[] | null {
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
      if (key === 'terms') line.terms = vals.map((term: string) => term.toLowerCase());
      else if (key === 'tool') line.tool = (vals[0] ?? '').toLowerCase() || null;
      else if (key === 'after') line.after = vals.map((prerequisite: string) => prerequisite.toLowerCase());
      else if (key === 'lesson') line.lesson = vals[0] ?? null;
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
