import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FILLS, FAILURES, PAGE_STATUSES } from '../bin/lib/research-pages.ts';
import { DRAFT_KINDS, ITEM_CODES, ITEM_KINDS, LINT_CODE, LINT_FAILED, PLAN_STATUSES } from '../bin/lib/research-plan-stage.ts';
import { FINDING_CODES, REVIEW_REPAIR_CODES, REVIEW_STATUSES } from '../bin/lib/research-review.ts';
import { CORRECTIONS, DEGRADED, OUTCOMES, PUBLICATION_CODES, PUBLICATION_STATES, REVIEW_STATES } from '../bin/lib/research-publication.ts';
import { STEP_STATUSES } from '../bin/lib/research-step.ts';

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

// Guard the extensionless source against constructs outside the Workflow tool's script interface.
test('source scan: the protected workflow uses the Workflow script interface', () => {
  const script = readFileSync(path, 'utf8');
  assert.match(script, /^export const meta = \{/);
  assert.doesNotMatch(script, /\bimport\b|\brequire\(|Date\.now\(|Math\.random\(|new Date\(\)|\bagent\(\s*\{/);
  const code = script.replace(/`(?:\\[\s\S]|[^`\\])*`/g, '``');
  const defined = [...code.matchAll(/\b(?:const|let|function)\s+([A-Za-z_$][\w$]*)/g)].map(([, name]) => name);
  const allowed = new Set(['agent', 'parallel', 'pipeline', 'phase', 'log', 'workflow', 'if', 'for', 'while', 'switch', 'catch', 'Map', 'Set', 'String', 'Number', 'Boolean', ...defined]);
  const calls = [...code.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)].map(([, name]) => name);
  assert.deepEqual([...new Set(calls)].filter(name => !allowed.has(name)), []);
  const titles = [...script.slice(0, script.indexOf('\n}\n')).matchAll(/title: '([^']+)'/g)].map(([, title]) => title);
  assert.deepEqual(titles, ['Check', 'Read', 'Sources', 'Judge', 'Plan', 'Review']);
});

test('a protected run checks setup, reads both lanes together, and records a review in phase order', async () => {
  const { events, result } = await run();
  assert.deepEqual(events, ['phase:Check', 'Check', 'phase:Read', 'parallel:start', 'Read', 'Read', 'parallel:end',
    'phase:Sources', 'Sources', 'phase:Judge', 'Judge', 'phase:Plan', 'Plan', 'phase:Review', 'reviewer', 'Review']);
  assert.deepEqual(result, stop('complete', complete));
});

test('every protected agent schema has an object root on complete and stopped runs', async () => {
  const stops = ['Check', 'Sources', 'Judge', 'Plan', 'reviewer', 'Review'].map(stage => ({ [stage]: [failure] }));
  for (const overrides of [{}, ...stops]) {
    const { calls } = await run(overrides);
    for (const { tag, options } of calls) assert.equal(options.schema?.type, 'object', tag);
  }
});

function inspectSchema(schema) {
  if (schema.anyOf) {
    assert.equal(schema.type, undefined);
    return schema.anyOf.flatMap(inspectSchema);
  }
  if (schema.type === 'object') {
    assert.equal(schema.additionalProperties, false);
    return Object.values(schema.properties).flatMap(inspectSchema);
  }
  if (schema.type === 'array') return inspectSchema(schema.items);
  if (schema.type === 'string') {
    if (schema.pattern !== undefined) return [schema.pattern];
    assert.ok(schema.enum?.length > 0);
    assert.ok(schema.enum.every(value => typeof value === 'string'));
  } else assert.ok(['integer', 'boolean'].includes(schema.type), schema.type);
  return [];
}

test('each protected call names its Opus role, phase and label and accepts only restricted result fields', async () => {
  const { calls } = await run();
  assert.deepEqual(calls.map(call => call.tag), tags);
  for (const { tag, options } of calls) {
    assert.equal(options.model, 'opus');
    assert.equal(options.agentType, `research-vault:${roles[tag]}`);
    assert.equal(options.phase, tag === 'reviewer' ? 'Review' : tag);
    assert.ok(options.label?.trim());
    assert.deepEqual(inspectSchema(options.schema), roles[tag] === 'run-clerk' ? [LINT_CODE.source] : []);
  }
});

for (const [name, reply] of [
  ...['complete', 'more', 'lock-busy'].map(status => [`answers ${status}`, answer(status)]),
  ['reports refused', { result: 'refused' }],
  ['reports error', { result: 'error' }],
  ['reports refused with a valid waiting answer', { result: 'refused', answer: waiting }],
  ['reports error with a valid waiting answer', { result: 'error', answer: waiting }],
  ['reports answer without step JSON', { result: 'answer' }],
  ['reports an answer with only a waiting status', clerkAnswer({ status: 'waiting' })],
  ['throws', failure],
]) {
  test(`the protected setup check starts no readers when its clerk ${name}`, async () => {
    const { calls, result } = await run({ Check: [reply] });
    assert.deepEqual(result, setupMissing);
    assert.deepEqual(calls.map(call => call.tag), ['Check']);
  });
}

test('each protected task receives only the ticket for its role and reader slot', async () => {
  const { calls } = await run();
  const expected = [args.tickets.step, ...args.tickets.readers, args.tickets.step, args.tickets.judge,
    args.tickets.step, args.tickets.reviewer, args.tickets.step];
  assert.deepEqual(calls.map(({ task }) => [...new Set(task.match(/(?:clerk|first-reader|second-reader|judge|reviewer)-ticket/g))]),
    expected.map(ticket => [ticket]));
  assert.deepEqual(calls.map(({ task }) => task.split('\n').filter(line => line.startsWith('ticket:'))),
    expected.map(ticket => [`ticket: "${ticket}"`]));
});

test('each reader task gets only its question, lane, breadth, plugin values and ticket from input', async () => {
  const { calls } = await run();
  const readers = calls.filter(({ tag }) => tag === 'Read');
  assert.equal(readers.length, args.lanes.length);
  for (const [i, { task }] of readers.entries()) {
    for (const expected of [args.question, args.lanes[i], `up to ${args.pagesPerLane} pages`, JSON.stringify(args.values)]) {
      assert.ok(task.includes(expected), expected);
    }
    assert.ok(!task.includes(args.runKey) && !task.includes(args.lanes[1 - i]));
  }
});

for (const key of ['vault', 'cli', 'unused']) {
  test(`the excluded args.${key} value appears in no protected task`, async () => {
    const marker = `excluded-${key}-marker`;
    const { calls, result } = await run({}, { [key]: marker });
    assert.equal(result.code, 'complete');
    assert.ok(calls.every(({ task }) => !task.includes(marker)));
  });
}

test('the reader task explains the one-line title rule and gives a title with a colon', async () => {
  const { calls } = await run();
  const { task } = calls.find(({ tag }) => tag === 'Read');
  assert.match(task, /Use one line per field except claim and quote/);
  assert.match(task, /Keep titles, summaries, subject names and versions as plain text with no hidden characters/);
  assert.match(task, /Use a title like Node releases: current support/);
});

test('every Sources call gives up a throwing reader and an empty reader by slot and keeps the remaining reader', async () => {
  const { calls, result } = await run({ Read: [failure, handedIn, nothingFound], Sources: [answer('more'), answer()] },
    { lanes: [...args.lanes, 'standards'], tickets: { ...args.tickets, readers: [...args.tickets.readers, 'third-ticket'] } });
  const sources = calls.filter(({ tag }) => tag === 'Sources');
  assert.equal(sources.length, 2);
  assert.match(sources[0].task, /giveUp list: \[1,3\]/);
  assert.match(sources[1].task, /giveUp list: \[1,3\]/);
  assert.deepEqual(result, stop('complete', complete));
});

test('Sources gives up the same slot after a lock-busy answer and continues', async () => {
  const { calls, result } = await run({ Read: [nothingFound, handedIn], Sources: [answer('lock-busy'), answer()] });
  assert.deepEqual(calls.filter(({ tag }) => tag === 'Sources').map(({ task }) => task.match(/giveUp list: (.*)/)?.[1]),
    ['[1]', '[1]']);
  assert.deepEqual(result, stop('complete', complete));
});

test('a run with only captured pages calls the protected judge', async () => {
  const captured = answer();
  captured.pages = [{ i: 0, status: 'captured', quotesChecked: 1, quotesFound: 1, fill: 'not-stored' }];
  Object.assign(captured.counts, { captured: 1, reused: 0 });
  const { calls } = await run({ Sources: [captured], Judge: [couldNotHandIn] });
  assert.equal(calls.filter(({ tag }) => tag === 'Judge').length, 1);
});

test('when all readers fail Sources gives up every slot and the run stops before the judge', async () => {
  const empty = answer('complete', 0);
  const { calls, result } = await run({ Read: [failure, couldNotHandIn], Sources: [empty] });
  assert.deepEqual(calls.map(call => call.tag), tags.slice(0, 4));
  assert.match(calls[3].task, /giveUp list: \[1,2\]$/m);
  assert.deepEqual(result, stop('no-pages', empty));
});

test('Sources stops with the last valid step when a page row omits quotesFound', async () => {
  const incomplete = answer();
  delete incomplete.pages[0].quotesFound;
  const { calls, result } = await run({ Sources: [incomplete] });
  assert.deepEqual(result, stop('sources-stopped', waiting));
  assert.deepEqual(calls.map(call => call.tag), tags.slice(0, 4));
});

test('a run with only failed pages stops before calling the protected judge', async () => {
  const failed = answer('complete', 1);
  failed.pages = [{ i: 0, status: 'failed', code: 'policy-refused', quotesChecked: 0, quotesFound: 0 }];
  Object.assign(failed.counts, { reused: 0, failed: 1, quotesChecked: 0, quotesFound: 0 });
  const { calls, result } = await run({ Sources: [failed] });
  assert.deepEqual(result, stop('no-pages', failed));
  assert.deepEqual(calls.map(call => call.tag), tags.slice(0, 4));
});

const refused = answer('complete', 1, { status: 'refused', proposal: 1, items: [{ kind: 'note', index: 2, code: 'id-taken' }] });
test('a refused plan gives the next judge the step’s exact refused items', async () => {
  const marker = 'OTHER_STEP_FIELD_MARKER';
  const { calls, result } = await run({ Judge: [handedIn, handedIn], Plan: [{ ...refused,
    plan: { ...refused.plan, lint: [{ code: marker, count: 1 }] } }, plan] });
  const judges = calls.filter(({ tag }) => tag === 'Judge');
  assert.equal(judges.length, 2);
  assert.ok(!judges[0].task.includes(JSON.stringify(refused.plan.items)));
  assert.ok(judges[1].task.includes(JSON.stringify(refused.plan.items)));
  assert.ok(!judges[1].task.includes(marker));
  assert.deepEqual(result, stop('complete', complete));
});

test('a refused plan with an unknown item code stops with the last valid step before another judge call', async () => {
  const invalid = { ...refused, plan: { ...refused.plan, items: [{ ...refused.plan.items[0], code: 'unknown-code' }] } };
  const { calls, result } = await run({ Judge: [handedIn, handedIn], Plan: [invalid, plan] });
  assert.deepEqual(calls.map(call => call.tag), tags.slice(0, 6));
  assert.deepEqual(result, stop('plan-stopped', answer()));
});

test('a plan lint row with code lint-failed lets the run finish Review', async () => {
  const withLint = { ...plan, plan: { ...plan.plan, lint: [{ code: 'lint-failed', count: 1 }] } };
  const reviewed = { ...withLint, review: complete.review };
  const { calls, result } = await run({ Plan: [withLint], Review: [reviewed] });
  assert.deepEqual(result, stop('complete', reviewed));
  assert.deepEqual(calls.map(call => call.tag), tags);
});

test('Plan stops with the last valid step when a lint row has code lower-case', async () => {
  const invalid = { ...plan, plan: { ...plan.plan, lint: [{ code: 'lower-case', count: 1 }] } };
  const { calls, result } = await run({ Plan: [invalid] });
  assert.deepEqual(result, stop('plan-stopped', answer()));
  assert.deepEqual(calls.map(call => call.tag), tags.slice(0, 6));
});

test('three refused plans stop without calling the reviewer', async () => {
  const third = { ...refused, plan: { ...refused.plan, proposal: 3 } };
  const { calls, result } = await run({ Judge: [handedIn, handedIn, handedIn], Plan: [refused, refused, third] });
  assert.deepEqual(result, stop('plan-stopped', third));
  assert.deepEqual(calls.map(call => call.tag), [...tags.slice(0, 4), 'Judge', 'Plan', 'Judge', 'Plan', 'Judge', 'Plan']);
});

test('a plan that needs repair stops without another proposal or a review', async () => {
  const repair = answer('complete', 1, { status: 'needs-repair' });
  const { calls, result } = await run({ Plan: [repair] });
  assert.deepEqual(result, stop('plan-stopped', repair));
  assert.deepEqual(calls.map(call => call.tag), tags.slice(0, 6));
});

test('the second and third judge tasks carry only the judge ticket', async () => {
  const { calls } = await run({ Judge: [handedIn, handedIn, handedIn], Plan: [refused, refused, plan] });
  const retries = calls.filter(({ tag }) => tag === 'Judge').slice(1);
  assert.deepEqual(retries.map(({ task }) => task.match(/(?:clerk|first-reader|second-reader|judge|reviewer)-ticket/g)),
    [[args.tickets.judge], [args.tickets.judge]]);
});

test('extra fields in a clerk step answer enter no later task or result', async () => {
  const marker = 'extra-step-field-marker';
  const dirty = { ...refused, extra: marker, plan: { ...refused.plan,
    items: refused.plan.items.map(item => ({ ...item, extra: marker })) } };
  const { calls, result } = await run({ Plan: [dirty, dirty, dirty], Judge: [handedIn, handedIn, handedIn] });
  assert.equal(calls.filter(({ tag }) => tag === 'Judge').length, 3);
  assert.ok(calls.every(({ task }) => !task.includes(marker)));
  assert.deepEqual(result, stop('plan-stopped', refused));
});

for (const [stage, code, last] of [
  ['Sources', 'sources-stopped', waiting], ['Plan', 'plan-stopped', answer()], ['Review', 'review-stopped', plan],
]) {
  for (const status of ['refused', 'error']) {
    test(`a ${stage} clerk result of ${status} stops that phase without another call`, async () => {
      const { calls, result } = await run({ [stage]: [{ result: status }] });
      assert.deepEqual(result, stop(code, last));
      assert.deepEqual(calls.map(call => call.tag), tags.slice(0, tags.indexOf(stage) + 1));
    });
  }

  test(`a throwing ${stage} clerk ends the protected run with its phase stop code`, async () => {
    const { calls, result } = await run({ [stage]: [failure] });
    assert.deepEqual(result, stop(code));
    assert.deepEqual(calls.map(call => call.tag), tags.slice(0, tags.indexOf(stage) + 1));
    assert.ok(!JSON.stringify({ calls, result }).includes(secret));
  });
}

for (const [name, reply] of [
  ['without step JSON', { result: 'answer' }],
  ['with an unknown step status', clerkAnswer(answer('unknown'))],
]) {
  test(`a Sources clerk result of answer ${name} stops with the last valid step`, async () => {
    const { calls, result } = await run({ Sources: [reply] });
    assert.deepEqual(result, stop('sources-stopped', waiting));
    assert.deepEqual(calls.map(call => call.tag), tags.slice(0, 4));
  });
}

for (const [name, reply] of [
  ['reports refused with a valid answer', { result: 'refused', answer: complete }],
  ['reports error with a valid answer', { result: 'error', answer: complete }],
  ['reports an answer with only a step status and a review status', clerkAnswer({ status: 'complete', review: { status: 'passed' } })],
  ['reports an answer with a string count', clerkAnswer({ ...complete, counts: { ...complete.counts, pages: '1' } })],
]) {
  test(`Review stops with the last valid step when its clerk ${name}`, async () => {
    const { calls, result } = await run({ Review: [reply] });
    assert.deepEqual(result, stop('review-stopped', plan));
    assert.deepEqual(calls.map(call => call.tag), tags);
  });
}

test('Review stops with the last valid step when a passed review omits findings', async () => {
  const incomplete = { ...complete, review: { status: 'passed' } };
  const { calls, result } = await run({ Review: [incomplete] });
  assert.deepEqual(result, stop('review-stopped', plan));
  assert.deepEqual(calls.map(call => call.tag), tags);
});

for (const [stage, code] of [['Judge', 'plan-stopped'], ['reviewer', 'review-stopped']]) {
  test(`a throwing ${stage} stops its phase without another call or leaking the thrown marker`, async () => {
    const { calls, result } = await run({ [stage]: [failure] });
    assert.deepEqual(result, stop(code));
    assert.deepEqual(calls.map(call => call.tag), tags.slice(0, tags.indexOf(stage) + 1));
    assert.ok(!JSON.stringify({ calls, result }).includes(secret));
  });
}

test('a judge that cannot hand in stops before the plan step', async () => {
  const { calls, result } = await run({ Judge: [couldNotHandIn] });
  assert.deepEqual(result, stop('plan-stopped', answer()));
  assert.deepEqual(calls.map(call => call.tag), tags.slice(0, 5));
});

test('a reviewer that cannot hand in stops with the completed plan and no recorded review', async () => {
  const { calls, result } = await run({ reviewer: [couldNotHandIn] });
  assert.deepEqual(result, stop('review-stopped', plan));
  assert.deepEqual(calls.map(call => call.tag), tags.slice(0, 7));
});

for (const [stage, reply, code] of [
  ['Sources', answer('more'), 'sources-stopped'],
  ['Plan', answer('more', 1, { status: 'pending' }), 'plan-stopped'],
  ['Review', { ...plan, status: 'more', review: { status: 'pending', findings: [] } }, 'review-stopped'],
]) {
  test(`the ${stage} stage stops after twelve clerk calls without a terminal answer`, async () => {
    const { calls, result } = await run({ [stage]: Array(13).fill(reply) });
    assert.deepEqual(result, stop(code, reply));
    assert.deepEqual(calls.map(call => call.tag), [...tags.slice(0, tags.indexOf(stage)), ...Array(12).fill(stage)]);
  });
}

test('Review keeps asking when the step review is none, up to twelve calls', async () => {
  const { calls, result } = await run({ Review: Array(13).fill(plan) });
  assert.deepEqual(calls.map(call => call.tag), [...tags.slice(0, -1), ...Array(12).fill('Review')]);
  assert.deepEqual(result, stop('review-stopped', plan));
});

test('the clerk schema requires a result enum and allows optional step JSON', async () => {
  const { calls } = await run();
  const { properties, ...schema } = calls[0].options.schema;
  assert.deepEqual({ ...schema, properties: { ...properties, answer: properties.answer.type } }, {
    type: 'object', properties: { result: { type: 'string', enum: ['answer', 'refused', 'error'] }, answer: 'object' },
    required: ['result'], additionalProperties: false,
  });
});

test('a recorded failed review finishes the workflow with its findings intact', async () => {
  const failed = { ...plan, review: { status: 'failed', findings: [{ kind: 'note', index: 1, line: 4, code: 'misquoted' }] } };
  const { result } = await run({ Review: [failed] });
  assert.deepEqual(result, stop('complete', failed));
});

test('a review that needs repair stops with the step’s repair code', async () => {
  const repair = { ...plan, review: { status: 'needs-repair', findings: [], code: 'reviewer-missing' } };
  const { calls, result } = await run({ Review: [repair] });
  assert.deepEqual(result, stop('review-stopped', repair));
  assert.deepEqual(calls.map(call => call.tag), tags);
});

for (const [name, select, expected] of [
  ['step statuses', schema => schema.status, STEP_STATUSES],
  ['page statuses', schema => schema.pages.items.properties.status, PAGE_STATUSES],
  ['page failure codes', schema => schema.pages.items.properties.code, Object.keys(FAILURES)],
  ['page fill codes', schema => schema.pages.items.properties.fill, Object.keys(FILLS)],
  ['plan statuses', schema => schema.plan.properties.status, PLAN_STATUSES],
  ['plan item kinds', schema => schema.plan.properties.items.items.properties.kind, ITEM_KINDS],
  ['plan item codes', schema => schema.plan.properties.items.items.properties.code, [...ITEM_CODES]],
  ['the fixed lint failure code', schema => schema.plan.properties.lint.items.properties.code.anyOf[1], [LINT_FAILED]],
  // The one schema serves both kinds of run: a version-2 run's review is `decided` where a version-1 run's passed or failed.
  ['review statuses', schema => schema.review.properties.status, [...REVIEW_STATUSES, 'decided']],
  ['publication statuses', schema => schema.publication.properties.status, PUBLICATION_STATES],
  ['publication codes', schema => schema.publication.properties.code, PUBLICATION_CODES],
  ['outcomes', schema => schema.outcome, OUTCOMES],
  ['degraded codes', schema => schema.degraded, DEGRADED],
  ['correction values', schema => schema.correction, CORRECTIONS],
  ['review repair codes', schema => schema.review.properties.code, REVIEW_REPAIR_CODES],
  ['review finding kinds', schema => schema.review.properties.findings.items.properties.kind, DRAFT_KINDS],
  ['review finding codes', schema => schema.review.properties.findings.items.properties.code, FINDING_CODES],
]) {
  test(`the clerk schema copies ${name} from the research code`, async () => {
    const { calls } = await run();
    assert.deepEqual(select(calls[0].options.schema.properties.answer.properties).enum, expected);
  });
}

for (const [name, select, fields] of [
  ['the answer', schema => schema, ['rounds']],
  ['pages[]', schema => schema.pages.items.properties, ['i', 'quotesChecked', 'quotesFound', 'sameAs']],
  ['counts', schema => schema.counts.properties,
    ['pages', 'captured', 'reused', 'sameDocument', 'failed', 'filled', 'quotesChecked', 'quotesFound']],
  ['plan', schema => schema.plan.properties, ['proposal', 'created', 'reused']],
  ['plan.items[]', schema => schema.plan.properties.items.items.properties, ['index']],
  ['plan.lint[]', schema => schema.plan.properties.lint.items.properties, ['count']],
  ['review.findings[]', schema => schema.review.properties.findings.items.properties, ['index', 'line']],
]) {
  for (const field of fields) {
    test(`the clerk schema requires an integer for ${name}.${field}`, async () => {
      const { calls } = await run();
      const schema = calls[0].options.schema.properties.answer.properties;
      assert.equal(select(schema)[field]?.type, 'integer');
    });
  }
}

for (const [role, statuses] of [['Read', ['handed-in', 'nothing-found', 'could-not-hand-in']],
  ['Judge', ['handed-in', 'could-not-hand-in']], ['reviewer', ['handed-in', 'could-not-hand-in']]]) {
  test(`the ${role} result allows only its fixed hand-in statuses`, async () => {
    const { calls } = await run();
    assert.deepEqual(calls.find(call => call.tag === role).options.schema.properties, {
      status: { type: 'string', enum: statuses },
    });
  });
}
