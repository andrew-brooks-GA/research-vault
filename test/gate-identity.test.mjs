import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { claimsFixture, tmpVault } from './helpers.mjs';

const draft = '# Root\n\n## Tools\n<!-- evidence: 2026-01-01-fx-doc -->\n\n| Tool | Output |\n| --- | --- |\n| ls | Names |\n| pwd | Folder |\n\n### Details\nShows entries.\n';
const cases = [
  ['a passed table row is pending under another heading', '## Tools', '## Commands', 'sec:commands/ls'],
  ['a passed table row is pending under another table header', '| Tool | Output |', '| Tool | Result |', 'sec:tools/ls'],
  ["a passed table row is pending when its section's citation changes", '2026-01-01-fx-doc', '2026-01-01-fx-snippet', 'sec:tools/ls'],
  ['a passed section is pending when an enclosing heading changes', '# Root', '# Reference', 'sec:details'],
];

function approved(t) {
  const root = tmpVault('rv-identity-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'draft.md');
  writeFileSync(file, draft);
  claimsFixture(teachGate, root, file, 'PASS', {
    fields: { format: 2, covers: ['sec:root', 'sec:tools', 'sec:tools/ls', 'sec:tools/pwd', 'sec:details'] },
  });
  assert.equal(teachGate.gateStatus(root, file).verdict, 'PASS');
  const edit = (from, to) => writeFileSync(file, readFileSync(file, 'utf8').replace(from, to));
  return { edit, pending: () => teachGate.gateStatus(root, file).pending };
}

for (const [name, from, to, expected] of cases) {
  test(name, t => {
    const fixture = approved(t);
    fixture.edit(from, to);
    assert.ok(fixture.pending().includes(expected));
  });
}

test('editing one table row leaves its section and the other rows approved', t => {
  const fixture = approved(t);
  fixture.edit('| ls | Names |', '| ls | Entry names |');
  assert.deepEqual(fixture.pending(), ['sec:tools/ls']);
});
