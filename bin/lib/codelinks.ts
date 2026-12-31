// Code links (spec 15): a vault entry id on a comment line of its own, optionally pinned to a
// declared dependency version (`<id>@<key>=<version>`), attached to the column-0 declaration
// below it. A language is data, `{ comment, decl }`: `comment` matches one whole comment line
// and captures its text in group 1; `decl` matches one column-0 declaration line and captures
// the symbol name in its first non-empty group. This module knows no language: the shipped rows
// are LANGS, a project supplies or overrides rows in `code.languages` of its binding, and
// langFor is the only way to turn an extension into a row.
//
// The unit of a linked declaration runs from its leading comment block to the line before the
// next column-0 declaration's own comment block, so a column-0 statement between two declarations
// belongs to the unit above it, and a file header contiguous with the citing comment is part of
// the first unit. Hashing removes the equals sign and version-shaped value from pins above the
// declaration. The gate requires a record for the new pinned version.
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { ID_RE } from './citations.ts';
import { staleness, supersededReason } from './stale.ts';
import { expandFiles } from './files.ts';
import { isInside, realLocation } from './containment.ts';
import { isRelativeInside } from './projectconfig.ts';
import type { parseProjectConfig } from './projectconfig.ts';
import { sha256Hex } from './hash.ts';
import type { CodeLanguage, GateCut, GateFormatProvider, GatePin, GateUnit } from './gate-contract.ts';

type CodeConfig = NonNullable<ReturnType<typeof parseProjectConfig>['code']>;
type CodeLink = { line: number; id: string; key: string | null; version: string | null; symbol: string | null };
type AttachedCodeLink = CodeLink & { symbol: string; declLine: number };
type ExtractedCodeLink = AttachedCodeLink | (CodeLink & { symbol: null; declLine: null });
type UnitRange = { start: number; end: number };
type CodeUnit = UnitRange & { unit: string; declLine: number; links: AttachedCodeLink[] };
type Versions = Record<string, string | undefined>;
type VersionFileReader = (absolutePath: string) => string;
type CodeLinkEntry = Parameters<typeof staleness>[0] & { id: string; status?: unknown; superseded_by?: unknown };
type VolatilityWindows = Parameters<typeof staleness>[1]['taxonomy']['volatility'];
type CodeLinkSchema = { taxonomy: { volatility: Readonly<Record<PropertyKey, VolatilityWindows[string]>> } };
type CodeLinkStatus =
  | { status: 'ok' | 'uncovered' | 'unattached'; reason?: never }
  | { status: 'stale'; reason: string };
type CodeLinkRowFields = Omit<CodeLink, 'id'> & { type: 'id'; value: string; id?: string; volatility?: unknown };
type CodeLinkRow = CodeLinkRowFields & CodeLinkStatus;

// ---- shipped language rows ----
// Each row is two regexes and nothing else (spec 15 D0): `comment` matches one whole comment line and
// captures its text, `decl` matches one column-0 declaration and captures the name in its first
// non-empty group. Not seen anywhere: an end-of-line comment after code, an indented declaration,
// an id inside a string, and a decorator or attribute line between the comment and the declaration
// (write the link below it). A project adds or overrides rows in code.languages.
const hashComment = /^\s*#(.*)$/;
// `//`, `///`, `//!`, and the `/*`, `/**` and ` *` lines of a block.
const slashComment = /^\s*(?:\/\/[/!]?|\/\*\*?|\*)(.*)$/;
const identifierPattern = '[A-Za-z_$][\\w$]*';
// function/class/const/let/var/interface/type/enum at column 0, with export/default/async/abstract/declare
// prefixes, and the CommonJS `module.exports.X =` / `exports.X =` forms.
const jsDecl = new RegExp(`^(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:async\\s+)?(?:abstract\\s+)?(?:function\\*?\\s+(${identifierPattern})|class\\s+(${identifierPattern})|(?:const|let|var)\\s+(${identifierPattern})\\s*[=:]|interface\\s+(${identifierPattern})|type\\s+(${identifierPattern})\\s*[=<]|enum\\s+(${identifierPattern})|namespace\\s+(${identifierPattern}))|^(?:module\\.)?exports\\.(${identifierPattern})\\s*=`);
const jsLike = { comment: slashComment, decl: jsDecl };
// A function definition with a return type (`static int f(`), `#define X`, and struct/enum/union/class/typedef.
const cDecl = /^#define\s+([A-Za-z_]\w*)|^(?:typedef\s+)?(?:struct|enum|union|class)\s+([A-Za-z_]\w*)|^(?!(?:if|for|while|switch|return|else)\b)(?:(?:static|inline|extern|const|unsigned|signed|virtual|constexpr|struct|enum)\s+)*[A-Za-z_][\w:<>]*[\s*&]+(?!(?:if|for|while|switch|return)\b)([A-Za-z_][\w:~]*)\s*\(/;
const cLike = { comment: slashComment, decl: cDecl };
export const LANGS: Record<string, CodeLanguage> = {
  '.lua': {
    // A whole-line short comment; the lookahead excludes a line that opens a long comment `--[[`.
    // Not seen: an end-of-line comment after code, an id inside a long comment or on an inner line
    // of one, and the inner lines of a long string `[[ ]]` look like ordinary lines.
    comment: /^\s*--(?!\[=*\[)(.*)$/,
    // `function a.b:c(`, `local function f(`, `local X =`, `ns.X =` at column 0; not `x == 1`,
    // `local a, b =` or a bare `local x`. A string literal on the line is not inspected.
    decl: /^(?:local\s+)?function\s+([A-Za-z_][\w.:]*)\s*\(|^(?:local\s+)?([A-Za-z_][\w.]*)\s*=(?!=)/,
  },
  '.js': jsLike, '.mjs': jsLike, '.cjs': jsLike, '.jsx': jsLike,
  '.ts': jsLike, '.mts': jsLike, '.cts': jsLike, '.tsx': jsLike,
  // `def f(`, `async def f(`, `class C`, `X = ` or `X: T = ` at column 0; a decorator above the def is not skipped.
  '.py': { comment: hashComment, decl: /^(?:async\s+)?def\s+([A-Za-z_]\w*)|^class\s+([A-Za-z_]\w*)|^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/ },
  // `func f(`, `func (r *T) m(` (the method name, so two types' methods of one name share a symbol), type/var/const.
  '.go': { comment: slashComment, decl: /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)|^(?:type|var|const)\s+([A-Za-z_]\w*)/ },
  // fn/struct/enum/trait/type/const/static/mod/impl with pub, async, const, unsafe or extern prefixes; an
  // attribute line above the item is not skipped.
  '.rs': { comment: slashComment, decl: /^(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe|extern\s+"[^"]*")\s+)*(?:fn|struct|enum|trait|type|const|static|mod|union|impl(?:<[^>]*>)?)\s+([A-Za-z_]\w*)/ },
  // `pub fn f(`, `export fn f(`, `const X =`, `var x =`.
  '.zig': { comment: slashComment, decl: /^(?:pub\s+)?(?:export\s+|extern\s+|inline\s+)?(?:fn\s+([A-Za-z_]\w*)|(?:const|var)\s+([A-Za-z_]\w*))/ },
  // `def f`, `def self.f`, `class C`, `module M`; a method name may end in ?, ! or =.
  '.rb': { comment: hashComment, decl: /^def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)|^(?:class|module)\s+([A-Z]\w*)/ },
  // `f()`, `function f`, `function f()`, `X=`; the shebang is a comment line with no id in it.
  '.sh': { comment: hashComment, decl: /^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)|^function\s+([A-Za-z_][\w-]*)|^([A-Za-z_]\w*)=/ },
  '.bash': { comment: hashComment, decl: /^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)|^function\s+([A-Za-z_][\w-]*)|^([A-Za-z_]\w*)=/ },
  '.c': cLike, '.h': cLike, '.cpp': cLike, '.hpp': cLike, '.cc': cLike, '.hh': cLike,
};

const pinKeyPattern = '[a-z][a-z0-9-]*';
// Group 1 the id, group 2 a key of code.versions, group 3 the pinned version.
export const LINK_RE: RegExp = new RegExp(`(${ID_RE.source})(?:@(${pinKeyPattern})=(\\S+))?`, 'g');
const PIN_KEY_GROUP = 2;
const PIN_VERSION_GROUP = 3;
const BARE_KEY_RE = new RegExp(`^@${pinKeyPattern}(?!\\S)`);

// A version as a binding may declare it: an optional v, up to four numeric parts, an optional short suffix.
const VERSION_SHAPE_RE = /^v?\d{1,8}(?:\.\d{1,8}){0,3}(?:[-+._~][0-9A-Za-z.+_~-]{0,16})?$/;

const TRAILING_PUNCTUATION = '.,;:)';

function withoutTrailingPunctuation(value: string): string {
  let end = value.length;
  while (end > 0 && TRAILING_PUNCTUATION.includes(value.charAt(end - 1))) end--;
  return value.slice(0, end);
}

type CommentLink = Pick<CodeLink, 'id' | 'key' | 'version'> & { valueSpan: UnitRange | null; bareKey: boolean };

// The links in one comment line's text, the one reading of a pin for the extractor and the hash:
// `version` is the value without trailing sentence punctuation, `valueSpan` the offsets in the
// comment text of the equals sign and the whole value run.
function readCommentLinks(comment: string | undefined): CommentLink[] {
  if (comment === undefined) return [];
  return Array.from(comment.matchAll(LINK_RE), match => {
    const id = match[1];
    if (id === undefined) throw new Error('readCommentLinks: expected a link id');
    const key = match[PIN_KEY_GROUP] ?? null;
    const rawVersion = match[PIN_VERSION_GROUP];
    const end = match.index + match[0].length;
    return {
      id,
      key,
      version: rawVersion === undefined ? null : withoutTrailingPunctuation(rawVersion),
      valueSpan: key !== null && rawVersion !== undefined ? { start: end - rawVersion.length - 1, end } : null,
      bareKey: key === null && BARE_KEY_RE.test(comment.slice(end)),
    };
  });
}

// Project row over shipped row; a file with neither is a configuration error, not a file of rows.
export function langFor(ext: string, cfg?: { code?: { languages?: CodeConfig['languages'] | null } | null } | null): CodeLanguage {
  const lang = cfg?.code?.languages?.[ext] ?? LANGS[ext];
  if (!lang) throw new Error(`no language for ${ext} in code.globs; add code.languages["${ext}"] = { comment, decl }`);
  return lang;
}

// A relative vault that is a symlink out of the repo passes the parse-time rule.
export function requireContainedCodeVault(root: string, boundVault: string): void {
  const vault = resolve(root, boundVault);
  if (!isInside(root, vault)) throw new Error(`code links need a project-specific vault inside the repo; ${vault} resolves outside ${root}`);
}

// An inherited binding uses the worktree's paths and keeps its vault at the binding root.
export function codePathsRoot(bindingRoot: string, worktreeTop: string | null): string {
  return worktreeTop && isInside(bindingRoot, worktreeTop) && !isInside(worktreeTop, bindingRoot)
    ? worktreeTop : bindingRoot;
}

// The files code.globs name, sorted absolute; none without a code block.
export function codeFiles(
  cfg: { vault?: string | undefined; code?: Pick<CodeConfig, 'globs'> | null } | null | undefined,
  repoRoot: string,
  codeRoot: string = repoRoot,
): string[] {
  if (!cfg?.code) return [];
  const root = resolve(repoRoot);
  if (cfg.vault === undefined) throw new Error('codeFiles: expected a bound vault path');
  requireContainedCodeVault(root, cfg.vault);
  return expandFiles(cfg.code.globs, codeRoot);
}

// Match a file reached through an alias using the spelling of the glob expansion's root.
export function matchingCodeFile(files: ReadonlySet<string>, codeRoot: string, file: string): string | null {
  if (files.has(file)) return file;
  const realRoot = realLocation(codeRoot);
  const realFile = realLocation(file);
  if (realRoot === null || realFile === null) return null;
  const rootedFile = resolve(codeRoot, relative(realRoot, realFile));
  return files.has(rootedFile) && realLocation(rootedFile) === realFile ? rootedFile : null;
}

// File-based checks prefer a matching worktree glob and fall back to the binding's own matches.
export function findWorkingCodeFile(
  bindingRoot: string,
  preferredRoot: string,
  file: string,
  filesAt: (root: string) => ReadonlySet<string>,
): { root: string; file: string } | null {
  const roots = preferredRoot === bindingRoot ? [bindingRoot] : [preferredRoot, bindingRoot];
  for (const root of roots) {
    const match = matchingCodeFile(filesAt(root), root, file);
    if (match !== null) return { root, file: match };
  }
  return null;
}

const isComment = (lang: CodeLanguage, line: string): boolean => lang.comment.test(line);
const firstCommentGroup = <Group>(groups: readonly (Group | undefined)[] | null | undefined): Group | undefined =>
  groups?.slice(1).find(group => group !== undefined);
const isBlank = (line: string): boolean => line.trim() === '';
const symbolOf = (lang: CodeLanguage, line: string): string | null => lang.decl.exec(line)?.slice(1).find(Boolean) ?? null;
const linesOf = (text: string): string[] => text.split(/\r?\n/);

// Every link in a file: { line, id, key, version, symbol, declLine }; symbol and declLine are null
// for an unattached link (only blank and comment lines may sit between the comment and its declaration).
export function extractCodeLinks(text: string, lang: CodeLanguage): ExtractedCodeLink[] {
  const lines = linesOf(text);
  const out: ExtractedCodeLink[] = [];
  lines.forEach((line: string, commentIndex: number) => {
    const links = readCommentLinks(firstCommentGroup(lang.comment.exec(line)));
    if (!links.length) return;
    let nextIndex = commentIndex + 1;
    let next = lines[nextIndex];
    while (next !== undefined && (isBlank(next) || isComment(lang, next))) next = lines[++nextIndex];
    const symbol = next === undefined ? null : symbolOf(lang, next);
    for (const { id, key, version } of links) {
      out.push({ line: commentIndex + 1, id, key, version,
        ...(symbol !== null ? { symbol, declLine: nextIndex + 1 } : { symbol, declLine: null }) });
    }
  });
  return out;
}

const PREVIOUS_LINE_OFFSET = 2;

// First line of the comment block above a declaration (1-based): up over comment and blank lines,
// then past any leading blanks.
function blockStart(lines: readonly string[], lang: CodeLanguage, declLine: number): number {
  let start = declLine;
  while (start > 1) {
    const line = lines[start - PREVIOUS_LINE_OFFSET];
    if (line === undefined) throw new Error('blockStart: expected a line of the text');
    if (!isBlank(line) && !isComment(lang, line)) break;
    start--;
  }
  while (start < declLine) {
    const line = lines[start - 1];
    if (line === undefined) throw new Error('blockStart: expected a line before the declaration');
    if (!isBlank(line)) break;
    start++;
  }
  return start;
}

// The unit's line range, trailing blank lines trimmed.
export function unitRange(text: string, lang: CodeLanguage, declLine: number): UnitRange {
  const lines = linesOf(text);
  const start = blockStart(lines, lang, declLine);
  const next = lines.findIndex((line: string, i: number) => i + 1 > declLine && symbolOf(lang, line) !== null) + 1;
  let end = next ? blockStart(lines, lang, next) - 1 : lines.length;
  while (end > declLine) {
    const line = lines[end - 1];
    if (line === undefined) throw new Error('unitRange: expected a line of the text');
    if (!isBlank(line)) break;
    end--;
  }
  return { start, end };
}

// Omit the equals sign and the full value run, including any trailing punctuation.
function stripCommentPinValues(line: string, commentStart: number, links: readonly CommentLink[]): string {
  let stripped = '';
  let cursor = 0;
  for (const { version, valueSpan } of links) {
    if (version === null || !valueSpan || !VERSION_SHAPE_RE.test(version)) continue;
    stripped += line.slice(cursor, commentStart + valueSpan.start);
    cursor = commentStart + valueSpan.end;
  }
  return stripped + line.slice(cursor);
}

// Strip pin versions above the declaration. Mark bare keys anywhere in the unit by their zero-based
// line and link positions. The marker ends with \n, while the joined source lines never do.
export function unitText(text: string, lang: CodeLanguage, declLine: number): string {
  const { start, end } = unitRange(text, lang, declLine);
  const commentPattern = new RegExp(lang.comment, lang.comment.hasIndices ? lang.comment.flags : lang.comment.flags + 'd');
  const bareKeys: string[] = [];
  const hashed = linesOf(text).slice(start - 1, end).map((line, lineIndex) => {
    const comment = commentPattern.exec(line);
    const span = firstCommentGroup(comment?.indices);
    if (!span) return line;
    const links = readCommentLinks(firstCommentGroup(comment));
    for (const [linkIndex, { bareKey }] of links.entries()) {
      if (bareKey) bareKeys.push(`${lineIndex}:${linkIndex}`);
    }
    return start + lineIndex < declLine ? stripCommentPinValues(line, span[0], links) : line;
  }).join('\n');
  return bareKeys.length ? `${hashed}\n${bareKeys.join(',')}\n` : hashed;
}

// One unit per distinct declaration with an attached link, `sym:<name>` (a repeated name gets `#`
// appended until the key is free), with its range and links, in file order.
export function codeUnits(text: string, lang: CodeLanguage): CodeUnit[] {
  const units: CodeUnit[] = [];
  const taken = new Set<string>();
  for (const link of extractCodeLinks(text, lang)) {
    if (!link.symbol) continue;
    const hit = units.find((existingUnit: CodeUnit) => existingUnit.declLine === link.declLine);
    if (hit) { hit.links.push(link); continue; }
    let unit = `sym:${link.symbol}`;
    while (taken.has(unit)) unit += '#';
    taken.add(unit);
    units.push({ unit, declLine: link.declLine, ...unitRange(text, lang, link.declLine), links: [link] });
  }
  return units;
}

function codeCut(text: string, language: CodeLanguage): GateCut {
  const declarations = codeUnits(text, language);
  return {
    units: declarations.map(({ unit, declLine, links }): GateUnit => {
      const pins = links.flatMap(({ id, key, version }): GatePin[] =>
        key !== null && version !== null ? [{ id, key, version }] : []);
      return {
        id: unit,
        hashInput: unitText(text, language, declLine),
        invalidatesExactPass: 'never',
        ...(pins.length ? { pins } : {}),
      };
    }),
    ranges: declarations.map(({ unit, start, end }) => ({ unit, start, end })),
  };
}

export const codeProvider: GateFormatProvider = ({ text, language }) => {
  if (!language) return undefined;
  const cut = codeCut(text, language);
  return cut.units.length ? cut : undefined;
};

export function codeUnitHashes(text: string, lang: CodeLanguage): Record<string, string> {
  return Object.fromEntries(codeCut(text, lang).units.map(({ id, hashInput }) => [id, sha256Hex(hashInput)]));
}

export const VERSION_HIDDEN: '(hidden: not a version)' = '(hidden: not a version)';

// The declared version per key of code.versions: the first capture group of the first match of
// `pattern` (compiled with the m flag by parseProjectConfig) over the whole file.
export function readVersions(
  cfg: { code?: { versions?: CodeConfig['versions'] | null } | null } | null | undefined,
  repoRoot: string,
  readFile: VersionFileReader = (absolutePath) => readFileSync(absolutePath, 'utf8'),
): Versions {
  const out: Versions = {};
  for (const [key, { file, pattern }] of Object.entries(cfg?.code?.versions ?? {})) {
    if (!isRelativeInside(file)) throw new Error(`versions.${key}: ${file} must be relative and contain no .. segment`);
    const path = resolve(repoRoot, file);
    if (!isInside(repoRoot, path)) throw new Error(`versions.${key}: ${file} resolves outside the repository`);
    let text;
    try { text = readFile(path); } catch { throw new Error(`versions.${key}: cannot read ${file}`); }
    const match = pattern.exec(text);
    if (!match) throw new Error(`versions.${key}: pattern matched nothing in ${file}`);
    // A binding can point a key at any file of the repository, so a captured value that is not
    // shaped like a version (a key or a token, say) is never handed on to be printed.
    out[key] = match[1] !== undefined && VERSION_SHAPE_RE.test(match[1]) ? match[1] : VERSION_HIDDEN;
  }
  return out;
}

export function pinProblem({ key, version }: { key: string; version: string | null }, versions: Readonly<Versions>): string | null {
  if (!Object.hasOwn(versions, key)) return `no key ${key} in code.versions`; // a pin key may be `constructor` (S-13)
  const declared = versions[key];
  return version === declared ? null : `${key} ${version} -> ${declared}`;
}

// Pure: one row per link, in order. Statuses: ok, uncovered (no entry), unattached (no declaration),
// stale with its reason: `time`, a supersession, `<key> <pinned> -> <declared>` or
// `no key <key> in code.versions`. A pin selects the version rule over the time rule, except for
// a volatile entry, which is always stale.
export function checkCodeLinks(links: readonly CodeLink[], entries: readonly CodeLinkEntry[], schema: CodeLinkSchema, versions: Readonly<Versions>, now: string | number | Date): CodeLinkRow[] {
  const byId = new Map(entries.map((indexedEntry: CodeLinkEntry): [string, CodeLinkEntry] => [indexedEntry.id, indexedEntry]));
  return links.map((link: CodeLink): CodeLinkRow => {
    const row: CodeLinkRowFields = { type: 'id', value: link.id, symbol: link.symbol, line: link.line, key: link.key, version: link.version };
    const entry = byId.get(link.id);
    if (!entry) return { ...row, status: 'uncovered' };
    row.id = entry.id;
    row.volatility = entry.volatility;
    if (!link.symbol) return { ...row, status: 'unattached' };
    const stale = (reason: string): CodeLinkRow => ({ ...row, status: 'stale', reason });
    if (entry.status === 'superseded') return stale(supersededReason(entry));
    if (entry.excerpt_problem) return stale(entry.excerpt_problem);
    if (link.key !== null) {
      const problem = pinProblem({ key: link.key, version: link.version }, versions);
      if (problem !== null) return stale(problem);
      const volatility = typeof entry.volatility === 'symbol' ? entry.volatility : String(entry.volatility);
      if (schema.taxonomy.volatility[volatility]?.refresh_after_days === 0) return stale('time');
      return { ...row, status: 'ok' };
    }
    return staleness(entry, schema, new Date(now)) ? stale('time') : { ...row, status: 'ok' };
  });
}

// Check rows preserve link order. Join by declaration line so repeated symbols keep distinct units.
export function codeRowsWithUnits(rows: readonly CodeLinkRow[], links: readonly ExtractedCodeLink[], units: readonly CodeUnit[]) {
  const byDeclaration = new Map(units.map(unit => [unit.declLine, unit.unit]));
  return rows.map((row, i) => {
    const link = links[i];
    if (!link) throw new Error('expected a link for the code check row');
    return { row, unit: link.declLine === null ? undefined : byDeclaration.get(link.declLine) };
  });
}

// The worst status among rows, as printed on a unit line: `stale (<reason>)`, `uncovered` or `ok`.
export function worstStatus(rows: readonly CodeLinkStatus[]): string {
  const rank = { stale: 2, uncovered: 1, unattached: 1, ok: 0 };
  const worst = rows.reduce((worstSoFar: CodeLinkStatus, row: CodeLinkStatus) => (rank[row.status] > rank[worstSoFar.status] ? row : worstSoFar), rows[0] ?? { status: 'ok' });
  return worst.reason ? `${worst.status} (${worst.reason})` : worst.status;
}

