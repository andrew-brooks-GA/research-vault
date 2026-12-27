import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT } from './helpers.mjs';

async function schemaCalls(version) {
  const script = readFileSync(join(REPO_ROOT, 'skills', 'research-orchestrate', 'protected-workflow'), 'utf8');
  const AsyncFunction = (async () => {}).constructor;
  const program = new AsyncFunction('agent', 'parallel', 'phase', 'args', script.replace(/^export /, ''));
  const args = {
    version, question: 'What does the source establish?', runKey: 'schema-test-run',
    tickets: { step: 'step', readers: ['reader'], judge: 'judge', reviewer: 'reviewer', judge2: 'judge2', reviewer2: 'reviewer2' },
    lanes: ['official documentation'], pagesPerLane: 1, values: {},
  };
  // Give the clerk full tool answers so that this fixture drives both versions on the base script too.
  const sources = {
    status: 'complete',
    pages: [{ i: 0, status: 'captured', quotesChecked: 1, quotesFound: 1 }],
    counts: { pages: 1, captured: 1, reused: 0, sameDocument: 0, failed: 0, filled: 0, quotesChecked: 1, quotesFound: 1 },
    plan: { status: 'none', proposal: 0, created: 0, reused: 0, items: [], lint: [] },
    review: { status: 'none', findings: [] },
  };
  const planned = { ...sources, plan: { ...sources.plan, status: 'complete' } };
  const reviewed = { ...planned, review: { status: 'passed', findings: [] } };
  const unselected = { ...planned, publication: { status: 'unselected' } };
  const reviewAnswers = version === 1 ? [reviewed] : [
    { ...unselected, correction: 'due' },
    { ...unselected, correction: 'candidate' },
    { ...planned, publication: { status: 'complete' }, correction: 'decided' },
  ];
  const answers = {
    Check: [{ ...sources, status: 'waiting' }], Sources: [sources], Plan: [planned], Review: reviewAnswers,
  };
  const calls = [];
  const agent = async (task, { label, phase, schema }) => {
    calls.push({ label, schema });
    return label === 'clerk' ? { result: 'answer', answer: answers[phase].shift() } : { status: 'handed-in' };
  };
  const result = await program(agent, tasks => Promise.all(tasks.map(work => work())), () => {}, args);
  assert.equal(result.code, 'complete');
  if (version === 5) {
    assert.ok(calls.some(({ label }) => label === 'correcting judge'));
    assert.ok(calls.some(({ label }) => label === 'second reviewer'));
  }
  return calls;
}

test('every agent schema of the protected workflow serialises to at most 2048 characters', async () => {
  const limit = 2048;
  const callsByVersion = await Promise.all([1, 5].map(schemaCalls));
  for (const calls of callsByVersion) {
    for (const { label, schema } of calls) {
      const length = JSON.stringify(schema).length;
      assert.ok(length <= limit, `${label} schema serialises to ${length} characters (limit ${limit})`);
    }
  }
});

function leafPaths(schema, path = '') {
  if (schema.type === 'object') {
    return Object.entries(schema.properties).flatMap(([key, field]) => leafPaths(field, path ? `${path}.${key}` : key));
  }
  if (schema.type === 'array') return leafPaths(schema.items, `${path}[]`);
  return [path];
}

test('the clerk schema names only the fields the script reads', async () => {
  const { schema } = (await schemaCalls(1)).find(({ label }) => label === 'clerk');
  assert.deepEqual(leafPaths(schema), [
    'result', 'answer.status', 'answer.counts.captured', 'answer.counts.reused', 'answer.counts.sameDocument',
    'answer.plan.status', 'answer.plan.items[].kind', 'answer.plan.items[].index', 'answer.plan.items[].code',
    'answer.review.status', 'answer.publication.status', 'answer.correction',
  ]);
});
