import { buildManifest } from './manifest.ts';
import { rebuildManifest } from './manifest-stamp.ts';
import type { HeldVault } from './writer-lock.ts';

export type ManifestUpkeep = { before: (vault: HeldVault) => void; wrote: (vault: HeldVault, clock?: Date) => void };

export function manifestPerWrite(now: Date): ManifestUpkeep {
  return {
    before: vault => { buildManifest(vault, now); },
    wrote: vault => rebuildManifest(vault, now),
  };
}

export type ManifestCheckpoint = ManifestUpkeep & {
  rows: (vault: HeldVault) => ReturnType<typeof buildManifest>['entries'];
  publish: (vault: HeldVault) => void;
};

export function manifestCheckpoint(now: Date, pending = false): ManifestCheckpoint {
  let scanned = false;
  let due = pending;
  const rows = (vault: HeldVault) => {
    const { entries } = buildManifest(vault, now);
    scanned = true;
    return entries;
  };
  return {
    rows,
    before(vault) {
      if (!scanned) rows(vault);
    },
    wrote() { due = true; },
    publish(vault) {
      if (!due) return;
      rebuildManifest(vault, now);
      due = false;
    },
  };
}
