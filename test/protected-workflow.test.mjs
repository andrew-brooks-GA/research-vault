import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { handleDeskMessage } from '../bin/lib/desk.ts';
import { createRun } from '../bin/lib/research-run.ts';
import { REPO_ROOT, testEnv, tmpVault } from './helpers.mjs';
import { answer, args, clerkAnswer, compileWorkflow, complete, failure, handedIn, nothingFound,
  plan, roles, run, runSequence, secret, stop, waiting, workflowPath as path } from './workflow-harness.mjs';

const tags = ['Check', 'Read', 'Read', 'Sources', 'Judge', 'Plan', 'reviewer', 'Review'];

// Guard the workflow source against constructs outside the Workflow tool's script interface.
test('source scan: the protected workflow uses the Workflow script interface', () => {
  const script = readFileSync(path, 'utf8');
  assert.match(script, /^export const meta = \{/);
  assert.doesNotMatch(script, /\bimport\b|\brequire\(|Date\.now\(|Math\.random\(|new Date\(\)|\bagent\(\s*\{/);
  const code = script.replace(/`(?:\\[\s\S]|[^`\\])*`/g, '``');
  const defined = [...code.matchAll(/\b(?:const|let|function)\s+([A-Za-z_$][\w$]*)/g)].map(([, name]) => name);
  const allowed = new Set(['agent', 'parallel', 'pipeline', 'phase', 'log', 'workflow', 'if', 'for', 'while', 'switch', 'catch', 'Map', 'Set', 'String', 'Number', 'Boolean', 'start', ...defined]);
  const calls = [...code.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)].map(([, name]) => name);
  assert.deepEqual([...new Set(calls)].filter(name => !allowed.has(name)), []);
  const titles = [...script.slice(0, script.indexOf('\n}\n')).matchAll(/title: '([^']+)'/g)].map(([, title]) => title);
  assert.deepEqual(titles, ['Check', 'Read', 'Sources', 'Judge', 'Plan', 'Review']);
});

test('the protected workflow started with no args starts no agent and answers args-missing', async t => {
  const agent = t.mock.fn();
  const result = await compileWorkflow()(agent, undefined, undefined, undefined, undefined, undefined);
  assert.equal(agent.mock.callCount(), 0);
  assert.deepEqual(result, { protected: false, code: 'args-missing' });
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
    assert.deepEqual(inspectSchema(options.schema), []);
  }
});

test('a failed fresh setup starts no readers', async () => {
  const { calls, result } = await run({ Check: [failure, failure] });
  assert.deepEqual(result, { protected: false, code: 'setup-missing', runKey: args.runKey, clerk: { failure: 'no-reply' } });
  assert.deepEqual(calls.map(call => call.tag), ['Check', 'Check']);
});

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

test('the repository records reader task names the GitHub lookups and release quote rule', async () => {
  const { calls } = await run({}, { question: 'Which physics library should we use?', lanes: ['repository records', args.lanes[1]] });
  const { task } = calls.find(({ tag, options }) => tag === 'Read' && options.label === 'reader 1');
  const guidance = task.split('\n').find(line => line.startsWith('If this kind of source is repository records'));
  assert.ok(guidance, 'repository records guidance');
  for (const text of [
    '`https://api.github.com/repos/<owner>/<repo>`',
    'its `/license` (download_url is the licence file) and its `/releases/latest`',
    'Quote a release record from "published_at" into the release text; this is the one quote that need not be a whole sentence.',
  ]) {
    assert.ok(guidance.includes(text), text);
  }
});

test('a run with no usable pages stops before calling the judge', async () => {
  const empty = answer('no-pages', 'sources', { slots: ['empty', 'empty'] });
  const { calls, result } = await run({ Sources: [empty] });
  assert.deepEqual(result, stop('no-pages', empty));
  assert.deepEqual(calls.map(call => call.tag), tags.slice(0, 4));
});

const refused = answer('judge', 'plan', { handIns: 1, items: [{ kind: 'note', index: 2, code: 'id-taken' }] });
test('a refused plan gives the next judge the step’s exact refused items', async () => {
  const { calls, result } = await run({ Judge: [handedIn, handedIn], Plan: [refused, plan] });
  const judges = calls.filter(({ tag }) => tag === 'Judge');
  assert.equal(judges.length, 2);
  assert.ok(!judges[0].task.includes(JSON.stringify(refused.items)));
  assert.ok(judges[1].task.includes(JSON.stringify(refused.items)));
  assert.deepEqual(result, stop('complete', complete));
});

test('three refused plans stop without calling the reviewer', async () => {
  const third = { ...refused, next: 'stop', handIns: 3 };
  const { calls, result } = await run({ Judge: [handedIn, handedIn, handedIn], Plan: [refused, { ...refused, handIns: 2 }, third] });
  assert.deepEqual(result, stop('plan-stopped', third));
  assert.deepEqual(calls.map(call => call.tag), [...tags.slice(0, 4), 'Judge', 'Plan', 'Judge', 'Plan', 'Judge', 'Plan']);
});

test('a plan that needs repair stops without another proposal or a review', async () => {
  const repair = answer('stop', 'plan', { handIns: 1, items: [{ kind: 'plan', index: 0, code: 'state-io' }] });
  const { calls, result } = await run({ Plan: [repair] });
  assert.deepEqual(result, stop('plan-stopped', repair));
  assert.deepEqual(calls.map(call => call.tag), tags.slice(0, 6));
});

test('the second and third judge tasks carry only the judge ticket', async () => {
  const { calls } = await run({ Judge: [handedIn, handedIn, handedIn], Plan: [refused, { ...refused, handIns: 2 }, plan] });
  const retries = calls.filter(({ tag }) => tag === 'Judge').slice(1);
  assert.deepEqual(retries.map(({ task }) => task.match(/(?:clerk|first-reader|second-reader|judge|reviewer)-ticket/g)),
    [[args.tickets.judge], [args.tickets.judge]]);
});

for (const [phase, stage] of [['Sources', 'sources'], ['Plan', 'plan'], ['Review', 'review']]) {
  test(`the ${phase} stage stops after twelve clerk calls without a terminal answer`, async () => {
    const reply = answer('step', stage, { status: 'more' });
    const { calls, result } = await run({ [phase]: Array(13).fill(reply) });
    assert.deepEqual(result, stop(`${stage}-stopped`, reply));
    assert.deepEqual(calls.map(call => call.tag), [...tags.slice(0, tags.indexOf(phase)), ...Array(12).fill(phase)]);
  });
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

const wire = (next, stage, slots = ['handed-in', 'handed-in'], handIns = 0, items = [], status = 'complete') =>
  clerkAnswer({ status, next, stage, handIns, items, slots });
const judgeDue = wire('judge', 'plan');
const reviewDue = wire('review', 'review', undefined, 1);
const done = wire('done', 'review', undefined, 2);
const open = wire('read', 'sources', ['open', 'open'], 0, [], 'waiting');
const continuation = [['judge', handedIn], ['clerk', reviewDue], ['reviewer', handedIn], ['clerk', done]];
const readBoth = [['clerk', open], ['reader 1', handedIn], ['reader 2', handedIn]];
const resumed = { ...args, resumed: true };
const busy = wire('step', 'sources', ['open', 'handed-in'], 0, [], 'lock-busy');
const stallStarts = ['agent stalled on', 'agent lost its reply on', 'agent abandoned after'];

for (const [name, reply] of [
  ['resolves to null', null], ['throws', failure], ['reports a stall', new Error(stallStarts[0] + ' all 6 attempts')],
  ['reports error', { result: 'error' }], ['returns a malformed answer', { result: 'answer' }],
]) {
  test(`a Sources clerk that ${name} once is asked again and the run completes`, async () => {
    const { result, remaining, calls } = await runSequence([...readBoth, ['clerk', reply], ['clerk', judgeDue], ...continuation]);
    assert.equal(result.code, 'complete');
    assert.equal(remaining, 0);
    assert.equal(calls.filter(call => call.phase === 'Sources').length, 2);
  });
}

for (const [start, expected] of [...stallStarts.map(start => [start, 'timeout']), ['other error', 'no-reply']]) {
  test(`a clerk that fails twice with ${start} stops with ${expected} and no error text`, async () => {
    const error = new Error(start + ' ' + secret);
    const { result, remaining } = await runSequence([...readBoth, ['clerk', error], ['clerk', error]]);
    assert.equal(remaining, 0);
    assert.equal(result.code, 'sources-stopped');
    assert.deepEqual(result.clerk, { failure: expected });
    assert.ok(!JSON.stringify(result).includes(secret));
  });
}

test('a refused clerk is not asked again, and the result names the refusal', async () => {
  const { result, calls } = await runSequence([...readBoth, ['clerk', { result: 'refused', refusal: 'bad-ticket' }]]);
  assert.deepEqual(calls.map(call => call.label), ['clerk', 'reader 1', 'reader 2', 'clerk']);
  assert.equal(result.code, 'sources-stopped');
  assert.deepEqual(result.clerk, { failure: 'refused', refusal: 'bad-ticket' });
});

for (const refusal of [undefined, 'unknown-code']) {
  test(`a refusal with ${refusal ?? 'no code'} is malformed`, async () => {
    const reply = refusal === undefined ? { result: 'refused' } : { result: 'refused', refusal };
    const { result, remaining } = await runSequence([...readBoth, ['clerk', reply], ['clerk', reply]]);
    assert.equal(remaining, 0);
    assert.deepEqual(result.clerk, { failure: 'malformed' });
  });
}

test('a field the clerk adds is in no later task and not in the result', async () => {
  const item = { kind: 'note', index: 0, code: 'id-taken', extra: secret };
  const dirty = wire('judge', 'plan', undefined, 1, [item]);
  dirty.answer.extra = secret;
  const last = wire('done', 'review', undefined, 3);
  last.answer.extra = secret;
  const { calls, result } = await runSequence([...readBoth, ['clerk', dirty], ...continuation.slice(0, -1), ['clerk', last]]);
  assert.equal(result.code, 'complete');
  assert.ok(calls.every(({ task }) => !task.includes(secret)));
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('a busy clerk with open slots starts no reader and is asked again with the same give-up list', async () => {
  const { calls, result } = await runSequence([['clerk', open], ['reader 1', nothingFound], ['reader 2', handedIn],
    ['clerk', { ...busy, answer: { ...busy.answer, slots: ['open', 'open'] } }],
    ['clerk', judgeDue], ...continuation]);
  assert.equal(result.code, 'complete');
  assert.deepEqual(calls.filter(call => call.phase === 'Sources').map(call => call.task.match(/giveUp list: (.*)/)?.[1]), ['[1]', '[1]']);
});

test('a clerk that stays busy is asked twelve times and the run stops', async () => {
  const { calls, result } = await runSequence([...readBoth, ...Array(12).fill(['clerk', busy])]);
  assert.equal(calls.filter(call => call.phase === 'Sources').length, 12);
  assert.equal(result.code, 'sources-stopped');
});

test('a clerk that is busy six times and then done lets the run complete', async () => {
  const { result, remaining } = await runSequence([...readBoth, ...Array(6).fill(['clerk', busy]), ['clerk', done]]);
  assert.equal(remaining, 0);
  assert.equal(result.code, 'complete');
});

test('open slots that are all given up and stay open end the run after twelve calls', async () => {
  const { calls, result } = await runSequence([['clerk', open], ['reader 1', nothingFound], ['reader 2', nothingFound],
    ...Array(12).fill(['clerk', open])]);
  assert.equal(result.code, 'sources-stopped');
  assert.equal(calls.filter(call => call.phase === 'Sources').length, 12);
  assert.equal(calls.filter(call => call.phase === 'Read').length, 2);
});

const firstOpen = wire('read', 'sources', ['open', 'handed-in'], 0, [], 'waiting');
test('a reader that resolves to null is started once more, and the other lane is not', async () => {
  const { calls, result } = await runSequence([['clerk', open], ['reader 1', null], ['reader 2', handedIn],
    ['clerk', firstOpen], ['reader 1', handedIn], ['clerk', judgeDue], ...continuation]);
  assert.equal(result.code, 'complete');
  assert.deepEqual(calls.filter(call => call.phase === 'Read').map(call => call.label), ['reader 1', 'reader 2', 'reader 1']);
});

test('a reader that found nothing is not started again', async () => {
  const { calls, result } = await runSequence([['clerk', open], ['reader 1', nothingFound], ['reader 2', handedIn],
    ['clerk', firstOpen], ['clerk', judgeDue], ...continuation]);
  assert.equal(result.code, 'complete');
  assert.equal(calls.filter(call => call.label === 'reader 1').length, 1);
});

test('a reader whose reply was lost after an empty hand-in is not started again', async () => {
  const { calls, result } = await runSequence([['clerk', open], ['reader 1', null], ['reader 2', null],
    ['clerk', wire('read', 'sources', ['empty', 'open'], 0, [], 'waiting')], ['reader 2', handedIn],
    ['clerk', judgeDue], ...continuation]);
  assert.equal(result.code, 'complete');
  assert.deepEqual(calls.filter(call => call.phase === 'Read').map(call => call.label), ['reader 1', 'reader 2', 'reader 2']);
});

test('a slot whose reader failed twice is given up and the run goes on with the other lane', async () => {
  const { calls, result } = await runSequence([['clerk', open], ['reader 1', failure], ['reader 2', handedIn],
    ['clerk', firstOpen], ['reader 1', failure], ['clerk', judgeDue], ...continuation]);
  assert.equal(result.code, 'complete');
  assert.match(calls.filter(call => call.phase === 'Sources').at(-1).task, /giveUp list: \[1\]/);
});

test('a judge whose reply was lost after its hand-in was taken does not end the run', async () => {
  const { result, remaining } = await runSequence([...readBoth, ['clerk', judgeDue], ['judge', null], ...continuation.slice(1)]);
  assert.equal(remaining, 0);
  assert.equal(result.code, 'complete');
});

test('a judge whose reply was lost and whose plan was refused is started again with the refused items', async () => {
  const items = [{ kind: 'note', index: 0, code: 'id-taken' }];
  const { calls, result } = await runSequence([...readBoth, ['clerk', judgeDue], ['judge', null],
    ['clerk', wire('judge', 'plan', undefined, 1, items)], ...continuation]);
  assert.equal(result.code, 'complete');
  assert.ok(calls.filter(call => call.label === 'judge').at(-1).task.includes(JSON.stringify(items)));
});

for (const [role, code, before, after] of [
  ['judge', 'plan-stopped', [['clerk', judgeDue]], judgeDue],
  ['reviewer', 'review-stopped', [['clerk', judgeDue], ['judge', handedIn], ['clerk', reviewDue]], wire('stop', 'review', undefined, 1)],
]) {
  test(`a ${role.toLowerCase()} that handed nothing in ends the run with ${code}`, async () => {
    const { result, remaining, calls } = await runSequence([...readBoth, ...before, [role, null], ['clerk', after]]);
    assert.equal(remaining, 0);
    assert.equal(result.code, code);
    assert.equal(calls.filter(call => call.label === role.toLowerCase()).length, 1);
  });
}

test('a run resumed with its sources done starts at the judge and starts no reader', async () => {
  const { result, calls } = await runSequence([['clerk', judgeDue], ...continuation], resumed);
  assert.equal(result.code, 'complete');
  assert.equal(calls[1].label, 'judge');
  assert.ok(calls.every(call => call.phase !== 'Read'));
});

test('a run resumed from the printed object alone starts the second slot with the second ticket and lane', { timeout: 20_000 }, async t => {
  const root = realpathSync(tmpVault('rv-workflow-resume-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { runKey, tickets } = createRun(root, { question: args.question, slots: 2, storeText: false, liveCheck: false });
  const handIn = await handleDeskMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'hand_in', arguments: { ticket: tickets.readers[0], result: { pages: [] } } } }, { flag: root });
  assert.equal(handIn.result.content[0].text, 'accepted: hand_in');

  const stdout = join(root, 'resume.stdout');
  const stderr = join(root, 'resume.stderr');
  const output = openSync(stdout, 'w');
  const errors = openSync(stderr, 'w');
  try {
    const child = spawn(process.execPath, [join(REPO_ROOT, 'bin/research-vault.mjs'), 'research', 'resume', runKey, '--vault', root],
      { cwd: root, env: testEnv(), timeout: 10_000, stdio: ['ignore', output, errors] });
    assert.deepEqual(await once(child, 'exit'), [0, null], readFileSync(stderr, 'utf8'));
  } finally {
    closeSync(output);
    closeSync(errors);
  }
  const printed = JSON.parse(readFileSync(stdout, 'utf8'));
  assert.deepEqual(printed.slots, ['empty', 'open']);
  const { calls, result } = await runSequence([['clerk', wire('read', 'sources', printed.slots)], ['reader 2', handedIn],
    ['clerk', judgeDue], ...continuation], printed);
  assert.equal(result.code, 'complete');
  const readers = calls.filter(call => call.phase === 'Read');
  assert.deepEqual(readers.map(call => call.label), ['reader 2']);
  assert.ok(readers[0].task.includes(`ticket: "${printed.tickets.readers[1]}"`));
  assert.ok(!readers[0].task.includes(printed.tickets.readers[0]));
  assert.ok(readers[0].task.includes(printed.lanes[1]));
  assert.ok(readers[0].task.includes(JSON.stringify(printed.values)));
});

test('a resumed run whose clerk fails twice returns sources-stopped', async () => {
  const { result, remaining } = await runSequence([['clerk', failure], ['clerk', failure]], resumed);
  assert.equal(remaining, 0);
  assert.deepEqual(result, { protected: true, code: 'sources-stopped', runKey: args.runKey, clerk: { failure: 'no-reply' } });
});

test('lanes that do not match the reader tickets give args-missing and start no agent', async () => {
  const { result, calls } = await runSequence([], { ...args, lanes: [] });
  assert.deepEqual(result, { protected: false, code: 'args-missing' });
  assert.deepEqual(calls, []);
});
