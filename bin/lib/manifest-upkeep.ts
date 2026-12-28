import { buildManifest } from './manifest.ts';
import { rebuildManifest } from './manifest-stamp.ts';
import type { HeldVault } from './writer-lock.ts';

export type ManifestUpkeep = { before: (vault: HeldVault) => void; wrote: (vault: HeldVault) => void };

export function manifestPerWrite(now: Date): ManifestUpkeep {
  return {
    before: vault => { buildManifest(vault, now); },
    wrote: vault => rebuildManifest(vault, now),
  };
}

export type ManifestCheckpoint = ManifestUpkeep & { publish: (vault: HeldVault) => void };

export function manifestCheckpoint(now: Date): ManifestCheckpoint {
  let scanned = false;
  let due = false;
  return {
    before(vault) {
      if (scanned) return;
      buildManifest(vault, now);
      scanned = true;
    },
    wrote() { due = true; },
    publish(vault) {
      if (!due) return;
      rebuildManifest(vault, now);
      due = false;
    },
  };
}
