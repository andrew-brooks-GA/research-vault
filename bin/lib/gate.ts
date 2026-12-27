// Join the claims gate's ledger, draft formats, evidence, file selection and recorder.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codeProvider, pinProblem } from './codelinks.ts';
import { excerptPrints } from './excerpt.ts';
import type { ExcerptPrints } from './excerpt.ts';
import { noExtraDirectoryExclusion } from './files.ts';
import { endedUnits, gateDecision, isExcerptMap, isPassingRow } from './gate-decision.ts';
import type { GateSnapshot } from './gate-decision.ts';
import { createGateEvidence } from './gate-evidence.ts';
import type { EvidenceUnit } from './gate-evidence.ts';
import { createGateFiles } from './gate-files.ts';
import type { GateFileSetup, GateOptions, GateStatus } from './gate-files.ts';
import { contentHash, cutDraft, draftStateFor, hashUnits, withReviewHash } from './gate-format.ts';
import type { CodeLanguage, DraftState, GateCut, GateFormatProvider, UnitHashes } from './gate-format.ts';
import { claimsRows, installedReviewerHashes, ledgerRoot, ledgerRows, readLedgerState, relativeFile } from './gate-ledger.ts';
import type { LedgerRow, ReadLedger } from './gate-ledger.ts';
import { markdownProvider } from './gate-markdown.ts';
import { createGateRecorder } from './gate-record.ts';
import { renderChangedUnits as renderUnits } from './gate-render.ts';
import { pinEvidencePrints } from './pin-evidence.ts';
import type { PinEvidencePrints } from './pin-evidence.ts';
import { isRecord } from './unknowns.ts';

export type GateSetup = {
  providers: readonly GateFormatProvider[];
  acceptsLegacyWholePass: (page: string) => boolean;
  files: GateFileSetup;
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

  function draftDecision(repoRoot: string, filePath: string, opts?: GateOptions | null, printPin?: PinEvidencePrints) {
    const page = resolve(repoRoot, filePath);
    const content = opts?.content ?? readFileSync(page);
    const code = opts?.code === undefined ? workingCodeContext(repoRoot, page, opts) : opts.code;
    const cut = draftCut(content, page, code?.lang);
    const snapshot = buildSnapshot(repoRoot, page, content, cut, code?.versions ?? null, opts?.vaultPath, printPin, opts?.ledger);
    return { content, cut, snapshot, decision: gateDecision(snapshot, pinProblem) };
  }

  function draftReview(repoRoot: string, filePath: string, opts: GateOptions, printPin?: PinEvidencePrints) {
    const { content, cut, snapshot, decision } = draftDecision(repoRoot, filePath, opts, printPin);
    const units = Object.fromEntries(snapshot.units.map(({ id, hash }) => [id, hash]));
    return { content, cut, decision, state: withReviewHash({ sha256: snapshot.sha256, units }) };
  }

  // Units of the draft's current content that no PASS or MERIT row for this file has covered,
  // by unit id: the reviewer's worklist after an edit. `opts.content` (bytes) stands in for the file on disk.
  function changedUnits(repoRoot: string, filePath: string, opts?: GateOptions | null): string[] {
    return draftDecision(repoRoot, filePath, opts).decision.units;
  }

  // The excerpts the last standing passing row that covers a unit names for it: a row of that unit, or else of another with
  // the same text.
  function passedWith(repoRoot: string, filePath: string, unitId: string, unitHash: string, print: ExcerptPrints, ledger: ReadLedger = readLedgerState): Record<string, string> {
    const file = ledgerKey(repoRoot, filePath);
    const { rows } = claimsRows(ledger(repoRoot), file);
    const hashes = installedReviewerHashes();
    const passed = rows.filter((row: LedgerRow) => isPassingRow(row, file, hashes)).reverse().flatMap((row: LedgerRow) => {
      const ended = endedUnits(row, print);
      return Object.entries(isRecord(row.units) ? row.units : {}).filter(([unit, hash]: [string, unknown]) => hash === unitHash && !ended.has(unit))
        .map(([unit]: [string, unknown]) => ({ unit, held: (isExcerptMap(row.excerpts) ? row.excerpts[unit] : undefined) ?? {} }));
    });
    return (passed.find(({ unit }) => unit === unitId) ?? passed[0])?.held ?? {};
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

  const { evidenceFor, missingEvidence, unitEvidence } = createGateEvidence({
    pluginRoot: PLUGIN_ROOT, draftCut, isCode: (root, file) => Boolean(codeLang(root, file)),
    decisionForCode: (page, bytes, code, vaultPath) => gateDecision(
      buildSnapshot(ledgerRoot(page, vaultPath), page, bytes, draftCut(bytes, page, code.lang), code.versions, vaultPath), pinProblem),
  });
  const { codeLang, findWorkspaces, gatedFiles, stagedGates, workingCodeContext } = createGateFiles({
    pluginRoot: PLUGIN_ROOT, files, pageDeps: (text, page) => setup.dependencies.pageDeps(text, page), ledgerKey, gateStatus, missingEvidence,
  });
  const { recordVerdict, verdictRow } = createGateRecorder({ codeLang, draftCut, buildSnapshot, ledgerKey });

  function renderChangedUnits(repoRoot: string, filePath: string, changed: readonly string[], units?: EvidenceUnit[]): string {
    return renderUnits(() => ledgerKey(repoRoot, filePath), changed, units);
  }

  return {
    changedUnits, codeLang, draftCut, draftDecision, draftReview, draftState, evidenceFor, findWorkspaces, gatedFiles, gateStatus, hasRecordedPass, workingCodeContext,
    hasVerdict, ledgerKey, missingEvidence, passedWith, recordVerdict, verdictRow, referencedImages, referencedScripts,
    renderChangedUnits, stagedGates, taskFile, unitEvidence, unitHashes,
  };
}

const noFiles = (): string[] => [];
const coreSetup: GateSetup = {
  providers: [codeProvider, markdownProvider],
  acceptsLegacyWholePass: () => false,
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
