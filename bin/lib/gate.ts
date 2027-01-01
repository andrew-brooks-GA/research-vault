// Join the claims gate's ledger, draft formats, evidence, file selection and recorder.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertInsideVault, compareContainment, isInside, realLocation } from './containment.ts';
import { codeProvider, pinProblem, readVersions } from './codelinks.ts';
import { excerptPrints } from './excerpt.ts';
import { isExcerptMap, isPassingRow, legacyGateDecision, passing } from './gate-decision.ts';
import type { GateSnapshot } from './gate-decision.ts';
import { createGateEvidence, pinPrints, vaultReplayView } from './gate-evidence.ts';
import type { EvidenceUnit, UnitEvidence } from './gate-evidence.ts';
import { createGateFiles } from './gate-files.ts';
import { evidenceFilePaths, readEvidenceFiles, withEvidenceFiles } from './evidence-files.ts';
import { loadSchema } from './schema.ts';
import type { GateFileSetup, GateOptions, GateStatus } from './gate-files.ts';
import { contentHash, cutDraft, draftStateFor, hashUnits, withReviewHash } from './gate-format.ts';
import { PASS } from './gate-contract.ts';
import type { CodeLanguage, GateCut, GateFormatProvider, SupersededBasis } from './gate-contract.ts';
import type { DraftState, UnitHashes } from './gate-format.ts';
import { claimsRows, installedReviewerHashes, ledgerRoot, ledgerRows, readLedgerState, relativeFile, runReviewerHash } from './gate-ledger.ts';
import type { ReadLedger } from './gate-ledger.ts';
import { markdownProvider } from './gate-markdown.ts';
import { createGateRecorder } from './gate-record.ts';
import { renderChangedUnits as renderUnits } from './gate-render.ts';
import { isRecord } from './unknowns.ts';
import { chargeReplayRows, replayBudget, REPLAY_LIMIT, STOP_REPLAY_LIMIT } from './gate-work.ts';
import type { ChargeReplay } from './gate-work.ts';
import { gateDecision, noReplay, snapshotUnits } from './gate-state.ts';

export type GateSetup = {
  providers: readonly GateFormatProvider[];
  acceptsLegacyWholePass: (page: string) => boolean;
  files: GateFileSetup;
  logFolder: (page: string) => string | null;
  dependencies: {
    referencedImages: (page: string) => string[];
    referencedScripts: (page: string) => string[];
    pageDeps: (text: string, page: string) => string[];
  };
};

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function snapshotState({ sha256, units }: Pick<GateSnapshot, 'sha256' | 'units'>): DraftState {
  return withReviewHash({ sha256, units: Object.fromEntries(units.map(({ id, hash }) => [id, hash])) });
}

export function createGate(setup: GateSetup) {
  const { acceptsLegacyWholePass, files } = setup;
  const { referencedImages, referencedScripts } = setup.dependencies;

  function ledgerKey(repoRoot: string, filePath: string): string {
    return relativeFile(repoRoot, resolve(repoRoot, filePath));
  }

  function draftCut(content: string | Buffer, page: string | null, language: CodeLanguage | null = null, vaultPath?: string): GateCut {
    const text = typeof content === 'string' ? content : content.toString('utf8');
    const cut = cutDraft(setup.providers, { text, page, language });
    if (!page || language) return cut;
    const named = readEvidenceFiles(text, page, vaultPath, loadSchema(PLUGIN_ROOT),
      (root, config) => gatedDraftRule(root, vaultPath ?? page, config));
    return named ? withEvidenceFiles(cut, text, named) : cut;
  }

  function unitHashes(content: string | Buffer, lang: CodeLanguage | null = null, page: string | null = null): UnitHashes {
    return hashUnits(draftCut(content, page, lang).units);
  }

  function hasRecordedPass(repoRoot: string, filePath: string, sha256: string, run: string, reviewer: string): boolean {
    const file = ledgerKey(repoRoot, filePath);
    return ledgerRows(repoRoot).some(row =>
      isPassingRow(row, file, [reviewer]) && row.sha256 === sha256 && row.run === run && row.reviewer === reviewer);
  }

  function buildSnapshot(repoRoot: string | null, page: string, content: Buffer, cut: GateCut, versions: GateSnapshot['versions'], vaultPath?: string, ledger: ReadLedger = readLedgerState, evidence?: UnitEvidence, charge?: ChargeReplay, vaultView?: ReturnType<typeof vaultReplayView>): GateSnapshot & { damaged: number | undefined } {
    const file = repoRoot === null ? page : ledgerKey(repoRoot, page);
    const { rows, damaged } = repoRoot === null ? { rows: [], damaged: undefined } : claimsRows(ledger(repoRoot), file, charge);
    if (charge) chargeReplayRows(rows, charge);
    const reviewerHashes = installedReviewerHashes();
    const excerptIds = new Set<string>();
    for (const row of rows) {
      if (!isPassingRow(row, file, reviewerHashes) || !isExcerptMap(row.excerpts)) continue;
      for (const held of Object.values(row.excerpts)) {
        for (const id of Object.keys(held)) excerptIds.add(id);
      }
    }
    const print = excerptPrints(vaultPath);
    const prints = new Map([...excerptIds].map(id => [id, evidence ? evidence.printExcerpt(id, charge) : print(id)]));
    const units = snapshotUnits(cut.units, charge);
    const pinIds = new Set(units.flatMap(unit => (unit.pins ?? []).map(pin => pin.id)));
    const printPin = vaultPath === undefined ? () => null : pinPrints(vaultPath, vaultView, charge);
    const pinEvidence = new Map([...pinIds].map(id => [id, evidence ? evidence.printPin(id, charge) : printPin(id)]));
    return { file, sha256: contentHash(content), units, rows, damaged, reviewerHashes, excerptPrints: prints,
      acceptsLegacyWholePass: acceptsLegacyWholePass(page), versions, pinEvidence };
  }

  function draftDecision(repoRoot: string, filePath: string, opts?: GateOptions | null, round = false) {
    const page = resolve(repoRoot, filePath);
    if (opts?.vaultPath && compareContainment(opts.vaultPath, page, undefined, null)) assertInsideVault(opts.vaultPath, page);
    const content = opts?.content ?? readFileSync(page);
    const code = opts?.code === undefined ? workingCodeContext(repoRoot, page, opts) : opts.code;
    const cut = draftCut(content, page, code?.lang, opts?.vaultPath);
    const charge = replayBudget(opts?.chargeReplay);
    const vaultView = opts?.vaultPath === undefined ? undefined : vaultReplayView(opts.vaultPath, opts.vaultViews);
    const evidence = readUnitEvidence(content.toString('utf8'), cut, opts?.vaultPath, opts?.now ?? new Date(), code, vaultView, charge);
    const unitPins = new Map(cut.units.map(({ id, pins }) => [id, pins ?? []]));
    const replay = () => {
      charge(1);
      const snapshot = buildSnapshot(repoRoot, page, content, cut, code?.versions ?? null, opts?.vaultPath, opts?.ledger,
        round ? evidence : undefined, charge, vaultView);
      const entryPrints = new Map<string, string | null>();
      for (const row of snapshot.rows) {
        if (!isRecord(row.judged)) continue;
        for (const judgment of Object.values(row.judged)) {
          if (!isRecord(judgment) || !Array.isArray(judgment.entries)) continue;
          for (const entry of judgment.entries) {
            if (isRecord(entry) && typeof entry.id === 'string' && !entryPrints.has(entry.id)) {
              entryPrints.set(entry.id, evidence.fingerprint(entry.id, charge));
            }
          }
        }
      }
      const evidenceForUnit = (unit: string, extra: readonly string[], visit?: ChargeReplay) => {
        const { ids, uncovered } = evidence.list([unit], extra, visit);
        const pins = unitPins.get(unit) ?? [];
        visit?.(ids.length + uncovered.length + pins.length);
        return {
          entries: ids.flatMap(id => {
            const print = evidence.fingerprint(id, visit);
            return print === null ? [] : [{ id, print }];
          }),
          uncovered,
          pins: pins.map(pin => ({ ...pin, evidence: snapshot.pinEvidence.get(pin.id) ?? null })),
        };
      };
      const result = gateDecision({
        ...snapshot, cut, reviewer: snapshot.reviewerHashes[0] ?? null, entryPrints, basis: evidence.basis, evidence: evidenceForUnit, checkDeferral: round,
        supersededBasis: evidence.supersededBasis, supersededSince: evidence.supersededSince,
      }, pinProblem, charge);
      const superseded = new Map<string, SupersededBasis>();
      for (const [unit, ids] of result.reduced.supersededApprovals) for (const id of ids) {
        const found = superseded.get(id);
        if (found) found.units.push(unit);
        else superseded.set(id, { id, units: [unit], superseded_by: evidence.supersededEntry(id)?.superseded_by ?? null });
      }
      return { snapshot, ...result, sharedReplayLimited: false, evidenceForUnit, superseded: [...superseded.values()] };
    };
    try {
      return { content, cut, evidence, ...replay() };
    } catch (error) {
      if (error !== REPLAY_LIMIT && error !== STOP_REPLAY_LIMIT) throw error;
      const file = ledgerKey(repoRoot, page);
      const snapshot = { ...buildSnapshot(null, page, content, { ...cut, units: [] }, null), file,
        units: cut.units.map(({ id, shipped, invalidatesExactPass }) =>
          ({ id, hash: '', shipped: Boolean(shipped), invalidatesExactPass })),
      };
      return { content, cut, snapshot, evidence, ...noReplay(snapshot.units),
        sharedReplayLimited: error === STOP_REPLAY_LIMIT, superseded: [], evidenceForUnit: () => ({ entries: [], uncovered: [], pins: [] }) };
    }
  }

  function draftReview(repoRoot: string, filePath: string, opts: GateOptions) {
    const review = draftDecision(repoRoot, filePath, opts, true);
    return { ...review, state: snapshotState(review.snapshot) };
  }

  function changedUnits(repoRoot: string, filePath: string, opts?: GateOptions | null): string[] {
    return draftDecision(repoRoot, filePath, opts).decision.units;
  }

  // What a claims row stores of the draft and the files beside it (its sha256 and its unit hashes, which hold the
  // images and scripts), with `reviewHash`, the SHA-256 over exactly those.
  // The printed review hash is the round hash, which includes this draft state.
  function draftState(repoRoot: string, filePath: string): DraftState {
    const page = resolve(repoRoot, filePath);
    const content = readFileSync(page);
    return draftStateFor(content, draftCut(content, page, codeLang(repoRoot, filePath)?.lang));
  }

  function fileCauses(problems: readonly string[], approvedText: boolean) {
    const causes = problems.length ? problems : approvedText ? ['a repository file that the draft names may have changed since its approval'] : [];
    return causes.length ? { evidenceFiles: causes } : {};
  }

  // `opts.content` stands in for the file on disk, and `opts.code` supplies the code context when already resolved.
  function gateStatus(repoRoot: string, filePath: string, opts?: GateOptions | null): GateStatus {
    const { snapshot, cut: { evidenceFiles }, decision, replayLimited, sharedReplayLimited, superseded } = draftDecision(repoRoot, filePath, opts);
    const { file, sha256, damaged, rows } = snapshot;
    const { approval, verdict, freshness, verification } = decision;
    const { ts, pending, reviewerChanged, ended } = approval;
    const reviewHash = replayLimited ? sha256 : snapshotState(snapshot).reviewHash;
    return {
      file, sha256, reviewHash, verdict, ts, units: verdict ? approval.units : decision.units, pending,
      ...(!verdict && damaged !== undefined && { damaged }), ...(replayLimited && { replayLimited }),
      ...(reviewerChanged && { reviewerChanged }), ...(ended && { ended }),
      ...(!verdict && superseded.length && { superseded }),
      ...(!verdict && evidenceFiles && fileCauses(evidenceFiles.problems, rows.some(row => row.sha256 === sha256 && passing(row.verdict)))),
      ...(sharedReplayLimited && { sharedReplayLimited: true }),
      ...(approval.verdict !== verdict && { content: approval.verdict }),
      ...(freshness.length && { unfresh: freshness }), ...(verification.length && { unverified: verification }),
    };
  }

  function runApproval(file: string, vaultPath: string, sha256: string, opts: GateOptions): GateStatus | undefined {
    const realFile = realLocation(file), realVault = realLocation(vaultPath);
    if (!realFile || !realVault || !isInside(realVault, realFile)) return undefined;
    const root = ledgerRoot(realFile, realVault);
    const reviewer = runReviewerHash();
    if (!root || !reviewer) return undefined;
    const key = ledgerKey(root, realFile);
    const state = (opts.ledger ?? readLedgerState)(root);
    const rows = (state.byFile.get(key) ?? []).filter(({ row }) => !passing(row.verdict) ||
      (row.reviewer === reviewer && isPassingRow(row, key, [reviewer]) &&
        typeof row.run === 'string' && row.verdict === PASS && row.sha256 === sha256));
    if (!rows.some(({ row }) => row.verdict === PASS)) return undefined;
    const status = gateStatus(root, realFile, { ...opts, vaultPath: realVault,
      ledger: () => ({ ...state, byFile: new Map([[key, rows]]) }) });
    return status.sha256 === sha256 && (status.verdict === PASS || status.superseded?.length) ? status : undefined;
  }

  function unitEvidence(file: string, vaultPath: string, now: Date) {
    const text = readFileSync(file, 'utf8');
    const cut = draftCut(text, file, null, vaultPath);
    return { text, cut, evidence: readUnitEvidence(text, cut, vaultPath, now) };
  }

  const { evidenceFor, missingEvidence, unitEvidence: readUnitEvidence } = createGateEvidence({
    pluginRoot: PLUGIN_ROOT, draftCut, isCode: (root, file) => Boolean(codeLang(root, file)),
    decisionForCode: (page, bytes, code, vaultPath) => {
      const cut = draftCut(bytes, page, code.lang);
      const charge = replayBudget();
      try {
        const snapshot = buildSnapshot(ledgerRoot(page, vaultPath), page, bytes, cut, code.versions, vaultPath,
          undefined, undefined, charge);
        return legacyGateDecision(snapshot, pinProblem, charge);
      } catch (error) {
        if (error !== REPLAY_LIMIT) throw error;
        return noReplay(buildSnapshot(null, page, bytes, cut, null).units).decision;
      }
    },
  });
  const { codeLang, findWorkspaces, gatedDraftRule, gatedFiles, gatedSelections, stagedGates, workingCodeContext } = createGateFiles({
    pluginRoot: PLUGIN_ROOT, files, pageDeps: (text, page) => setup.dependencies.pageDeps(text, page), evidenceFilePaths, ledgerKey, gateStatus, missingEvidence,
  });
  function recordContext(repoRoot: string, filePath: string) {
    const language = codeLang(repoRoot, filePath);
    return {
      logFolder: setup.logFolder?.(filePath) ?? null,
      code: () => language && { lang: language.lang, versions: readVersions(language.cfg, language.codeRoot) },
    };
  }
  const { record, recordRunPass } = createGateRecorder({ draftReview, ledgerKey, workingCodeContext, recordContext });

  function renderChangedUnits(repoRoot: string, filePath: string, changed: readonly string[], units?: EvidenceUnit[]): string {
    return renderUnits(() => ledgerKey(repoRoot, filePath), changed, units);
  }

  return {
    changedUnits, codeLang, draftCut, draftDecision, draftReview, draftState, evidenceFor, findWorkspaces, gatedFiles, gatedSelections, gateStatus, hasRecordedPass, workingCodeContext,
    ledgerKey, missingEvidence, record, recordContext, recordRunPass, referencedImages, referencedScripts,
    renderChangedUnits, runApproval, stagedGates, unitEvidence, unitHashes,
  };
}

const noFiles = (): string[] => [];
const coreSetup: GateSetup = {
  providers: [codeProvider, markdownProvider],
  acceptsLegacyWholePass: () => false,
  logFolder: () => null,
  files: {
    workspace: { find: noFiles, globs: [] },
  },
  dependencies: {
    referencedImages: noFiles,
    referencedScripts: noFiles,
    pageDeps: noFiles,
  },
};
export const coreGate = createGate(coreSetup);
