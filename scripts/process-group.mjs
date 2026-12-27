import { setTimeout as delay } from 'node:timers/promises';

const POLL_MS = 25;

export function signalGroup(child, signal) {
  if (!child.pid) return false;
  try {
    // Windows has no POSIX process groups: only the child itself is ended.
    if (process.platform === 'win32') {
      return signal === 0 ? child.exitCode === null && child.signalCode === null : child.kill(signal);
    }
    process.kill(-child.pid, signal);
    return true;
  } catch (error) {
    // macOS can report EPERM for a group holding only ended processes.
    if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
    return false;
  }
}

export async function stopGroup(child, { signal, graceMs }) {
  signalGroup(child, signal);
  const until = Date.now() + graceMs;
  do {
    await delay(POLL_MS);
  } while (signalGroup(child, 0) && Date.now() < until);
  signalGroup(child, 'SIGKILL');
}
