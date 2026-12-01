// Escaping helpers for Markdown, HTML and file values in printed lines.

import { HEX_RADIX, UNICODE_ESCAPE_DIGITS } from './units.ts';

// A file value in a printed line: an array or object is named, never walked, so a deeply nested value cannot
// overflow the stack; JSON.stringify escapes a quote, a backslash and U+0000 to U+001F, ESC_RE what it leaves raw.
const ESC_RE = /[\u007f-\u009f\u200e\u200f\u202a-\u202e\u2028\u2029\u2066-\u2069]/g;
export const show = (v: unknown): string => (v !== null && typeof v === 'object' ? (Array.isArray(v) ? 'an array' : 'an object')
  : String(JSON.stringify(v)).replace(ESC_RE, (c: string) => `\\u${c.charCodeAt(0).toString(HEX_RADIX).padStart(UNICODE_ESCAPE_DIGITS, '0')}`));

export const escapeHtml = (s: string): string => s.replace(/[&<>"]/g, (c: string) =>
  (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));

export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Use the same coercion as a template substitution, even for malformed frontmatter.
export function tryTextValue(value: unknown): string | undefined {
  try { return `${value}`; }
  catch { return undefined; }
}

export function textValue(value: unknown): string {
  return tryTextValue(value) ?? '(unreadable value)';
}

// Keep a value on one Markdown line and escape link and markup delimiters.
// This does not escape emphasis or prevent viewers from linking bare https:// addresses.
export function markdownText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/[\\`[\]()!<>|#%~=$]/g, (c: string) => `\\${c}`);
}

// Text directly after a list bullet must not open another list or an indented block.
// markdownText already escapes the closing parenthesis of an ordered list marker.
export function markdownListText(text: string): string {
  return markdownText(text).trimStart()
    .replace(/^([*_-])(?=(?:[ \t]*\1){2,}\s*$)/, '\\$&')
    .replace(/^[-+*](?=\s|$)/, '\\$&')
    .replace(/^(\d+)\.(?=\s|$)/, '$1\\.');
}
