import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { handleDeskMessage } from '../bin/lib/desk.ts';
import { createRun } from '../bin/lib/research-run.ts';
import { put, tmpVault } from './helpers.mjs';

const NOW = new Date('2026-01-02T12:00:00Z');
const URL = 'https://docs.example.org/guide';
const QUOTE = 'The supplied reference describes an example of the process.';
const proposal = {
  claims: [], added: [{ page: 0, quote: QUOTE }], questions: [],
  notes: [{ title: 'Example details', summary: 'The reference describes an example.', confidence: 'medium',
    blocks: [{ quote: 'a0' }] }],
  synthesis: { title: 'Overall finding', summary: 'The reference supports the finding.', confidence: 'high',
    basis: 'interpretive', notes: [0], questions: [], answer: [{ p: 'The findings answer the question.', refs: [] }],
    evidence: [], recommendation: [] },
};

function fixture(t, version = 5) {
  const vault = realpathSync(tmpVault('rv-workflow-step-'));
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const { runKey, tickets } = createRun(vault,
    { question: 'What is known?', slots: 1, storeText: false, liveCheck: false }, NOW, undefined, { version });
  const options = { flag: vault, now: NOW, monotonicNow: () => 0 };
  async function tool(name, args, extra) {
    const response = await handleDeskMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: args } }, { ...options, ...extra });
    assert.equal(response.error, undefined);
    return response.result.content[0].text;
  }
  const handIn = async (ticket, result) => assert.equal(await tool('hand_in', { ticket, result }), 'accepted: hand_in');
  const desk = async extra => JSON.parse(await tool('run_step', { ticket: tickets.step }, extra));
  return { vault, run: join(vault, '.research-tasks', runKey), tickets, options, handIn, desk };
}

async function planned(t) {
  const fx = fixture(t);
  put(fx.vault, 'source', '2025-12-01-stored-reference', { source_url: URL, source_type: 'article' },
    `# Reference\n\n${QUOTE}\n\n${'More details about the example are available. '.repeat(8)}\n`);
  await fx.handIn(fx.tickets.readers[0], { pages: [{ url: URL, claims: [], title: 'Stored reference', domain: 'security',
    topics: 'http', summary: 'The reference describes an example.', authorityTier: 'primary', authorityBasis: 'official-docs' }] });
  await fx.desk();
  await fx.handIn(fx.tickets.judge, proposal);
  await fx.desk();
  return fx;
}

for (const [name, file, bytes, code] of [
  ['a bound file changed after the plan', 'slot-1.json', '{"kind":"given-up"}', 'input-changed'],
  ['a state file that cannot be read', 'inputs-1.json', '{', 'state-io'],
]) {
  test(`${name} gives the workflow a stop with no slots`, async t => {
    const fx = await planned(t);
    writeFileSync(join(fx.run, file), bytes);
    const { workflowStep } = await import('../bin/lib/research-workflow-step.ts');
    assert.deepEqual(await workflowStep(fx.tickets.step, [], fx.options), {
      status: 'complete', next: 'stop', stage: 'plan', handIns: 1, items: [{ kind: 'plan', index: 0, code }],
    });
  });
}

test('the slots of an answer are those the step read', async t => {
  const fx = fixture(t);
  const result = { pages: [] };
  const saved = JSON.stringify({ kind: 'hand-in', result, resultSha256: createHash('sha256').update(JSON.stringify(result)).digest('hex') });
  const answer = await fx.desk({ event(point) {
    if (point === 'after-claim-choice') writeFileSync(join(fx.run, 'slot-1.json'), saved);
  } });
  assert.deepEqual({ next: answer.next, slots: answer.slots }, { next: 'no-pages', slots: ['empty'] });
});
