#!/usr/bin/env node
// Stop hook: block the end of a turn while a gated draft changed this session has no
// PASS or MERIT recorded for its current content, or while a code.versions file changed this
// session affects a pin that is stale or still needs a record. Silent
// outside a bound repo; always exits 0, and says so in a systemMessage when it fails open.
// gate next names the next step.
import type { VaultViews } from '../bin/lib/gate-evidence.ts';
import type { SupersededBasis } from '../bin/lib/gate-contract.ts';
import { REPLAY_LIMIT_REASON, stopReplayBudget } from '../bin/lib/gate-work.ts';
import { GATE_NEXT_COMMAND, isPrintableCommand } from '../bin/lib/gate-next.ts';
import { startTrace } from '../bin/lib/trace.ts';
import { statSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveVault } from '../bin/lib/resolve.ts';
import { loadProjectConfig } from '../bin/lib/projectconfig.ts';
import { loadSchema } from '../bin/lib/schema.ts';
import { insideFileFilter } from '../bin/lib/files.ts';
import { isFitScratchPath } from '../bin/lib/fit-store.ts';
import { ledgerReader, relativeFile } from '../bin/lib/gate-ledger.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { fitSubject, lessonFits } from '../bin/lib/fit.ts';
import { cleanFiles } from '../bin/lib/git-clean.ts';
import { langFor, codeFiles, codeUnits, extractCodeLinks, readVersions, pinProblem } from '../bin/lib/codelinks.ts';
import { installedLauncher, shellQuote } from '../bin/lib/host-install.ts';
import { isPlainName, screenName, screenText } from '../bin/lib/screen.ts';
import { isRecord, parseJson } from '../bin/lib/unknowns.ts';
import { EXIT_OK } from '../bin/lib/exit-codes.ts';
import { MS_PER_HOUR } from '../bin/lib/time.ts';
import { supersededCause } from '../bin/lib/stale.ts';

type StopConfig = NonNullable<Parameters<typeof teachGate.gatedSelections>[2]> & NonNullable<Parameters<typeof readVersions>[0]>
  & { gates?: { ready_marker?: unknown } | null | undefined };
type MissingVerdict = {
  file: string; sha256: string; missing?: number; replayLimited?: boolean; sharedReplayLimited?: true;
  superseded?: SupersededBasis[];
  line?: undefined; symbol?: undefined; id?: undefined; key?: undefined; version?: undefined; declared?: undefined;
};
type OutdatedPin = {
  file: string; line: number; symbol: string | null; id: string; key: string; version: string | null; declared: string | undefined;
  sha256?: undefined; missing?: undefined; replayLimited?: undefined; sharedReplayLimited?: undefined;
};
type UnverifiedPin = Omit<OutdatedPin, 'declared'> & { unit: string };
type MissingFit = { file: string; gate: 'fit' };
type MissingGate = MissingVerdict | OutdatedPin | UnverifiedPin | MissingFit;

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// Allow long version values and error messages in the hook's text.
const OUTPUT_TEXT_MAX = 4096;

const CHANGE_WINDOW_HOURS = 12;
export const TWELVE_HOURS: number = CHANGE_WINDOW_HOURS * MS_PER_HOUR;

// Findings cover changed drafts, fit verdicts and pins affected by a changed versions file.
export function missingGates(repoRoot: string, vaultPath: string, cfg: StopConfig | null | undefined, since: number, now: Date = new Date()): MissingGate[] {
  const pages = teachGate.gatedSelections(repoRoot, vaultPath, cfg).map(({ file, globOnly }) => ({
    file, globOnly, paths: [file, ...teachGate.referencedImages(file), ...teachGate.referencedScripts(file), teachGate.taskFile(file)]
      .filter((path): path is string => path !== null),
  }));
  const versionFiles = Object.entries(cfg?.code?.versions ?? {})
    .map(([key, spec]) => ({ key, file: resolve(repoRoot, spec.file) }));
  // A checkout can give unchanged files recent mtimes. Ask Git only about the recent paths.
  const candidates = new Set([...pages.flatMap(({ paths }) => paths), ...versionFiles.map(({ file }) => file)]);
  const recent = [...candidates].filter(file => statSync(file).mtimeMs >= since);
  const clean = cleanFiles(recent);
  const changed = new Set(recent.filter(file => !clean.has(file)));
  const cache: Parameters<typeof teachGate.missingEvidence>[4] = {};
  const marker = cfg?.gates?.ready_marker;
  const changedPages = pages.filter(({ paths }) => paths.some(path => changed.has(path)));
  const out: MissingGate[] = [];
  const ledger = ledgerReader();
  const chargeReplay = stopReplayBudget();
  const vaultViews: VaultViews = new Map();
  const changedStatuses = new Map<string, ReturnType<typeof teachGate.gateStatus>>();
  for (const { file: gatedFile, globOnly } of changedPages) {
    if (globOnly && typeof marker === 'string' && !readFileSync(gatedFile, 'utf8').includes(marker)) continue;
    const status = teachGate.gateStatus(repoRoot, gatedFile, { vaultPath, ledger, now, vaultViews, chargeReplay });
    changedStatuses.set(gatedFile, status);
    const { verdict, sha256, units, replayLimited, sharedReplayLimited, superseded } = status;
    const file = relativeFile(repoRoot, gatedFile);
    if (!verdict) {
      // Issue 72 item 12: cite ids this vault lacks, so the reader rebuilds that evidence before gating.
      const missing = replayLimited ? 0 : teachGate.missingEvidence(repoRoot, gatedFile, vaultPath, units, cache, null, now, vaultViews);
      out.push({ file, sha256, ...(missing && { missing }), ...(superseded && { superseded }),
        ...(replayLimited && { replayLimited }), ...(sharedReplayLimited && { sharedReplayLimited }) });
    }
    if (fitSubject(gatedFile) && !lessonFits(gatedFile, vaultPath, { ledger })) out.push({ file, gate: 'fit' });
  }
  const keys = versionFiles.filter(({ file }) => changed.has(file)).map(({ key }) => key);
  if (keys.length) {
    const versions = readVersions(cfg, repoRoot);
    for (const codeFile of codeFiles(cfg, repoRoot, isFitScratchPath).filter(insideFileFilter(repoRoot))) {
      const content = readFileSync(codeFile);
      const text = content.toString('utf8');
      const lang = langFor(extname(codeFile), cfg);
      const candidates = codeUnits(text, lang).flatMap(({ unit, links }) =>
        links.filter(link => link.key !== null && keys.includes(link.key)).map(link => ({ unit, link })));
      const file = teachGate.ledgerKey(repoRoot, codeFile);
      // The original versions scan also warned about pins awaiting a declaration.
      for (const link of extractCodeLinks(text, lang)) {
        if (link.symbol || link.key === null || !keys.includes(link.key) || pinProblem({ key: link.key, version: link.version }, versions) === null) continue;
        out.push({ file, line: link.line, symbol: link.symbol, id: link.id, key: link.key, version: link.version, declared: versions[link.key] });
      }
      if (!candidates.length) continue;
      const status = changedStatuses.get(codeFile) ?? teachGate.gateStatus(repoRoot, codeFile, { content, vaultPath, ledger, now, vaultViews, chargeReplay, code: { lang, versions } });
      // The generic finding already asks for a claims round and record.
      const hasGenericFinding = out.some(item => item.file === file && 'sha256' in item);
      if (status.replayLimited && !hasGenericFinding) {
        const { sha256, replayLimited, sharedReplayLimited } = status;
        out.push({ file, sha256, replayLimited, ...(sharedReplayLimited && { sharedReplayLimited }) });
        continue;
      }
      for (const { unit, link } of candidates) {
        const { line, symbol, id, key, version } = link;
        if (key === null) continue;
        const matches = (pin: { unit: string; id: string; key: string; version: string }) =>
          pin.unit === unit && pin.id === id && pin.key === key && pin.version === version;
        if (status.unfresh?.some(matches)) {
          out.push({ file, line, symbol, id, key, version, declared: versions[key] });
        } else if (!hasGenericFinding && status.unverified?.some(matches)) {
          out.push({ file, line, symbol, id, key, version, unit });
        }
      }
    }
  }
  return out;
}

function formatReasonLine(finding: MissingGate, codex?: { launcher: string; repoRoot: string }): string {
  const file = screenName(finding.file);
  if ('gate' in finding) return `- ${file}: fit gate needs a current FITS verdict`;
  const invocation = codex
    ? `node ${shellQuote(codex.launcher)} ${GATE_NEXT_COMMAND} ${shellQuote(resolve(codex.repoRoot, finding.file))}`
    : `research-vault ${GATE_NEXT_COMMAND} ${shellQuote(finding.file.startsWith('-') ? './' + finding.file : finding.file)}`;
  // The Codex command holds the project's absolute path, whose folders the repository can name.
  const command = isPlainName(finding.file) && isPrintableCommand(invocation) ? invocation : null;
  const omitted = codex && isPlainName(finding.file) ? 'the path of this project cannot be printed as it is, so run gate next yourself'
    : 'give the file a plain name to print the next-step command';
  if (finding.sha256 && finding.sharedReplayLimited) {
    return `- ${file}: the Stop hook ran out of its shared replay budget. ${command ? `Check this draft on its own with ${command}` : omitted}`;
  }
  if (finding.sha256 && finding.replayLimited) return `- ${file}: ${REPLAY_LIMIT_REASON}; ${command ? `${command} names the next step` : omitted}`;
  if (finding.sha256) {
    const causes = (finding.superseded ?? []).map(entry => `${supersededCause(entry)}; `).join('');
    return `- ${file}: ${causes}${finding.missing ? `${finding.missing} cited id${finding.missing === 1 ? '' : 's'} not in this vault: rebuild that evidence, then ` : ''}run the research-claims-gate skill; ${command ? `${command} names the next step` : omitted}`;
  }
  if ('unit' in finding) {
    return `- ${file}:${finding.line} ${screenText(finding.symbol)}: pinned ${screenText(finding.key)}=${screenText(finding.version, OUTPUT_TEXT_MAX)} has no record for this version; ${command ? `run ${command} for ${screenName(finding.unit)}` : `${omitted} for ${screenName(finding.unit)}`}`;
  }
  return `- ${file}:${finding.line} ${screenText(finding.symbol)}: pinned ${screenText(finding.key)}=${screenText(finding.version, OUTPUT_TEXT_MAX)}, declared ${screenText(finding.declared, OUTPUT_TEXT_MAX)}; re-verify ${screenText(finding.id)} and move the pin, or capture the new version and replace the id`;
}

export function reasonLine(finding: MissingGate): string {
  return formatReasonLine(finding);
}

// Session start from the transcript's birth time. A filesystem without birth time reports
// 0 (which would gate every file ever touched), so fall back to the last twelve hours.
export function sinceFrom(transcriptPath: string, now: number = Date.now(), stat: (path: string) => { birthtimeMs: number } = statSync): number {
  try {
    const born = stat(transcriptPath).birthtimeMs;
    if (born) return born;
  } catch { /* missing transcript */ }
  return now - TWELVE_HOURS;
}

// Entry point for this hook, called by the guard below when started directly and by the launcher after conversion.
export function main(): never {
  startTrace('stop-gate', 'hook');
  try {
    const now = new Date();
    const evt = parseJson(readFileSync(0, 'utf8') || '{}');
    if (evt === null) throw new Error('hook input is not a JSON object');
    const { cwd: eventCwd, stop_hook_active: active, transcript_path: transcriptPath } = isRecord(evt) ? evt : {};
    const cwd = eventCwd || process.cwd();
    if (active) process.exit(EXIT_OK);
    const schema = loadSchema(PLUGIN_ROOT);
    if (typeof cwd !== 'string') throw new Error('hook input cwd is not a string');
    const hit = loadProjectConfig(cwd, { schema });
    if (hit) {
      const since = sinceFrom(typeof transcriptPath === 'string' ? transcriptPath : '', now.getTime());
      const { path: vaultPath } = resolveVault({ cwd });
      const repoRoot = dirname(hit.path);
      const missing = missingGates(repoRoot, vaultPath, hit.config, since, now);
      if (missing.length) {
        const header = missing.some((finding) => 'gate' in finding)
          ? 'Gated drafts need a verdict for their current content:' : 'Gated drafts changed without a claims verdict for their current content:';
        const launcher = installedLauncher(PLUGIN_ROOT);
        const codex = launcher ? { launcher, repoRoot } : undefined;
        const reason = [header, ...missing.map(finding => formatReasonLine(finding, codex))].join('\n');
        process.stdout.write(JSON.stringify({ decision: 'block', reason }) + '\n');
      }
    }
  } catch (error) {
    // Never crash a session: no decision, a systemMessage so the user sees the skip.
    const err = error == null || error instanceof Error || isRecord(error) ? error : { message: error };
    process.stdout.write(JSON.stringify({ systemMessage: `research-vault: stop-gate skipped (${screenText(err?.message ?? err, OUTPUT_TEXT_MAX)})` }) + '\n');
  }
  process.exit(EXIT_OK);
}
