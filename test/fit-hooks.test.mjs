import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureFitPrompt } from '../hooks/fit-prompt.ts';
import { captureFitReply } from '../hooks/fit-reply.ts';
import { runFitFixtureNode } from './fit-fixture.mjs';
import { REPO_ROOT } from './helpers.mjs';

const PROMPT = `Rubric: ${join(REPO_ROOT, 'rubric.md')}\nPage: ${join(REPO_ROOT, 'lesson.html')}\nFit hash: ${'ab'.repeat(32)}`;
const REPLY = 'success: MET - "nothing on the page" - Fixture report.\nVERDICT: FITS';
const AGENT = 'a123';
const TYPE = 'research-vault:fit-reader';
const RECORDED_AT = Date.parse('2026-12-10T12:34:56Z');
const launch = (status, type = TYPE, prompt = PROMPT) => ({
  hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_input: { subagent_type: type, prompt },
  tool_response: { agentId: AGENT, status, ...(status === 'completed' && { content: 'this is not the reader reply' }) },
});
const stop = (message = REPLY, type = TYPE) => ({
  hook_event_name: 'SubagentStop', agent_type: type, agent_id: AGENT, last_assistant_message: message,
});
const handback = (message = REPLY, type = TYPE) => ({
  hook_event_name: 'PostToolUse', tool_name: 'SubagentHandback', agent_type: type, agent_id: AGENT, tool_input: { message },
});

function state(t) {
  const path = mkdtempSync(join(tmpdir(), 'rv-fit-hooks-'));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = path;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    rmSync(path, { recursive: true, force: true });
  });
  return path;
}

function invoke(hook, input, dir) {
  const result = runFitFixtureNode([join(REPO_ROOT, 'hooks', `fit-${hook}.mjs`)], {
    input: JSON.stringify(input), env: { XDG_STATE_HOME: dir },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  return result.stderr;
}

const capture = { prompt: captureFitPrompt, reply: captureFitReply };
const agents = (dir) => join(dir, 'research-vault', 'fit', 'agents');
const read = (dir, name) => JSON.parse(readFileSync(join(agents(dir), name), 'utf8'));

for (const [label, events, route, foreground] of [
  ['background reader', (prompt) => [['prompt', launch('async_launched', TYPE, prompt)], ['reply', stop()]], 'SubagentStop', false],
  ['foreground reader reporting before Agent completed', (prompt) => [['reply', stop()], ['prompt', launch('completed', TYPE, prompt)]], 'SubagentStop', true],
  ['handback followed by an empty stop', (prompt) => [['prompt', launch('async_launched', TYPE, prompt)], ['reply', handback()], ['reply', stop('')]], 'SubagentHandback', false],
]) {
  test(`fit hooks store one prompt and one reply for a ${label}`, (t) => {
    const dir = state(t);
    t.mock.method(Date, 'now', () => RECORDED_AT);
    const rubric = join(dir, 'rubric.md');
    const prompt = PROMPT.replace(/^Rubric: .+/, `Rubric: ${rubric}`);
    const bytes = Buffer.from('Interview rubric.\n');
    const rubricSha256 = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(rubric, bytes);
    for (const [hook, event] of events(prompt)) capture[hook](event);
    assert.deepEqual(readdirSync(agents(dir)).sort(), [`${AGENT}.prompt.json`, `${AGENT}.reply-1.json`]);
    assert.deepEqual(read(dir, `${AGENT}.prompt.json`), { prompt, exact: true, cut: false, recordedAt: RECORDED_AT, rubricSha256 });
    assert.deepEqual(read(dir, `${AGENT}.reply-1.json`), { text: REPLY, cut: false, route, ...(!foreground && { rubricSha256 }) });
  });
}

test('fit prompt hook records a malformed prompt as inexact', (t) => {
  const dir = state(t);
  t.mock.method(Date, 'now', () => RECORDED_AT);
  const prompt = PROMPT + '\nExtra direction.';
  captureFitPrompt(launch('async_launched', TYPE, prompt));
  assert.deepEqual(read(dir, `${AGENT}.prompt.json`), { prompt, exact: false, cut: false, recordedAt: RECORDED_AT });
});

test('fit reply hook numbers multiple deliveries without overwriting', (t) => {
  const dir = state(t);
  captureFitReply(stop());
  captureFitReply(handback('Second delivery.'));
  assert.equal(read(dir, `${AGENT}.reply-1.json`).text, REPLY);
  assert.equal(read(dir, `${AGENT}.reply-2.json`).text, 'Second delivery.');
});

for (const [hook, event, unrelated] of [
  ['prompt', launch('async_launched'), launch('async_launched', 'other-reader')],
  ['reply', stop(), stop(REPLY, 'other-reader')],
]) {
  test(`fit ${hook} hook ignores another agent type`, (t) => {
    const dir = state(t);
    capture[hook](unrelated);
    assert.equal(existsSync(agents(dir)), false);
  });

  test(`fit ${hook} hook exits successfully when its store cannot be written`, (t) => {
    const dir = state(t);
    const blocked = join(dir, 'file');
    writeFileSync(blocked, 'unchanged');
    assert.equal(invoke(hook, event, blocked), 'research-vault: could not store fit reader event\n');
    assert.deepEqual(readdirSync(dir), ['file']);
    assert.equal(readFileSync(blocked, 'utf8'), 'unchanged');
  });
}

test('fit reply hook leaves the store unchanged for an unqualified fit-reader agent', (t) => {
  const dir = state(t);
  captureFitReply(stop(REPLY, 'fit-reader'));
  assert.deepEqual(readdirSync(dir), []);
});
