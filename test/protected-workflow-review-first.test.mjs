// Spec 58 part one, plan step 12, first part: the Workflow script serves a version-2 run when its arguments say
// `version: 2`, and does what it did for any other run. The harness is the one of test/protected-workflow.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const path = new URL('../skills/research-orchestrate/protected-workflow', import.meta.url);
const args = {
  question: 'What does the cache retain?', runKey: 'sample-run-key',
  tickets: { step: 'clerk-ticket', readers: ['first-reader-ticket', 'second-reader-ticket'], judge: 'judge-ticket', reviewer: 'reviewer-ticket' },
  lanes: ['official documentation and standards', 'vendor release notes'], pagesPerLane: 2,
  values: { domain: ['test-domain'], authorityTier: ['test-tier'], authorityBasis: ['test-basis'] },
};
const answer = (status = 'complete', pages = 1, plan = {}, review = {}) => ({
  status,
  pages: Array.from({ length: pages }, (_, i) => ({ i, status: 'reused', quotesChecked: 1, quotesFound: 1, fill: 'kept' })),
  counts: { pages, captured: 0, reused: pages, sameDocument: 0, failed: 0, filled: 0, quotesChecked: pages, quotesFound: pages },
  plan: { status: 'none', proposal: 0, created: 0, reused: 0, items: [], lint: [], ...plan },
  review: { status: 'none', findings: [], ...review },
});
const plan = answer('complete', 1, { status: 'complete', proposal: 1, created: 2 });
const complete = { ...plan, review: { status: 'passed', findings: [] } };
const waiting = answer('waiting', 0);
const clerkAnswer = answer => ({ result: 'answer', answer });
const handedIn = { status: 'handed-in' };
const couldNotHandIn = { status: 'could-not-hand-in' };
const nothingFound = { status: 'nothing-found' };
const secret = 'caught-marker';
const failure = new Error(secret);
const setupMissing = { protected: false, code: 'setup-missing', runKey: args.runKey };
const stop = (code, step) => ({ protected: true, code, runKey: args.runKey, ...(step ? { step } : {}) });
const roles = { Check: 'run-clerk', Read: 'page-reader', Sources: 'run-clerk', Judge: 'claim-judge', Plan: 'run-clerk', reviewer: 'run-reviewer', Review: 'run-clerk' };
const tags = ['Check', 'Read', 'Read', 'Sources', 'Judge', 'Plan', 'reviewer', 'Review'];
const AsyncFunction = (async () => {}).constructor;

async function run(overrides = {}, input = {}) {
  const program = new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow',
    readFileSync(path, 'utf8').replace(/^export /, ''));
  const replies = { Check: [waiting], Read: [handedIn, handedIn], Sources: [answer()], Judge: [handedIn],
    Plan: [plan], reviewer: [handedIn], Review: [complete], ...overrides };
  const calls = [];
  const events = [];
  const agent = async (task, options) => {
    const tag = options.label === 'reviewer' ? 'reviewer' : options.phase;
    calls.push({ tag, task, options });
    events.push(tag);
    const reply = replies[tag]?.shift();
    if (reply === undefined) throw new Error('unexpected agent call');
    if (reply instanceof Error) throw reply;
    return roles[tag] === 'run-clerk' && !Object.hasOwn(reply, 'result') ? clerkAnswer(reply) : reply;
  };
  const parallel = async fns => {
    events.push('parallel:start');
    const replies = await Promise.all(fns.map(fn => fn()));
    events.push('parallel:end');
    return replies;
  };
  const result = await program(agent, parallel, null, stage => events.push(`phase:${stage}`), () => {}, { ...args, ...input });
  return { calls, events, result };
}


const decided = { status: 'decided', findings: [] };
const counts = { supported: 3, flagged: 1, notReviewed: 0, withheld: 1 };
const after = publication => ({ ...plan, review: decided, publication, decisions: counts });
const reviewerPrompt = result => result.calls.find(call => call.tag === 'reviewer').task;

test('a version-2 run gives the reviewer the instruction that decides each entry, with the run\'s question; any other run gives today\'s', async () => {
  const published = { ...after({ status: 'complete' }), outcome: 'notes' };
  const reviewFirst = reviewerPrompt(await run({ Review: [published] }, { version: 2 }));
  for (const words of [JSON.stringify(args.question), '{candidate, decisions, findings}', 'supported:', 'flagged:', 'not-reviewed:', 'it can be read on its own',
    'the judge\'s added quotes', 'refused: lock-busy', 'bad-verdict not-covered', 'ticket: "reviewer-ticket"', 'refused: changed', 'refused: cancelled',
    'Follow next as from until each list is complete', 'search takes 1 to 8 words', 'Narrow a search when it answers more']) {
    assert.ok(reviewFirst.includes(words), words);
  }
  assert.equal(reviewFirst.includes('{verdict, findings}'), false);
  for (const input of [{}, { version: 1 }]) {
    const today = reviewerPrompt(await run({}, input));
    assert.ok(today.includes('{verdict, findings}'));
    assert.equal(today.includes('{candidate, decisions, findings}'), false);
  }
});

test('a version-2 run calls the clerk while the publication is unselected or pending, and returns complete with the outcome and the counts', async () => {
  const published = { ...after({ status: 'complete' }), outcome: 'notes' };
  const { result, events } = await run({ Review: [after({ status: 'unselected' }), after({ status: 'pending' }), published] }, { version: 2 });
  assert.deepEqual(result, { protected: true, code: 'complete', runKey: args.runKey, step: published });
  assert.equal(events.filter(tag => tag === 'Review').length, 3);
  assert.equal(events.filter(tag => tag === 'reviewer').length, 1);
});

for (const [what, last, code] of [
  ['an empty selection', { ...after({ status: 'nothing-selected' }), outcome: 'nothing-selected' }, 'complete'],
  ['a publication that needs repair', after({ status: 'needs-repair', code: 'destination-changed' }), 'review-stopped'],
  ['a review that needs repair', { ...plan, review: { status: 'needs-repair', findings: [] }, publication: { status: 'none' } }, 'review-stopped'],
]) {
  test(`a version-2 run that ends with ${what} returns ${code} after one more clerk call`, async () => {
    const { result, events } = await run({ Review: [last] }, { version: 2 });
    assert.deepEqual(result, { protected: true, code, runKey: args.runKey, step: last });
    assert.equal(events.filter(tag => tag === 'Review').length, 1);
  });
}

test('a version-2 run whose reviewer could not hand in returns review-stopped and calls the clerk no more', async () => {
  const { result, events } = await run({ reviewer: [couldNotHandIn], Review: [] }, { version: 2 });
  assert.equal(result.code, 'review-stopped');
  assert.equal(events.includes('Review'), false);
});

test('a version-2 run stops calling the clerk at its step limit while the publication stays pending', async () => {
  const pending = after({ status: 'pending' });
  const { result, events } = await run({ Review: Array.from({ length: 12 }, () => pending) }, { version: 2 });
  assert.equal(result.code, 'review-stopped');
  assert.equal(events.filter(tag => tag === 'Review').length, 12);
});

test('a version-3 run gives the reviewer the fields of a finding, every reason, and what against, group and note are; a version-2 run is told none of it', async () => {
  const published = { ...after({ status: 'complete' }), outcome: 'notes' };
  const { result, calls } = await run({ Review: [published] }, { version: 3 });
  assert.deepEqual(result, { protected: true, code: 'complete', runKey: args.runKey, step: published });
  const [instruction, old] = [reviewerPrompt({ calls }), reviewerPrompt(await run({ Review: [published] }, { version: 2 }))];
  const added = ['{kind, index, line, code, reason}', '{page, line}', '{page, claim}', '{entry, line}', 'the same group', 'from 1 to 50', 'at most 300 code points',
    'one finding for each place', 'in your own words', 'Copy no text of a page into it',
    ...['no-support', 'dropped-qualification', 'wider-scope', 'single-account', 'wrong-speaker', 'wrong-version', 'count', 'cause', 'ranking', 'says-otherwise',
      'absence', 'unreadable', 'other'].map(reason => `\n- ${reason}: `)];
  for (const words of added) {
    assert.ok(instruction.includes(words), words);
    assert.equal(old.includes(words), false, words);
  }
  assert.ok(old.includes('each exactly {kind, index, line, code}, each on an entry you flagged'));
  for (const words of ['{candidate, decisions, findings}', 'refused: lock-busy', 'not-reviewed:']) assert.ok(instruction.includes(words), words);
});
