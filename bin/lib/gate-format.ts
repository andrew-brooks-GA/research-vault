import { sha256Hex } from './hash.ts';

export type CodeLanguage = { comment: RegExp; decl: RegExp };

export type GateDraft = { text: string; page: string | null; language: CodeLanguage | null };
export type GatePin = { id: string; key: string; version: string };
export type GateUnit = {
  id: string;
  hashInput: string | Buffer;
  invalidatesExactPass: 'always' | 'whenPreviouslyHashed' | 'never';
  shipped?: true;
  pins?: readonly GatePin[];
  earlier?: { hashInput: string; section: string; enclosing: readonly string[]; tables: number };
};
export type GateRange = { unit: string; start: number; end: number; row?: true; skippedWhenUncited?: true };
export type GateCut = {
  units: readonly GateUnit[];
  ranges: readonly GateRange[];
  markdown?: true;
  evidenceImages?: readonly { path: string; bytes: Buffer }[];
};
export type GateFormatProvider = (draft: GateDraft) => GateCut | undefined;

export function findFormatCut(providers: readonly GateFormatProvider[], draft: GateDraft): GateCut | undefined {
  for (const provider of providers) {
    const cut = provider(draft);
    if (cut !== undefined) return cut;
  }
  return undefined;
}

export function cutDraft(providers: readonly GateFormatProvider[], draft: GateDraft): GateCut {
  return findFormatCut(providers, draft) ?? {
    units: [{ id: 'all', hashInput: draft.text, invalidatesExactPass: 'never' }],
    ranges: [],
  };
}

// Raw bytes (a Buffer) or a string; a string hashes as its UTF-8 encoding.
export function contentHash(data: string | Buffer): string { return sha256Hex(data); }

export type UnitHashes = Record<string, string>;
export type DraftState = { sha256: string; units: UnitHashes; reviewHash: string };
export function hashUnits(units: readonly GateUnit[]): UnitHashes {
  return Object.fromEntries(units.map(({ id, hashInput }) => [id, contentHash(hashInput)]));
}

export function withReviewHash(state: Omit<DraftState, 'reviewHash'>): DraftState {
  return { ...state, reviewHash: contentHash(JSON.stringify(state)) };
}

export function draftStateFor(content: Buffer, cut: GateCut): DraftState {
  return withReviewHash({ sha256: contentHash(content), units: hashUnits(cut.units) });
}
