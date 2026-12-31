// S-11: the one screen for text from entries, the blocklist and fetched pages before an agent reads it
// (the pre-web hook, the text output of `search`, its semantic refusal, compiled index rows,
// `related --format mermaid`, `verify --quotes` and
// `--stale`, `check`, `capture`'s blocklist refusal and text lines, lint's messages and print lines, `manifest
// --topics` and `--rebuild`'s dangling edges, workspace values in `teach lint`, `next`, `path`, `progress`,
// `readme` and `export`, a `teach serve --labs` warning and task problem lines printed by the `teach`
// command, `advise`, `gate` and the Codex review prompt, `refresh`, the CLI's top-level error lines,
// the evidence packet's excerpt heading, the session-start workspace brief, the post-edit hook's
// warnings and the stop hook's reasons and system message), so a value cannot forge a line of its own or hide text.
// JSON.stringify escapes JSON output. Commands can also screen display fields, as gate next --json does.
// The hooks screen the text fields that the host displays.
// Line breaks become a space; controls, format characters (zero-width, bidi, tag characters,
// interlinear annotation) and every other default-ignorable code point (variation selectors, soft
// hyphen, Hangul fillers) are removed.
// Lone surrogate halves become U+FFFD first so removal cannot join them into a hidden code point.
import { textValue } from './escape.ts';

const BREAK_RE = /[\t\n\v\f\r\u0085\u2028\u2029]/g;
const HIDDEN_RE = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
// The combined expression omits `g`, so its tests do not carry lastIndex between calls.
const UNSCREENED_RE = new RegExp(`${BREAK_RE.source}|${HIDDEN_RE.source}`, 'u');
export const SCREEN_MAX = 300;
// Keep sentences and longer workspace text readable after screening.
export const WORKSPACE_TEXT_MAX = 4096;

// A ScreenedLine comes from screenText and contains no line breaks, controls,
// format characters or default-ignorable characters.
export type ScreenedLine = string & { readonly screenedLineBrand: never };

function isScreenedLine(text: string): text is ScreenedLine {
  return !UNSCREENED_RE.test(text);
}

// Cuts by code points and ends a cut value with `\u2026`.
export function screenText(value: unknown, max: number = SCREEN_MAX): ScreenedLine {
  const cleaned = (typeof value === 'symbol' ? String(value) : textValue(value)).toWellFormed().replace(BREAK_RE, ' ').replace(HIDDEN_RE, '').replace(/ {2,}/g, ' ').trim();
  const chars = [...cleaned];
  const result = chars.length > max ? chars.slice(0, max - 1).join('').trimEnd() + '\u2026' : cleaned;
  if (!isScreenedLine(result)) throw new Error('screenText: expected a screened line');
  return result;
}

const NAME_DISPLAY_MAX = 4096;
const SCREENED_NAME_MARKER = ' [name screened]';

export function isPlainName(name: string): boolean {
  return !name.includes(', ') && !name.includes(SCREENED_NAME_MARKER) && !/[^\S ]/u.test(name)
    && screenText(name, NAME_DISPLAY_MAX) === name;
}

export function screenName(name: string): string {
  return isPlainName(name) ? name : JSON.stringify(screenText(name, NAME_DISPLAY_MAX)) + SCREENED_NAME_MARKER;
}

// Keep displayed gate data on one line behind a fixed label.
export function renderGateLine(label: 'reason' | 'verdict' | 'unusable reply' | 'citation' | 'finding' | 'units' | 'unreviewed' | 'decision needed' |
  'supported in the final round and need a decision' | 'provisional', text: string): string {
  return `${label}: ${isScreenedLine(text) ? text.toWellFormed() : screenText(text, Infinity)}`;
}
