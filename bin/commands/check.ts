// Consumer-side linter: audit a document OUTSIDE the vault against it. For every
// citation (external URL or vault id), report whether a governing vault entry exists
// and whether it is fresh per its volatility window. Read-only on both the file and
// the vault; no network (freshness from recorded last_verified only). `--check` exits
// non-zero so a consuming repo can gate CI on it — the "lint is the guarantee"
// principle extended past the vault boundary. A file the binding's code.globs name is read for
// code links (spec 15) and never for prose citations.
import { readFileSync } from 'node:fs';
import { join, relative, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSchema } from '../lib/schema.ts';
import { buildManifest, isUnverifiedSource } from '../lib/manifest.ts';
import { walkEntries, readEntry } from '../lib/fsutil.ts';
import { resolveVault } from '../lib/resolve.ts';
import { loadProjectConfig, quotedGlob } from '../lib/projectconfig.ts';
import { checkCitations, extractCitationsDetailed } from '../lib/citations.ts';
import { expandFiles } from '../lib/files.ts';
import { langFor, codeFiles, extractCodeLinks, readVersions, checkCodeLinks } from '../lib/codelinks.ts';
import { screenText } from '../lib/screen.ts';
import { textFlag } from '../lib/args.ts';
import type { parseArgs } from '../lib/args.ts';
import { EXIT_OK, EXIT_FAIL, EXIT_ERROR } from '../lib/exit-codes.ts';
import type { ExitCode } from '../lib/exit-codes.ts';
import { isoDay } from '../lib/time.ts';
import { JSON_INDENT } from '../lib/units.ts';

type ProseRow = ReturnType<typeof checkCitations>[number];
type CodeRow = ReturnType<typeof checkCodeLinks>[number];
type RowKeys<Row> = Row extends unknown ? keyof Row : never;
type ReportRow<Row> = Row extends unknown ? Row & Partial<Record<Exclude<RowKeys<ProseRow | CodeRow>, keyof Row>, never>> : never;
type FileReport = { file: string } & (
  | { code: true; rows: readonly ReportRow<CodeRow>[]; skipped?: never }
  | { code?: false; rows: readonly ReportRow<ProseRow>[]; skipped?: ReturnType<typeof extractCitationsDetailed>['skipped'] }
);
type Row = FileReport['rows'][number];
type Versions = Readonly<ReturnType<typeof readVersions>>;
type ReportOptions = { format: 'md' | 'json'; now: string; versions?: Versions | null };
type Summary = { files: number; ok: number; stale: number; uncovered: number; unattached?: number; code?: number };
type GlobMatch = { glob: string; files: ReturnType<typeof expandFiles> };

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// Keep paths, citation values and captured versions readable at their usual lengths.
const DISPLAY_MAX = 4096;
const CHECK_STATUS_COLUMN_MIN_WIDTH = 9;

export { checkCitations };

// The mark beside an ambiguous row's other reason, in the text output and the report.
// File-derived values in the CLI text output and Markdown report pass through screenText (S-11).
const ambiguous = (r: Pick<Row, 'candidates'>) => (r.candidates ? `ambiguous: ${r.candidates.map((c: string) => screenText(c)).join(', ')}` : '');

// `unattached` and `code` (the code-link count) appear only when a code file was checked.
function tally(perFile: readonly FileReport[]) {
  const s: Summary = { files: perFile.length, ok: 0, stale: 0, uncovered: 0 };
  const hasCode = perFile.some((f: FileReport) => f.code);
  if (hasCode) s.unattached = 0;
  let code = 0;
  for (const f of perFile) for (const r of f.rows) { s[r.status] = (s[r.status] ?? NaN) + 1; if (f.code) code++; }
  if (hasCode) s.code = code;
  return s;
}

// `file:line symbol` for a code row, the file alone for a prose row.
const where = (f: Pick<FileReport, 'file' | 'code'>, r: Pick<Row, 'line' | 'symbol'>) => {
  const file = screenText(f.file, DISPLAY_MAX);
  return f.code ? `${file}:${r.line}${r.symbol ? ` ${screenText(r.symbol)}` : ''}` : file;
};
const versionsLine = (versions: Versions) => `versions: ${Object.entries(versions).map(([k, v]: [string, Versions[string]]) => `${screenText(k)}=${screenText(v, DISPLAY_MAX)}`).join(' ') || 'none'}`;

// Citation-shaped values found only inside code: listed, never counted or gated.
function skippedLines(perFile: readonly FileReport[]) {
  return perFile.flatMap((f: FileReport) => (f.skipped ?? []).map((s: NonNullable<FileReport['skipped']>[number]) => `skipped (in code): ${screenText(f.file, DISPLAY_MAX)}  ${screenText(s.value, DISPLAY_MAX)}`));
}

// Pure: render the full coverage/freshness matrix as markdown or JSON.
export function renderReport(perFile: readonly FileReport[], { format, now, versions }: ReportOptions): string {
  const summary = tally(perFile);
  if (format === 'json') {
    const rows = perFile.flatMap((f: FileReport) => f.rows.map((r: Row) => ({ file: f.file, ...r })));
    const skipped = perFile.flatMap((f: FileReport) => (f.skipped ?? []).map((s: NonNullable<FileReport['skipped']>[number]) => ({ file: f.file, ...s })));
    return JSON.stringify({ generated: now, summary, rows, skipped, ...(versions && { versions }) }, null, JSON_INDENT);
  }
  const lines = [
    `# research-vault check report (${now})`,
    '',
    '| file | citation | status | entry |',
    '|---|---|---|---|',
  ];
  for (const f of perFile) {
    for (const r of f.rows) {
      const entry = [r.reason ? screenText(r.reason) : r.id ? `${screenText(r.id)} (${screenText(r.volatility)}${r.unverified ? ', unverified' : ''})` : '', ambiguous(r)].filter(Boolean).join('; ');
      lines.push(`| ${where(f, r)} | ${screenText(r.value, DISPLAY_MAX)} | ${r.status} | ${entry} |`);
    }
  }
  const skipped = skippedLines(perFile);
  if (skipped.length) lines.push('', ...skipped);
  lines.push('', `ok: ${summary.ok}, stale: ${summary.stale}, uncovered: ${summary.uncovered} across ${summary.files} file(s)`);
  if (versions) lines.push(versionsLine(versions));
  return lines.join('\n') + '\n';
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<ExitCode> {
  const clock = new Date();
  const cwd = textFlag(args, 'cwd') ?? process.cwd();
  const schema = loadSchema(PLUGIN_ROOT);
  // The binding is always loaded: its code block decides which files are code (spec 15).
  const hit = loadProjectConfig(cwd, { schema });
  const cfg = hit?.config;
  const repoRoot = hit ? dirname(hit.path) : cwd;
  let globs = args._.slice(1);
  // Positional globs are relative to the working directory, where they were typed.
  let base = cwd;
  // No positional globs: fall back to the bound repo's `.research-vault.json` references.globs
  // plus code.globs (same discovery resolve.ts uses), resolved against the binding's folder as
  // codeFiles does. Only error with usage when neither is available.
  if (!globs.length) {
    const references = cfg?.references?.globs ?? [];
    if (!Array.isArray(references) || !references.every((g: unknown) => typeof g === 'string')) throw new Error('check: expected reference globs');
    globs = [...references, ...(cfg?.code?.globs ?? [])];
    base = repoRoot;
  }
  if (!globs.length) {
    process.stderr.write('usage: research-vault check <file|glob>... [--check] [--report] [--json] [--vault <path>]\n');
    return EXIT_ERROR;
  }
  const patterns: string[] = [];
  for (const g of globs) {
    if (g === undefined) throw new Error('check: expected a glob');
    const quoted = quotedGlob([g]);
    if (quoted) {
      process.stderr.write(`check: ${screenText(g, DISPLAY_MAX)}${quoted.slice(g.length)}\n`);
      return EXIT_ERROR;
    }
    patterns.push(g);
  }
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd });
  const entries = buildManifest(vaultPath, clock).entries;
  // Sources whose every verification is `captured` or `quote-matched`; the manifest carries no methods.
  const unverified = new Set<string>();
  for (const abs of walkEntries(vaultPath)) {
    const { id, data } = readEntry(abs, { vaultPath });
    if (isUnverifiedSource(data)) unverified.add(id);
  }
  const now = textFlag(args, 'now') || isoDay(clock);
  // Each glob on its own, so one that matches nothing (a typo, a moved tree) is named; under
  // --check it fails the gate, since a check of nothing must not pass.
  const matched = patterns.map((glob: string) => ({ glob, files: expandFiles([glob], base) }));
  const unmatched = matched.filter((m: GlobMatch) => !m.files.length).map((m: GlobMatch) => m.glob);
  for (const g of unmatched) process.stderr.write(`check: ${screenText(g, DISPLAY_MAX)} matched no file\n`);
  const files = [...new Set(matched.flatMap((m: GlobMatch) => m.files))].sort();
  const code = codeFiles(cfg, repoRoot);
  const versions = cfg?.code ? readVersions(cfg, repoRoot) : null;

  const perFile = files.map((abs: string): FileReport => {
    const file = relative(cwd, abs).replace(/\\/g, '/');
    const text = readFileSync(abs, 'utf8');
    if (code.includes(abs)) {
      if (versions === null) throw new Error('check: expected code versions');
      return { file, code: true, rows: checkCodeLinks(extractCodeLinks(text, langFor(extname(abs), cfg)), entries, schema, versions, now) };
    }
    const { citations, skipped } = extractCitationsDetailed(text);
    return { file, rows: checkCitations(citations, entries, schema, now, unverified), skipped };
  });
  const summary = tally(perFile);

  if (args.report || args.json) {
    process.stdout.write(renderReport(perFile, { format: args.json ? 'json' : 'md', now, versions }));
  } else {
    for (const f of perFile) {
      for (const r of f.rows) {
        if (r.status === 'ok' && !r.unverified && !r.candidates) continue;
        const note = r.reason ? screenText(r.reason) : r.unverified ? `${screenText(r.id)}, unverified` : !f.code && r.id ? `${screenText(r.id)}, ${screenText(r.volatility)}` : '';
        const tag = [note, ambiguous(r)].filter(Boolean).join('; ');
        process.stdout.write(`${r.status.toUpperCase().padEnd(CHECK_STATUS_COLUMN_MIN_WIDTH)} ${where(f, r)}  ${screenText(r.value, DISPLAY_MAX)}${tag ? `  (${tag})` : ''}\n`);
      }
    }
    for (const line of skippedLines(perFile)) process.stdout.write(line + '\n');
    const unverifiedCount = perFile.reduce((n: number, f: FileReport) => n + f.rows.filter((r: Row) => r.unverified).length, 0);
    const unverifiedTail = unverifiedCount ? `, ${unverifiedCount} unverified` : '';
    const codeTail = versions ? `, ${summary.unattached ?? 0} unattached, ${summary.code ?? 0} code link(s)` : '';
    process.stdout.write(`check: ${summary.files} file(s); ${summary.ok} ok, ${summary.stale} stale, ${summary.uncovered} uncovered${unverifiedTail}${codeTail}\n`);
    if (versions) process.stdout.write(versionsLine(versions) + '\n');
  }
  return args.check && unmatched.length + summary.stale + summary.uncovered + (summary.unattached ?? 0) > 0 ? EXIT_FAIL : EXIT_OK;
}
