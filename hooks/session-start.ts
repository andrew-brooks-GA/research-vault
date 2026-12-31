#!/usr/bin/env node
// Optional, non-load-bearing: print a one-line vault summary at session start, and, in a checkout
// of this plugin whose claims reviewer is not the running plugin's, one line that says so (issue 72 item 13).
// Reports a refused binding. Silent when no vault exists; never blocks; always exits 0.
import { startTrace } from '../bin/lib/trace.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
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
import { runGit } from '../bin/lib/git.ts';
import { isRecord, parseJson } from '../bin/lib/unknowns.ts';
import { EXIT_OK } from '../bin/lib/exit-codes.ts';
import { isoDay } from '../bin/lib/time.ts';

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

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
      let resolution;
      try { resolution = resolveVault({ cwd }); }
      catch {
        process.stdout.write('research-vault: the .research-vault.json of this project was refused, so no vault is in use. Run research-vault doctor to see why\n');
        return;
      }
      const { path: vaultPath, source } = resolution;
      if (hasVaultContent(vaultPath)) {
        const now = new Date();
        // Preserve listStale's UTC day cutoff while the manifest uses the full timestamp.
        const today = isoDay(now);
        const malformed: MalformedEntry[] = [];
        const manifest = advisoryManifest(vaultPath, now, { onMalformed: (entry) => malformed.push(entry) });
        process.stdout.write(`research-vault: ${manifest.entries.length} entries; ${listStale(vaultPath, { now: today, manifest }).length} stale; ${displayPath(vaultPath)} (${source})\n`);
        const notice = malformedNotice(malformed, 'hook');
        if (notice) process.stdout.write(`research-vault: ${notice}\n`);
        // Check the reviewer only in a bound repo: a config or default vault resolves from anywhere, including ~.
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
        }
      }
    } catch { /* an optional summary must never block the session */ }
    process.exit(EXIT_OK);
  });
}
