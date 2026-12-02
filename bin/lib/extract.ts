import { gunzipSync } from 'node:zlib';
import { DECIMAL_RADIX, HEX_RADIX, KIB, MIB } from './units.ts';

// Page text for a source's body (spec 52): one extractor for `capture --fill` and a URL-list ingest.
const BLOCK = 'p|div|section|article|header|footer|main|aside|nav|h[1-6]|li|ul|ol|dl|dt|dd|tr|table|thead|tbody|pre|blockquote|br|hr|figure|figcaption|details|summary|title';
const ENT = new Map(Object.entries({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
  mdash: '—', ndash: '–', hellip: '…', middot: '·', bull: '•', copy: '©', reg: '®', trade: '™', laquo: '«', raquo: '»',
  times: '×', rarr: '→', larr: '←', deg: '°',
}));

const HEX_ENTITY_PREFIX_LENGTH = 2;
const UNICODE_CODE_POINT_MAX = 0x10ffff;
const PRE_SPLIT_STRIDE = 2;

const entities = (text: string) => text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match: string, entity: string) => {
  if (!entity.startsWith('#')) return ENT.get(entity.toLowerCase()) ?? match;
  const cp = entity.charAt(1).toLowerCase() === 'x' ? parseInt(entity.slice(HEX_ENTITY_PREFIX_LENGTH), HEX_RADIX) : parseInt(entity.slice(1), DECIMAL_RADIX);
  return cp > 0 && cp <= UNICODE_CODE_POINT_MAX ? String.fromCodePoint(cp) : match;
});
const BLOCK_TAG = new RegExp(`<\\/?(?:${BLOCK})\\b[^<>]*>`, 'gi');
const SPAN = /<!--|<(script|style|template|svg|noscript)\b/gi;

// Comments and the elements whose content is not text. An unclosed one ends the text there.
// A loop, not one regex: every pattern here must stay linear on a hostile page of 5 MiB.
function dropSpans(html: string) {
  let out = '', at = 0, match;
  SPAN.lastIndex = 0;
  while ((match = SPAN.exec(html))) {
    out += html.slice(at, match.index);
    const close = match[1] ? new RegExp(`</${match[1]}\\s*>`, 'gi') : /-->/g;
    close.lastIndex = SPAN.lastIndex;
    if (!close.exec(html)) return out;
    at = SPAN.lastIndex = close.lastIndex;
  }
  return out + html.slice(at);
}

export function htmlToText(html: string): string {
  const visibleHtml = dropSpans(html);
  const fold = (part: string) => entities(part.replace(/\s+/g, ' ').replace(BLOCK_TAG, '\n').replace(/<\/(?:td|th)\s*>/gi, ' ').replace(/<[^<>]*>/g, ''))
    .split('\n').map((line: string) => line.replace(/[ \t\u00a0]+/g, ' ').trim()).join('\n');
  // Line breaks in HTML source mean nothing outside pre: fold them, so a paragraph is one line of text. A pre keeps
  // its lines and indentation. Past the last </pre> there is no pre to find, so that tail is not searched for one.
  const last = visibleHtml.toLowerCase().lastIndexOf('</pre');
  const end = last < 0 ? 0 : visibleHtml.indexOf('>', last) + 1 || visibleHtml.length;
  return (visibleHtml.slice(0, end).split(/(<pre\b[\s\S]*?<\/pre\s*>)/gi).map((part: string, i: number) => i % PRE_SPLIT_STRIDE
    ? `\n${entities(part.replace(/<[^<>]*>/g, '')).replace(/[ \t]+$/gm, '')}\n`
    : fold(part)).join('') + fold(visibleHtml.slice(end))).replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

// Markdown as a reader sees it: a link is its text; emphasis marks, code marks and backslash escapes go.
// ponytail: fenced code is not exempt, so `**kwargs` in a code block loses its stars; parse fences if quotes of code start missing.
export function mdToText(md: string): string {
  const kept: string[] = [];
  return md.replace(/\\([^\w\s])/g, (_: string, escapedCharacter: string) => `\u0000${kept.push(escapedCharacter) - 1}\u0000`)
    .replace(/!?\[([^[\]\n]*)\]\([^()\n]*\)/g, '$1')
    .replace(/`+/g, '').replace(/\*+(?=\S)|(?<=\S)\*+/g, '')
    .replace(/(?<![A-Za-z0-9])_+(?=\S)|(?<=\S)_+(?![A-Za-z0-9])/g, '')
    // An input placeholder with a valid index is indistinguishable from one made here.
    .replace(/\u0000(\d+)\u0000/g, (placeholder: string, digits: string) => digits.length > 1 && digits.startsWith('0') ? placeholder : kept[Number(digits)] ?? placeholder);
}

const MAX_UNZIPPED_MIB = 16;
const MAX_UNZIPPED = MAX_UNZIPPED_MIB * MIB; // a gzip body past this is refused, not inflated
const GZIP_MAGIC_FIRST = 0x1f;
const GZIP_MAGIC_SECOND = 0x8b;
const HTML_SNIFF_KIB = 2;
const HTML_SNIFF_BYTES = HTML_SNIFF_KIB * KIB;

// The text of fetched or saved bytes, or null when they are binary. `path` ending in .md picks the Markdown rule.
export function extractText(bytes: Buffer, path: string = ''): string | null {
  let buf = bytes;
  if (buf[0] === GZIP_MAGIC_FIRST && buf[1] === GZIP_MAGIC_SECOND) { try { buf = gunzipSync(buf, { maxOutputLength: MAX_UNZIPPED }); } catch { return null; } }
  if (buf.includes(0)) return null;
  const head = buf.subarray(0, HTML_SNIFF_BYTES).toString('latin1').toLowerCase();
  if (/<!doctype html|<html[\s>]|<head[\s>]|<body[\s>]/.test(head)) {
    const charset = /<meta[^>]+charset=["']?([\w-]+)/.exec(head)?.[1];
    let html;
    try { html = new TextDecoder(charset || 'utf-8').decode(buf); } catch { html = buf.toString('utf8'); }
    return htmlToText(html);
  }
  const text = buf.toString('utf8');
  return /\.md$/i.test(path) ? mdToText(text) : text;
}
