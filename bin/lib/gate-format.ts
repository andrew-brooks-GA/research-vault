export type CodeLanguage = { comment: RegExp; decl: RegExp };

export type GateDraft = { text: string; page: string | null; language: CodeLanguage | null };
export type GatePin = { id: string; key: string; version: string };
export type GateUnit = {
  id: string;
  hashInput: string | Buffer;
  invalidatesExactPass: 'always' | 'whenPreviouslyHashed' | 'never';
  shipped?: true;
  pins?: readonly GatePin[];
};
export type GateRange = { unit: string; start: number; end: number; row?: true; skippedWhenUncited?: true };
export type GateCut = {
  units: readonly GateUnit[];
  ranges: readonly GateRange[];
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
