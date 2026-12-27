import assert from 'node:assert/strict';
import { readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRun, createRunFile, checkResult, storeHandIn } from '../bin/lib/research-run.ts';
import { researchReport } from '../bin/lib/research-step.ts';
import { tmpVault } from './helpers.mjs';

const base = {
  status: 'complete',
  slots: ['handed-in'],
  pages: [{ status: 'captured' }],
  counts: { captured: 1, reused: 0, sameDocument: 0 },
  plan: { status: 'none', proposal: 0, items: [] },
  review: { status: 'none' },
};
const plan = (status, proposal = 1, items = []) => ({ status, proposal, items });
const publication = status => ({ status });
const review = status => ({ status });

for (const [next, rule, stage, answer] of [
  ['step', 'busy with an open slot', 'sources', { status: 'lock-busy', slots: ['open'] }],
  ['step', 'busy with a refused plan', 'plan', { status: 'lock-busy', plan: plan('refused') }],
  ['step', 'busy with a candidate that waits', 'review', {
    status: 'lock-busy', plan: plan('complete'), publication: publication('none'), review: review('pending'),
  }],
  ['stop', 'there are no slot states', 'plan', { slots: undefined }],
  ['read', 'a slot is open', 'sources', { slots: ['given-up', 'open'], publication: publication('complete') }],
  ['done', 'publication is complete or nothing-selected', 'review', [
    { publication: publication('complete') }, { publication: publication('nothing-selected') },
  ]],
  ['step', 'publication is pending', 'review', { publication: publication('pending') }],
  ['stop', 'publication needs repair', 'review', { publication: publication('needs-repair') }],
  ['correct', 'publication is unselected and correction is due', 'review', {
    publication: publication('unselected'), correction: 'due',
  }],
  ['stop', 'publication is unselected and a refused correction has a changed item', 'review', {
    publication: publication('unselected'), correction: 'refused',
    plan: plan('refused', 4, [{ code: 'unchanged' }, { code: 'changed' }]),
  }],
  ['correct', 'publication is unselected and a refused correction has no changed item', 'review', {
    publication: publication('unselected'), correction: 'refused', plan: plan('refused', 4, [{ code: 'unchanged' }]),
  }],
  ['review-correction', 'publication is unselected and a correction candidate is ready', 'review', {
    publication: publication('unselected'), correction: 'candidate', plan: plan('complete', 4),
  }],
  ['stop', 'publication is unselected and correction stopped', 'review', {
    publication: publication('unselected'), correction: 'stopped',
  }],
  ['step', 'publication is otherwise unselected', 'review', {
    publication: publication('unselected'), correction: 'pending', plan: plan('pending', 4),
  }],
  ['stop', 'the plan needs repair', 'plan', { plan: plan('needs-repair'), pages: [{ status: 'pending' }] }],
  ['step', 'a page is pending', 'sources', {
    pages: [{ status: 'pending' }], counts: { captured: 0, reused: 0, sameDocument: 0 },
  }],
  ['no-pages', 'no page was captured, reused or the same document', 'sources', {
    pages: [{ status: 'failed' }], counts: { captured: 0, reused: 0, sameDocument: 0 },
  }],
  ['judge', 'there is no plan', 'plan', {}],
  ['step', 'the plan is pending', 'plan', { plan: plan('pending') }],
  ['stop', 'the plan was refused in the last slot', 'plan', { plan: plan('refused', 3) }],
  ['judge', 'the plan was refused before the last slot', 'plan', { plan: plan('refused', 2) }],
  ['review', 'the completed version-1 plan has no review', 'review', { plan: plan('complete') }],
  ['step', 'the completed version-1 plan has a pending review', 'review', { plan: plan('complete'), review: review('pending') }],
  ['done', 'the completed version-1 plan has a passed or failed review', 'review', [
    { plan: plan('complete'), review: review('passed') }, { plan: plan('complete'), review: review('failed') },
  ]],
  ['review', 'the completed plan has a pending review and a publication field', 'review', {
    plan: plan('complete'), publication: publication('none'), review: review('pending'),
  }],
  ['stop', 'no other rule applies', 'review', { plan: plan('complete'), review: review('needs-repair') }],
]) {
  test(`next is ${next} when ${rule}`, async () => {
    const { nextStep } = await import('../bin/lib/research-next.ts');
    for (const fields of Array.isArray(answer) ? answer : [answer]) {
      assert.deepEqual(nextStep({ ...base, ...fields }), { next, stage }, JSON.stringify(fields));
    }
  });
}

function fixture(t, slots) {
  const vault = realpathSync.native(tmpVault('rv-research-next-'));
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const { runKey } = createRun(vault, { question: 'What do the sources say?', slots, storeText: false, liveCheck: false });
  return { vault, runKey, run: join(vault, '.research-tasks', runKey) };
}

test('the report gives the state of each slot, an empty hand-in apart from a given-up slot', t => {
  const { run, runKey, vault } = fixture(t, 4);
  const { result } = checkResult({ pages: [{
    url: 'https://docs.example.org/guide.html', title: 'Reference guide', domain: 'software-engineering',
    topics: 'http', authorityTier: 'primary', authorityBasis: 'official-docs', summary: 'An example summary.', claims: [],
  }] });
  assert.ok(result);
  assert.equal(storeHandIn(run, 2, result), 'accepted');
  assert.equal(storeHandIn(run, 3, { pages: [] }), 'accepted');
  assert.equal(createRunFile(run, 'slot-4.json', { kind: 'given-up' }), true);

  const { slots, next, stage } = researchReport(runKey, { flag: vault });
  assert.deepEqual({ slots, next, stage }, { slots: ['open', 'handed-in', 'empty', 'given-up'], next: 'read', stage: 'sources' });
});

function snapshot(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map(entry => {
      const path = join(entry.parentPath, entry.name);
      return [path, entry.isDirectory() ? null : readFileSync(path)];
    }).sort(([left], [right]) => left.localeCompare(right));
}

test('a report of a run whose files cannot be read says stop and gives no slots', t => {
  const { run, runKey, vault } = fixture(t, 1);
  writeFileSync(join(run, 'slot-1.json'), '{');
  const before = snapshot(vault);

  const report = researchReport(runKey, { flag: vault });
  assert.deepEqual({ next: report.next, stage: report.stage }, { next: 'stop', stage: 'plan' });
  assert.equal(Object.hasOwn(report, 'slots'), false);
  assert.deepEqual(snapshot(vault), before);
});
