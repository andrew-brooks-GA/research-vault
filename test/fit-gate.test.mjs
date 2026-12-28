import { claimsFixture } from './helpers.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { run as gate } from '../bin/commands/gate.ts';
import { fitHash, fitSubject, lessonFits, prepareRubric, recordFit } from '../bin/lib/fit.ts';
import { storeFitPrompt, storeFitReply } from '../bin/lib/fit-store.ts';
import { appendLedgerRow, ledgerRows } from '../bin/lib/gate-ledger.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { testEnv } from './helpers.mjs';

const PAGE = 'ws/drafts/0001-total.html';
const HTML = '<html><body><p>Find the <strong title="greater > lesser">total</strong>&nbsp; &amp;\n compare &#x32; sums + one.</p></body></html>';
const GOOD = 'constraint-1: MET - "Find the total & compare 2 sums + one." - The page asks for a total.\nVERDICT: FITS';
const ABSENT_QUOTE = GOOD.replace('Find the total & compare 2 sums + one.', 'I am not on the page.');
const NOW = new Date('2026-12-10T12:34:56Z');
const QUIZ = '<script type="application/json" data-quiz>{"items":[{"q":"What is the total?","options":["Two","Three"]}]}</script>';
const CALIBRATION_LINES = [
  'constraint-1: MET - "Press Check my work when you are done." - The page covers one lab with three short tasks, which fits a 60-minute session.',
  'constraint-2: MET - "One Pod calls another by its IP address and port." - The diagram comes before the explaining prose and before the task.',
  'VERDICT: FITS',
];

function workspace(t, mission = '# Mission\n## Constraints\n- Keep it short.\n') {
  const root = mkdtempSync(join(tmpdir(), 'rv-fit-gate-'));
  const prev = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(root, 'state');
  t.after(() => {
    if (prev === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prev;
    rmSync(root, { recursive: true, force: true });
  });
  const vault = join(root, 'vault');
  const ws = join(root, 'ws');
  const page = join(root, PAGE);
  mkdirSync(join(ws, 'drafts'), { recursive: true });
  mkdirSync(vault);
  writeFileSync(join(root, '.research-vault.json'), '{"vault":"vault","gates":{"globs":["note.md"]}}');
  writeFileSync(join(ws, 'MISSION.md'), mission);
  writeFileSync(join(ws, 'PATH.md'), '1. Find the total | lesson: 0001-total\n');
  writeFileSync(page, HTML);
  return { root, ws, page, vault, ledger: join(root, '.research-vault-ledger.jsonl') };
}

function rubricLines(ctx) {
  const result = prepareRubric(ctx.root, fitSubject(ctx.page));
  assert.ok(result.lines, result.refusal?.join('\n'));
  return result.lines;
}

function send(ctx, agent, reply = GOOD, alterPrompt = (prompt) => prompt) {
  dispatch(ctx, agent, alterPrompt);
  storeFitReply(agent, reply, 'SubagentStop');
}

function failFitFileCall(t, method, faultPath, code) {
  const original = fs[method];
  const mock = t.mock.method(fs, method, (...args) => {
    if (faultPath(...args)) throw Object.assign(new Error(`injected ${method} failure`), { code });
    return original(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

test('a fit reply that cannot be linked leaves no file for the reader', t => {
  workspace(t);
  const dir = join(process.env.XDG_STATE_HOME, 'research-vault', 'fit', 'agents');
  storeFitPrompt('reader', 'keep this prompt');
  const prompt = readFileSync(join(dir, 'reader.prompt.json'));
  const destination = join(dir, 'reader.reply-1.json');
  failFitFileCall(t, 'linkSync', (_source, target) => target === destination, 'ENOTSUP');
  assert.throws(() => storeFitReply('reader', GOOD, 'SubagentStop'), { code: 'ENOTSUP' });
  assert.deepEqual(readdirSync(dir), ['reader.prompt.json']);
  assert.deepEqual(readFileSync(join(dir, 'reader.prompt.json')), prompt);
});

test('a fit reply whose clean-up fails is still stored', t => {
  workspace(t);
  const dir = join(process.env.XDG_STATE_HOME, 'research-vault', 'fit', 'agents');
  const destination = join(dir, 'reader.reply-1.json');
  failFitFileCall(t, 'unlinkSync', path => dirname(path) === dir && path.endsWith('.tmp') && existsSync(destination), 'EACCES');
  storeFitReply('reader', GOOD, 'SubagentStop');
  assert.deepEqual(JSON.parse(readFileSync(destination, 'utf8')), { text: GOOD, cut: false, route: 'SubagentStop' });
});

function dispatch(ctx, agent, alterPrompt = (prompt) => prompt) {
  const [rubric, hash] = rubricLines(ctx);
  const path = rubric.slice('rubric: '.length);
  storeFitPrompt(agent, alterPrompt(`Rubric: ${path}\nPage: ${ctx.page}\nFit hash: ${hash.slice('fit hash: '.length)}`));
  return path;
}

async function command(ctx, ...words) {
  let out = '', err = '';
  const writeOut = process.stdout.write, writeErr = process.stderr.write;
  process.stdout.write = (chunk) => { out += chunk; return true; };
  process.stderr.write = (chunk) => { err += chunk; return true; };
  let pending;
  try { pending = gate({ _: ['gate', ...words], cwd: ctx.root, vault: ctx.vault, check: true }); }
  finally { process.stdout.write = writeOut; process.stderr.write = writeErr; }
  return { code: await pending, out, err };
}

test('gate rubric writes to the workspace and prints that path', async (t) => {
  const ctx = workspace(t);
  const result = await command(ctx, 'rubric', PAGE);
  assert.equal(result.code, 0, result.err);
  const [, path, hash] = /^rubric: (.+)\nfit hash: ([a-f\d]{64})\n$/.exec(result.out) ?? [];
  assert.equal(path, join(ctx.ws, '.teach-fit', hash, 'rubric.md'));
  assert.match(readFileSync(path, 'utf8'), /^- constraint-1 \[Keep it short\.\]/m);
  assert.equal(existsSync(process.env.XDG_STATE_HOME), false);
});

test('gate rubric writes only reader lines with indented lists', async (t) => {
  const ctx = workspace(t, '# Mission\n## Success looks like\n- Find the total.\n## Constraints\n- Depth: tasks first\n');
  const result = await command(ctx, 'rubric', PAGE);
  assert.equal(result.code, 0, result.err);
  const [, path] = /^rubric: (.+)\nfit hash: [a-f\d]{64}\n$/.exec(result.out) ?? [];
  const rubric = readFileSync(path, 'utf8');
  assert.match(rubric, /^# Lesson fit rubric\n\nEach line comes from an answer in the opening interview\./);
  assert.match(rubric, /^- success \[Find the total\.\].*\n  - Find the total\./m);
  assert.doesNotMatch(rubric, /^- task-checked/m);
  assert.match(rubric, /^- task-first \[Depth: tasks first\] \(absence\)/m);
});

test('workspace discovery prunes fit scratch', (t) => {
  const ctx = workspace(t);
  const scratch = join(ctx.ws, '.teach-fit', 'ab'.repeat(32));
  mkdirSync(scratch, { recursive: true });
  writeFileSync(join(scratch, 'MISSION.md'), '# Scratch\n');
  assert.deepEqual(teachGate.findWorkspaces(ctx.root, ctx.vault), [ctx.ws]);
});

const RUBRIC_CHANGED = 'gate fit: the rubric file was changed or is missing. Run gate rubric again and dispatch new readers.\n';

for (const [change, changeRubric] of [
  ['edited after gate rubric', (_ctx, path) => appendFileSync(path, 'A different requirement.\n')],
  ['replaced by a link inside the workspace', (ctx, path) => {
    const target = join(ctx.ws, 'replacement.md');
    const body = readFileSync(path);
    renameSync(path, target);
    symlinkSync(target, path, 'file');
    return () => {
      assert.equal(lstatSync(path).isSymbolicLink(), true);
      assert.deepEqual(readFileSync(target), body);
    };
  }],
  ['different when the prompt was stored', captureWithChangedRubric('prompt')],
  ['different when the reply was stored', captureWithChangedRubric('reply')],
]) {
  test(`gate fit leaves the ledger unchanged when the rubric was ${change}`, async (t) => {
    const ctx = workspace(t);
    claimsFixture(teachGate, ctx.root, ctx.page, 'PASS');
    const before = readFileSync(ctx.ledger);
    send(ctx, 'one');
    send(ctx, 'two');
    const [rubric, hash] = rubricLines(ctx);
    const path = rubric.slice('rubric: '.length);
    const verify = changeRubric(ctx, path, hash.slice('fit hash: '.length));
    const result = await command(ctx, 'fit', PAGE);
    assert.deepEqual(readFileSync(ctx.ledger), before);
    assert.deepEqual(result, { code: 1, out: '', err: RUBRIC_CHANGED });
    verify?.();
  });
}

test('gate fit refuses a rubric that the hooks recorded as too large', async (t) => {
  const ctx = workspace(t);
  claimsFixture(teachGate, ctx.root, ctx.page, 'PASS');
  const before = readFileSync(ctx.ledger);
  send(ctx, 'one');
  const [rubric, hash] = rubricLines(ctx);
  const path = rubric.slice('rubric: '.length);
  const body = readFileSync(path);
  writeFileSync(path, Buffer.alloc(1_048_577, 'x'));
  storeFitPrompt('two', `Rubric: ${path}\nPage: ${ctx.page}\nFit hash: ${hash.slice('fit hash: '.length)}`);
  storeFitReply('two', GOOD, 'SubagentStop');
  writeFileSync(path, body);
  const result = await command(ctx, 'fit', PAGE);
  assert.deepEqual(result, { code: 1, out: '', err: RUBRIC_CHANGED });
  assert.deepEqual(readFileSync(ctx.ledger), before);
  assert.deepEqual(readFileSync(path), body);
  const agents = join(process.env.XDG_STATE_HOME, 'research-vault', 'fit', 'agents');
  for (const name of ['two.prompt.json', 'two.reply-1.json']) {
    assert.equal(JSON.parse(readFileSync(join(agents, name), 'utf8')).rubricSha256, 'too large', name);
  }
});

function captureWithChangedRubric(event) {
  return (ctx, path, hash, agent = 'two') => {
    const body = readFileSync(path);
    appendFileSync(path, 'A different requirement.\n');
    if (event === 'prompt') storeFitPrompt(agent, `Rubric: ${path}\nPage: ${ctx.page}\nFit hash: ${hash}`);
    else storeFitReply(agent, GOOD, 'SubagentHandback');
    writeFileSync(path, body);
  };
}

test('gate rubric lets new readers complete a fit after a digest refusal', async (t) => {
  const ctx = workspace(t);
  send(ctx, 'old-one');
  send(ctx, 'old-two');
  const [rubric, hash] = rubricLines(ctx);
  const path = rubric.slice('rubric: '.length);
  captureWithChangedRubric('reply')(ctx, path, hash.slice('fit hash: '.length), 'old-two');
  assert.deepEqual(await command(ctx, 'fit', PAGE), { code: 1, out: '', err: RUBRIC_CHANGED });
  assert.equal(existsSync(ctx.ledger), false);
  const retry = await command(ctx, 'rubric', PAGE);
  assert.equal(retry.code, 0, retry.err);
  const prompt = `Rubric: ${path}\nPage: ${ctx.page}\nFit hash: ${hash.slice('fit hash: '.length)}`;
  for (const agent of ['new-one', 'new-two']) {
    storeFitPrompt(agent, prompt);
    storeFitReply(agent, GOOD, 'SubagentStop');
  }
  const result = await command(ctx, 'fit', PAGE);
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(ledgerRows(ctx.root)[0].readers.map(({ agent }) => agent), ['new-one', 'new-two', 'old-one', 'old-two']);
});

test('gate rubric keeps a negative reply when another reply from that reader has a different digest', async (t) => {
  const ctx = workspace(t);
  send(ctx, 'one', 'constraint-1: MISSED\nVERDICT: FITS');
  const [rubric, fit] = rubricLines(ctx);
  const path = rubric.slice('rubric: '.length);
  captureWithChangedRubric('reply')(ctx, path, fit.slice('fit hash: '.length), 'one');
  assert.deepEqual(await command(ctx, 'fit', PAGE), { code: 1, out: '', err: RUBRIC_CHANGED });
  assert.equal(existsSync(ctx.ledger), false);
  assert.equal((await command(ctx, 'rubric', PAGE)).code, 0);
  send(ctx, 'two');
  send(ctx, 'three');
  const result = await command(ctx, 'fit', PAGE);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /constraint-1 .*one: MISSED/);
  assert.deepEqual(ledgerRows(ctx.root)[0].readers.map(({ agent }) => agent), ['one', 'three', 'two']);
});

for (const [changed, edit] of [
  ['an interview answer', (ctx) => writeFileSync(join(ctx.ws, 'MISSION.md'), '## Constraints\n- Keep it very short.\n')],
  ['the page bytes', (ctx) => appendFileSync(ctx.page, '\n')],
  ['the fit reader instructions', () => Buffer.from('Changed fit reader.')],
  ['check.sh', (ctx) => writeFileSync(join(ctx.ws, 'evidence/0001/check.sh'), '# Updated checker\n')],
]) {
  test(`the fit hash changes with ${changed}`, (t) => {
    const ctx = workspace(t);
    const evidence = join(ctx.ws, 'evidence/0001');
    mkdirSync(evidence, { recursive: true });
    writeFileSync(join(evidence, 'check.sh'), '# Check the total\n');
    const baseline = Buffer.from('Original fit reader.');
    const before = fitHash(fitSubject(ctx.page), baseline);
    const reader = edit(ctx) ?? baseline;
    assert.notEqual(fitHash(fitSubject(ctx.page), reader), before);
  });
}

for (const [description, reply, diagnostic] of [
  ['a MISSED line', GOOD.replace(': MET', ': MISSED'), /constraint-1 \[Keep it short\.\].*MISSED.*The page asks for a total/],
  ['a reply with the MISFIT verdict and every line MET', GOOD.replace('FITS', 'MISFIT'), /reader returned MISFIT/],
  ['a MISSED line after invalid prose', `Here is my answer.\n${GOOD.replace(': MET', ': MISSED')}`, /constraint-1 .*MISSED/],
  ['a MET answer followed by a MISSED answer for the same id', GOOD.replace('VERDICT:', 'constraint-1: MISSED - "nothing on the page" - The page exceeds the requested length.\nVERDICT:'), /constraint-1 .*MISSED/],
  ['a readable CANNOT TELL answer with no evidence', 'constraint-1: CANNOT TELL\nVERDICT: FITS', /constraint-1 .*CANNOT TELL/],
]) {
  test(`gate fit records MISFIT for ${description}`, (t) => {
    const ctx = workspace(t);
    send(ctx, 'two', reply);
    const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
    assert.equal(result.verdict, 'MISFIT');
    assert.match(result.lines[1], diagnostic);
    assert.deepEqual(ledgerRows(ctx.root).map(({ event, verdict }) => [event, verdict]), [['fit', 'MISFIT']]);
  });
}

for (const [description, reply, diagnostic] of [
  ['a line without an answer', 'VERDICT: FITS', /two: reader gave no answer lines - VERDICT: FITS/],
  ['a quote that is absent', ABSENT_QUOTE, /quoted phrase is absent.*I am not on the page/],
  ['a cut reply', GOOD + ' '.repeat(70_000), /reply was cut/],
]) {
  test(`gate fit refuses with one good reply and ${description}`, (t) => {
    const ctx = workspace(t);
    send(ctx, 'one');
    send(ctx, 'two', reply);
    const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
    assert.match(result.refusal?.[0] ?? '', /^gate fit: 1 of 2 valid positive reader replies/);
    assert.match(result.refusal[1], diagnostic);
    assert.equal(existsSync(ctx.ledger), false);
  });
}

for (const [description, reply] of [
  ['MISSED with a trailing period', 'constraint-1: MISSED.\nVERDICT: FITS'],
  ['a bulleted MISSED answer', '- constraint-1: MISSED - The page is too long.\nVERDICT: FITS'],
  ['MISSED with emphasis', 'constraint-1: **MISSED**\nVERDICT: FITS'],
  ['an emphasized rubric id', '**constraint-1**: MISSED\nVERDICT: FITS'],
  ['a hyphenated CANNOT-TELL answer', 'constraint-1: CANNOT-TELL\nVERDICT: FITS'],
  ['a quoted rubric id and CANT TELL in backticks', '> “CONSTRAINT-1”: `CANT TELL`\nVERDICT: FITS'],
  ['a lowercase missed answer', 'constraint-1: missed\nVERDICT: FITS'],
  ['an emphasized MISFIT verdict', `${GOOD}\n**VERDICT: MISFIT**`],
  ['a remark after a MISFIT verdict', `${GOOD}\nVERDICT: MISFIT\nPlease shorten the page.`],
  ['MISFIT as a word in prose', `${GOOD}\nI still consider this a misfit.`],
  ['MISSED with part of the rubric id emphasized', '**constraint**-1: MISSED\nVERDICT: FITS'],
  ['MISSED with part of the answer emphasized', 'constraint-1: **MIS**SED\nVERDICT: FITS'],
  ['CANNOT TELL with an HTML element in the answer', 'constraint-1: CANNOT <em>TELL</em>\nVERDICT: FITS'],
  ['a NOT MET answer', 'constraint-1: NOT MET\nVERDICT: FITS'],
  ['MISSED for a mistyped id', 'constraints-1: MISSED\nVERDICT: FITS'],
  ['a MET answer for an unknown id', GOOD.replace('VERDICT:', 'invented: MET - "nothing on the page" - Extra answer.\nVERDICT:')],
  ['prose with no verdict line', 'The material would take longer than requested.'],
  ['a reply without a verdict', GOOD.split('\n')[0]],
  ['a reply with only whitespace', ' \n\t'],
]) {
  test(`gate fit records MISFIT with two positive replies and ${description}`, (t) => {
    const ctx = workspace(t);
    send(ctx, 'one');
    send(ctx, 'two');
    send(ctx, 'three', reply);
    const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
    assert.equal(result.verdict, 'MISFIT');
    assert.deepEqual(ledgerRows(ctx.root).map(({ verdict }) => verdict), ['MISFIT']);
  });
}

test('gate fit records MISFIT for a formatted FITS verdict', (t) => {
  const ctx = workspace(t);
  send(ctx, 'one');
  send(ctx, 'two', GOOD.replace('VERDICT: FITS', '1. **`verdict`: “fits”**.'));
  const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
  assert.equal(result.verdict, 'MISFIT');
  assert.equal(ledgerRows(ctx.root)[0].verdict, 'MISFIT');
});

const CALIBRATION_SOURCE_ANSWER = 'task-result: MET - "make a request to <code>web</code> by its IP address" - The task states the result to reach, and the commands that reach it appear only inside the closed Solution.';
const CALIBRATION_SHOWN_ANSWER = 'task-result: MET - "make a request to web by its IP address and save the reply in the file /tmp/answer.txt" - The task states the result to reach, and the commands that reach it appear only inside the closed Solution.';

function calibrationTask(t) {
  const ctx = workspace(t, '## Constraints\n- Depth: tasks first\n');
  const evidence = join(ctx.ws, 'evidence/0001');
  mkdirSync(evidence, { recursive: true });
  for (const file of ['setup.sh', 'check.sh', 'solution.sh', 'requirements.json']) writeFileSync(join(evidence, file), 'Fixture\n');
  writeFileSync(ctx.page, '<html><body><p>In the terminal, make a request to <code>web</code> by its IP address and save the reply in the file <code>/tmp/answer.txt</code>.</p></body></html>');
  return ctx;
}

function taskReply(...answers) {
  return [...answers, 'task-first: MET - "nothing on the page" - No output of the task\'s commands appears before the task, and the debrief that describes the results is hidden.', 'VERDICT: FITS'].join('\n');
}

test('gate fit records FITS with two valid positive replies and one unusable reply', (t) => {
  const ctx = calibrationTask(t);
  send(ctx, 'one', taskReply(CALIBRATION_SHOWN_ANSWER));
  send(ctx, 'two', taskReply(CALIBRATION_SOURCE_ANSWER, CALIBRATION_SHOWN_ANSWER));
  send(ctx, 'three', taskReply(CALIBRATION_SHOWN_ANSWER.replace('save the reply', 'discard the reply')));
  const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
  assert.equal(result.verdict, 'FITS');
  assert.equal(ledgerRows(ctx.root)[0].verdict, 'FITS');
});

test('gate fit reports only the first defect of each unusable reply', (t) => {
  const ctx = calibrationConstraints(t);
  const [first, , verdict] = CALIBRATION_LINES;
  send(ctx, 'two', [first, verdict].join('\n'));
  send(ctx, 'three', [first.replace('when you are done', 'before you start'), verdict].join('\n'));
  const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
  assert.deepEqual(result.refusal?.slice(1, -2), [
    'three: quoted phrase is absent from the page (constraint-1) - "Press Check my work before you start."',
    'two: missing answer (constraint-2)',
  ]);
  assert.equal(existsSync(ctx.ledger), false);
});

test('gate fit checks only the last quote when all answers for an id are MET', (t) => {
  const ctx = workspace(t);
  send(ctx, 'one');
  send(ctx, 'two', `${ABSENT_QUOTE.split('\n')[0]}\n${GOOD}`);
  assert.equal(recordFit(ctx.root, fitSubject(ctx.page), NOW).verdict, 'FITS');
});

test('gate fit accepts the calibration quote copied from HTML source', (t) => {
  const ctx = calibrationTask(t);
  send(ctx, 'one', taskReply(CALIBRATION_SHOWN_ANSWER));
  send(ctx, 'two', taskReply(CALIBRATION_SOURCE_ANSWER));
  assert.equal(recordFit(ctx.root, fitSubject(ctx.page), NOW).verdict, 'FITS');
});

test('gate fit matches a source quote with a line break tag to a visible space', (t) => {
  const ctx = workspace(t);
  writeFileSync(ctx.page, HTML.replace('</body>', '<p>Log in.</p></body>'));
  send(ctx, 'one');
  send(ctx, 'two', GOOD.replace('Find the total & compare 2 sums + one.', 'Log<br>in.'));
  assert.equal(recordFit(ctx.root, fitSubject(ctx.page), NOW).verdict, 'FITS');
});

test('gate fit refuses a hidden source quote whose tag separates a visible compound word', (t) => {
  const ctx = workspace(t);
  writeFileSync(ctx.page, HTML.replace('</body>', '<p>Use everyday examples.</p><p hidden>every<br>day</p></body>'));
  send(ctx, 'one');
  send(ctx, 'two', GOOD.replace('Find the total & compare 2 sums + one.', 'every<br>day'));
  const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
  assert.match(result.refusal?.[1] ?? '', /quoted phrase is absent.*every<br>day/);
  assert.equal(existsSync(ctx.ledger), false);
});

test('gate fit records MISFIT when a MET reason contains the word missed', (t) => {
  const ctx = calibrationTask(t);
  send(ctx, 'one', taskReply(CALIBRATION_SHOWN_ANSWER));
  send(ctx, 'two', taskReply(CALIBRATION_SOURCE_ANSWER));
  send(ctx, 'three', taskReply(CALIBRATION_SHOWN_ANSWER.replace(/ - The task states.*/, ' - Nothing is missed here.')));
  const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
  assert.equal(result.verdict, 'MISFIT');
  assert.match(result.lines[1], /task-result .*three: MET reason contains MISSED/);
});

test('gate fit refuses a source quote that includes words hidden on the page', (t) => {
  const ctx = workspace(t);
  const quote = 'Approved<span hidden> only after consent</span>.';
  writeFileSync(ctx.page, HTML.replace('</body>', `<p>${quote}</p></body>`));
  send(ctx, 'one');
  send(ctx, 'two', GOOD.replace('Find the total & compare 2 sums + one.', quote));
  const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
  assert.match(result.refusal?.[1] ?? '', /quoted phrase is absent.*only after consent/);
  assert.equal(existsSync(ctx.ledger), false);
});

test('gate fit decodes character references in a reader quote', (t) => {
  const ctx = workspace(t);
  send(ctx, 'one');
  send(ctx, 'two', GOOD.replace('& compare 2', '&amp; compare &#x32;'));
  assert.equal(recordFit(ctx.root, fitSubject(ctx.page), NOW).verdict, 'FITS');
});

function calibrationConstraints(t) {
  const ctx = workspace(t, '## Constraints\n- Fit a 60-minute session.\n- Open with a diagram.\n');
  writeFileSync(ctx.page, '<html><body><p>One Pod calls another by its IP address and port.</p><p>Press Check my work when you are done.</p></body></html>');
  send(ctx, 'one', CALIBRATION_LINES.join('\n'));
  return ctx;
}

for (const [format, reply] of [
  ['empty lines', ['', ...CALIBRATION_LINES, ''].join('\n\n')],
  ['whitespace-only lines', ['', ...CALIBRATION_LINES, ''].join('\n \t\n')],
  ['trailing whitespace', CALIBRATION_LINES.map((line) => `${line} \t`).join('\n')],
  ['indented answers', CALIBRATION_LINES.map((line) => line.startsWith('constraint-') ? ` \t${line}` : line).join('\n')],
  ['an indented verdict', CALIBRATION_LINES.map((line) => line.startsWith('VERDICT:') ? ` \t${line}` : line).join('\n')],
]) {
  test(`gate fit accepts a reply with ${format} like a compact reply`, (t) => {
    const ctx = calibrationConstraints(t);
    send(ctx, 'two', reply);
    const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
    assert.equal(result.verdict, 'FITS', result.lines.join('\n'));
    const [compact, formatted] = ledgerRows(ctx.root)[0].readers;
    assert.deepEqual(formatted, { ...compact, agent: 'two' });
  });
}

test('gate fit accepts the calibration quote with or without escaped quotation marks', (t) => {
  const ctx = workspace(t, '## Success looks like\n- Explain the direct request.\n');
  writeFileSync(ctx.page, `<html><body><p>This lesson serves the mission line "Draw and explain how a request travels from one Pod to another: directly by IP, through a Service, and by the Service's DNS name": it is the first leg, directly by IP. You get a task, you do it in the lab's terminal, and a check tells you whether the result is right.</p></body></html>`);
  const escaped = String.raw`success: MET - "This lesson serves the mission line \"Draw and explain how a request travels from one Pod to another: directly by IP, through a Service, and by the Service's DNS name\": it is the first leg, directly by IP." - The page names one mission line, and the task proves its direct-by-IP part.`;
  const plain = `success: MET - "This lesson serves the mission line "Draw and explain how a request travels from one Pod to another: directly by IP, through a Service, and by the Service's DNS name": it is the first leg, directly by IP." - The page names one mission line, and the task of reaching web by its IP address proves the "directly by IP" part of it.`;
  send(ctx, 'one', `${plain}\nVERDICT: FITS`);
  send(ctx, 'two', `${escaped}\nVERDICT: FITS`);
  const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
  assert.equal(result.verdict, 'FITS', result.lines.join('\n'));
  const [one, two] = ledgerRows(ctx.root)[0].readers;
  assert.deepEqual(two, { ...one, agent: 'two' });
});

test('gate fit rejects a quote with one word changed', (t) => {
  const ctx = workspace(t);
  send(ctx, 'one');
  send(ctx, 'two', GOOD.replace('sums', 'numbers'));
  const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
  assert.match(result.refusal?.[1] ?? '', /two: quoted phrase is absent.*compare 2 numbers/);
  assert.equal(existsSync(ctx.ledger), false);
});

test('gate fit accepts plain punctuation in a quote from a typographic page', (t) => {
  const ctx = workspace(t);
  writeFileSync(ctx.page, '<html><body><p>“It’s the ‘total’… compare\u00a0two sums.”</p></body></html>');
  const quote = `"It's the 'total'... compare two sums."`;
  const reply = GOOD.replace('Find the total & compare 2 sums + one.', quote);
  send(ctx, 'one', reply);
  send(ctx, 'two', reply);
  const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
  assert.equal(result.verdict, 'FITS', result.lines.join('\n'));
});

for (const [label, shown, plain] of [
  ['German quotation marks', '„The ‚total‘ is two“', `"The 'total' is two"`],
  ['angle quotation marks', '«The ‹total› is two»', `"The 'total' is two"`],
]) {
  test(`gate fit matches plain quotes to ${label}`, (t) => {
    const ctx = workspace(t);
    writeFileSync(ctx.page, `<html><body><p>${shown}</p></body></html>`);
    send(ctx, 'one', GOOD.replace('Find the total & compare 2 sums + one.', shown));
    send(ctx, 'two', GOOD.replace('Find the total & compare 2 sums + one.', plain));
    assert.equal(recordFit(ctx.root, fitSubject(ctx.page), NOW).verdict, 'FITS');
  });
}

test('gate fit records MISFIT for prose between answer lines', (t) => {
  const ctx = calibrationConstraints(t);
  const [first, second, verdict] = CALIBRATION_LINES;
  send(ctx, 'two', [first, 'Correction to the quote above, copied as the learner sees it:', second, verdict].join('\n'));
  const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
  assert.equal(result.verdict, 'MISFIT');
  assert.match(result.lines[1], /two: invalid answer line.*Correction to the quote above/);
  assert.equal(ledgerRows(ctx.root)[0].verdict, 'MISFIT');
});

test('gate fit accepts reserved words inside quoted phrases', (t) => {
  const ctx = workspace(t);
  writeFileSync(ctx.page, HTML.replace('</body>', '<p>The three labels are MISSED, MISFIT and CANNOT TELL.</p></body>'));
  send(ctx, 'one');
  send(ctx, 'two', 'constraint-1: MET - "The three labels are MISSED, MISFIT and CANNOT TELL." - The label "MISFIT" is visible.\nVERDICT: FITS');
  assert.equal(recordFit(ctx.root, fitSubject(ctx.page), NOW).verdict, 'FITS');
});

test('gate fit finds the success quote with nested double quotes on the page', (t) => {
  const missionLine = "Draw and explain how a request travels from one Pod to another: directly by IP, through a Service, and by the Service's DNS name";
  const ctx = workspace(t, `## Success looks like\n- ${missionLine}\n`);
  const quote = `This lesson serves the mission line "${missionLine}": it is the first leg, directly by IP.`;
  writeFileSync(ctx.page, `<html><body><p>${quote} You get a task, you do it in the lab's terminal, and a check tells you whether the result is right.</p></body></html>`);
  const reply = `success: MET - "${quote}" - The page names one mission line, and the task of reaching web by its IP proves the "directly by IP" part of it.\nVERDICT: FITS`;
  send(ctx, 'one', reply);
  send(ctx, 'two', reply);
  const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
  assert.equal(result.verdict, 'FITS', result.lines.join('\n'));
});

for (const [label, markup, quote, verdict] of [
  ['a phrase inside a closed hint', '<details><summary>Hint</summary><p>Secret solution</p></details>', 'Secret solution', 'refusal'],
  ['a phrase inside a hidden element', '<div hidden="false"><p>Invisible sentence</p></div>', 'Invisible sentence', 'refusal'],
  ['a phrase in the head', '<head><title>Head only text</title></head>', 'Head only text', 'refusal'],
  ['a quiz question with the quiz loader', `${QUIZ}<script type="module" src="../assets/quiz.js"></script>`, 'What is the total?', 'FITS'],
  ['a quiz question without the quiz loader', `${QUIZ}<script src="../assets/extra.js" data-name="quiz.js"></script>`, 'What is the total?', 'refusal'],
  ['a visible list item after a hidden item with an omitted end tag', '<ul><li hidden>Answer<li>Try it yourself</ul>', 'Try it yourself', 'FITS'],
  ['a visible paragraph after a hidden paragraph with an omitted end tag', '<p hidden>a<p>Visible paragraph', 'Visible paragraph', 'FITS'],
]) {
  const outcome = verdict === 'FITS' ? 'records FITS' : 'refuses';
  test(`gate fit ${outcome} for a MET quoting ${label}`, (t) => {
    const ctx = workspace(t);
    const page = label === 'a phrase in the head'
      ? HTML.replace('<body>', markup + '<body>')
      : HTML.replace('</body>', markup + '</body>');
    writeFileSync(ctx.page, page);
    send(ctx, 'one');
    send(ctx, 'two', GOOD.replace('Find the total & compare 2 sums + one.', quote));
    const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
    if (verdict === 'FITS') assert.equal(result.verdict, verdict);
    else {
      assert.match(result.refusal?.[1] ?? '', /two: quoted phrase is absent/);
      assert.equal(existsSync(ctx.ledger), false);
    }
  });
}

test('gate fit refuses a MET with no quote on a line that requires page text', (t) => {
  const ctx = workspace(t);
  send(ctx, 'one');
  send(ctx, 'two', GOOD.replace('Find the total & compare 2 sums + one.', 'nothing on the page'));
  const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
  assert.match(result.refusal?.[1] ?? '', /two: MET needs a quoted phrase.*constraint-1.*nothing on the page/);
  assert.equal(existsSync(ctx.ledger), false);
});

test('gate fit reports a reader that could not read a file once', async (t) => {
  const ctx = workspace(t, '## Constraints\n- Keep it short.\n- Keep it plain.\n');
  const reply = ['constraint-1', 'constraint-2'].map((id) => GOOD.replace('constraint-1', id).split('\n')[0]).join('\n') + '\nVERDICT: FITS';
  send(ctx, 'one', reply);
  send(ctx, 'two', 'Could not read the rubric file.\nVERDICT: MISFIT');
  const result = await command(ctx, 'fit', PAGE);
  assert.equal(result.code, 1, result.err);
  assert.deepEqual(result.out.trimEnd().split('\n').slice(1), ['two: reader gave no answer lines - Could not read the rubric file.']);
  assert.deepEqual(ledgerRows(ctx.root).at(-1).readers[1], { agent: 'two', lines: [], verdict: 'MISFIT' });
});

test('gate rubric refuses a page path with a line break and writes no rubric', async (t) => {
  const ctx = workspace(t);
  const ws = join(ctx.root, 'ws\nsecond line');
  renameSync(ctx.ws, ws);
  const page = join(ws, 'drafts', '0001-total.html');
  const result = await command(ctx, 'rubric', page);
  assert.deepEqual(result, { code: 1, out: '', err: 'gate rubric: the lesson page path contains a line break and cannot be used in a reader prompt\n' });
  assert.equal(existsSync(join(ctx.root, 'state')), false);
  assert.equal(existsSync(join(ws, '.teach-fit')), false);
  assert.equal(readFileSync(page, 'utf8'), HTML);
});

test('gate rubric works with a line break in the unprinted fit store path', async (t) => {
  const ctx = workspace(t);
  const before = readFileSync(ctx.page);
  process.env.XDG_STATE_HOME = join(ctx.root, 'state\u2028second line');
  const result = await command(ctx, 'rubric', PAGE);
  assert.equal(existsSync(process.env.XDG_STATE_HOME), false);
  assert.deepEqual(readFileSync(ctx.page), before);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /^rubric: [^\n\u2028]+\nfit hash: [a-f\d]{64}\n$/);
});

test('gate fit refuses to print a rubric path containing a line break', async (t) => {
  const ctx = workspace(t);
  const ws = join(ctx.root, 'ws\u2028second line');
  renameSync(ctx.ws, ws);
  const result = await command(ctx, 'fit', join(ws, 'drafts', '0001-total.html'));
  assert.deepEqual(result, { code: 1, out: '', err: 'gate fit: the rubric path contains a line break and cannot be used in a reader prompt\n' });
  assert.equal(existsSync(ctx.ledger), false);
  assert.equal(existsSync(join(ws, '.teach-fit')), false);
});

for (const level of ['scratch root', 'hash folder', 'rubric file']) {
  test(`gate rubric refuses a link outside the workspace at the ${level}`, async (t) => {
    const ctx = workspace(t);
    const hash = fitHash(fitSubject(ctx.page));
    const scratch = join(ctx.ws, '.teach-fit');
    const folder = join(scratch, hash);
    const outside = join(ctx.root, 'outside');
    mkdirSync(outside);
    const outsideFile = join(outside, 'supposed-rubric.md');
    writeFileSync(outsideFile, 'Keep this file.\n');
    const path = level === 'scratch root' ? scratch : level === 'hash folder' ? folder : join(folder, 'rubric.md');
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(level === 'rubric file' ? outsideFile : outside, path, level === 'rubric file' ? 'file' : 'dir');
    const result = await command(ctx, 'rubric', PAGE);
    assert.equal(result.code, 1, result.out);
    assert.equal(result.out, '');
    assert.match(result.err, /path is outside its workspace folder/);
    assert.deepEqual(readdirSync(outside), ['supposed-rubric.md']);
    assert.equal(readFileSync(outsideFile, 'utf8'), 'Keep this file.\n');
    assert.equal(lstatSync(path).isSymbolicLink(), true);
    assert.equal(existsSync(process.env.XDG_STATE_HOME), false);
  });
}

test('gate rubric refuses unsupported named character references and writes no rubric', async (t) => {
  const ctx = workspace(t);
  const html = HTML.replace('one.</p>', 'one. x &le; 5 and x &ge; 1 and x &le; 6.</p>');
  writeFileSync(ctx.page, html);
  const result = await command(ctx, 'rubric', PAGE);
  assert.equal(existsSync(process.env.XDG_STATE_HOME), false);
  assert.equal(existsSync(join(ctx.ws, '.teach-fit')), false);
  assert.equal(readFileSync(ctx.page, 'utf8'), html);
  assert.deepEqual(result, { code: 1, out: '', err: 'gate rubric: unsupported named character references &le;, &ge;. Write the characters themselves in the UTF-8 lesson page.\n' });
});

test('gate fit refuses an unsupported named character reference without changing the ledger', async (t) => {
  const ctx = workspace(t, '# Mission\n');
  writeFileSync(ctx.page, HTML.replace('one.</p>', 'one. x &le; 5.</p>'));
  claimsFixture(teachGate, ctx.root, ctx.page, 'PASS');
  const before = readFileSync(ctx.ledger);
  const result = await command(ctx, 'fit', PAGE);
  assert.deepEqual(readFileSync(ctx.ledger), before);
  assert.deepEqual(result, { code: 1, out: '', err: 'gate fit: unsupported named character reference &le;. Write the character itself in the UTF-8 lesson page.\n' });
});

test('gate fit counts a third reply even from a reader that already passed', (t) => {
  const ctx = workspace(t);
  send(ctx, 'one');
  send(ctx, 'two');
  storeFitReply('one', GOOD.replace('FITS', 'MISFIT'), 'SubagentHandback');
  assert.equal(recordFit(ctx.root, fitSubject(ctx.page), NOW).verdict, 'MISFIT');
  assert.equal(ledgerRows(ctx.root)[0].readers.length, 3);
});

test('gate fit counts a third distinct reader after two good replies', (t) => {
  const ctx = workspace(t);
  send(ctx, 'one');
  send(ctx, 'two');
  send(ctx, 'z-three', 'constraint-1: MISSED - "The draft goes on for pages." - Too much for this lesson.\nVERDICT: FITS');
  const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
  assert.equal(result.verdict, 'MISFIT');
  assert.match(result.lines[1], /z-three: MISSED/);
});

test('gate fit records MISFIT when a code requirement fails before enough readers reply', (t) => {
  const ctx = workspace(t, '## Constraints\n- Depth: do it unaided\n');
  const reply = [
    'task-result: MET - "Find the total" - Fixture vote.',
    'task-first: MET - "nothing on the page" - Fixture vote.',
    'VERDICT: FITS',
  ].join('\n');
  send(ctx, 'one', reply);
  const result = recordFit(ctx.root, fitSubject(ctx.page), NOW);
  assert.equal(result.verdict, 'MISFIT');
  assert.deepEqual(result.lines.slice(1), ['task-checked [Depth: do it unaided]']);
  assert.deepEqual(ledgerRows(ctx.root)[0].code, [{ id: 'task-checked', met: false }]);
});

for (const [description, prepare, count] of [
  ['only one stored reply', (ctx) => send(ctx, 'one'), 1],
  ['two stored replies for an older hash', (ctx) => {
    send(ctx, 'one');
    send(ctx, 'two');
    appendFileSync(ctx.page, '\n');
    rubricLines(ctx);
  }, 0],
  ['a prompt with a fourth line', (ctx) => { send(ctx, 'one'); send(ctx, 'two', GOOD, (prompt) => prompt + '\nExtra direction.'); }, 1],
  ['a prompt naming the rubric from another hash', (ctx) => {
    const [older] = rubricLines(ctx);
    writeFileSync(join(ctx.ws, 'MISSION.md'), '## Constraints\n- Keep it very short.\n');
    send(ctx, 'one');
    send(ctx, 'two', GOOD, (prompt) => prompt.replace(/^Rubric: .+/, older.replace('rubric:', 'Rubric:')));
  }, 1],
  ['a prompt naming the old state-store rubric', (ctx) => {
    const [rubric, fit] = rubricLines(ctx);
    const legacy = join(process.env.XDG_STATE_HOME, 'research-vault', 'fit', fit.slice('fit hash: '.length), 'rubric.md');
    const body = readFileSync(rubric.slice('rubric: '.length), 'utf8');
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, body);
    send(ctx, 'one');
    send(ctx, 'two', GOOD, (prompt) => prompt.replace(/^Rubric: .+/, `Rubric: ${legacy}`));
    return () => assert.equal(readFileSync(legacy, 'utf8'), body);
  }, 1],
  ['a prompt naming a rubric linked outside the workspace', (ctx) => {
    send(ctx, 'one');
    send(ctx, 'two');
    const [rubric] = rubricLines(ctx);
    const path = rubric.slice('rubric: '.length);
    const outside = join(ctx.root, 'outside-rubric.md');
    const body = readFileSync(path, 'utf8');
    renameSync(path, outside);
    symlinkSync(outside, path, 'file');
    return () => {
      assert.equal(readFileSync(outside, 'utf8'), body);
      assert.equal(lstatSync(path).isSymbolicLink(), true);
    };
  }, null],
  ['a prompt naming a different page with the same bytes', (ctx) => {
    const other = join(ctx.ws, 'drafts', '0002-another.html');
    writeFileSync(other, HTML);
    send(ctx, 'one');
    send(ctx, 'two', GOOD, (prompt) => prompt.replace(ctx.page, other));
    return () => assert.equal(readFileSync(other, 'utf8'), HTML);
  }, 1],
  ['a prompt naming the page through a symlink outside the workspace', (ctx) => {
    const outside = join(ctx.root, 'not-in-workspace.html');
    writeFileSync(outside, HTML);
    const alias = join(ctx.ws, 'drafts', 'alias.html');
    symlinkSync(outside, alias, 'file');
    send(ctx, 'one');
    send(ctx, 'two', GOOD, (prompt) => prompt.replace(ctx.page, alias));
    return () => {
      assert.equal(readFileSync(outside, 'utf8'), HTML);
      assert.equal(readFileSync(ctx.page, 'utf8'), HTML);
    };
  }, 1],
  ['two stored replies belonging to one agent', (ctx) => { send(ctx, 'one'); storeFitReply('one', GOOD, 'SubagentHandback'); }, 1],
]) {
  test(`gate fit refuses ${description} without touching the ledger`, async (t) => {
    const ctx = workspace(t);
    claimsFixture(teachGate, ctx.root, ctx.page, 'PASS');
    const before = readFileSync(ctx.ledger);
    const verify = prepare(ctx);
    const result = await command(ctx, 'fit', PAGE);
    assert.equal(result.code, 1, result.out);
    if (count === null) assert.equal(result.err, RUBRIC_CHANGED);
    else assert.match(result.err, new RegExp(`^gate fit: ${count} of 2 valid positive reader replies.*\nrubric: .+rubric\\.md\nDispatch one more fresh reader with the same three-line prompt and run gate fit again\\.\n$`));
    assert.deepEqual(readFileSync(ctx.ledger), before);
    verify?.();
  });
}

test('gate fit records FITS with two good replies whose quote matches rendered text', async (t) => {
  const ctx = workspace(t);
  send(ctx, 'one');
  send(ctx, 'two');
  const result = await command(ctx, 'fit', PAGE);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /^recorded fit FITS for ws\/lessons\/0001-total\.html @ [a-f\d]{12}\n$/);
  assert.deepEqual(ledgerRows(ctx.root).map(({ event, file, sha256, verdict, code, readers }) => ({ event, file, sha256, verdict, code, readers })), [{
    event: 'fit', file: 'ws/lessons/0001-total.html', sha256: createHash('sha256').update(HTML).digest('hex'), verdict: 'FITS', code: [],
    readers: ['one', 'two'].map((agent) => ({ agent, lines: [{ id: 'constraint-1', answer: 'MET' }], verdict: 'FITS' })),
  }]);
});

test('gate fit leaves the ledger and rubric intact until a third dispatched reader replies', async (t) => {
  const ctx = workspace(t);
  claimsFixture(teachGate, ctx.root, ctx.page, 'PASS');
  const before = readFileSync(ctx.ledger);
  send(ctx, 'one');
  send(ctx, 'two');
  const path = dispatch(ctx, 'three');
  const body = readFileSync(path);
  const names = readdirSync(dirname(path));
  const result = await command(ctx, 'fit', PAGE);
  assert.deepEqual(readFileSync(ctx.ledger), before);
  assert.deepEqual(readdirSync(dirname(path)), names);
  assert.deepEqual(readFileSync(path), body);
  assert.deepEqual(result, {
    code: 1, out: '', err: 'gate fit: a reader has not replied yet. Run gate fit again when it has.\n',
  });
  storeFitReply('three', GOOD.replace('FITS', 'MISFIT'), 'SubagentStop');
  const retry = await command(ctx, 'fit', PAGE);
  assert.match(retry.out, /^recorded fit MISFIT /);
  assert.equal(ledgerRows(ctx.root).at(-1).verdict, 'MISFIT');
  assert.equal(existsSync(path), false);
});

test('gate fit ignores an unanswered reader prompt older than 30 minutes', (t) => {
  const ctx = workspace(t);
  send(ctx, 'one');
  send(ctx, 'two');
  const clock = t.mock.method(Date, 'now', () => Date.parse('2026-12-10T12:04:55Z'));
  const path = dispatch(ctx, 'expired');
  clock.mock.restore();
  assert.equal(recordFit(ctx.root, fitSubject(ctx.page), NOW).verdict, 'FITS');
  const row = ledgerRows(ctx.root)[0];
  assert.equal(row.verdict, 'FITS');
  assert.deepEqual(row.readers.map(({ agent }) => agent), ['one', 'two']);
  assert.equal(existsSync(path), false);
});

test('gate fit refuses a reader that was prompted with a rubric symlink', async (t) => {
  const ctx = workspace(t);
  const [rubric] = rubricLines(ctx);
  const body = readFileSync(rubric.slice('rubric: '.length));
  const alias = join(ctx.ws, 'rubric-link.md');
  symlinkSync(rubric.slice('rubric: '.length), alias, 'file');
  send(ctx, 'one');
  send(ctx, 'two', GOOD, (prompt) => prompt.replace(/^Rubric: .+/, `Rubric: ${alias}`));
  const result = await command(ctx, 'fit', PAGE);
  assert.deepEqual(result, { code: 1, out: '', err: RUBRIC_CHANGED });
  assert.equal(existsSync(ctx.ledger), false);
  assert.equal(lstatSync(alias).isSymbolicLink(), true);
  assert.deepEqual(readFileSync(alias), body);
});

test('gate fit removes only the current rubric folder after recording FITS', async (t) => {
  const ctx = workspace(t);
  const [older] = rubricLines(ctx);
  const olderPath = older.slice('rubric: '.length);
  const olderBody = readFileSync(olderPath, 'utf8');
  appendFileSync(ctx.page, '\n');
  const [current] = rubricLines(ctx);
  const currentFolder = dirname(current.slice('rubric: '.length));
  send(ctx, 'one');
  send(ctx, 'two');
  const result = await command(ctx, 'fit', PAGE);
  assert.equal(result.code, 0, result.err);
  assert.equal(ledgerRows(ctx.root).at(-1).verdict, 'FITS');
  assert.equal(existsSync(currentFolder), false);
  assert.equal(readFileSync(olderPath, 'utf8'), olderBody);
});

test('gate fit removes the empty scratch root after recording MISFIT', async (t) => {
  const ctx = workspace(t);
  const [rubric] = rubricLines(ctx);
  const currentFolder = dirname(rubric.slice('rubric: '.length));
  send(ctx, 'one');
  send(ctx, 'two', GOOD.replace('FITS', 'MISFIT'));
  const result = await command(ctx, 'fit', PAGE);
  assert.equal(result.code, 1, result.err);
  assert.equal(ledgerRows(ctx.root).at(-1).verdict, 'MISFIT');
  assert.equal(existsSync(currentFolder), false);
  assert.equal(existsSync(join(ctx.ws, '.teach-fit')), false);
});

const MISFIT_CLOSED = {
  code: 1, out: '', err: "this content was judged MISFIT; change the page, or the learner's answer in MISSION.md, then run gate rubric.\n",
};

function judgeMisfit(ctx) {
  const [rubric, fit] = rubricLines(ctx);
  send(ctx, 'negative', GOOD.replace('FITS', 'MISFIT'));
  assert.equal(recordFit(ctx.root, fitSubject(ctx.page), NOW).verdict, 'MISFIT');
  return { path: rubric.slice('rubric: '.length), hash: fit.slice('fit hash: '.length) };
}

test('gate rubric refuses an unchanged MISFIT page and writes nothing', async (t) => {
  const ctx = workspace(t);
  judgeMisfit(ctx);
  const before = readFileSync(ctx.ledger);
  const result = await command(ctx, 'rubric', PAGE);
  assert.equal(existsSync(join(ctx.ws, '.teach-fit')), false);
  assert.deepEqual(readFileSync(ctx.ledger), before);
  assert.deepEqual(result, MISFIT_CLOSED);
});

test('gate fit refuses an unchanged MISFIT page and writes nothing', async (t) => {
  const ctx = workspace(t);
  judgeMisfit(ctx);
  const before = readFileSync(ctx.ledger);
  const result = await command(ctx, 'fit', PAGE);
  assert.deepEqual(readFileSync(ctx.ledger), before);
  assert.equal(existsSync(join(ctx.ws, '.teach-fit')), false);
  assert.deepEqual(result, MISFIT_CLOSED);
});

test('gate rubric writes a new rubric after a one-byte change to a MISFIT page', async (t) => {
  const ctx = workspace(t);
  const { hash } = judgeMisfit(ctx);
  appendFileSync(ctx.page, '\n');
  const result = await command(ctx, 'rubric', PAGE);
  assert.equal(result.code, 0, result.err);
  const [, path, nextHash] = /^rubric: (.+)\nfit hash: ([a-f\d]{64})\n$/.exec(result.out) ?? [];
  assert.notEqual(nextHash, hash);
  assert.match(readFileSync(path, 'utf8'), /^- constraint-1 /m);
});

test('gate fit cannot turn a recorded MISFIT into FITS after dispatch with a missing rubric', async (t) => {
  const ctx = workspace(t);
  const { path, hash } = judgeMisfit(ctx);
  const before = readFileSync(ctx.ledger);
  const prompt = `Rubric: ${path}\nPage: ${ctx.page}\nFit hash: ${hash}`;
  assert.equal(existsSync(path), false);
  storeFitPrompt('no-rubric', prompt);
  storeFitReply('no-rubric', 'Could not read the rubric.\nVERDICT: MISFIT', 'SubagentStop');
  const rubric = await command(ctx, 'rubric', PAGE);
  for (const agent of ['one', 'two']) {
    storeFitPrompt(agent, prompt);
    storeFitReply(agent, GOOD, 'SubagentStop');
  }
  const fit = await command(ctx, 'fit', PAGE);
  assert.deepEqual(readFileSync(ctx.ledger), before);
  assert.equal(existsSync(path), false);
  assert.deepEqual(rubric, MISFIT_CLOSED);
  assert.deepEqual(fit, MISFIT_CLOSED);
});

test('gate fit leaves the rubric folder and ledger intact with one good and one unusable reply', async (t) => {
  const ctx = workspace(t);
  claimsFixture(teachGate, ctx.root, ctx.page, 'PASS');
  const before = readFileSync(ctx.ledger);
  send(ctx, 'one');
  send(ctx, 'two', ABSENT_QUOTE);
  const [rubric] = rubricLines(ctx);
  const path = rubric.slice('rubric: '.length);
  const body = readFileSync(path);
  const names = readdirSync(dirname(path));
  const result = await command(ctx, 'fit', PAGE);
  assert.equal(result.code, 1);
  assert.equal(result.out, '');
  assert.deepEqual(result.err.trimEnd().split('\n'), [
    'gate fit: 1 of 2 valid positive reader replies for the current fit hash',
    'two: quoted phrase is absent from the page (constraint-1) - "I am not on the page."',
    rubric,
    'Dispatch one more fresh reader with the same three-line prompt and run gate fit again.',
  ]);
  assert.deepEqual(readFileSync(ctx.ledger), before);
  assert.deepEqual(readdirSync(dirname(path)), names);
  assert.deepEqual(readFileSync(path), body);
});

test('gate fit decides a code-only rubric without any reader replies', async (t) => {
  const ctx = workspace(t, '## Constraints\n- Hints: always\n');
  const dir = join(ctx.ws, 'evidence/0001');
  mkdirSync(dir, { recursive: true });
  for (const file of ['setup.sh', 'check.sh', 'solution.sh']) writeFileSync(join(dir, file), '# Fixture script\n');
  writeFileSync(join(dir, 'requirements.json'), JSON.stringify({ version: 1, requirements: [{ id: 'sum', text: 'Add the values.', read: '0001-total.html', records: [] }] }));
  appendFileSync(ctx.page, '<details data-hint="sum"><summary>Hint</summary>Add the values.</details>');
  const rubric = await command(ctx, 'rubric', PAGE);
  assert.match(rubric.out, /^readers: none needed\nfit hash: [a-f\d]{64}\n$/);
  assert.equal(existsSync(process.env.XDG_STATE_HOME), false);
  const result = await command(ctx, 'fit', PAGE);
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(ledgerRows(ctx.root).map(({ verdict, code, readers }) => ({ verdict, code, readers })), [
    { verdict: 'FITS', code: [{ id: 'hints', met: true }], readers: [] },
  ]);
});

test('a recorded MISFIT supersedes an earlier pass for the same hash', (t) => {
  const ctx = workspace(t);
  send(ctx, 'one');
  send(ctx, 'two');
  recordFit(ctx.root, fitSubject(ctx.page), NOW);
  rubricLines(ctx);
  storeFitReply('two', GOOD.replace('FITS', 'MISFIT'), 'SubagentHandback');
  recordFit(ctx.root, fitSubject(ctx.page), NOW);
  assert.equal(lessonFits(ctx.page, ctx.vault), false);
});

test('lessonFits denies a hash with a recorded MISFIT even if a newer row says FITS', (t) => {
  const ctx = workspace(t);
  judgeMisfit(ctx);
  const earlier = ledgerRows(ctx.root)[0];
  appendLedgerRow(ctx.root, { ...earlier, ts: '2026-12-10T12:35:00Z', verdict: 'FITS' });
  assert.equal(lessonFits(ctx.page, ctx.vault), false);
});

test('gate record refuses a caller-supplied FITS verdict and writes nothing', async (t) => {
  const ctx = workspace(t);
  claimsFixture(teachGate, ctx.root, ctx.page, 'PASS');
  const before = readFileSync(ctx.ledger);
  const result = await command(ctx, 'record', PAGE, 'FITS');
  assert.equal(result.code, 2, result.out);
  assert.deepEqual(readFileSync(ctx.ledger), before);
});

function claimsNote(ctx) {
  const note = join(ctx.root, 'note.md');
  writeFileSync(note, '# A note\n');
  appendFileSync(ctx.ledger, JSON.stringify({ event: 'claims', file: 'note.md', sha256: createHash('sha256').update('# A note\n').digest('hex'), verdict: 'PASS' }) + '\n');
  return note;
}

test('pre-fit claims ledger keeps the exact gate status of a claims-gated note', async (t) => {
  const ctx = workspace(t);
  const note = claimsNote(ctx);
  const result = await command(ctx, 'status', note);
  assert.deepEqual(result, { code: 0, out: `note.md: PASS @ ${createHash('sha256').update('# A note\n').digest('hex').slice(0, 12)}\n`, err: '' });
});

function appendNoteFit(ctx) {
  const row = ledgerRows(ctx.root).find(({ event, file }) => event === 'claims' && file === 'note.md');
  appendFileSync(ctx.ledger, JSON.stringify({
    event: 'fit', file: 'note.md', sha256: row.sha256, fit: 'ab'.repeat(32), verdict: 'MISFIT', code: [], readers: [],
  }) + '\n');
}

test('a fit row for a claims-gated note does not change gate status', async (t) => {
  const ctx = workspace(t);
  const note = claimsNote(ctx);
  const before = await command(ctx, 'status', note);
  assert.match(before.out, /^note\.md: PASS @ /);
  appendNoteFit(ctx);
  assert.deepEqual(await command(ctx, 'status', note), before);
});

test('a fit row for a claims-gated note does not change gate staged', async (t) => {
  const ctx = workspace(t);
  claimsNote(ctx);
  for (const args of [['init', '-q'], ['add', 'note.md']]) {
    const result = spawnSync('git', args, { cwd: ctx.root, env: testEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
  const before = await command(ctx, 'staged');
  assert.match(before.out, /^note\.md: PASS\n$/);
  appendNoteFit(ctx);
  assert.deepEqual(await command(ctx, 'staged'), before);
});

test('gate staged reads staged draft bytes at the draft path', async (t) => {
  const ctx = workspace(t);
  claimsFixture(teachGate, ctx.root, ctx.page, 'PASS');
  for (const args of [['init', '-q'], ['add', PAGE]]) {
    const result = spawnSync('git', args, { cwd: ctx.root, env: testEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
  appendFileSync(ctx.page, '\n<p>Unstaged edit.</p>\n');
  const result = await command(ctx, 'staged');
  assert.deepEqual(result, { code: 0, out: 'ws/drafts/0001-total.html: PASS\n', err: '' });
});
