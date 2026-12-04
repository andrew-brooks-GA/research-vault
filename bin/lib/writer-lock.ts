import { existsSync, mkdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { assertInsideVault } from './containment.ts';
import { writeAtomic } from './fsutil.ts';
import { errorCode } from './unknowns.ts';
import { JSON_INDENT } from './units.ts';

const LOCK_MODE = 0o700;
const OWNER_MODE = 0o600;
export const captureOperationsFolder = (vault: string) => join(vault, '.capture-operations');

type LockFailure = { stage: 'directory' | 'path' | 'mkdir' | 'owner'; error: unknown; lock: string; ownerless?: boolean };

export function takeWriterLock(vault: string, operationId: string, clock: Date, beforeOwner?: () => void):
  LockFailure | { lock: string; release: () => void; stage?: undefined } {
  const dir = captureOperationsFolder(vault);
  const lock = join(dir, 'writer.lock');
  const owner = join(lock, 'owner.json');
  try {
    assertInsideVault(vault, dir);
    mkdirSync(dir, { recursive: true, mode: LOCK_MODE });
  } catch (error) { return { stage: 'directory', error, lock }; }
  try { assertInsideVault(vault, lock); }
  catch (error) { return { stage: 'path', error, lock }; }
  try { mkdirSync(lock, { mode: LOCK_MODE }); }
  catch (error) {
    return { stage: 'mkdir', error, lock, ownerless: errorCode(error) === 'EEXIST' && !existsSync(owner) };
  }
  // A process killed while it holds the lock leaves it for explicit recovery.
  const release = () => {
    try { assertInsideVault(vault, owner); unlinkSync(owner); } catch {}
    try { assertInsideVault(vault, lock); rmdirSync(lock); } catch {}
  };
  try {
    beforeOwner?.();
    const data = { operationId, pid: process.pid, vault, started: clock.toISOString() };
    writeAtomic(owner, JSON.stringify(data, null, JSON_INDENT) + '\n', { vaultPath: vault, mode: OWNER_MODE });
  } catch (error) {
    release();
    return { stage: 'owner', error, lock };
  }
  return { lock, release };
}
