#!/usr/bin/env node
// Optional, non-load-bearing PostToolUse hook for Edit/Write. Two branches, never blocks:
// - an edit inside the resolved vault runs lint --fix (idempotent, so no loop), rebuilds the manifest,
//   and reports the vault-wide fix count and the edited entry's findings when there are any;
// - an edit to a citation-bearing doc in a bound repo (references.globs or a gated file) reports its
//   uncovered or stale citations to the model, so capture happens before the claims gate; a code.globs
//   file reports its code rows, and a code.versions file every link whose pin now differs from it (spec 15).
import { readFileSync } from 'node:fs';
import { join, dirname, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveVault } from '../bin/lib/resolve.ts';
import { isInside } from '../bin/lib/containment.ts';
import { fixVault, lintAndReport } from '../bin/lib/lintrules.ts';
import { expandFiles } from '../bin/lib/files.ts';
import { checkCitations, extractCitations } from '../bin/lib/citations.ts';
import { buildManifest } from '../bin/lib/manifest.ts';
import { loadSchema } from '../bin/lib/schema.ts';
import { loadProjectConfig } from '../bin/lib/projectconfig.ts';
import { appendUsage, readUsage } from '../bin/lib/usagelog.ts';
import { gatedFiles, ledgerKey } from '../bin/lib/gate.ts';
import { langFor, codeFiles, extractCodeLinks, readVersions, checkCodeLinks } from '../bin/lib/codelinks.ts';
import { screenName, screenText } from '../bin/lib/screen.ts';
import { isRecord, parseJson } from '../bin/lib/unknowns.ts';
import { EXIT_OK } from '../bin/lib/exit-codes.ts';
import { isoDay } from '../bin/lib/time.ts';

type ProjectConfig = NonNullable<ReturnType<typeof loadProjectConfig>>['config'];
type CitationConfig = {
  vault?: ProjectConfig['vault'];
  references?: { globs?: readonly string[] | undefined };
  gates?: { globs?: readonly string[] | undefined };
  code?: NonNullable<ProjectConfig['code']>;
};

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// Allow long citation values and versions in the hook's text.
const OUTPUT_TEXT_MAX = 4096;

export function citationWarnings(editedPath: string, repoRoot: string, vaultPath: string, cfg: CitationConfig, now: string, usageNow: Date): string {
  const file = resolve(editedPath);
  // ponytail: expands every glob per edit; switch to path.matchesGlob if large repos make this slow.
  const code = codeFiles(cfg, repoRoot);
  const versionRows = Object.entries(cfg?.code?.versions ?? {}).map(([key, v]) => ({ key, file: resolve(repoRoot, v.file) }));
  const versionFiles = versionRows.map((v) => v.file);
  const watched = [...expandFiles(cfg?.references?.globs ?? [], resolve(repoRoot)), ...gatedFiles(repoRoot, vaultPath, cfg), ...code, ...versionFiles];
  if (!watched.includes(file)) return '';
  const key = ledgerKey(repoRoot, file);
  const read = (f: string) => extractCodeLinks(readFileSync(f, 'utf8'), langFor(extname(f), cfg));
  const manifestNow = usageNow instanceof Date && Number.isFinite(usageNow.getTime()) ? usageNow : undefined;
  let lines;
  if (versionFiles.includes(file)) {
    // The hook stores nothing between runs, so the blast radius of a version bump is every link
    // whose pin differs from the version now read from this file.
    const versions = readVersions(cfg, repoRoot);
    const keys = versionRows.filter((v) => v.file === file).map((v) => v.key);
    lines = code.flatMap((f) => read(f).flatMap((l) => {
      const { key } = l;
      return key !== null && keys.includes(key) && l.version !== versions[key] ? [{ ...l, key }] : [];
    })
      .map((l) => `research-vault: STALE ${screenText(l.id)} in ${screenName(ledgerKey(repoRoot, f))}:${l.line} ${screenText(l.symbol)}  (${screenText(l.key)} ${screenText(l.version, OUTPUT_TEXT_MAX)} -> ${screenText(versions[l.key], OUTPUT_TEXT_MAX)})`));
  } else if (code.includes(file)) {
    // S-11: screen the filename and code-link fields, and the reason, which can include
    // a pin from the code, a version from a version file or a replacement id from a vault entry.
    const rows = checkCodeLinks(read(file), buildManifest(vaultPath, manifestNow).entries, loadSchema(PLUGIN_ROOT), readVersions(cfg, repoRoot), now);
    lines = rows.filter((r) => r.status !== 'ok')
      .map((r) => `research-vault: ${r.status.toUpperCase()} ${screenText(r.value, OUTPUT_TEXT_MAX)} in ${screenName(key)}:${r.line}${r.symbol ? ` ${screenText(r.symbol)}` : ''}${r.reason ? `  (${screenText(r.reason)})` : ''}`);
  } else {
    const entries = buildManifest(vaultPath, manifestNow).entries;
    const citations = extractCitations(readFileSync(file, 'utf8'));
    const rows = checkCitations(citations, entries, loadSchema(PLUGIN_ROOT), now);
    lines = rows.filter((r) => r.status !== 'ok').map((r) => `research-vault: ${r.status.toUpperCase()} ${screenText(r.value, OUTPUT_TEXT_MAX)} in ${screenName(key)}`);
    // The usage log (spec 29): one cited event per id this file newly cites; the log is the only state.
    // A URL citation's id is the one checkCitations chose for it.
    try {
      const seen = new Set<unknown>();
      for (const e of readUsage(vaultPath)) {
        // A JSON null row aborts this append, as a failed read of the log does.
        if (e === null) throw new Error('citationWarnings: expected a non-null usage row');
        if (isRecord(e) && e.kind === 'cited' && e.file === key) seen.add(e.id);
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
  return lines.length ? [...lines, 'capture it (or verify the entry) before the claims gate.'].join('\n') : '';
}

function checkedGlobs(globs: unknown): string[] | undefined {
  if (globs === undefined) return globs;
  if (!Array.isArray(globs) || !globs.every((g: unknown): g is string => typeof g === 'string')) throw new Error('checkedGlobs: expected binding globs');
  return globs;
}

// Entry point for this hook, called by the guard below when started directly and by the launcher after conversion.
export function main(): void {
  const now = new Date();
  let input = '';
  process.stdin.on('data', (d: string | Buffer) => input += d);
  process.stdin.on('end', () => {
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
        const { fixed } = fixVault(vaultPath, PLUGIN_ROOT);
        const lines = [];
        if (fixed > 0) lines.push(`research-vault: lint --fix changed ${fixed} file(s) in the vault; read a file again before you edit it`);
        try {
          const { violations, warnings } = lintAndReport(vaultPath, { check: false, now }); // rebuild manifest
          const editedFile = resolve(editedPath);
          for (const findings of [violations, warnings]) {
            const label = findings === warnings ? 'warning ' : '';
            for (const { code, file, msg } of findings) {
              if (extname(file) === '.md' && isInside(file, editedFile) && isInside(editedFile, file)) {
                lines.push(`research-vault: ${label}${screenText(code)}  ${screenText(file, OUTPUT_TEXT_MAX)}: ${screenText(msg, OUTPUT_TEXT_MAX)}`);
              }
            }
          }
        } catch { /* the fix count is still available if lint cannot finish */ }
        ctx = lines.join('\n');
      } else {
        const hit = loadProjectConfig(dirname(resolve(editedPath)), { schema: loadSchema(PLUGIN_ROOT) });
        if (hit) {
          const repoRoot = dirname(hit.path);
          const { path: repoVault } = resolveVault({ cwd: repoRoot });
          const { config } = hit;
          const cfg = { ...config, references: { globs: checkedGlobs(config.references.globs) }, gates: { globs: checkedGlobs(config.gates.globs) } };
          ctx = citationWarnings(editedPath, repoRoot, repoVault, cfg, isoDay(now), now);
        }
      }
      if (ctx) {
        const output = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: ctx } }) + '\n';
        // A large set of findings can exceed the capacity of the stdout pipe.
        if (inVault) {
          process.stdout.write(output, () => process.exit(EXIT_OK));
          return;
        }
        process.stdout.write(output);
      }
    } catch { /* never block edits */ }
    process.exit(EXIT_OK);
  });
}
