import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { depthPrompt } from '../bin/lib/inventory.ts';

function workspace(t, inventory) {
  const ws = mkdtempSync(join(tmpdir(), 'rv-depth-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  for (const folder of ['lessons', 'evidence/0001', 'vault/notes', 'vault/experiments']) mkdirSync(join(ws, folder), { recursive: true });
  writeFileSync(join(ws, 'lessons/0001-test.html'), '<a data-cite="2026-01-01-note">Note</a>');
  writeFileSync(join(ws, 'evidence/0001/PLAN.md'), `## Inventory\n${inventory}\n`);
  writeFileSync(join(ws, 'vault/notes/2026-01-01-note.md'), '---\ntype: note\n---\nA fact.\n');
  writeFileSync(join(ws, 'vault/experiments/2026-01-01-run.md'), '---\ntype: experiment\n---\nA limit.\n');
  return ws;
}

const entries = [{ id: '2026-01-01-note', type: 'note' }, { id: '2026-01-01-run', type: 'experiment' }];

test('depthPrompt supplies uncited inventory sources with their actual type and file once', (t) => {
  const ws = workspace(t, '- I1 | 2026-01-01-run | caveat | A limit. | line 2\n- I2 | 2026-01-01-note | fact | A fact. | here');
  assert.deepEqual(depthPrompt(ws, '1', entries, join(ws, 'vault')).entries, [
    '2026-01-01-note [note] notes/2026-01-01-note.md',
    '2026-01-01-run [experiment] experiments/2026-01-01-run.md',
  ]);
});

test('depthPrompt names an inventory source it cannot resolve', (t) => {
  const ws = workspace(t, '- I1 | 2026-01-01-missing | edge | Unknown limit. | line 2');
  assert.ok(depthPrompt(ws, '1', entries, join(ws, 'vault')).entries.includes('2026-01-01-missing: source entry could not be resolved'));
});
