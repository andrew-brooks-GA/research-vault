import * as gate from '../bin/lib/gate.ts';
import { lessonReaderSnapshot, lessonLintSnapshot } from '../bin/lib/lesson-inputs.ts';
import { acceptFixtureFit } from './fit-fixture.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, lstatSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
export function gatePut(ws, name, text) { mkdirSync(dirname(join(ws, name)), { recursive: true }); writeFileSync(join(ws, name), text); }
export function gateFixture(t) {
  const ws = mkdtempSync(join(tmpdir(), 'p8-gate-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  gatePut(ws, '.research-vault.json', '{"vault":"vault"}');
  mkdirSync(join(ws, 'vault'));
  gatePut(ws, 'MISSION.md', '# Mission\n');
  gatePut(ws, 'PATH.md', '1. Total | after: floor | procedures: none | lesson: 0001-total\n');
  gatePut(ws, 'drafts/0001-total.html', '<body data-lesson-format="2" data-lesson="0001-total" data-shape="concept"><h1>Total</h1><p>Add the values.</p></body>');
  gatePut(ws, 'evidence/0001/PLAN.md', '# Plan\n## Inventory\n');
  gatePut(ws, 'assets/teach-2/bundle.json', '{}');
  return ws;
}
export function gateTree(ws) { return readdirSync(ws, { recursive: true }).sort().map(name => [name, lstatSync(join(ws, name)).isFile() ? readFileSync(join(ws, name)).toString('base64') : 'directory']); }
export function forbidProcesses(t) {
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  let calls = 0;
  for (const name of names) t.mock.method(childProcess, name, () => { calls++; throw new Error('unexpected process'); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); assertNoCalls(); });
  const assertNoCalls = () => { if (calls) throw new Error('a process started'); };
  return assertNoCalls;
}

// Synthetic receipts isolate publish/export policy from the reader transports.
export function seedLessonReceipts(ws, page, vault) {
  const root = gate.ledgerRoot(page, vault, { workspaceDir: ws }) ?? ws;
  const id = page.split('/').at(-1).slice(0, -5);
  const design = gate.designSnapshot(ws, id);
  gatePut(ws, `evidence/${id.slice(0, 4)}/rendering.json`, JSON.stringify({ version: 2, engine: 'playwright-chromium', inputs: design.renderInputs,
    observations: ['questions', 'skip', 'keyboard', 'copy', 'lab', 'map', 'reload', 'narrow', 'contrast-light', 'contrast-dark', 'contrast-os-dark', 'animation', 'print', 'replay'].map(id => ({ id, status: 'observed', passed: true, action: 'Synthetic fixture', seen: 'Synthetic fixture' })), artifacts: [] }));
  for (const name of ['lint', 'lesson', 'design', 'depth']) {
    if (name === 'depth' && id.includes('-review-')) continue;
    const snapshot = name === 'lint' ? lessonLintSnapshot(ws, id, vault) : name === 'design' ? gate.designSnapshot(ws, id) : lessonReaderSnapshot(ws, id, name, vault);
    gate.appendLedgerRow(root, { event: 'teach-gate', version: 2, gate: name, file: gate.ledgerKey(root, page), sha256: snapshot.sha256, inputHash: snapshot.inputHash, repairHash: snapshot.repairHash, verdict: 'PASS', readers: ['fixture'], evidence: {} });
  }
}
export function acceptLessonGates(ws, page, vault) {
  seedLessonReceipts(ws, page, vault);
  const root = gate.ledgerRoot(page, vault, { workspaceDir: ws }) ?? ws;
  acceptFixtureFit(root, page, 'Add the values.');
  gate.recordVerdict(root, page, 'PASS');
}

export function lessonChecks() {
  return ['L01', 'L02', 'L03', 'L04', 'L05', 'L06', 'L07', 'L08', 'L09', 'L10', 'L11']
    .map(id => ({ id, result: 'PASS', findings: [] }));
}
export function lessonReply(checks = lessonChecks(), verdict = checks.every(check => check.result === 'PASS') ? 'READS' : 'REVISE') {
  return '```json\n' + JSON.stringify({ version: 1, checks }) + '\n```\nVERDICT: ' + verdict;
}
