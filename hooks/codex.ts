#!/usr/bin/env node
// Codex event adapter. The Claude handlers remain the single implementation of
// vault operations; only payload normalization and output aggregation live here.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { isInside } from '../bin/lib/containment.ts';
import { hasVaultContent, resolveVault } from '../bin/lib/resolve.ts';
import { findProjectConfig } from '../bin/lib/projectconfig.ts';
import { isRecord, parseJson } from '../bin/lib/unknowns.ts';
import { MIB } from '../bin/lib/units.ts';
import { MS_PER_SECOND } from '../bin/lib/time.ts';
import { hookLockWait, LOCK_WAIT_MS } from '../bin/lib/writer-lock.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HANDLERS = { SessionStart: 'session-start.mjs', PreToolUse: 'pre-web.mjs', PostToolUse: 'post-tool-use.mjs', Stop: 'stop-gate.mjs' };
const HOOK_BUDGET_SECONDS = 25;
const HOOK_BUDGET_MS = HOOK_BUDGET_SECONDS * MS_PER_SECOND;
const HOOK_EVENT_ARG = 2;

function eventCwd(cwd: unknown): string {
  return resolve(typeof cwd === 'string' && cwd ? cwd : process.cwd());
}

export function editedPaths(evt: CodexEvent): string[] {
  const input = evt.tool_input;
  const fields = isRecord(input) ? input : undefined;
  const candidates: unknown[] = [];
  const filePath = fields?.file_path;
  if (filePath) candidates.push(filePath);
  if (evt.tool_name === 'apply_patch') {
    const patch = typeof input === 'string' ? input : fields?.command ?? fields?.input ?? fields?.patch;
    if (typeof patch !== 'string' || !patch.startsWith('*** Begin Patch')) throw new Error('unrecognized apply_patch payload; run lint/check explicitly');
    for (const [, path] of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)\r?$/gm)) {
      if (path === undefined) throw new Error('editedPaths: expected a path capture');
      candidates.push(path.replace(/\r$/, ''));
    }
  }
  if (!candidates.every((candidatePath: unknown) => typeof candidatePath === 'string') || candidates.some((candidatePath: string) => candidatePath.includes('\0'))) throw new Error('invalid edited path');
  const cwd = eventCwd(evt.cwd);
  return [...new Set(candidates.map((candidatePath: string) => resolve(cwd, candidatePath)))];
}

function hasUsableVault(cwd: string): boolean {
  try { return hasVaultContent(resolveVault({ cwd }).path); } catch { return false; }
}

export function adaptCodex(event: unknown, evt: CodexEvent, { invoke, now = Date.now }: AdapterOptions = {}): unknown {
  // Keep the original event for comparisons and output, and preserve the property-key lookup.
  const eventName = typeof event === 'string' ? event : String(event);
  const handler = Object.entries(HANDLERS).find(([name]: [string, string]) => name === eventName)?.[1];
  const file = event === 'Dependencies' ? join(ROOT, 'scripts/deps.mjs') : handler && join(ROOT, 'hooks', handler);
  if (!file) throw new Error(`unknown hook event: ${event}`);
  const cwd = eventCwd(evt.cwd);
  const messages: string[] = [], context: string[] = [];
  const start = now();
  const editWait = event === 'PostToolUse' ? hookLockWait() : undefined;
  const call: InvokeHook = invoke ?? ((file, payload, timeout, waitMs) => {
    const env = waitMs === undefined ? process.env : { ...process.env, RESEARCH_VAULT_LOCK_WAIT_MS: String(waitMs) };
    const result = spawnSync(process.execPath, [file, ...(event === 'Dependencies' ? ['--hook'] : [])], { input: JSON.stringify(payload), encoding: 'utf8', cwd, env, timeout, maxBuffer: MIB });
    if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr || 'hook handler failed');
    return result.stdout.trim();
  });
  let payloads = [{ ...evt, cwd }];
  if (event === 'PostToolUse' || event === 'Dependencies') {
    const paths = editedPaths(evt);
    if (!paths.length) return { systemMessage: 'research-vault: no edited paths supplied; run lint/check explicitly.' };
    const hit = findProjectConfig(cwd);
    const project = hit ? dirname(hit.path) : cwd;
    const vault = resolveVault({ cwd }).path;
    if (paths.some((editedPath: string) => !isInside(project, editedPath) && !isInside(vault, editedPath))) throw new Error('edited path escapes project and vault');
    payloads = paths.map((file_path: string) => ({ ...evt, cwd, tool_name: 'Write', tool_input: { file_path } }));
  }
  for (const payload of payloads) {
    const elapsed = now() - start;
    const remaining = HOOK_BUDGET_MS - elapsed;
    if (remaining <= 0) throw new Error('hook time budget exhausted; run lint/check explicitly');
    const waitMs = editWait === undefined ? undefined : Math.min(editWait, Math.max(0, LOCK_WAIT_MS - elapsed));
    const output = call(file, payload, remaining, waitMs);
    if (!output) continue;
    let data: unknown;
    try { data = parseJson(output); } catch {
      if (event === 'SessionStart') context.push(output);
      else throw new Error('invalid hook output');
      continue;
    }
    if (event === 'Stop') return data;
    if (!isRecord(data)) {
      if (event === 'SessionStart' && data !== null) continue;
      throw new Error('invalid hook output');
    }
    const { systemMessage, hookSpecificOutput } = data;
    if (typeof systemMessage === 'string' && systemMessage) messages.push(systemMessage);
    const additionalContext = isRecord(hookSpecificOutput) ? hookSpecificOutput.additionalContext : undefined;
    if (typeof additionalContext === 'string' && additionalContext) context.push(additionalContext);
  }
  if (event === 'SessionStart' && hasUsableVault(cwd)) context.push('research-vault (Codex): search the vault explicitly before web research; hosted web search may not invoke local hooks. Read the bound vault AGENTS.md before writing.');
  return {
    ...(messages.length ? { systemMessage: messages.join('\n') } : {}),
    ...(context.length ? { hookSpecificOutput: { hookEventName: event === 'Dependencies' ? 'PostToolUse' : event, additionalContext: [...new Set(context)].join('\n') } } : {}),
  };
}

// Entry point for this adapter, called by the guard below when started directly and by the launcher after conversion.
export function main(): void {
  try {
    const evt = parseJson(readFileSync(0, 'utf8') || '{}');
    if (!isRecord(evt)) throw new Error('hook input is not a JSON object');
    console.log(JSON.stringify(adaptCodex(process.argv[HOOK_EVENT_ARG] || evt.hook_event_name, evt)));
  } catch (err) {
    const message = err instanceof Error || isRecord(err) ? err.message : undefined;
    console.log(JSON.stringify({ systemMessage: `research-vault Codex hook skipped: ${message}` }));
  }
}

type CodexEvent = Record<string, unknown>;
type HookPayload = CodexEvent & { cwd: string };
type InvokeHook = (file: string, payload: HookPayload, timeout: number, waitMs?: number) => string;
type AdapterOptions = { invoke?: InvokeHook; now?: () => number };
