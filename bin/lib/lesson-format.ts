// research-teach formats: lesson and record ids, HTML parsing and PATH.md.
// Reads PATH.md after checking that it resolves inside the workspace.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isInside } from './containment.ts';

export const HTML_EXT = '.html';
export const LESSON_NUMBER_DIGITS = 4;
export const LESSON_ID_RE: RegExp = /^\d{4}-[a-z][a-z0-9-]*$/;
// A record id has the form of a lesson id by design.
export const RECORD_ID_RE: RegExp = LESSON_ID_RE;

// A lesson page's file name without its extension.
export const lessonIdOf = (fileName: string): string => fileName.slice(0, -HTML_EXT.length);
// The number at the start of a lesson id or lesson file name.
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
// Scan opening tags outside comments, templates and element text. Literal markup in a <pre>
// is still markup. Lesson metadata can also read a tag at EOF if its quotes are balanced.
export function* openingTags(html: string): Generator<OpeningTag> {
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
      continue;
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
    if (!close && templates === 0) yield { name, attrs, offset, end: tags.lastIndex, complete };
    if (!close && namespace === 'html' && /^(?:plaintext|script|style|textarea|title|iframe|xmp|noembed|noframes|noscript)$/.test(name)) {
      const endTag = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'gi');
      endTag.lastIndex = tags.lastIndex;
      const closing = name === 'plaintext' ? null : endTag.exec(html);
      tags.lastIndex = closing?.index ?? html.length;
    }
  }
}

export const isReviewLesson = (id: string): boolean => /^\d{4}-review-/.test(id);

export const LESSONS_DIR = 'lessons';

export function isLessonWorkspace(workspace: string): boolean {
  const mission = join(workspace, 'MISSION.md');
  return isInside(workspace, mission) && statSync(mission, { throwIfNoEntry: false })?.isFile() === true;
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

type PathLine = { n: number; title: string; terms: string[]; tool: string | null; after: string[]; toolAnswer?: string; termsAnswer?: string };

// PATH.md lines: `N. <title> | terms: a, b | tool: x | after: 1, 2`.
export function readPath(workspaceDir: string, { answers = false } = {}): PathLine[] | null {
  const pathFile = join(workspaceDir, 'PATH.md');
  if (!isInside(workspaceDir, pathFile) || !existsSync(pathFile)) return null;
  const lines: PathLine[] = [];
  for (const raw of readFileSync(pathFile, 'utf8').split(/\r?\n/)) {
    const lineMatch = /^\s*(\d+)\.\s+([^|]+?)\s*((?:\|[^|]*)*)$/.exec(raw);
    if (!lineMatch) continue;
    const [, , title, fields] = lineMatch;
    if (title === undefined || fields === undefined) throw new Error('readPath: expected a title and fields');
    const line: PathLine = { n: Number(lineMatch[1]), title: title.trim(), terms: [], tool: null, after: [] };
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
    }
    lines.push(line);
  }
  return lines;
}

// An attribute's value in an <img> tag's attribute text, or undefined.
const IMG_ATTR_VALUE_GROUP = 2;
export const imgAttr = (attrs: string, name: string): string | undefined => new RegExp(`\\s${name}\\s*=\\s*(["'])(.*?)\\1`, 'i').exec(attrs)?.[IMG_ATTR_VALUE_GROUP];

export const isProject = (line: { title: string }): boolean => /^project:/i.test(line.title);
