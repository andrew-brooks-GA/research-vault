// The detached process sees EOF on its private pipe when the parent exits, even in spawnSync.
import { spawn } from 'node:child_process';

export function onParentExit(cleanup: string, args: readonly string[]): () => void {
  const script = `process.stdin.resume().on('end', () => { ${cleanup} });`;
  const guard = spawn(process.execPath, ['-e', script, ...args], { detached: true, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  guard.on('error', () => { /* The caller still tries its own cleanup. */ });
  return () => { guard.kill(); };
}
