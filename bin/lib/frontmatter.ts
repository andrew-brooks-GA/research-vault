import { isDeepStrictEqual } from 'node:util';
import { isMcpCapture } from './stored-body.ts';

export const QUOTED_SCALAR_MIN_LENGTH = 2;

// Minimal YAML-subset parser/serializer for vault entry frontmatter.
// Supported: plain, double-quoted and single-quoted scalars (each may carry a trailing
// ` # comment`), flow sequences [a, "b, c"], block sequences of scalars, block sequence of
// maps (verifications), one nested map (subject), and top-level block scalars (| and >).
// Double-quoted scalars decode \n, \r, \\, and \" escapes.

const FRONTMATTER_RE = /^﻿?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?([\s\S]*)$/;
const BLOCK_HEADER = /^([|>])(?:([1-9])([-+])?|([-+])([1-9])?)?$/;

// Raw source lines per top-level key, recorded by the parser so a rewrite can leave keys it
// did not change byte-identical. Non-enumerable: invisible to Object.keys / deepEqual / JSON.
export const RAW: unique symbol = Symbol('frontmatterRaw');

type Scalar = string | number | boolean | Scalar[];
type ScalarMap = Record<string, Scalar>;
type ParsedValue = Scalar | ScalarMap | (Scalar | ScalarMap)[];
type RawFrontmatter<Value> = Record<string, { lines: string[]; value: Value }>;
type FrontmatterData<Value> = {
  [key: string]: Value;
  readonly [RAW]?: RawFrontmatter<Value>;
};

// Drop a trailing YAML comment: `#` preceded by whitespace (or at the start), outside quotes.
// A quote only opens a quoted scalar at a token start, so `it's` stays plain text.
function stripComment(text: string) {
  let quote = null;
  for (let offset = 0; offset < text.length; offset++) {
    const char = text[offset];
    if (quote) {
      if (quote === '"' && char === '\\') { offset++; continue; }
      if (char === quote) {
        if (quote === "'" && text[offset + 1] === "'") { offset++; continue; }
        quote = null;
      }
      continue;
    }
    if ((char === '"' || char === "'") && (offset === 0 || /[\s,[]/.test(text.charAt(offset - 1)))) { quote = char; continue; }
    if (char === '#' && (offset === 0 || /\s/.test(text.charAt(offset - 1)))) return text.slice(0, offset).trimEnd();
  }
  return text;
}

// Split a flow-sequence body on top-level commas, ignoring commas inside quotes and nested sequences.
function splitFlow(flowBody: string) {
  const out = [];
  let quote = null, start = 0, depth = 0;
  for (let offset = 0; offset < flowBody.length; offset++) {
    const char = flowBody[offset];
    if (quote) {
      if (quote === '"' && char === '\\') { offset++; continue; }
      if (char === quote) {
        if (quote === "'" && flowBody[offset + 1] === "'") { offset++; continue; }
        quote = null;
      }
      continue;
    }
    if ((char === '"' || char === "'") && /[[,]\s*$|^\s*$/.test(flowBody.slice(start, offset))) { quote = char; continue; }
    if (char === '[' && (depth > 0 || /^\s*$/.test(flowBody.slice(start, offset)))) { depth++; continue; }
    if (char === ']' && depth > 0) { depth--; continue; }
    if (char === ',' && depth === 0) { out.push(flowBody.slice(start, offset)); start = offset + 1; }
  }
  out.push(flowBody.slice(start));
  return out;
}

function parseScalar(raw: string): Scalar {
  const scalarText = stripComment(raw.trim());
  if (scalarText === '') return '';
  if (scalarText === '[]') return [];
  if (scalarText.startsWith('[') && scalarText.endsWith(']')) {
    return splitFlow(scalarText.slice(1, -1)).filter((token: string) => stripComment(token.trim()) !== '').map((scalarToken: string) => parseScalar(scalarToken));
  }
  if (scalarText.length >= QUOTED_SCALAR_MIN_LENGTH && scalarText.startsWith('"') && scalarText.endsWith('"')) return scalarText.slice(1, -1).replace(/\\(["\\nr])/g, (_: string, escaped: string) => escaped === 'n' ? '\n' : escaped === 'r' ? '\r' : escaped);
  if (scalarText.length >= QUOTED_SCALAR_MIN_LENGTH && scalarText.startsWith("'") && scalarText.endsWith("'")) return scalarText.slice(1, -1).replace(/''/g, "'");
  if (scalarText === 'true') return true;
  if (scalarText === 'false') return false;
  if (/^-?\d+$/.test(scalarText) && String(Number(scalarText)) === scalarText) return Number(scalarText);
  return scalarText;
}

// Nested values (subject, verifications items) are single-line scalars only. A block-scalar
// header there would otherwise swallow the next indented line as a sibling key.
function parseNestedScalar(raw: string, line: string) {
  if (BLOCK_HEADER.test(stripComment(raw.trim())))
    throw new Error(`block scalars are not supported in nested fields: ${line.trim()}`);
  return parseScalar(raw);
}

// Read a block scalar (| literal, > folded) whose header sits on lines[headerIndex]. Returns the value
// and the index of the first line after the block.
function parseBlockScalar(lines: string[], headerIndex: number, header: RegExpExecArray) {
  const [, style, indentFirst, chompFirst, chompSecond, indentSecond] = header;
  const chomp = chompFirst || chompSecond || '';
  const explicit = indentFirst || indentSecond;
  const body = [];
  let lineIndex = headerIndex + 1;
  let indent = explicit ? Number(explicit) : null;
  for (let line; (line = lines[lineIndex]) !== undefined; lineIndex++) {
    const normalizedLine = line.replace(/\r$/, '');
    if (normalizedLine.trim() === '') { body.push(''); continue; }
    const lead = normalizedLine.length - normalizedLine.trimStart().length;
    if (indent === null) indent = lead;
    if (indent === 0 || lead < indent) break;
    body.push(normalizedLine.slice(indent));
  }
  let trailing = 0;
  while (body.length && body[body.length - 1] === '') { body.pop(); trailing++; }
  const consumed = lineIndex;
  let text;
  if (style === '|') {
    text = body.join('\n');
  } else {
    text = '';
    let pending = 0, first = true, prevMore = false;
    for (const bodyLine of body) {
      if (bodyLine === '') { pending++; continue; }
      const more = /^\s/.test(bodyLine);
      if (first) text += '\n'.repeat(pending);
      else if (pending === 0) text += (more || prevMore) ? '\n' : ' ';
      else text += '\n'.repeat(pending + ((more || prevMore) ? 1 : 0));
      text += bodyLine;
      pending = 0; first = false; prevMore = more;
    }
  }
  if (body.length) {
    if (chomp === '') text += '\n';
    else if (chomp === '+') text += '\n' + '\n'.repeat(trailing);
  } else if (chomp === '+') {
    text = '\n'.repeat(trailing);
  }
  return { value: text, next: consumed };
}

// S-13: assigning a `__proto__` key would set the object's prototype (an object value) or be dropped (a scalar), so
// the key is refused; any other key, `constructor` or `toString` too, is an ordinary own key.
function keyOf(key: string) {
  if (key === '__proto__') throw new Error('unsupported frontmatter key: __proto__');
  return key;
}

export function parseFrontmatter(text: string): { data: FrontmatterData<ParsedValue>; body: string } {
  const match = FRONTMATTER_RE.exec(text);
  if (!match) throw new Error('missing or malformed frontmatter');
  const [, fm, body] = match;
  if (fm === undefined || body === undefined) throw new Error('parseFrontmatter: expected frontmatter and body captures');
  const lines = fm.split(/\r?\n/);
  const data: FrontmatterData<ParsedValue> = {};
  const raw: RawFrontmatter<ParsedValue> = {};
  let lastLines = null;
  let lineIndex = 0;
  let line;
  while ((line = lines[lineIndex]) !== undefined) {
    if (line.trim() === '') {
      if (lastLines) lastLines.push(line);
      lineIndex++; continue;
    }
    const top = /^([A-Za-z_][\w]*):([\s\S]*)$/.exec(line);
    if (!top) throw new Error(`unparseable frontmatter line: ${line}`);
    const [, topKey, topValue] = top;
    if (topKey === undefined || topValue === undefined) throw new Error('parseFrontmatter: expected top-level key and value captures');
    const key = keyOf(topKey);
    const start = lineIndex;
    const rest = stripComment(topValue.trim());
    const header = BLOCK_HEADER.exec(rest);
    let value: ParsedValue;
    if (header) {
      const block = parseBlockScalar(lines, lineIndex, header);
      value = block.value;
      lineIndex = block.next;
    } else if (rest !== '') {
      value = parseScalar(rest);
      lineIndex++;
    } else {
      const next = lines[lineIndex + 1] ?? '';
      if (/^\s+-\s/.test(next)) {
        const seq = [];
        lineIndex++;
        let item;
        while ((item = lines[lineIndex]) !== undefined) {
          const marker = /^\s+-\s?([\s\S]*)$/.exec(item);
          if (!marker) break;
          const [, itemFirst] = marker;
          if (itemFirst === undefined) throw new Error('parseFrontmatter: expected a sequence item capture');
          const kv = /^([A-Za-z_][\w]*):([\s\S]*)$/.exec(itemFirst);
          if (kv) {
            const obj: ScalarMap = {};
            const [, itemKey, itemValue] = kv;
            if (itemKey === undefined || itemValue === undefined) throw new Error('parseFrontmatter: expected sequence key and value captures');
            obj[keyOf(itemKey)] = parseNestedScalar(itemValue, item);
            lineIndex++;
            let field;
            while ((field = lines[lineIndex]) !== undefined) {
              const kv2 = /^\s{4,}([A-Za-z_][\w]*):([\s\S]*)$/.exec(field);
              if (!kv2) break;
              const [, fieldKey, fieldValue] = kv2;
              if (fieldKey === undefined || fieldValue === undefined) throw new Error('parseFrontmatter: expected sequence field key and value captures');
              obj[keyOf(fieldKey)] = parseNestedScalar(fieldValue, field);
              lineIndex++;
            }
            seq.push(obj);
          } else {
            seq.push(parseScalar(itemFirst));
            lineIndex++;
          }
        }
        value = seq;
      } else {
        const obj: ScalarMap = {};
        lineIndex++;
        let field;
        while ((field = lines[lineIndex]) !== undefined) {
          const kv = /^\s+([A-Za-z_][\w]*):([\s\S]*)$/.exec(field);
          if (!kv) break;
          const [, fieldKey, fieldValue] = kv;
          if (fieldKey === undefined || fieldValue === undefined) throw new Error('parseFrontmatter: expected nested key and value captures');
          obj[keyOf(fieldKey)] = parseNestedScalar(fieldValue, field);
          lineIndex++;
        }
        value = lineIndex === start + 1 ? '' : obj;
      }
    }
    data[key] = value;
    lastLines = lines.slice(start, lineIndex);
    raw[key] = { lines: lastLines, value: structuredClone(value) };
  }
  Object.defineProperty(data, RAW, { value: raw, enumerable: false });
  return { data, body: isMcpCapture(data.captured_via) ? body : body.replace(/\r\n/g, '\n') };
}

function emitScalar(value: unknown, flow: boolean = false): string {
  if (Array.isArray(value)) return `[${value.map((member: unknown) => emitScalar(member, true)).join(', ')}]`;
  if (typeof value === 'string') {
    if (value === '' || /[:#"\n\r]|^\s|\s$/.test(value) || (flow && /[,[\]]|\s'/.test(value)) || /^['[|>]/.test(value) ||
        value === 'true' || value === 'false' || /^-?\d+$/.test(value)) {
      return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;
    }
    return value;
  }
  return String(value);
}

// Keep the existing block form for top-level multiline strings unless CRs or whitespace-only
// lines would be lost. Chomping follows the trailing newlines; an indentation indicator is
// added when the first content line itself starts with a space.
function emitBlock(key: string, text: string) {
  const chomp = !text.endsWith('\n') ? '-' : (text.endsWith('\n\n') || text === '\n') ? '+' : '';
  const content = chomp === '-' ? text : text.slice(0, -1);
  const firstText = content.split('\n').find((contentLine: string) => contentLine !== '') ?? '';
  const indicator = /^\s/.test(firstText) ? '2' : '';
  const out = [`${key}: |${indicator}${chomp}`];
  for (const line of content.split('\n')) out.push(line === '' ? '' : `  ${line}`);
  return out;
}

function hasCarriageReturn(value: unknown): unknown {
  if (typeof value === 'string') return value.includes('\r');
  return value && typeof value === 'object' && Object.values(value).some(hasCarriageReturn);
}

// `preserve` (default on) re-emits the original source lines of any top-level key whose value
// is unchanged since parse, and keeps the original key order; changed or new keys are
// normalized. Pass `{ preserve: false }` for a deliberate full normalization (lint --fix).
export function serializeFrontmatter(data: FrontmatterData<unknown>, body: string, order: readonly string[] | null = null, { preserve = true }: { preserve?: boolean | undefined } = {}): string {
  const raw = preserve ? data[RAW] : null;
  let keys;
  if (raw) {
    // Original order for keys that were already there; a new key goes in front of the first
    // existing key that follows it in `order`, else at the end.
    keys = Object.keys(raw).filter((savedKey: string) => Object.hasOwn(data, savedKey));
    for (const newKey of Object.keys(data)) {
      if (Object.hasOwn(raw, newKey)) continue;
      const at = order ? order.indexOf(newKey) : -1;
      const before = !order || at < 0 ? -1 : keys.findIndex((existingKey: string) => order.indexOf(existingKey) > at);
      if (before < 0) keys.push(newKey); else keys.splice(before, 0, newKey);
    }
  } else {
    const ordered = order ? order.filter((orderedKey: string) => Object.hasOwn(data, orderedKey)) : Object.keys(data);
    const extra = order ? Object.keys(data).filter((extraKey: string) => !order.includes(extraKey)) : [];
    keys = [...ordered, ...extra];
  }
  function isMap(item: unknown): item is Record<string, unknown> {
    return item !== null && typeof item === 'object' && !Array.isArray(item);
  }
  const out = ['---'];
  for (const key of keys) {
    const fieldValue = data[key];
    const saved = raw && Object.hasOwn(raw, key) ? raw[key] : undefined;
    // CRs inside raw block values are content; final normalization would erase them.
    if (saved && isDeepStrictEqual(fieldValue, saved.value) &&
        !(saved.lines.some((savedLine: string) => savedLine.includes('\r')) && hasCarriageReturn(fieldValue))) {
      out.push(...saved.lines);
    } else if (Array.isArray(fieldValue) && fieldValue.some((item: unknown) => isMap(item) || Array.isArray(item))) {
      out.push(`${key}:`);
      for (const item of fieldValue) {
        if (!isMap(item)) {
          out.push(`  - ${emitScalar(item)}`);
          continue;
        }
        const [first, ...rest] = Object.entries(item);
        if (first === undefined) throw new Error('serializeFrontmatter: a row with no key');
        const [firstKey, firstValue] = first;
        out.push(`  - ${firstKey}: ${emitScalar(firstValue)}`);
        for (const [rowKey, value] of rest) out.push(`    ${rowKey}: ${emitScalar(value)}`);
      }
    } else if (fieldValue && typeof fieldValue === 'object' && !Array.isArray(fieldValue)) {
      out.push(`${key}:`);
      for (const [nestedKey, value] of Object.entries(fieldValue)) out.push(`  ${nestedKey}: ${emitScalar(value)}`);
    } else if (typeof fieldValue === 'string' && fieldValue.includes('\n') && !fieldValue.includes('\r') && !fieldValue.split('\n').some((blockLine: string) => blockLine !== '' && blockLine.trim() === '')) {
      out.push(...emitBlock(key, fieldValue));
    } else {
      out.push(`${key}: ${emitScalar(fieldValue)}`);
    }
  }
  out.push('---');
  const header = out.join('\n').replace(/\r/g, '') + '\n';
  return header + (isMcpCapture(data.captured_via) ? body : (body.startsWith('\n') ? body.slice(1) : body).replace(/\r/g, ''));
}
