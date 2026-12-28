import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

// Literals recorded from the installed 0.24.2 teaching gate with these same
// inputs and a MISSION.md at learn/ for the two workspace formats.
const legacyCases = [
  {
    name: 'a lesson retains its 0.24.2 unit hashes',
    path: 'learn/lessons/0001-total.html',
    text: '<section data-block="fact"><p>Find the total.</p></section><section data-block="note">Use addition.</section>',
    hashes: {
      'fact:0': '09410f12989ae2bc91222e338a80d6509cd031fa2d48bcb8c11414d1da007e15',
      note: 'd1e5403039e6283f7f4e5a2ce9e805640f2d36d98db77f989ff005eb8c2be56f',
      rest: '12266b38caa031c17243b5e915beb1f556b02710665452f3c30d5cd56a515131',
    },
  },
  {
    name: 'a short page retains its 0.24.2 unit hashes',
    path: 'learn/short/0001-total.html',
    text: '# Overview\n<section data-step="open"><h1>Find the total</h1></section>\n',
    hashes: {
      'sec:find-the-total': '5167a0dabba9551880ca496250478192de4ed669dd3c966ebc19c2566adea197',
      rest: '9e244605805858c7966b9ff780f3e6ad65921f2e514b421eac1e73ca994081bd',
    },
  },
  {
    name: 'a code file retains its 0.24.2 unit hashes',
    path: 'total.lua',
    text: '-- per 2026-01-01-fx-doc\nfunction total()\n  return 1\nend\n',
    lang: { comment: /^--\s*(.*)$/, decl: /^function\s+([\w.]+)/ },
    hashes: { 'sym:total': '602b4cd7ac0fe4a63a3f2d944567b3df4702c2bb711947d9278a1044ac2574f5' },
  },
  {
    name: 'a Markdown draft without headings retains its 0.24.2 unit hashes',
    path: 'draft.md',
    text: 'A draft with no headings.\n',
    hashes: { all: '86bf7e36f3cecc4df9eca51cfd2873fe76c75adcb7b3fb528c64314868074ee6' },
  },
];

for (const { name, path, text, lang = null, hashes } of legacyCases) {
  test(name, t => {
    const root = tmpVault('rv-legacy-identity-');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const directory of ['learn/lessons', 'learn/short']) mkdirSync(join(root, directory), { recursive: true });
    writeFileSync(join(root, 'learn/MISSION.md'), '# Learn addition\n');
    assert.deepEqual(teachGate.unitHashes(text, lang, join(root, path)), hashes);
  });
}
