import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run } from '../bin/commands/gate.ts';
import { tmpVault } from './helpers.mjs';

const code = 'r-0123456789ab';
const other = 'r-abcdef012345';
const reply = round => '```json\r\n' + JSON.stringify({ round, units: [], outside: [] }) + '\r\n```\r\n\r\nVERDICT: PASS\r\n';
const call = (message, id = 'handback', name = 'SubagentHandback') => ({
  type: 'assistant', message: { content: [{ type: 'tool_use', name, id, input: { message } }] },
});
const receipt = (id = 'handback', success = true, is_error = false) => ({
  type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error,
    content: [{ type: 'text', text: JSON.stringify({ success }) }] }] },
});
const assignment = { type: 'user', message: { content: 'Review these units.' } };

function fixture(t) {
  const cwd = realpathSync(tmpVault('rv-transcript-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const transcript = join(cwd, 'task.jsonl');
  const output = join(cwd, 'reply.md');
  const folder = join(cwd, 'parts');
  mkdirSync(folder);
  const stdout = [], stderr = [];
  t.mock.method(process.stdout, 'write', text => { stdout.push(text); return true; });
  t.mock.method(process.stderr, 'write', text => { stderr.push(text); return true; });
  const rows = (...messages) => writeFileSync(transcript, messages.map(row => JSON.stringify(row)).join('\n') + '\n');
  const extract = (options = { out: output }, input = transcript) => run({ _: ['gate', 'reply', input], cwd, ...options });
  const prompt = (part, round) => writeFileSync(join(folder, `part-${part}-prompt.md`), `reply format:\n  "round": "${round}",\n`);
  const snapshot = () => readdirSync(cwd, { recursive: true }).sort().map(name => {
    const path = join(cwd, name);
    const stat = lstatSync(path);
    return [name, stat.isDirectory() ? null : stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path)];
  });
  const refuse = async (reason, options, input, exit = 1) => {
    const before = snapshot();
    assert.equal(await extract(options, input), exit);
    assert.deepEqual(stdout, []);
    assert.equal(stderr.length, 1);
    assert.match(stderr.pop(), reason);
    assert.deepEqual(snapshot(), before);
  };
  return { cwd, transcript, output, folder, rows, extract, prompt, refuse, stdout };
}

test('extracts the last of two delivered hand-backs', async t => {
  const f = fixture(t);
  f.rows(assignment, call(reply(other), 'earlier'), receipt('earlier'), assignment, call(reply(code)), receipt());
  assert.equal(await f.extract(), 0);
  assert.equal(readFileSync(f.output, 'utf8'), reply(code));
});

test('routes the reply to its unique matching part and preserves non-ASCII bytes', async t => {
  const f = fixture(t);
  const message = reply(code).replace('"outside":[]', '"outside":[{"line":7,"finding":"café 🐚"}]');
  f.rows(assignment, { type: 'api-request-blob' }, call(message), receipt(), { type: 'api-request' });
  f.prompt(1, other);
  f.prompt(2, code);
  assert.equal(await f.extract({ replies: f.folder }), 0);
  const output = join(f.folder, 'part-2-reply.md');
  assert.deepEqual(readFileSync(output), Buffer.from(message));
  assert.deepEqual(readdirSync(f.folder).sort(), ['part-1-prompt.md', 'part-2-prompt.md', 'part-2-reply.md']);
  assert.deepEqual(f.stdout, [`${output}  ${Buffer.byteLength(message)} bytes\n`]);
});

for (const [name, messages] of [
  ['a receipt for another tool id', [call(reply(code)), receipt('other')]],
  ['a reused tool id', [call(reply(other)), receipt(), call(reply(code)), receipt()]],
  ['an unsuccessful result', [call(reply(code)), receipt('handback', false)]],
  ['a result flagged as an error', [call(reply(code)), receipt('handback', true, true)]],
  ['a later assignment', [call(reply(code)), receipt(), assignment]],
  ['a later unfinished hand-back', [call(reply(other), 'earlier'), receipt('earlier'), call(reply(code))]],
  ['a plain final text', [{ type: 'assistant', message: { content: [{ type: 'text', text: reply(code) }] } }]],
  ['a different tool name', [call(reply(code), 'handback', 'OtherTool'), receipt()]],
]) {
  test(`refuses ${name} without writing a reply`, async t => {
    const f = fixture(t);
    f.rows(assignment, ...messages);
    await f.refuse(/^gate reply: the transcript does not end in a delivered hand-back\n$/);
  });
}

test('refuses a round code that appears only inside quoted content', async t => {
  const f = fixture(t);
  f.rows(call(JSON.stringify({ units: [{ quote: `"round": "${code}"` }] })), receipt());
  await f.refuse(/^gate reply: the reply has no readable round code; ask the reviewer for a corrected copy\n$/);
});

test('refuses a receipt that is not a single JSON text block', async t => {
  const f = fixture(t);
  const text = { type: 'text', text: '{"success":true}' };
  for (const change of [
    row => { row.message.content[0].content[0].text = 'Error: not delivered'; },
    row => { row.message.content[0].content.push(text); },
    row => { row.message.content.push(text); },
  ]) {
    const delivered = receipt();
    change(delivered);
    f.rows(call(reply(code)), delivered);
    await f.refuse(/does not end in a delivered hand-back/);
  }
});

test('refuses text after a hand-back in the same assistant message', async t => {
  const f = fixture(t);
  const handback = call(reply(code));
  handback.message.content.push({ type: 'text', text: 'There is more to say.' });
  f.rows(handback, receipt());
  await f.refuse(/does not end in a delivered hand-back/);
});

test('refuses a round code with too few digits', async t => {
  const f = fixture(t);
  f.rows(call(reply(code.slice(0, -1))), receipt());
  await f.refuse(/no readable round code/);
});

test('refuses a part prompt without a round line even when another prompt matches', async t => {
  const f = fixture(t);
  f.rows(call(reply(code)), receipt());
  writeFileSync(join(f.folder, 'part-1-prompt.md'), 'Review these units.');
  f.prompt(2, code);
  await f.refuse(/part-1-prompt\.md must name exactly one round/, { replies: f.folder });
});

test('refuses a delivered reply for a foreign part round', async t => {
  const f = fixture(t);
  f.rows(call(reply(code)), receipt());
  f.prompt(1, other);
  await f.refuse(/expected exactly one part prompt/, { replies: f.folder });
});

test('refuses a round named in two part prompts', async t => {
  const f = fixture(t);
  f.rows(call(reply(code)), receipt());
  f.prompt(1, code);
  f.prompt(2, code);
  await f.refuse(/expected exactly one part prompt/, { replies: f.folder });
});

test('refuses a linked prompt and leaves its target unchanged', async t => {
  const f = fixture(t);
  const outside = join(f.cwd, 'other.md');
  const content = `  "round": "${code}",\n`;
  writeFileSync(outside, content);
  symlinkSync(outside, join(f.folder, 'part-1-prompt.md'));
  f.rows(call(reply(code)), receipt());
  await f.refuse(/is a link; pass the file it points to:/, { replies: f.folder });
  assert.equal(readFileSync(outside, 'utf8'), content);
});

test('refuses a linked transcript and names its target', async t => {
  const f = fixture(t);
  const link = join(f.cwd, 'task.output');
  f.rows(call(reply(code)), receipt());
  const before = readFileSync(f.transcript);
  symlinkSync(f.transcript, link);
  await f.refuse(/task\.output is a link; pass the file it points to: .*task\.jsonl/, undefined, link);
  assert.deepEqual(readFileSync(f.transcript), before);
});

test('refuses a transcript in a linked directory and leaves the target unchanged', async t => {
  const f = fixture(t);
  const outside = realpathSync(tmpVault('rv-transcript-target-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  f.rows(call(reply(code)), receipt());
  const before = readFileSync(f.transcript);
  const target = join(outside, 'task.jsonl');
  writeFileSync(target, before);
  const link = join(f.cwd, 'linked-transcripts');
  symlinkSync(outside, link, 'dir');
  await f.refuse(/linked-transcripts is a link/, undefined, join(link, 'task.jsonl'));
  assert.deepEqual(readdirSync(outside), ['task.jsonl']);
  assert.deepEqual(readFileSync(target), before);
});

test('refuses a linked output directory and leaves its target unchanged', async t => {
  const f = fixture(t);
  const link = join(f.cwd, 'linked-parts');
  f.rows(call(reply(code)), receipt());
  f.prompt(1, code);
  const prompt = join(f.folder, 'part-1-prompt.md');
  const before = readFileSync(prompt);
  symlinkSync(f.folder, link, 'dir');
  await f.refuse(/linked-parts is a link/, { out: join(link, 'reply.md') });
  assert.deepEqual(readFileSync(prompt), before);
});

test('refuses invalid UTF-8 in the transcript', async t => {
  const f = fixture(t);
  f.rows({ type: 'api-request', metadata: 'invalid-byte-marker' }, call(reply(code)), receipt());
  const bytes = readFileSync(f.transcript);
  bytes[bytes.indexOf('invalid-byte-marker')] = 0xff;
  writeFileSync(f.transcript, bytes);
  await f.refuse(/not valid UTF-8/);
});

test('refuses a transcript with an incomplete trailing JSON line', async t => {
  const f = fixture(t);
  f.rows(call(reply(code)), receipt());
  writeFileSync(f.transcript, '{"type":"assistant"', { flag: 'a' });
  await f.refuse(/one JSON object per line/);
});

test('refuses a hand-back with an unpaired surrogate in its text', async t => {
  const f = fixture(t);
  f.rows(call(reply(code).replace('"outside":[]', '"outside":["\ud800"]')), receipt());
  await f.refuse(/cannot be written as UTF-8/);
});

test('refuses a transcript larger than 32 MiB', async t => {
  const f = fixture(t);
  f.rows(call(reply(code)), receipt());
  truncateSync(f.transcript, 32 * 1024 * 1024 + 1);
  await f.refuse(/must be a regular file of at most 33554432 bytes/);
});

test('refuses a reply larger than the recorder byte limit', async t => {
  const f = fixture(t);
  f.rows(call(reply(code) + ' '.repeat(262144)), receipt());
  await f.refuse(/the reply exceeds 262144 bytes/);
});

test('leaves an existing reply byte-identical', async t => {
  const f = fixture(t);
  f.rows(call(reply(code)), receipt());
  writeFileSync(f.output, 'existing');
  await f.refuse(/exists; rename the unusable reply first/);
  assert.equal(readFileSync(f.output, 'utf8'), 'existing');
});

test('--replies never overwrites a part reply or writes through a dangling part reply link', async t => {
  const f = fixture(t);
  f.rows(call(reply(code)), receipt());
  f.prompt(1, code);
  const output = join(f.folder, 'part-1-reply.md');
  writeFileSync(output, 'existing');
  await f.refuse(/exists; rename the unusable reply first/, { replies: f.folder });
  rmSync(output);
  symlinkSync(join(f.cwd, 'missing.md'), output);
  await f.refuse(/exists; rename the unusable reply first/, { replies: f.folder });
});

test('gate reply rejects unknown flags and extra positional paths', async t => {
  const f = fixture(t);
  f.rows(call(reply(code)), receipt());
  await f.refuse(/^usage:/, { out: f.output, json: true }, undefined, 2);
  await f.refuse(/^usage:/, { out: f.output, _: ['gate', 'reply', f.transcript, 'extra.jsonl'] }, undefined, 2);
});

test('other gate commands reject --out', async t => {
  const f = fixture(t);
  await f.refuse(/^usage:/, { out: f.output, _: ['gate', 'staged'] }, undefined, 2);
});

test('refuses two destination flags with exit 2', async t => {
  const f = fixture(t);
  f.rows(call(reply(code)), receipt());
  await f.refuse(/^usage:/, { out: f.output, replies: f.folder }, undefined, 2);
});
