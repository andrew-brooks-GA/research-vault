import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answer, args, run } from './workflow-harness.mjs';

async function schemaCalls(version) {
  const input = { version, tickets: { ...args.tickets, judge2: 'judge2', reviewer2: 'reviewer2' } };
  const Review = version === 1 ? [answer('done', 'review', { handIns: 2 })] : [
    answer('correct', 'review', { handIns: 2 }), answer('review-correction', 'review', { handIns: 3 }),
    answer('done', 'review', { handIns: 4 }),
  ];
  const { calls, result } = await run({ Review }, input);
  assert.equal(result.code, 'complete');
  if (version === 5) {
    assert.ok(calls.some(({ tag }) => tag === 'correcting judge'));
    assert.ok(calls.some(({ tag }) => tag === 'second reviewer'));
  }
  return calls;
}

test('every agent schema of the protected workflow serialises to at most 2048 characters', async () => {
  const limit = 2048;
  const callsByVersion = await Promise.all([1, 5].map(schemaCalls));
  for (const calls of callsByVersion) {
    for (const { options: { label, schema } } of calls) {
      const length = JSON.stringify(schema).length;
      assert.ok(length <= limit, `${label} schema serialises to ${length} characters (limit ${limit})`);
    }
  }
});

test('the clerk’s schema is this', async () => {
  const { calls } = await run();
  assert.deepEqual(calls[0].options.schema, {
    type: 'object', additionalProperties: false, required: ['result'],
    properties: {
      result: { type: 'string', enum: ['answer', 'refused', 'error'] },
      refusal: { type: 'string', enum: ['no-ticket', 'bad-ticket', 'wrong-tool', 'cancelled', 'expired', 'bad-arguments', 'unknown-tool'] },
      answer: { type: 'object', additionalProperties: false, required: ['status', 'next', 'stage', 'handIns', 'items'], properties: {
        status: { type: 'string', enum: ['complete', 'more', 'waiting', 'lock-busy'] },
        next: { type: 'string', enum: ['read', 'step', 'judge', 'review', 'correct', 'review-correction', 'done', 'no-pages', 'stop'] },
        stage: { type: 'string', enum: ['sources', 'plan', 'review'] },
        handIns: { type: 'integer' },
        items: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['kind', 'index', 'code'], properties: {
          kind: { type: 'string', enum: ['added', 'question', 'note', 'synthesis', 'plan'] },
          index: { type: 'integer' },
          code: { type: 'string', enum: ['quote-not-found', 'id-taken', 'invalid-value', 'citation-mismatch', 'bad-proposal-file',
            'receipt-io', 'input-changed', 'manifest-io', 'artifact-io', 'incomplete', 'error', 'state-io',
            'changed', 'unchanged', 'bad-keep', 'bad-replaces'] },
        } } },
        slots: { type: 'array', items: { type: 'string', enum: ['open', 'handed-in', 'empty', 'given-up'] } },
      } },
    },
  });
});
