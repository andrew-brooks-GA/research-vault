#!/usr/bin/env node
// Optional, non-load-bearing PostToolUse hook for Edit/Write. Two branches, never blocks:
// - an edit inside the resolved vault runs lint --fix (idempotent, so no loop), rebuilds the manifest,
//   and reports the vault-wide fix count, a failed rebuild and the edited entry's findings;
// - an edit to a citation-bearing doc in a bound repo (references.globs or a gated file) reports its
//   uncovered or stale citations to the model, so capture happens before the claims gate; a code.globs
//   file reports its code rows, and a code.versions file every link whose pin now differs from it (spec 15).
import { startTrace } from '../bin/lib/trace.ts';
import { readFileSync } from 'node:fs';
import { basename, join, dirname, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveVault } from '../bin/lib/resolve.ts';
import { referenceHosts } from '../bin/lib/addresses.ts';
import { secretSafe } from '../bin/lib/secrets.ts';
import { FOLDER_TYPE, readEntry } from '../bin/lib/fsutil.ts';
import { displayPath, isInside, quotedPath } from '../bin/lib/containment.ts';
import { fixVault, lintAndCompare, lintAndRebuild } from '../bin/lib/lintrules.ts';
import { expandFiles, insideFileFilter } from '../bin/lib/files.ts';
import { checkCitations, extractCitations, unrecordedAddresses } from '../bin/lib/citations.ts';
import { advisoryManifest } from '../bin/lib/manifest-stamp.ts';
import { loadSchema } from '../bin/lib/schema.ts';
import { loadProjectConfig } from '../bin/lib/projectconfig.ts';
import { appendUsage, readUsage } from '../bin/lib/usagelog.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { langFor, codeFiles, extractCodeLinks, readVersions, checkCodeLinks, pinProblem } from '../bin/lib/codelinks.ts';
import { screenName, screenText } from '../bin/lib/screen.ts';
import { errorCode, isRecord, parseJson } from '../bin/lib/unknowns.ts';
import { EXIT_OK } from '../bin/lib/exit-codes.ts';
import { isoDay } from '../bin/lib/time.ts';
import { hookLockWait, writeToVault } from '../bin/lib/writer-lock.ts';
import type { VaultRoot } from '../bin/lib/resolve.ts';

type ProjectConfig = NonNullable<ReturnType<typeof loadProjectConfig>>['config'];
type CitationConfig = {
  vault?: ProjectConfig['vault'];
  references?: { globs?: readonly string[] | undefined };
  gates?: { globs?: readonly string[] | undefined; exclude?: readonly string[] | undefined };
  code?: NonNullable<ProjectConfig['code']>;
};

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// Allow long citation values and versions in the hook's text.
const OUTPUT_TEXT_MAX = 4096;
const OUTPUT_ROWS_MAX = 40;
const OUTPUT_BYTES_MAX = 65_536;

function limitedContext(lines: readonly string[]): string {
  let bytes = 0;
  const kept: string[] = [];
  for (const line of lines) {
    bytes += Buffer.byteLength(JSON.stringify(line));
    if (kept.length === OUTPUT_ROWS_MAX || bytes > OUTPUT_BYTES_MAX) break;
    kept.push(line);
  }
  const left = lines.length - kept.length;
  if (left > 0) kept.push(`research-vault: ${left} more left out; correct these and save the file again to see them`);
  return kept.join('\n');
}

export function citationWarnings(editedPath: string, repoRoot: string, vaultPath: string, cfg: CitationConfig, now: string, usageNow: Date): string {
  const file = resolve(editedPath);
  // ponytail: expands every glob per edit; switch to path.matchesGlob if large repos make this slow.
  const inside = insideFileFilter(repoRoot);
  const code = codeFiles(cfg, repoRoot).filter(inside);
  const versionRows = Object.entries(cfg?.code?.versions ?? {}).map(([key, versionSpec]) => ({ key, file: resolve(repoRoot, versionSpec.file) }));
  const versionFiles = versionRows.map((versionRow) => versionRow.file);
  const references = expandFiles(cfg?.references?.globs ?? [], resolve(repoRoot)).filter(inside);
  const watched = [...references, ...teachGate.gatedFiles(repoRoot, vaultPath, cfg), ...code, ...versionFiles];
  if (!watched.includes(file)) return '';
  const key = teachGate.ledgerKey(repoRoot, file);
  const read = (codePath: string) => extractCodeLinks(readFileSync(codePath, 'utf8'), langFor(extname(codePath), cfg));
  const manifestNow = usageNow instanceof Date && Number.isFinite(usageNow.getTime()) ? usageNow : undefined;
  let lines;
  if (versionFiles.includes(file)) {
    // The hook stores nothing between runs, so the blast radius of a version bump is every link
    // whose pin differs from the version now read from this file.
    const versions = readVersions(cfg, repoRoot);
    const keys = versionRows.filter((versionRow) => versionRow.file === file).map((versionRow) => versionRow.key);
    lines = code.flatMap((codePath) => read(codePath).flatMap((codeLink) => {
      const { key, version } = codeLink;
      return key !== null && keys.includes(key) && pinProblem({ key, version }, versions) !== null ? [{ ...codeLink, key }] : [];
    })
      .map((staleLink) => `research-vault: STALE ${screenText(staleLink.id)} in ${screenName(teachGate.ledgerKey(repoRoot, codePath))}:${staleLink.line} ${screenText(staleLink.symbol)}  (${screenText(staleLink.key)} ${screenText(staleLink.version, OUTPUT_TEXT_MAX)} -> ${screenText(versions[staleLink.key], OUTPUT_TEXT_MAX)})`));
  } else if (code.includes(file)) {
    // S-11: screen the filename and code-link fields, and the reason, which can include
    // a pin from the code, a version from a version file or a replacement id from a vault entry.
    const rows = checkCodeLinks(read(file), advisoryManifest(vaultPath, manifestNow).entries, loadSchema(PLUGIN_ROOT), readVersions(cfg, repoRoot), now);
    lines = rows.filter((codeRow) => codeRow.status !== 'ok')
      .map((codeRow) => `research-vault: ${codeRow.status.toUpperCase()} ${screenText(codeRow.value, OUTPUT_TEXT_MAX)} in ${screenName(key)}:${codeRow.line}${codeRow.symbol ? ` ${screenText(codeRow.symbol)}` : ''}${codeRow.reason ? `  (${screenText(codeRow.reason)})` : ''}`);
  } else {
    const entries = advisoryManifest(vaultPath, manifestNow).entries;
    const citations = extractCitations(readFileSync(file, 'utf8'));
    const rows = checkCitations(citations, entries, loadSchema(PLUGIN_ROOT), now);
    lines = rows.filter(row => row.status !== 'ok').map(row => {
      const value = row.type === 'url' && row.status === 'uncovered' ? secretSafe(row.value) : row.value;
      return `research-vault: ${row.status.toUpperCase()} ${screenText(value, OUTPUT_TEXT_MAX)} in ${screenName(key)}`;
    });
    // The usage log (spec 29): one cited event per id this file newly cites; the log is the only state.
    // A URL citation's id is the one checkCitations chose for it.
    try {
      const seen = new Set<unknown>();
      for (const usageRow of readUsage(vaultPath)) {
        // A JSON null row aborts this append, as a failed read of the log does.
        if (usageRow === null) throw new Error('citationWarnings: expected a non-null usage row');
        if (isRecord(usageRow) && usageRow.kind === 'cited' && usageRow.file === key) seen.add(usageRow.id);
      }
      for (const row of rows) {
        const id = row.type === 'id' ? row.value : 'id' in row ? row.id : undefined;
        if (id && !seen.has(id)) {
          appendUsage(vaultPath, { kind: 'cited', via: 'post-tool-use', file: key, id }, usageNow);
          seen.add(id);
        }
      }
    } catch { /* never change the hook's answer */ }
  }
  return lines.length ? `${limitedContext(lines)}\nThe claims gate requires the draft to pass its citation or code-link check.` : '';
}

function checkedGlobs(globs: unknown): string[] | undefined {
  if (globs === undefined) return globs;
  if (!Array.isArray(globs) || !globs.every((glob: unknown): glob is string => typeof glob === 'string')) throw new Error('checkedGlobs: expected binding globs');
  return globs;
}

function manifestFailureLine(error: unknown, action: 'rebuilt' | 'compared' = 'rebuilt'): string {
  const code = errorCode(error);
  const message = action === 'rebuilt' ? 'the manifest was not rebuilt after this edit' : 'the manifest was not compared after this edit';
  return `research-vault: ${message}${code === undefined ? '' : ` (${code})`}. Run research-vault manifest --rebuild`;
}

// The addresses on a listed host in the body of an edited entry that no source records.
function unrecordedLines(vaultPath: VaultRoot, editedPath: string, cwd: string, now: Date): string[] {
  const references = loadProjectConfig(cwd, { schema: loadSchema(PLUGIN_ROOT) })?.config.references;
  const { hosts, problem } = referenceHosts(references ?? {});
  if (problem !== undefined) return [`research-vault: ${problem}; the list in .research-vault.json is ignored`];
  if (!hosts.length) return [];
  const file = resolve(editedPath);
  if (extname(file) !== '.md') return [];
  const { entries } = advisoryManifest(vaultPath, now);
  const edited = entries.find(({ id, type }) => id === basename(file, '.md') && FOLDER_TYPE[basename(dirname(file))] === type);
  if (edited === undefined || edited.type === 'source') return [];
  const recorded = entries.filter(({ type }) => type === 'source').map(({ source_url: address }) => address);
  return unrecordedAddresses(readEntry(file).body, recorded, hosts)
    .map(address => `research-vault: UNCOVERED ${screenText(secretSafe(address), OUTPUT_TEXT_MAX)}: no source entry records this page`);
}

async function vaultEditContext(vaultPath: VaultRoot, editedPath: string, cwd: string, now: Date): Promise<string> {
  const lines: string[] = [];
  const write = await writeToVault(vaultPath, 'post-edit', held => {
    const schema = loadSchema(PLUGIN_ROOT, { vaultPath: held });
    const { fixed, reading } = fixVault(held, PLUGIN_ROOT, {
      schema, now, onKept: line => { lines.push(`research-vault: ${line}`); },
    });
    if (fixed > 0) lines.push(`research-vault: lint --fix changed ${fixed} file(s) in the vault; text read from the vault before this edit can be out of date`);
    try {
      return lintAndRebuild(held, { now, schema, reading, onManifestFailure: error => { lines.push(manifestFailureLine(error)); } });
    }
    catch { return undefined; } // The fix count is still available if lint cannot finish.
  }, { now, waitMs: hookLockWait() });

  let findings = write.result;
  if (write.refused) {
    const reason = write.refused.acknowledgementRequired
      ? `Tell the user: Writer lock recovery for the vault at ${quotedPath(vaultPath)} needs your attention. Check every machine with vault access for writers and consult Writer lock recovery in ${displayPath(join(PLUGIN_ROOT, 'docs', 'REFERENCE.md'))}.`
      : write.refused.line;
    lines.push(`research-vault: lint --fix and the manifest were skipped after this edit: ${reason}`);
    try { findings = lintAndCompare(vaultPath, { now, onManifestFailure: error => { lines.push(manifestFailureLine(error, 'compared')); } }); }
    catch { /* the refusal is still available if lint cannot finish */ }
  }
  if (findings) {
    const { violations, warnings } = findings;
    const editedFile = resolve(editedPath);
    for (const rows of [violations, warnings]) {
      const label = rows === warnings ? 'warning ' : '';
      for (const { code, file, msg } of rows) {
        if (extname(file) === '.md' && isInside(file, editedFile) && isInside(editedFile, file)) {
          lines.push(`research-vault: ${label}${screenText(code)}  ${screenText(file, OUTPUT_TEXT_MAX)}: ${screenText(msg, OUTPUT_TEXT_MAX)}`);
        }
      }
    }
  }
  try { return limitedContext([...lines, ...unrecordedLines(vaultPath, editedPath, cwd, now)]); }
  catch { return limitedContext(lines); } // Lint reports an entry that cannot be read.
}

// Entry point for this hook, called by the guard below when started directly and by the launcher after conversion.
export function main(): void {
  startTrace('post-tool-use', 'hook');
  const now = new Date();
  let input = '';
  process.stdin.on('data', (chunk: string | Buffer) => input += chunk);
  process.stdin.on('end', async () => {
    try {
      const evt = parseJson(input || '{}');
      if (!isRecord(evt)) process.exit(EXIT_OK);
      const { cwd, tool_input: toolInput } = evt;
      if (cwd != null && typeof cwd !== 'string') process.exit(EXIT_OK);
      const editedPath = isRecord(toolInput) ? toolInput.file_path : undefined;
      if (typeof editedPath !== 'string' || !editedPath) process.exit(EXIT_OK);
      const { path: vaultPath } = resolveVault({ cwd });
      const inVault = isInside(vaultPath, editedPath);
      let ctx = '';
      if (inVault) {
        ctx = await vaultEditContext(vaultPath, editedPath, cwd ?? process.cwd(), now);
      } else {
        const hit = loadProjectConfig(dirname(resolve(editedPath)), { schema: loadSchema(PLUGIN_ROOT) });
        if (hit) {
          const repoRoot = dirname(hit.path);
          const { path: repoVault } = resolveVault({ cwd: repoRoot });
          const { config } = hit;
          const cfg = { ...config, references: { globs: checkedGlobs(config.references.globs) }, gates: { globs: checkedGlobs(config.gates.globs), exclude: checkedGlobs(config.gates.exclude) } };
          ctx = citationWarnings(editedPath, repoRoot, repoVault, cfg, isoDay(now), now);
        }
      }
      if (ctx) {
        const output = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: ctx } }) + '\n';
        // The context can exceed the capacity of the stdout pipe.
        await new Promise<void>(done => { process.stdout.write(output, () => done()); });
      }
    } catch { /* never block edits */ }
    process.exit(EXIT_OK);
  });
}
