import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('every item code a plan can answer is defined once, with a text for the judge or none', async () => {
  const { ITEM_CODE_TEXTS } = await import('../bin/lib/research-contract.ts');
  const judgeCodes = ['quote-not-found', 'id-taken', 'invalid-value', 'citation-mismatch', 'error', 'unchanged', 'bad-keep', 'bad-replaces'];
  const otherCodes = ['bad-proposal-file', 'receipt-io', 'input-changed', 'manifest-io', 'artifact-io', 'incomplete', 'state-io', 'changed'];
  assert.deepEqual(Object.keys(ITEM_CODE_TEXTS).sort(), [...judgeCodes, ...otherCodes].sort());
  for (const code of judgeCodes) assert.ok(ITEM_CODE_TEXTS[code]?.startsWith(code + ' means '), code);
  for (const code of otherCodes) assert.equal(ITEM_CODE_TEXTS[code], null, code);
});

// Source-scan guard for the refusal vocabulary documented in the research command row.
test('the reference names every refusal code of the research contract', async () => {
  const { STEP_REFUSALS, HAND_IN_REFUSALS, EVIDENCE_REFUSALS, RESUME_REFUSALS } = await import('../bin/lib/research-contract.ts');
  const reference = readFileSync(new URL('../docs/REFERENCE.md', import.meta.url), 'utf8');
  const row = reference.split('\n').find(line => line.startsWith('| `research` |'));
  assert.ok(row, 'research command row');
  const codes = new Set([...STEP_REFUSALS, ...HAND_IN_REFUSALS, ...EVIDENCE_REFUSALS, ...RESUME_REFUSALS]);
  assert.deepEqual([...codes].filter(code => !row.includes('\x60' + code + '\x60')), []);
});
