import { isIP } from 'node:net';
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

const entities = (text: string) => text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match: string, entity: string) => {
  if (!entity.startsWith('#')) return ENT.get(entity.toLowerCase()) ?? match;
  const cp = entity.charAt(1).toLowerCase() === 'x' ? parseInt(entity.slice(HEX_ENTITY_PREFIX_LENGTH), HEX_RADIX) : parseInt(entity.slice(1), DECIMAL_RADIX);
  return cp > 0 && cp <= UNICODE_CODE_POINT_MAX ? String.fromCodePoint(cp) : match;
});
export { entities as decodeHtmlEntities };
export const isHtmlTextBlock = (name: string): boolean => HTML_TEXT_BLOCK.test(name);
const HTML_TEXT_BLOCK = new RegExp(`^(?:${BLOCK}|td|th)$`, 'i');
const BLOCK_TAG = new RegExp(`<\\/?(?:${BLOCK})\\b[^<>]*>`, 'gi');
const FOOTER_TAG = /^<\/?footer(?=[\s/>])/i;
// extractText rejects NUL bytes, and entities does not decode a NUL reference.
const FOOTER_OPEN = '\0footer';
const FOOTER_CLOSE = '\0/footer';
const PRE_OPEN = /<pre\b/gi;
const PRE_CLOSE = /<\/pre\s*>/gi;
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
  // Carry footer state across pre blocks while filtering only folded prose.
  let footerDepth = 0;
  const fold = (part: string) => entities(part.replace(/\s+/g, ' ').replace(BLOCK_TAG, (tag: string) => {
    if (!FOOTER_TAG.test(tag)) return '\n';
    return `\n${tag.startsWith('</') ? FOOTER_CLOSE : FOOTER_OPEN}\n`;
  }).replace(/<\/(?:td|th)\s*>/gi, ' ').replace(/<[^<>]*>/g, ''))
    .split('\n').map((line: string) => line.replace(/[ \t\u00a0]+/g, ' ').trim()).filter((line: string) => {
      if (line === FOOTER_OPEN) footerDepth++;
      else if (line === FOOTER_CLOSE) footerDepth = Math.max(0, footerDepth - 1);
      else return footerDepth === 0 || isIP(line) === 0;
      return false;
    }).join('\n');
  // Prose folds HTML source whitespace. A pre keeps its line breaks and indentation.
  let out = '', at = 0, open;
  PRE_OPEN.lastIndex = 0;
  while ((open = PRE_OPEN.exec(visibleHtml))) {
    PRE_CLOSE.lastIndex = PRE_OPEN.lastIndex;
    const close = PRE_CLOSE.exec(visibleHtml);
    // Every later opener would need a closer from the same already scanned tail.
    if (!close) break;
    out += fold(visibleHtml.slice(at, open.index));
    at = PRE_OPEN.lastIndex = PRE_CLOSE.lastIndex;
    const pre = entities(visibleHtml.slice(open.index, at).replace(/<[^<>]*>/g, ''));
    out += '\n' + pre.replace(/[^\r\n\u2028\u2029]+/g, (line: string) => {
      let end = line.length;
      while (line[end - 1] === ' ' || line[end - 1] === '\t') end--;
      return line.slice(0, end);
    }) + '\n';
  }
  // Preserve the prose boundary used even for a final malformed closing tag.
  const last = visibleHtml.toLowerCase().lastIndexOf('</pre');
  const end = last < 0 ? 0 : visibleHtml.indexOf('>', last) + 1 || visibleHtml.length;
  return (out + fold(visibleHtml.slice(at, end)) + fold(visibleHtml.slice(end))).replace(/\n{3,}/g, '\n\n').trim() + '\n';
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
