// Join the claims gate's ledger, draft formats, evidence, file selection and recorder.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertInsideVault, compareContainment } from './containment.ts';
import { codeProvider, pinProblem, readVersions } from './codelinks.ts';
import { excerptPrints } from './excerpt.ts';
import { noExtraDirectoryExclusion } from './files.ts';
import { isExcerptMap, isPassingRow, legacyGateDecision } from './gate-decision.ts';
import type { GateSnapshot } from './gate-decision.ts';
import { createGateEvidence } from './gate-evidence.ts';
import type { EvidenceUnit } from './gate-evidence.ts';
import { createGateFiles } from './gate-files.ts';
import type { GateFileSetup, GateOptions, GateStatus } from './gate-files.ts';
import { contentHash, cutDraft, draftStateFor, hashUnits, withReviewHash } from './gate-format.ts';
import type { CodeLanguage, DraftState, GateCut, GateFormatProvider, UnitHashes } from './gate-format.ts';
import { claimsRows, installedReviewerHashes, ledgerRoot, ledgerRows, readLedgerState, relativeFile, reviewerHash } from './gate-ledger.ts';
import type { ReadLedger } from './gate-ledger.ts';
import { markdownProvider } from './gate-markdown.ts';
import { createGateRecorder } from './gate-record.ts';
import { renderChangedUnits as renderUnits } from './gate-render.ts';
import { pinEvidencePrints } from './pin-evidence.ts';
import type { PinEvidencePrints } from './pin-evidence.ts';
import { isRecord } from './unknowns.ts';
import { gateDecision } from './gate-state.ts';

export type GateSetup = {
  providers: readonly GateFormatProvider[];
  acceptsLegacyWholePass: (page: string) => boolean;
  files: GateFileSetup;
  logFolder: (page: string) => string | null;
  dependencies: {
    referencedImages: (page: string) => string[];
    referencedScripts: (page: string) => string[];
    taskFile: (page: string) => string | null;
    pageDeps: (text: string, page: string) => string[];
  };
};

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function createGate(setup: GateSetup) {
  const { acceptsLegacyWholePass, files } = setup;
  const { ledgerKeyAlias } = files;
  const { referencedImages, referencedScripts, taskFile } = setup.dependencies;

  function ledgerKey(repoRoot: string, filePath: string): string {
    return relativeFile(repoRoot, ledgerKeyAlias(resolve(repoRoot, filePath)));
  }

  function draftCut(content: string | Buffer, page: string | null, language: CodeLanguage | null = null): GateCut {
    const text = typeof content === 'string' ? content : content.toString('utf8');
    return cutDraft(setup.providers, { text, page, language });
  }

  function unitHashes(content: string | Buffer, lang: CodeLanguage | null = null, page: string | null = null): UnitHashes {
    return hashUnits(draftCut(content, page, lang).units);
  }

  function hasRecordedPass(repoRoot: string, filePath: string, sha256: string, run: string, reviewer: string): boolean {
    const file = ledgerKey(repoRoot, filePath);
    return ledgerRows(repoRoot).some(row =>
      isPassingRow(row, file, [reviewer]) && row.sha256 === sha256 && row.run === run && row.reviewer === reviewer);
  }

  function buildSnapshot(repoRoot: string | null, page: string, content: Buffer, cut: GateCut, versions: GateSnapshot['versions'], vaultPath?: string, printPin: PinEvidencePrints = vaultPath === undefined ? () => null : pinEvidencePrints(vaultPath), ledger: ReadLedger = readLedgerState): GateSnapshot & { damaged: number | undefined } {
    const file = repoRoot === null ? page : ledgerKey(repoRoot, page);
    const { rows, damaged } = repoRoot === null ? { rows: [], damaged: undefined } : claimsRows(ledger(repoRoot), file);
    const reviewerHashes = installedReviewerHashes();
    const excerptIds = new Set<string>();
    for (const row of rows) {
      if (!isPassingRow(row, file, reviewerHashes) || !isExcerptMap(row.excerpts)) continue;
      for (const held of Object.values(row.excerpts)) {
        for (const id of Object.keys(held)) excerptIds.add(id);
      }
    }
    const print = excerptPrints(vaultPath);
    const prints = new Map([...excerptIds].map(id => [id, print(id)]));
    const units = cut.units.map(({ id, hashInput, invalidatesExactPass, shipped, pins }) => ({
      id, hash: contentHash(hashInput), invalidatesExactPass, shipped: Boolean(shipped), ...(pins && { pins }),
    }));
    const pinIds = new Set(units.flatMap(unit => (unit.pins ?? []).map(pin => pin.id)));
    const pinEvidence = new Map([...pinIds].map(id => [id, printPin(id)]));
    return { file, sha256: contentHash(content), units, rows, damaged, reviewerHashes, excerptPrints: prints,
      acceptsLegacyWholePass: acceptsLegacyWholePass(page), versions, pinEvidence };
  }

  function draftDecision(repoRoot: string, filePath: string, opts?: GateOptions | null, printPin?: PinEvidencePrints, now = opts?.now ?? new Date()) {
    const page = resolve(repoRoot, filePath);
    if (opts?.vaultPath && compareContainment(opts.vaultPath, page, undefined, null)) assertInsideVault(opts.vaultPath, page);
    const content = opts?.content ?? readFileSync(page);
    const code = opts?.code === undefined ? workingCodeContext(repoRoot, page, opts) : opts.code;
    const cut = draftCut(content, page, code?.lang);
    const snapshot = buildSnapshot(repoRoot, page, content, cut, code?.versions ?? null, opts?.vaultPath, printPin, opts?.ledger);
    const evidence = readUnitEvidence(content.toString('utf8'), cut, opts?.vaultPath, now, code);
    const entryPrints = new Map<string, string | null>();
    for (const row of snapshot.rows) {
      if (!isRecord(row.judged)) continue;
      for (const judgment of Object.values(row.judged)) {
        if (!isRecord(judgment) || !Array.isArray(judgment.entries)) continue;
        for (const entry of judgment.entries) {
          if (isRecord(entry) && typeof entry.id === 'string') entryPrints.set(entry.id, evidence.fingerprint(entry.id));
        }
      }
    }
    const evidenceForUnit = (unit: string, extra: readonly string[]) => {
      const { ids, uncovered } = evidence.list([unit], extra);
      const pins = cut.units.find(item => item.id === unit)?.pins ?? [];
      return {
        entries: ids.flatMap(id => {
          const print = evidence.fingerprint(id);
          return print === null ? [] : [{ id, print }];
        }),
        uncovered,
        pins: pins.map(pin => ({ ...pin, evidence: snapshot.pinEvidence.get(pin.id) ?? null })),
      };
    };
    const { decision, reduced } = gateDecision(snapshot, {
      ...snapshot, cut, reviewer: reviewerHash(), entryPrints, basis: evidence.basis, evidence: evidenceForUnit,
    }, pinProblem);
    return { content, cut, snapshot, decision, reduced, evidence, evidenceForUnit };
  }

  function draftReview(repoRoot: string, filePath: string, opts: GateOptions, printPin: PinEvidencePrints, now: Date) {
    const review = draftDecision(repoRoot, filePath, opts, printPin, now);
    const { snapshot } = review;
    const units = Object.fromEntries(snapshot.units.map(({ id, hash }) => [id, hash]));
    return { ...review, state: withReviewHash({ sha256: snapshot.sha256, units }) };
  }

  function changedUnits(repoRoot: string, filePath: string, opts?: GateOptions | null): string[] {
    return draftDecision(repoRoot, filePath, opts).decision.units;
  }

  // What a claims row stores of the draft and the files beside it (its sha256 and its unit hashes, which hold the
  // images, scripts and requirements file), with `reviewHash`, the SHA-256 over exactly those: `gate evidence` prints
  // it and `gate record --expect` compares it, so a row is refused when anything it would store changed since.
  function draftState(repoRoot: string, filePath: string): DraftState {
    const page = resolve(repoRoot, filePath);
    const content = readFileSync(page);
    return draftStateFor(content, draftCut(content, page, codeLang(repoRoot, filePath)?.lang));
  }

  // `opts.content` stands in for the file on disk, and `opts.code` supplies the code context when already resolved.
  function gateStatus(repoRoot: string, filePath: string, opts?: GateOptions | null): GateStatus {
    const { snapshot: { file, sha256, damaged }, decision } = draftDecision(repoRoot, filePath, opts);
    const { approval, verdict, freshness, verification } = decision;
    const { ts, pending, reviewerChanged, ended } = approval;
    return {
      file, sha256, verdict, ts, units: verdict ? approval.units : decision.units, pending,
      ...(!verdict && damaged !== undefined && { damaged }),
      ...(reviewerChanged && { reviewerChanged }), ...(ended && { ended }),
      ...(approval.verdict !== verdict && { content: approval.verdict }),
      ...(freshness.length && { unfresh: freshness }), ...(verification.length && { unverified: verification }),
    };
  }

  // A PASS or MERIT for the file's current content, by gate status's rule and the ledger ledgerRoot finds;
  // false when no ledger resolves or the file cannot be read. `teach next` and `teach export` ask this.
  function hasVerdict(file: string, vaultPath: string, workspaceDir?: string | null, { ledger }: GateOptions = {}): boolean {
    try {
      const opts = { workspaceDir, vaultPath, ...(ledger && { ledger }) };
      const root = ledgerRoot(file, vaultPath, opts);
      return Boolean(root && gateStatus(root, file, opts).verdict);
    } catch { return false; }
  }

  function unitEvidence(file: string, vaultPath: string, now: Date) {
    const text = readFileSync(file, 'utf8');
    return readUnitEvidence(text, draftCut(text, file), vaultPath, now);
  }

  const { evidenceFor, missingEvidence, unitEvidence: readUnitEvidence } = createGateEvidence({
    pluginRoot: PLUGIN_ROOT, draftCut, isCode: (root, file) => Boolean(codeLang(root, file)),
    decisionForCode: (page, bytes, code, vaultPath) => legacyGateDecision(
      buildSnapshot(ledgerRoot(page, vaultPath), page, bytes, draftCut(bytes, page, code.lang), code.versions, vaultPath), pinProblem),
  });
  const { codeLang, findWorkspaces, gatedFiles, stagedGates, workingCodeContext } = createGateFiles({
    pluginRoot: PLUGIN_ROOT, files, pageDeps: (text, page) => setup.dependencies.pageDeps(text, page), ledgerKey, gateStatus, missingEvidence,
  });
  function recordContext(repoRoot: string, filePath: string) {
    const language = codeLang(repoRoot, filePath);
    return {
      logFolder: setup.logFolder?.(filePath) ?? null,
      code: () => language && { lang: language.lang, versions: readVersions(language.cfg, language.codeRoot) },
    };
  }
  const { record, recordRunPass } = createGateRecorder({ draftReview, evidenceFor, ledgerKey, workingCodeContext, recordContext });

  function renderChangedUnits(repoRoot: string, filePath: string, changed: readonly string[], units?: EvidenceUnit[]): string {
    return renderUnits(() => ledgerKey(repoRoot, filePath), changed, units);
  }

  return {
    changedUnits, codeLang, draftCut, draftDecision, draftReview, draftState, evidenceFor, findWorkspaces, gatedFiles, gateStatus, hasRecordedPass, workingCodeContext,
    hasVerdict, ledgerKey, missingEvidence, record, recordContext, recordRunPass, referencedImages, referencedScripts,
    renderChangedUnits, stagedGates, taskFile, unitEvidence, unitHashes,
  };
}

const noFiles = (): string[] => [];
const coreSetup: GateSetup = {
  providers: [codeProvider, markdownProvider],
  acceptsLegacyWholePass: () => false,
  logFolder: () => null,
  files: {
    isSkippedDirectory: noExtraDirectoryExclusion,
    ledgerKeyAlias: (path) => path,
    workspace: { find: noFiles, globs: [] },
  },
  dependencies: {
    referencedImages: noFiles,
    referencedScripts: noFiles,
    taskFile: () => null,
    pageDeps: noFiles,
  },
};
export const coreGate = createGate(coreSetup);
