#!/usr/bin/env node
// Optional, non-load-bearing: print a one-line vault summary at session start, then one line per
// research-teach workspace in the bound repo (only when the vault resolved from .research-vault.json) that has stale reference docs or an attempt,
// and, in a checkout of this plugin whose claims reviewer is not the running plugin's, one line that says so (issue 72 item 13).
// Silent when no vault exists; never blocks; always exits 0.
import { startTrace } from '../bin/lib/trace.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname, basename, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { displayPath } from '../bin/lib/containment.ts';
import { resolveVault, hasVaultContent } from '../bin/lib/resolve.ts';
import { findProjectConfig } from '../bin/lib/projectconfig.ts';
import { advisoryManifest } from '../bin/lib/manifest-stamp.ts';
import { malformedNotice } from '../bin/lib/malformed.ts';
import type { MalformedEntry } from '../bin/lib/malformed.ts';
import { listStale } from '../bin/lib/stale.ts';
import { reviewerHash } from '../bin/lib/gate-ledger.ts';
import { contentHash } from '../bin/lib/gate-format.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { runGit } from '../bin/lib/git.ts';
import { checkCitations, extractCitations } from '../bin/lib/citations.ts';
import { loadSchema } from '../bin/lib/schema.ts';
import { teachIndex, taskSummary, isTaskAttempt } from '../bin/lib/teach.ts';
import { screenName, screenText } from '../bin/lib/screen.ts';
import { isRecord, parseJson } from '../bin/lib/unknowns.ts';
import { EXIT_OK } from '../bin/lib/exit-codes.ts';
import { isoDay } from '../bin/lib/time.ts';

type CitationInput = Parameters<typeof checkCitations>[0][number];
type WorkspaceContext = { manifest: ReturnType<typeof advisoryManifest>; schema: () => ReturnType<typeof loadSchema> };

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TASK_SUMMARY_DISPLAY_MAX = 4096;

// name defaults to the workspace folder name; the CLI passes the path relative to the project root.
// A reference doc counts as stale when any data-cite id, or any URL or id the citation scan finds, is stale.
export function workspaceBrief(wsDir: string, vaultPath: string, now: Date, name: string = basename(wsDir), context?: WorkspaceContext): string {
  const idx = teachIndex(wsDir);
  const entries = (context?.manifest ?? advisoryManifest(vaultPath, now)).entries;
  const schema = context ? context.schema() : loadSchema(PLUGIN_ROOT, { vaultPath });
  const staleReferenceCount = idx.reference.filter((referenceDoc) => {
    const cites = [...referenceDoc.cites.map((value): CitationInput => ({ type: 'id', value })), ...extractCitations(readFileSync(join(wsDir, referenceDoc.file), 'utf8'))];
    return checkCitations(cites, entries, schema, now).some((citationRow) => citationRow.status === 'stale');
  }).length;
  const lastAttempt = idx.attempts.at(-1);
  if (staleReferenceCount === 0 && !lastAttempt) return '';
  // Issue 79 D6: a task attempt is named by its summary.
  let last = '';
  if (lastAttempt) {
    const lesson = screenText(String(lastAttempt.lesson));
    const wrong = lastAttempt.wrong;
    const length = typeof wrong === 'string' || Array.isArray(wrong) || isRecord(wrong) ? wrong.length : undefined;
    last = isTaskAttempt(lastAttempt)
      ? `; last attempt on ${lesson}: ${screenText(taskSummary(lastAttempt), TASK_SUMMARY_DISPLAY_MAX)}`
      : `; last attempt ${screenText(Number(lastAttempt.total) - Number(length ?? 0))}/${screenText(lastAttempt.total)} on ${lesson}`;
  }
  return `research-teach ${screenName(name)}: ${staleReferenceCount} reference doc(s) with a stale citation${last}`;
}

// Entry point for this hook, called by the guard below when started directly and by the launcher after conversion.
export function main(): void {
  startTrace('session-start', 'hook');
  let input = '';
  process.stdin.on('data', (chunk: Buffer | string) => input += chunk);
  process.stdin.on('end', () => {
    try {
      const event = parseJson(input || '{}');
      if (event === null) process.exit(EXIT_OK);
      const requestedCwd = (isRecord(event) && event.cwd) || process.cwd();
      if (typeof requestedCwd !== 'string') process.exit(EXIT_OK);
      const cwd = resolve(requestedCwd);
      const { path: vaultPath, source } = resolveVault({ cwd });
      if (hasVaultContent(vaultPath)) {
        const now = new Date();
        // Preserve listStale's UTC day cutoff while retaining the full timestamp for citations.
        const today = isoDay(now);
        const malformed: MalformedEntry[] = [];
        const manifest = advisoryManifest(vaultPath, now, { onMalformed: (entry) => malformed.push(entry) });
        process.stdout.write(`research-vault: ${manifest.entries.length} entries; ${listStale(vaultPath, { now: today, manifest }).length} stale; ${displayPath(vaultPath)} (${source})\n`);
        const notice = malformedNotice(malformed, 'hook');
        if (notice) process.stdout.write(`research-vault: ${notice}\n`);
        // Walk only a bound repo: a config or default vault resolves from anywhere, including ~.
        const hit = source === 'project' && findProjectConfig(cwd);
        if (hit) {
          const root = dirname(hit.path);
          // Issue 72 item 13: the checkout is the git top level of cwd (a worktree inherits the binding above it). When it is a
          // checkout of this plugin and its claims reviewer is not the running plugin's, the reviewer this session dispatches
          // and the verdicts it records are the plugin's, and the checkout's own `gate staged` does not count them.
          try {
            let top = root;
            try { top = runGit(['rev-parse', '--show-toplevel'], { cwd }).trim() || root; } catch { /* not a git checkout */ }
            const mine = join(top, 'agents', 'claims-reviewer.md');
            const pkg = parseJson(readFileSync(join(top, 'package.json'), 'utf8'));
            if (isRecord(pkg) && pkg.name === 'research-vault' && existsSync(mine) && contentHash(readFileSync(mine)) !== reviewerHash())
              process.stdout.write(`research-vault: this checkout's claims reviewer differs from the plugin running this session (${displayPath(PLUGIN_ROOT)}); verdicts recorded with that plugin will not count for this checkout's gate staged. Load this checkout as the plugin (Claude Code: --plugin-dir ${displayPath(top)}).\n`);
          } catch { /* not a checkout of this plugin */ }
          let schema: ReturnType<typeof loadSchema> | undefined;
          const context = { manifest, schema: () => schema ??= loadSchema(PLUGIN_ROOT, { vaultPath }) };
          for (const ws of teachGate.findWorkspaces(root, vaultPath)) {
            try {
              const line = workspaceBrief(ws, vaultPath, now, relative(root, ws) || basename(ws), context);
              if (line) process.stdout.write(line + '\n');
            } catch { /* one bad workspace does not drop the others */ }
          }
        }
      }
    } catch { /* no vault / no Node tier: stay silent */ }
    process.exit(EXIT_OK);
  });
}
