import { readFileSync, statSync } from 'node:fs';
import { errorCode, isRecord } from './unknowns.ts';

export type ProcessIdentity = { boot: string; namespaces: string; startTicks: string };

const BOOT_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const NAMESPACES_PATTERN = /^pid:\d{1,20}:\d{1,20}(?: time:\d{1,20}:\d{1,20})?$/;
const TICKS_PATTERN = /^(?:0|[1-9]\d{0,19})$/;
const START_TICKS_AFTER_COMMAND = 19;

export function isProcessIdentity(value: unknown): value is ProcessIdentity {
  return isRecord(value)
    && typeof value.boot === 'string' && BOOT_PATTERN.test(value.boot)
    && typeof value.namespaces === 'string' && NAMESPACES_PATTERN.test(value.namespaces)
    && typeof value.startTicks === 'string' && TICKS_PATTERN.test(value.startTicks);
}

function namespaceId(kind: 'pid' | 'time'): string {
  const { dev, ino } = statSync('/proc/self/ns/' + kind, { bigint: true });
  return `${kind}:${dev}:${ino}`;
}

function startTicks(pid: number | 'self'): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = stat.lastIndexOf(')');
    const expectedPid = pid === 'self' ? process.pid : pid;
    if (!stat.startsWith(expectedPid + ' (') || end === -1 || stat[end + 1] !== ' ') return undefined;
    const ticks = stat.slice(end + 1).trim().split(/\s+/)[START_TICKS_AFTER_COMMAND];
    return ticks !== undefined && TICKS_PATTERN.test(ticks) ? ticks : undefined;
  } catch { return undefined; }
}

export function processIdentity(): ProcessIdentity | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const status = readFileSync('/proc/self/status', 'utf8');
    const pids = /^NSpid:[ \t]*([^\r\n]*)/m.exec(status)?.[1]?.trim();
    if (pids !== String(process.pid)) return undefined;
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    let namespaces = namespaceId('pid');
    try { namespaces += ' ' + namespaceId('time'); }
    catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
    const identity = { boot, namespaces, startTicks: startTicks('self') };
    return isProcessIdentity(identity) ? identity : undefined;
  } catch { return undefined; }
}

export function presence(pid: number): 'absent' | 'present' | 'unknown' {
  try { process.kill(pid, 0); return 'present'; }
  catch (error) {
    if (errorCode(error) === 'ESRCH') return 'absent';
    if (errorCode(error) === 'EPERM') return 'present';
    return 'unknown';
  }
}

export function recordedProcess(pid: number, recorded: ProcessIdentity): 'ended' | 'running' | 'elsewhere' | 'unknown' {
  const local = processIdentity();
  if (!local) return 'unknown';
  if (local.boot !== recorded.boot || local.namespaces !== recorded.namespaces) return 'elsewhere';
  const state = presence(pid);
  if (state === 'absent') return 'ended';
  if (state === 'unknown') return 'unknown';
  const ticks = startTicks(pid);
  if (ticks === undefined) return 'unknown';
  return ticks === recorded.startTicks ? 'running' : 'ended';
}
