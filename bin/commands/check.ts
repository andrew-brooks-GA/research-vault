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
import { advisoryManifest } from '../lib/manifest-stamp.ts';
import { walkEntries, readEntry } from '../lib/fsutil.ts';
import { resolveVault } from '../lib/resolve.ts';
import { loadProjectConfig, quotedGlob } from '../lib/projectconfig.ts';
import { checkCitations, extractCitationsDetailed } from '../lib/citations.ts';
import { expandFiles, insideFileFilter } from '../lib/files.ts';
import { isFitScratchPath } from '../lib/fit-store.ts';
import { langFor, codeFiles, codePathsRoot, findWorkingCodeFile, extractCodeLinks, codeUnits, codeRowsWithUnits, readVersions, checkCodeLinks } from '../lib/codelinks.ts';
import { linkedWorktreeTop } from '../lib/git.ts';
import { ledgerRoot } from '../lib/gate.ts';
import { teachGate } from '../lib/teach-gate.ts';
import { screenText } from '../lib/screen.ts';
import { textFlag } from '../lib/args.ts';
import type { parseArgs } from '../lib/args.ts';
import { EXIT_OK, EXIT_FAIL, EXIT_ERROR } from '../lib/exit-codes.ts';
import type { ExitCode } from '../lib/exit-codes.ts';
import { isoDay } from '../lib/time.ts';
import { JSON_INDENT } from '../lib/units.ts';

type ProseRow = ReturnType<typeof checkCitations>[number];
type CodeRow = ReturnType<typeof checkCodeLinks>[number] & {
  approval?: 'approved' | 'pending'; verification?: 'recorded' | 'required';
};
type RowKeys<Row> = Row extends unknown ? keyof Row : never;
type ReportRow<Row> = Row extends unknown ? Row & Partial<Record<Exclude<RowKeys<ProseRow | CodeRow>, keyof Row>, never>> : never;
type FileReport = { file: string } & (
  | { code: true; rows: readonly ReportRow<CodeRow>[]; skipped?: never }
  | { code?: false; rows: readonly ReportRow<ProseRow>[]; skipped?: ReturnType<typeof extractCitationsDetailed>['skipped'] }
);
type Row = FileReport['rows'][number];
type Versions = Readonly<ReturnType<typeof readVersions>>;
type ReportOptions = { format: 'md' | 'json'; now: string; versions?: Versions | null };
type Summary = { files: number; ok: number; stale: number; uncovered: number; unattached?: number; code?: number; verify?: number };
type GlobMatch = { glob: string; files: ReturnType<typeof expandFiles> };

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// Keep paths, citation values and captured versions readable at their usual lengths.
const DISPLAY_MAX = 4096;
const CHECK_STATUS_COLUMN_MIN_WIDTH = 9;
const VERIFICATION_REQUIRED = 'verification required';

export { checkCitations };

// The mark beside an ambiguous row's other reason, in the text output and the report.
// File-derived values in the CLI text output and Markdown report pass through screenText (S-11).
const ambiguous = (row: Pick<Row, 'candidates'>) => (row.candidates ? `ambiguous: ${row.candidates.map((candidate: string) => screenText(candidate)).join(', ')}` : '');

// `unattached`, `code` and `verify` appear only when a code file was checked.
function tally(perFile: readonly FileReport[]) {
  const summary: Summary = { files: perFile.length, ok: 0, stale: 0, uncovered: 0 };
  const hasCode = perFile.some((fileReport: FileReport) => fileReport.code);
  if (hasCode) summary.unattached = 0;
  let code = 0;
  let verify = 0;
  for (const fileReport of perFile) {
    for (const row of fileReport.rows) {
      summary[row.status] = (summary[row.status] ?? NaN) + 1;
      if (fileReport.code) code++;
      if (row.verification === 'required') verify++;
    }
  }
  if (hasCode) {
    summary.code = code;
    summary.verify = verify;
  }
  return summary;
}

// `file:line symbol` for a code row, the file alone for a prose row.
const where = (fileReport: Pick<FileReport, 'file' | 'code'>, row: Pick<Row, 'line' | 'symbol'>) => {
  const file = screenText(fileReport.file, DISPLAY_MAX);
  return fileReport.code ? `${file}:${row.line}${row.symbol ? ` ${screenText(row.symbol)}` : ''}` : file;
};
const versionsLine = (versions: Versions) => `versions: ${Object.entries(versions).map(([key, version]: [string, Versions[string]]) => `${screenText(key)}=${screenText(version, DISPLAY_MAX)}`).join(' ') || 'none'}`;

// Citation-shaped values found only inside code: listed, never counted or gated.
function skippedLines(perFile: readonly FileReport[]) {
  return perFile.flatMap((fileReport: FileReport) => (fileReport.skipped ?? []).map((citation: NonNullable<FileReport['skipped']>[number]) => `skipped (in code): ${screenText(fileReport.file, DISPLAY_MAX)}  ${screenText(citation.value, DISPLAY_MAX)}`));
}

// Pure: render the full coverage/freshness matrix as markdown or JSON.
export function renderReport(perFile: readonly FileReport[], { format, now, versions }: ReportOptions): string {
  const summary = tally(perFile);
  if (format === 'json') {
    const rows = perFile.flatMap((fileReport: FileReport) => fileReport.rows.map((row: Row) => ({ file: fileReport.file, ...row })));
    const skipped = perFile.flatMap((fileReport: FileReport) => (fileReport.skipped ?? []).map((citation: NonNullable<FileReport['skipped']>[number]) => ({ file: fileReport.file, ...citation })));
    return JSON.stringify({ generated: now, summary, rows, skipped, ...(versions && { versions }) }, null, JSON_INDENT);
  }
  const lines = [
    `# research-vault check report (${now})`,
    '',
    '| file | citation | status | entry |',
    '|---|---|---|---|',
  ];
  for (const fileReport of perFile) {
    for (const row of fileReport.rows) {
      const entry = [
        row.reason ? screenText(row.reason) : row.id ? `${screenText(row.id)} (${screenText(row.volatility)}${row.unverified ? ', unverified' : ''})` : '',
        ambiguous(row),
        row.verification === 'required' ? VERIFICATION_REQUIRED : '',
      ].filter(Boolean).join('; ');
      lines.push(`| ${where(fileReport, row)} | ${screenText(row.value, DISPLAY_MAX)} | ${row.status} | ${entry} |`);
    }
  }
  const skipped = skippedLines(perFile);
  if (skipped.length) lines.push('', ...skipped);
  lines.push('', `ok: ${summary.ok}, stale: ${summary.stale}, uncovered: ${summary.uncovered} across ${summary.files} file(s)`);
  if (versions) lines.push(versionsLine(versions));
  return lines.join('\n') + '\n';
}

function withCodeApproval(
  rows: ReturnType<typeof codeRowsWithUnits>,
  decision: ReturnType<typeof teachGate.gateStatus> | null,
): CodeRow[] {
  const pending = new Set(decision?.pending);
  const unverified = Map.groupBy(decision?.unverified ?? [], pin => pin.unit);
  return rows.map(({ row, unit }): CodeRow => {
    if (unit === undefined) return row;
    const approval = !decision || pending.has(unit) ? 'pending' : 'approved';
    if (row.key === null || row.status === 'uncovered') return { ...row, approval };
    const required = !decision || unverified.get(unit)?.some(pin =>
      pin.id === row.id && pin.key === row.key && pin.version === row.version);
    return { ...row, approval, verification: required ? 'required' : 'recorded' };
  });
}

function expandBoundCodeGlob(glob: string, bindingRoot: string, worktreeRoot: string): string[] {
  const matches = expandFiles([glob], worktreeRoot, isFitScratchPath);
  if (worktreeRoot === bindingRoot) return matches;
  const bindingMatches = expandFiles([glob], bindingRoot, isFitScratchPath);
  return [...matches, ...bindingMatches.filter(insideFileFilter(worktreeRoot))];
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<ExitCode> {
  const clock = new Date();
  const cwd = textFlag(args, 'cwd') ?? process.cwd();
  const schema = loadSchema(PLUGIN_ROOT);
  // The binding is always loaded: its code block decides which files are code (spec 15).
  const hit = loadProjectConfig(cwd, { schema });
  const cfg = hit?.config;
  const repoRoot = hit ? dirname(hit.path) : cwd;
  const preferredRootsByDirectory = new Map<string, string>();
  const preferredCodeRoot = (directory: string) => {
    const cached = preferredRootsByDirectory.get(directory);
    if (cached !== undefined) return cached;
    const root = codePathsRoot(repoRoot, linkedWorktreeTop(directory));
    preferredRootsByDirectory.set(directory, root);
    return root;
  };
  let globs = args._.slice(1);
  // Positional globs are relative to the working directory, where they were typed.
  let base = cwd;
  // A glob the user typed is the user's own choice. A glob of the binding is the repository's:
  // its matches outside the binding's folder are left alone, as the hooks leave them.
  let fromBinding = false;
  let referenceGlobCount = 0;
  // No positional globs: fall back to the bound repo's `.research-vault.json` references.globs
  // plus code.globs. An inheriting worktree also expands code globs at its own top.
  if (!globs.length) {
    const references = cfg?.references?.globs ?? [];
    if (!Array.isArray(references) || !references.every((referenceGlob: unknown) => typeof referenceGlob === 'string')) throw new Error('check: expected reference globs');
    globs = [...references, ...(cfg?.code?.globs ?? [])];
    referenceGlobCount = references.length;
    base = repoRoot;
    fromBinding = true;
  }
  if (!globs.length) {
    process.stderr.write('usage: research-vault check <file|glob>... [--check] [--report] [--json] [--vault <path>]\n');
    return EXIT_ERROR;
  }
  const patterns: string[] = [];
  for (const glob of globs) {
    if (glob === undefined) throw new Error('check: expected a glob');
    const quoted = quotedGlob([glob]);
    if (quoted) {
      process.stderr.write(`check: ${screenText(glob, DISPLAY_MAX)}${quoted.slice(glob.length)}\n`);
      return EXIT_ERROR;
    }
    patterns.push(glob);
  }
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null, cwd });
  const manifest = args.check ? buildManifest(vaultPath, clock) : advisoryManifest(vaultPath, clock);
  const { entries } = manifest;
  // Sources whose every verification is `captured` or `quote-matched`; the manifest carries no methods.
  const unverified = new Set<string>();
  for (const abs of walkEntries(vaultPath)) {
    const { id, data } = readEntry(abs, { vaultPath });
    if (isUnverifiedSource(data)) unverified.add(id);
  }
  const now = textFlag(args, 'now') || isoDay(clock);
  // Each glob on its own, so one that matches nothing (a typo, a moved tree) is named; under
  // --check it fails the gate, since a check of nothing must not pass.
  const inside = fromBinding ? insideFileFilter(repoRoot) : () => true;
  const expanded = patterns.map((glob: string, index: number) => {
    const all = fromBinding && index >= referenceGlobCount
      ? expandBoundCodeGlob(glob, repoRoot, preferredCodeRoot(cwd))
      : expandFiles([glob], base, isFitScratchPath);
    return { glob, all };
  });
  const matched = expanded.map(({ glob, all }: { glob: string; all: string[] }) => ({ glob, files: all.filter(inside) }));
  const unmatched = matched.filter((match: GlobMatch) => !match.files.length).map((match: GlobMatch) => match.glob);
  const outsideOnly = new Set(expanded.filter(({ all }: { all: string[] }) => all.length > 0 && !all.some(inside)).map(({ glob }: { glob: string }) => glob));
  for (const unmatchedGlob of unmatched) {
    const why = outsideOnly.has(unmatchedGlob) ? 'matched only files outside the repository, which check leaves alone' : 'matched no file';
    process.stderr.write(`check: ${screenText(unmatchedGlob, DISPLAY_MAX)} ${why}\n`);
  }
  const files = [...new Set(matched.flatMap((match: GlobMatch) => match.files))].sort();
  const codeByRoot = new Map<string, Set<string>>();
  const versionsByRoot = new Map<string, Versions>();
  const codeByFile = new Map<string, { root: string; extension: string }>();
  function filesAt(root: string) {
    const cached = codeByRoot.get(root);
    if (cached) return cached;
    const code = new Set(codeFiles(cfg, repoRoot, isFitScratchPath, root));
    codeByRoot.set(root, code);
    return code;
  }
  function versionsAt(root: string) {
    const cached = versionsByRoot.get(root);
    if (cached) return cached;
    const versions = readVersions(cfg, root);
    versionsByRoot.set(root, versions);
    return versions;
  }
  // The report has one versions table. Use the first code file's table while comparing each file at its own root.
  let versions: Versions | null = null;
  if (cfg?.code) {
    for (const file of files) {
      const match = findWorkingCodeFile(repoRoot, preferredCodeRoot(dirname(file)), file, filesAt);
      if (match !== null) {
        codeByFile.set(file, { root: match.root, extension: extname(match.file) });
        versions ??= versionsAt(match.root);
      }
    }
    if (versions === null) {
      const root = preferredCodeRoot(cwd);
      filesAt(root);
      versions = versionsAt(root);
    }
  }

  const perFile = files.map((abs: string): FileReport => {
    const file = relative(cwd, abs).replace(/\\/g, '/');
    const content = readFileSync(abs);
    const text = content.toString('utf8');
    const code = codeByFile.get(abs);
    if (code !== undefined) {
      const versions = versionsAt(code.root);
      const lang = langFor(code.extension, cfg);
      const links = extractCodeLinks(text, lang);
      const rows = checkCodeLinks(links, entries, schema, versions, now);
      const root = ledgerRoot(abs, vaultPath);
      const decision = root === null ? null : teachGate.gateStatus(root, abs, { content, vaultPath, code: { lang, versions } });
      return { file, code: true, rows: withCodeApproval(codeRowsWithUnits(rows, links, codeUnits(text, lang)), decision) };
    }
    const { citations, skipped } = extractCitationsDetailed(text);
    return { file, rows: checkCitations(citations, entries, schema, now, unverified), skipped };
  });
  const summary = tally(perFile);

  if (args.report || args.json) {
    process.stdout.write(renderReport(perFile, { format: args.json ? 'json' : 'md', now, versions }));
  } else {
    for (const fileReport of perFile) {
      for (const row of fileReport.rows) {
        const requiresVerification = row.verification === 'required';
        if (row.status === 'ok' && !row.unverified && !row.candidates && !requiresVerification) continue;
        const verifyOnly = row.status === 'ok' && requiresVerification;
        const note = row.reason ? screenText(row.reason) : row.unverified ? `${screenText(row.id)}, unverified` : !fileReport.code && row.id ? `${screenText(row.id)}, ${screenText(row.volatility)}` : '';
        const verification = verifyOnly ? `${VERIFICATION_REQUIRED}: ${screenText(row.key)} ${screenText(row.version, DISPLAY_MAX)}` :
          requiresVerification ? VERIFICATION_REQUIRED : '';
        const tag = [note, ambiguous(row), verification].filter(Boolean).join('; ');
        const label = verifyOnly ? 'VERIFY' : row.status.toUpperCase();
        process.stdout.write(`${label.padEnd(CHECK_STATUS_COLUMN_MIN_WIDTH)} ${where(fileReport, row)}  ${screenText(row.value, DISPLAY_MAX)}${tag ? `  (${tag})` : ''}\n`);
      }
    }
    for (const line of skippedLines(perFile)) process.stdout.write(line + '\n');
    const unverifiedCount = perFile.reduce((count: number, fileReport: FileReport) => count + fileReport.rows.filter((row: Row) => row.unverified).length, 0);
    const unverifiedTail = unverifiedCount ? `, ${unverifiedCount} unverified` : '';
    const codeTail = versions ? `, ${summary.unattached ?? 0} unattached, ${summary.code ?? 0} code link(s)` : '';
    const verifyTail = summary.verify ? `, ${summary.verify} to verify` : '';
    process.stdout.write(`check: ${summary.files} file(s); ${summary.ok} ok, ${summary.stale} stale, ${summary.uncovered} uncovered${unverifiedTail}${codeTail}${verifyTail}\n`);
    if (versions) process.stdout.write(versionsLine(versions) + '\n');
  }
  return args.check && unmatched.length + summary.stale + summary.uncovered + (summary.unattached ?? 0) > 0 ? EXIT_FAIL : EXIT_OK;
}
