import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fieldsTheScriptReads } from './workflow-answers.mjs';
import { REPO_ROOT } from './helpers.mjs';

export const workflowPath = join(REPO_ROOT, 'workflows', 'research-orchestrate-protected.js');
const PAGES_PER_LANE = 2;

const args = {
  question: 'What does the cache retain?', runKey: 'sample-run-key',
  tickets: { step: 'clerk-ticket', readers: ['first-reader-ticket', 'second-reader-ticket'], judge: 'judge-ticket', reviewer: 'reviewer-ticket' },
  lanes: ['official documentation and standards', 'vendor release notes'], pagesPerLane: PAGES_PER_LANE,
  values: { domain: ['test-domain'], authorityTier: ['test-tier'], authorityBasis: ['test-basis'] },
};
const answer = (next = 'judge', stage = 'plan', fields = {}) => ({
  status: 'complete', next, stage, handIns: 0, items: [], slots: ['handed-in', 'handed-in'], ...fields,
});
const plan = answer('review', 'review', { handIns: 1 });
const complete = answer('done', 'review', { handIns: 2 });
const waiting = answer('read', 'sources', { status: 'waiting', slots: ['open', 'open'] });
const clerkAnswer = reply => ({ result: 'answer', answer: reply });
const handedIn = { status: 'handed-in' };
const couldNotHandIn = { status: 'could-not-hand-in' };
const nothingFound = { status: 'nothing-found' };
const secret = 'caught-marker';
const failure = new Error(secret);
const stop = (code, step) => ({ protected: true, code, runKey: args.runKey, ...(step ? { step: fieldsTheScriptReads(step) } : {}) });
const roles = { Check: 'run-clerk', Read: 'page-reader', Sources: 'run-clerk', Judge: 'claim-judge', Plan: 'run-clerk', reviewer: 'run-reviewer', Review: 'run-clerk',
  'correcting judge': 'claim-judge', 'second reviewer': 'run-reviewer' };
const labelled = ['reviewer', 'correcting judge', 'second reviewer'];
const AsyncFunction = (async () => {}).constructor;

export function compileWorkflow() {
  return new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow',
    readFileSync(workflowPath, 'utf8').replace(/^export /, ''));
}

export async function run(overrides = {}, input = {}) {
  const program = compileWorkflow();
  const replies = { Check: [{ ...waiting, slots: (input.lanes ?? args.lanes).map(() => 'open') }], Read: [handedIn, handedIn], Sources: [answer()], Judge: [handedIn],
    Plan: [plan], reviewer: [handedIn], Review: [complete], ...overrides };
  const calls = [];
  const events = [];
  const agent = async (task, options) => {
    const tag = labelled.includes(options.label) ? options.label : options.phase;
    calls.push({ tag, task, options });
    events.push(tag);
    const reply = replies[tag]?.shift();
    if (reply === undefined) throw new Error('unexpected agent call');
    if (reply instanceof Error) throw reply;
    return roles[tag] === 'run-clerk' && reply !== null && !Object.hasOwn(reply, 'result') ? clerkAnswer(reply) : reply;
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

export { answer, args, clerkAnswer, complete, couldNotHandIn, failure, handedIn, nothingFound, plan, roles, secret, stop, waiting };

// Script a sequence by role. Clerk replies are supplied in their wire form.
export async function runSequence(replies, input = args) {
  const calls = [];
  const queue = [...replies];
  const misplaced = [];
  const agent = async (task, options) => {
    calls.push({ task, ...options });
    const [label, reply] = queue.shift() ?? [];
    if (options.label !== label) {
      misplaced.push({ expected: label, actual: options.label });
      return null;
    }
    if (reply instanceof Error) throw reply;
    return reply;
  };
  const result = await compileWorkflow()(agent, tasks => Promise.all(tasks.map(work => work())), null,
    () => {}, () => {}, input);
  assert.deepEqual(misplaced, [], 'agent calls follow the scripted roles');
  return { calls, result, remaining: queue.length };
}
