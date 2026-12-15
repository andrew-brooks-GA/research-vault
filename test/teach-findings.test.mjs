import { lessonChecks, lessonReply } from './teach-gate-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { readReaderPrompt } from '../bin/lib/fit-store.ts';
import { lessonReaderSnapshot } from '../bin/lib/lesson-inputs.ts';
import { join } from 'node:path';
import { gateFixture, gateTree, gatePut, acceptLessonGates } from './teach-gate-fixture.mjs';
import * as gate from '../bin/lib/gate.ts';
import { run } from '../bin/commands/teach.ts';
import { parseArgs } from '../bin/lib/args.ts';

async function command(argv) {
  let stdout = '', stderr = '';
  const out = process.stdout.write, err = process.stderr.write;
  process.stdout.write = text => { stdout += text; return true; };
  process.stderr.write = text => { stderr += text; return true; };
  try { return { code: await run(parseArgs(['teach', ...argv])), stdout, stderr }; }
  finally { process.stdout.write = out; process.stderr.write = err; }
}
function setup(t) {
  const ws = gateFixture(t), page = join(ws, 'drafts/0001-total.html'), vault = join(ws, 'vault');
  const root = gate.ledgerRoot(page, vault, { workspaceDir: ws });
  const add = (kind, reader, evidence, file = gate.ledgerKey(root, page)) => gate.appendLedgerRow(root, { event: 'teach-gate', gate: kind, file, readers: [reader], evidence });
  return { ws, page, vault, root, add };
}

test('finding keep requires a non-empty plain fault name without writes', async t => {
  const { ws, add } = setup(t);
  add('lesson', 'abcdefgh-round', { reply: '1. Source list\nVERDICT: READS' });
  const before = gateTree(ws);
  for (const fault of [undefined, '', '  ', 'source\nlist', 'source\u001blist', ' source list', 'x'.repeat(4097)]) {
    const args = ['finding', 'keep', ws, '1', 'lesson-abcdefgh-1', '--reason', 'Accepted'];
    if (fault !== undefined) args.push('--fault', fault);
    const result = await command(args);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /fault/);
    assert.deepEqual(gateTree(ws), before);
  }
});

test('fixes prints the first keep per fault with screened text and keeps readers fresh', async t => {
  const { ws, page, vault, root, add } = setup(t);
  const lesson = lessonReaderSnapshot(ws, '1', 'lesson', vault);
  const depth = lessonReaderSnapshot(ws, '1', 'depth', vault);
  const design = gate.designSnapshot(ws, '1');
  const context = 'Source list detail. '.repeat(25);
  add('lesson', 'abcdefgh-round', { reply: `1. ${context}\u001b\u202e\n  Original\n2. Second\nVERDICT: READS` });
  for (const [finding, reason] of [['lesson-abcdefgh-1', 'Owner\u001b\naccepts'], ['lesson-abcdefgh-2', 'Later reason']]) {
    gate.appendLedgerRow(root, { event: 'teach-finding', version: 1, action: 'keep', file: gate.ledgerKey(root, page), finding, fault: 'source list', reason });
  }
  add('depth', 'ijklmnop-round', { reply: 'Lacking:\n- Sources again\nVERDICT: INCOMPLETE' });
  const result = await command(['fixes', ws, '1']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.stdout.split('\n').slice(1), [
    'Page: drafts/0001-total.html', 'depth-ijklmnop-1: Sources again', 'Kept faults:',
    `source list: Owner accepts (first kept as lesson-abcdefgh-1: ${context}Original)`, '',
  ]);
  assert.deepEqual(lessonReaderSnapshot(ws, '1', 'lesson', vault), lesson);
  assert.deepEqual(lessonReaderSnapshot(ws, '1', 'depth', vault), depth);
  assert.deepEqual(gate.designSnapshot(ws, '1'), design);
});

test('fixes-record closes later findings of a kept fault across reader kinds', async t => {
  const { ws, page, vault, root, add } = setup(t);
  add('lesson', 'abcdefgh-round', { reply: '1. Source list\nVERDICT: READS' });
  gate.appendLedgerRow(root, { event: 'teach-finding', version: 1, action: 'keep', file: gate.ledgerKey(root, page), finding: 'lesson-abcdefgh-1', fault: 'source list', reason: 'Accepted' });
  add('lesson', 'ijklmnop-round', { reply: '1. Sources again\n2. Fixed item\n3. Different fault\nVERDICT: READS' });
  add('design', 'qrstuvwx-round', { criteria: [{ status: 'NOT MET', reason: 'Sources again' }] });
  add('depth', 'yzabcdef-round', { reply: 'Lacking:\n- Sources again\nVERDICT: INCOMPLETE' });
  const prepared = await command(['fixes', ws, '1']);
  const reader = prepared.stdout.split('\n')[0].slice('Reader: '.length);
  const ids = ['lesson-ijklmnop-1', 'design-qrstuvwx-1', 'depth-yzabcdef-1'];
  const reply = [...ids.map(id => `${id} | same as kept | source list | "Sources again"`),
    'lesson-ijklmnop-2 | fixed | "Add the values."', 'lesson-ijklmnop-3 | not fixed | Different substance', 'VERDICT: CHECKED', ''].join('\n');
  gatePut(ws, 'reply.txt', reply);
  const result = await command(['fixes-record', ws, '1', '--reader', reader, '--reply', 'reply.txt']);
  assert.deepEqual(result, { code: 0, stdout: 'recorded fixes: 1 fixed, 3 same as kept, 1 not fixed\n', stderr: '' });
  const rows = gate.ledgerRows(root).filter(row => row.action === 'same-as-kept');
  assert.deepEqual(rows.map(row => ({ ...row, sha256: '<hash>', ts: '<time>' })), ids.map(finding => ({
    event: 'teach-finding', version: 1, action: 'same-as-kept', file: 'lessons/0001-total.html',
    finding, fault: 'source list', reader, sha256: '<hash>', ts: '<time>',
  })));
  for (const row of rows) {
    assert.match(row.sha256, /^[a-f0-9]{64}$/);
    assert.ok(Number.isFinite(Date.parse(row.ts)));
  }
  assert.deepEqual(gate.lessonGateStatus(root, page, vault).lines.slice(-2), ['findings: 1 open', '  lesson-ijklmnop-3: Different fault']);
});

test('fixes-record refuses unprinted faults and empty quotes without writes', async t => {
  const { ws, page, root, add } = setup(t);
  add('lesson', 'abcdefgh-round', { reply: '1. Source list\n2. Sources again\nVERDICT: READS' });
  const keep = fault => gate.appendLedgerRow(root, { event: 'teach-finding', version: 1, action: 'keep', file: gate.ledgerKey(root, page), finding: 'lesson-abcdefgh-1', fault, reason: 'Accepted' });
  keep('source list');
  const prepared = await command(['fixes', ws, '1']);
  const reader = prepared.stdout.split('\n')[0].slice('Reader: '.length);
  keep('later fault');
  for (const evidence of ['unknown | "Sources"', 'later fault | "Sources"', 'source list | No quote', 'source list | ""', 'source list | "   "']) {
    gatePut(ws, 'reply.txt', `lesson-abcdefgh-2 | same as kept | ${evidence}\nVERDICT: CHECKED\n`);
    const before = gateTree(ws);
    const result = await command(['fixes-record', ws, '1', '--reader', reader, '--reply', 'reply.txt']);
    assert.notEqual(result.code, 0);
    assert.deepEqual(gateTree(ws), before);
  }
  gatePut(ws, 'reply.txt', 'lesson-abcdefgh-2 | same as kept | source list | "Sources again"\nVERDICT: CHECKED\n');
  const valid = await command(['fixes-record', ws, '1', '--reader', reader, '--reply', 'reply.txt']);
  assert.equal(valid.code, 0, valid.stderr);
});

test('findings retain every reader round and extract only the specified reply items', t => {
  const { ws, page, vault, root, add } = setup(t);
  add('lesson', 'abcdefgh-old', { reply: '1. First\n   continued\n2. Second\nVERDICT: REVISE\n3. Not a finding' });
  add('lesson', 'ijklmnop-new', { reply: '1. Later\nVERDICT: READS' });
  add('depth', 'qrstuvwx-old', { reply: '- Outside\nLacking:\n- Missing\n  detail\nNot asked:\n- Unasked\nVERDICT: INCOMPLETE' });
  add('depth', 'yzabcdef-new', { reply: 'Lacking: none\nNot asked:\n- Advisory\nVERDICT: COMPLETE' });
  add('design', 'ghijklmn-old', { criteria: [{ status: 'MET', reason: 'Ignore' }, { status: 'NOT APPLICABLE', reason: 'Ignore' }, { status: 'NOT MET', reason: 'Fault' }, { status: 'CANNOT JUDGE', reason: 'Unknown' }], notes: ['Weakness'] });
  add('lesson', 'outside1', { reply: '1. Other lesson\nVERDICT: READS' }, 'lessons/0002-other.html');
  acceptLessonGates(ws, page, vault);
  const status = gate.lessonGateStatus(root, page, vault);
  assert.equal(status.pass, false);
  assert.deepEqual(status.lines.slice(-7), ['findings: 6 open', '  lesson-abcdefgh-1: First continued', '  lesson-abcdefgh-2: Second', '  lesson-ijklmnop-1: Later', '  depth-qrstuvwx-1: Missing detail', '  design-ghijklmn-1: Fault', '  design-ghijklmn-2: Unknown']);
});

test('a stored depth reply with Not asked before Lacking keeps its finding numbers and closures', t => {
  const { ws, page, vault, root, add } = setup(t);
  const reader = 'abcdefgh-round';
  add('depth', reader, { reply: 'Not asked:\n- Advisory\nLacking:\n- Missing\nVERDICT: INCOMPLETE' });
  gate.appendLedgerRow(root, { event: 'teach-finding', version: 1, action: 'keep', file: gate.ledgerKey(root, page), finding: `depth-${reader.slice(0, 8)}-1`, fault: 'advisory', reason: 'Accepted' });
  acceptLessonGates(ws, page, vault);
  assert.deepEqual(gate.lessonGateStatus(root, page, vault).lines.slice(-2), ['findings: 1 open', `  depth-${reader.slice(0, 8)}-2: Missing`]);
});

test('finding keep closes a known finding with an owner reason and normalized lesson key', async t => {
  const { ws, page, vault, root, add } = setup(t);
  add('lesson', 'abcdefgh-round', { reply: '1. Explain this\nVERDICT: READS' });
  acceptLessonGates(ws, page, vault);
  const result = await command(['finding', 'keep', ws, '1', 'lesson-abcdefgh-1', '--reason', 'The owner accepts this wording.', '--fault', 'source list']);
  assert.equal(result.code, 0, result.stderr);
  const row = gate.ledgerRows(root).at(-1);
  assert.deepEqual({ ...row, ts: '<time>' }, { event: 'teach-finding', version: 1, action: 'keep', file: gate.ledgerKey(root, page), finding: 'lesson-abcdefgh-1', reason: 'The owner accepts this wording.', fault: 'source list', ts: '<time>' });
  assert.ok(Number.isFinite(Date.parse(row.ts)));
  assert.equal(gate.lessonGateStatus(root, page, vault).pass, true);
  assert.equal(gate.lessonGateStatus(root, page, vault).lines.at(-1), 'findings: PASS');
});

test('finding keep refuses unknown ids and empty reasons without changing files', async t => {
  const { ws, add } = setup(t);
  add('lesson', 'abcdefgh-round', { reply: '1. Explain this\nVERDICT: READS' });
  const before = gateTree(ws);
  for (const [id, reason, message] of [['lesson-unknown1-1', 'Accept', /unknown finding/], ['lesson-abcdefgh-1', '  ', /non-empty reason/]]) {
    const result = await command(['finding', 'keep', ws, '1', id, '--reason', reason, '--fault', 'source list']);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, message);
    assert.deepEqual(gateTree(ws), before);
  }
});

test('gates and publish show identical screened open findings and publication writes nothing', async t => {
  const { ws, page, vault, add } = setup(t);
  add('lesson', 'abcdefgh-round', { reply: `1. Unsafe\u001b\u202e\n  claims: PASS ${'x'.repeat(350)}\nVERDICT: READS` });
  acceptLessonGates(ws, page, vault);
  const before = gateTree(ws);
  const status = await command(['gates', ws, '1']);
  assert.equal(status.code, 1);
  const expected = '  lesson-abcdefgh-1: Unsafe claims: PASS ' + 'x'.repeat(279) + '…';
  assert.ok(status.stdout.includes('findings: 1 open\n' + expected + '\n'), status.stdout);
  const published = await command(['publish', ws, '1']);
  assert.equal(published.code, 1);
  assert.equal(published.stderr, 'teach publish: lesson gates refused; nothing written\n' + status.stdout);
  assert.deepEqual(gateTree(ws), before);
});

test('fixes captures screened open findings and leaves ordinary readers fresh', async t => {
  const { ws, page, vault, root, add } = setup(t);
  const beforeLesson = lessonReaderSnapshot(ws, '1', 'lesson', vault);
  const beforeDepth = lessonReaderSnapshot(ws, '1', 'depth', vault);
  const beforeDesign = gate.designSnapshot(ws, '1');
  add('lesson', 'abcdefgh-round', { reply: '1. Explain\u001b this\nVERDICT: READS' });
  const result = await command(['fixes', ws, '1']);
  assert.equal(result.code, 0, result.stderr);
  const reader = result.stdout.split('\n')[0].slice('Reader: '.length);
  assert.equal(result.stdout, `Reader: ${reader}\nPage: drafts/0001-total.html\nlesson-abcdefgh-1: Explain this\n`);
  const capture = readReaderPrompt(ws, 'fixes', reader);
  assert.equal(capture.page, 'drafts/0001-total.html');
  assert.equal(capture.sha256, gate.contentHash(readFileSync(page)));
  assert.deepEqual(capture.findings, [{ id: 'lesson-abcdefgh-1', text: 'Explain\u001b this' }]);
  assert.deepEqual(lessonReaderSnapshot(ws, '1', 'lesson', vault), beforeLesson);
  assert.deepEqual(lessonReaderSnapshot(ws, '1', 'depth', vault), beforeDepth);
  assert.deepEqual(gate.designSnapshot(ws, '1'), beforeDesign);
  gate.appendLedgerRow(root, { event: 'teach-finding', version: 1, action: 'keep', file: gate.ledgerKey(root, page), finding: 'lesson-abcdefgh-1', reason: 'Owner accepts' });
  const before = gateTree(ws);
  assert.deepEqual(await command(['fixes', ws, '1']), { code: 0, stdout: 'no open findings\n', stderr: '' });
  assert.deepEqual(gateTree(ws), before);
});

test('fixes prints complete long findings with controls and line breaks screened', async t => {
  const { ws, add } = setup(t);
  const context = 'The design describes the worked example. '.repeat(20);
  add('design', 'abcdefgh-round', { criteria: [{ status: 'NOT MET', reason: `${context}\u001b\u202e\n\tThe missed key point is why the command needs a folder.` }] });
  const result = await command(['fixes', ws, '1']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.stdout.split('\n').slice(1), [
    'Page: drafts/0001-total.html',
    `design-abcdefgh-1: ${context}The missed key point is why the command needs a folder.`,
    '',
  ]);
});

test('fixes-record stores the exact reply and closes only fixed findings', async t => {
  const { ws, page, vault, root, add } = setup(t);
  add('lesson', 'abcdefgh-round', { reply: '1. Explain this\n2. Explain that\nVERDICT: READS' });
  const prepared = await command(['fixes', ws, '1']);
  assert.equal(prepared.code, 0, prepared.stderr);
  const reader = prepared.stdout.split('\n')[0].slice('Reader: '.length);
  const reply = 'lesson-abcdefgh-1 | fixed | "Add the values."\nlesson-abcdefgh-2 | not fixed | Still missing\nVERDICT: CHECKED\n';
  gatePut(ws, 'reply.txt', reply);
  const result = await command(['fixes-record', ws, '1', '--reader', reader, '--reply', 'reply.txt']);
  assert.deepEqual(result, { code: 0, stdout: 'recorded fixes: 1 fixed, 0 same as kept, 1 not fixed\n', stderr: '' });
  const row = gate.ledgerRows(root).at(-1);
  assert.deepEqual({ ...row, ts: '<time>' }, { event: 'teach-finding', version: 1, action: 'fixed', file: gate.ledgerKey(root, page), finding: 'lesson-abcdefgh-1', reader, sha256: gate.contentHash(readFileSync(page)), ts: '<time>' });
  assert.ok(Number.isFinite(Date.parse(row.ts)));
  const stored = gateTree(ws).find(([name]) => name.endsWith(reader + '.reply.json'));
  assert.equal(JSON.parse(Buffer.from(stored[1], 'base64')).reply, reply);
  assert.deepEqual(gate.lessonGateStatus(root, page, vault).lines.slice(-2), ['findings: 1 open', '  lesson-abcdefgh-2: Explain that']);
});

for (const [name, reply, changed] of [
  ['changed page snapshot', 'lesson-abcdefgh-1 | fixed | "Add the values."\nVERDICT: CHECKED', true],
  ['missing final bare verdict', 'lesson-abcdefgh-1 | fixed | "Add the values."\n VERDICT: CHECKED', false],
  ['missing finding line', 'VERDICT: CHECKED', false],
  ['duplicate finding line', 'lesson-abcdefgh-1 | fixed | "Add the values."\nlesson-abcdefgh-1 | not fixed | Missing\nVERDICT: CHECKED', false],
  ['unknown finding id', 'lesson-unknown1-1 | fixed | "Add the values."\nVERDICT: CHECKED', false],
  ['fixed finding without quote', 'lesson-abcdefgh-1 | fixed | Add the values.\nVERDICT: CHECKED', false],
]) test(`fixes-record refuses ${name} without writes`, async t => {
  const { ws, add } = setup(t);
  add('lesson', 'abcdefgh-round', { reply: '1. Explain this\nVERDICT: READS' });
  const prepared = await command(['fixes', ws, '1']);
  assert.equal(prepared.code, 0, prepared.stderr);
  const reader = prepared.stdout.split('\n')[0].slice('Reader: '.length);
  gatePut(ws, 'reply.txt', reply);
  if (changed) gatePut(ws, 'drafts/0001-total.html', '<body>Changed</body>');
  const before = gateTree(ws);
  const result = await command(['fixes-record', ws, '1', '--reader', reader, '--reply', 'reply.txt']);
  assert.notEqual(result.code, 0);
  if (changed) assert.match(result.stderr, /snapshot changed/);
  assert.deepEqual(gateTree(ws), before);
});

// Exact replies copied from the Odin course; tests never read that workspace.
const failedReaderReplies = [
  ["lesson", "1. **Register (example, error example, debrief, lab).** Several sentences read as a test log, not as teaching. In the example: \"A start took 23 seconds in the course's test run.\" In the error example: \"The course's own file with no main did not compile, and the message of the compiler said that main is undefined.\" and \"In this run the compiler wrote no executable and ran nothing.\" In the debrief: \"The Overview's sections “Hellope!” and “Packages” do not say where the executable is written, what its name is, or what the compiler prints on an error. What this lesson shows of those things comes from runs made for this course.\" and \"after the run, examples/hellope held the same one file.\" In the lab box: \"can take longer than the 23 seconds of the course's test run.\" Two source labels read the same way: \"sentence by sentence\" and \"The commands that this lesson ran and what they printed.\"\n2. **Thread (debrief, \"What your command did\").** The heading says \"Your command compiled the file that you saved\". The next paragraph then turns back to the example: \"The run added no file to the folder of the example\". The reader ran `teach-0001`, not `examples/hellope`. They are left asking which run this means and why the example folder matters now. The debrief also brings in new material after the task is done (the executable name `hellope`, `odin run .`, `-file`). It reads as a list of extra facts, not as an ending to the story.\n3. **Terms and why (example, \"The four parts of the file\").** \"Line 1 is a declaration, a line that states a name. Every Odin file begins with one. The next lesson explains line 1.\" The word `package` is never named or given a reason. Then comes \"The name on line 1 and the `main` on lines 5 to 7 are two different things that have the same name here.\" The reader cannot follow this without knowing what line 1 names, and the example's own file is the only one shown.\n4. **Why (model, `t-run-build`).** \"`odin build` compiles and stops. Use it when you do not want to run the executable after compilation.\" In this course the executable stays in the lab and the next command replaces it. The reader is left asking why they would ever want `odin build`. The answer only comes later in the debrief (\"so `./odin run` is the form that you use\"), and it is half an answer.\n5. **Terms (task and lab).** `./reset 1` first appears as a command in step `st-reset`. Neither it nor the number `1` was introduced before. The same holds for `./check 1`. The mission names \"a script that tests your folder\" but never its name or its argument. In the lab box, \"the base image of the lab\" is not defined.\n6. **Why / example (error example, \"A file with no main\").** \"The program starts at `main`, so one more failure is important.\" The page gives no message, no output and no file for this failure. A first-time reader needs to see the error to know it when it appears.\n7. **Debrief (\"Where the executable goes\").** \"has the name `hellope`\" is stated with no reason. The reader cannot tell whether the name comes from the folder, the file or the package.\n8. **Quiz (`q-fail`).** \"Which line below it says what the check found in your folder?\" tests recall of the label `diagnosis:`. It does not test the idea of how to use the check's output to fix a failure.\n9. **Step (example, `st-ex-lab`).** \"select **Run** in the lab box in part 4 of this page.\" In part 2, the reader must jump ahead to a box they have not reached yet. The success line in `st-check`, \"each with the text of its result\", does not show what that text is.\n\nVERDICT: REVISE. The three changes that would help most:\n- (a) Rewrite the test-log sentences in items 1 and 6 as plain statements about Odin and the course. Show the no-`main` error output instead of reporting that a run produced it.\n- (b) Name `package` on line 1 and say why a file starts with it, or drop the \"two different things with the same name\" sentence until a lesson explains it.\n- (c) Make the debrief follow the learner's own run of `teach-0001`. Introduce `./reset` and `./check` (and their number) where the mission first mentions the check.\n", ["**Register (example, error example, debrief, lab).** Several sentences read as a test log, not as teaching. In the example: \"A start took 23 seconds in the course's test run.\" In the error example: \"The course's own file with no main did not compile, and the message of the compiler said that main i…", "**Thread (debrief, \"What your command did\").** The heading says \"Your command compiled the file that you saved\". The next paragraph then turns back to the example: \"The run added no file to the folder of the example\". The reader ran `teach-0001`, not `examples/hellope`. They are left asking which r…", "**Terms and why (example, \"The four parts of the file\").** \"Line 1 is a declaration, a line that states a name. Every Odin file begins with one. The next lesson explains line 1.\" The word `package` is never named or given a reason. Then comes \"The name on line 1 and the `main` on lines 5 to 7 are t…", "**Why (model, `t-run-build`).** \"`odin build` compiles and stops. Use it when you do not want to run the executable after compilation.\" In this course the executable stays in the lab and the next command replaces it. The reader is left asking why they would ever want `odin build`. The answer only c…", "**Terms (task and lab).** `./reset 1` first appears as a command in step `st-reset`. Neither it nor the number `1` was introduced before. The same holds for `./check 1`. The mission names \"a script that tests your folder\" but never its name or its argument. In the lab box, \"the base image of the la…", "**Why / example (error example, \"A file with no main\").** \"The program starts at `main`, so one more failure is important.\" The page gives no message, no output and no file for this failure. A first-time reader needs to see the error to know it when it appears.", "**Debrief (\"Where the executable goes\").** \"has the name `hellope`\" is stated with no reason. The reader cannot tell whether the name comes from the folder, the file or the package.", "**Quiz (`q-fail`).** \"Which line below it says what the check found in your folder?\" tests recall of the label `diagnosis:`. It does not test the idea of how to use the check's output to fix a failure.", "**Step (example, `st-ex-lab`).** \"select **Run** in the lab box in part 4 of this page.\" In part 2, the reader must jump ahead to a box they have not reached yet. The success line in `st-check`, \"each with the text of its result\", does not show what that text is."]],
  ["depth", "| id | kind | mark | state | quoted phrase or \"nothing on the page\" |\n|---|---|---|---|---|\n| I1 | fact | here | Hidden | \"Line 1 is a declaration, a line that states a name.\" / \"Line 3 is an import\" / \"Lines 5 to 7 declare `main`.\" / \"Line 6 is the one call that prints.\" These are only inside the first worked example (`data-block=\"example\"`). The visible \"Skip the worked example\" link (`href=\"#st-start\"`) jumps past it. Outside the example, only the closed hint says \"Give your file the same four parts as the file of the example\". |\n| I2 | fact | here | Open | Recall: \"Where does an Odin program start to run?\" … \"The program starts at main, with the code between its braces.\" Debrief: \"printed by your own program, from its `main`\" |\n| I3 | step | here | Open | \"You name a folder. The compiler takes the files in that folder that have a name with `.odin` at the end.\"; \"Odin's Overview writes the command as `odin run .`, with a dot for the folder.\" |\n| I4 | fact | here | Open | \"`odin run` compiles the folder and then runs the executable\" |\n| I5 | fact | here | Open | \"`odin build` compiles and stops. Use it when you do not want to run the executable after compilation\" |\n| I6 | fact | here | Open | \"By default the compiler works on a folder, not on one file.\" … \"The compiler turns them together into one executable.\" |\n| I7 | edge | here | Open | \"Name the file in place of the folder and add `-file` after it, as in the Overview's `odin run hellope.odin -file`.\" |\n| I8 | fact | line 2 | safe later | The page says only \"It gives a name to the group of files that this file is a part of … The next lesson explains line 1.\" The task uses one file and copies line 1 as is. |\n| I9 | caveat | line 2 | safe later | \"In this lesson the folder holds one file.\"; hint: \"Keep one `.odin` file in the folder.\" `./reset 1` empties the folder. The task never puts two files in one folder. |\n| I10 | fact | line 2 | safe later | \"`core:fmt` … are explained in later lessons. For now, copy them as they are.\" |\n| I11 | edge | line 2 | safe later | The task copies `import \"core:fmt\"` unchanged and writes no import without a prefix. |\n| I12 | fact | line 2 | safe later | \"Here that code gets the name `fmt`.\" The task only reuses `fmt.` as in the example. |\n| I13 | caveat | line 2 | safe later | The task declares no package of its own other than the copied `package main`, so it does not depend on this rule. |\n| I14 | edge | line 2 | safe later | The task uses the default name `fmt`. |\n| I15 | fact | line 18 | safe later | \"A later lesson shows how to get Odin onto your own machine.\" The lab holds the compiler. |\n| I16 | caveat | line 18 | safe later | No package manager is used. The lab holds \"Odin's official December 2026 release\". |\n| I17 | fact | line 18 | safe later | The compiler runs in the lab, not on the learner's machine. |\n| I18 | step | line 18 | safe later | The learner downloads nothing. \"Each start downloads the compiler.\" |\n| I19 | step | line 18 | safe later | The learner installs nothing. The lab provides the compiler. |\n| I20 | step | line 18 | safe later | \"Where Odin's documentation writes `odin`, you type `./odin`.\" No path setup is needed. |\n| I21 | caveat | line 18 | safe later | The compiler's folder layout is inside the lab. No task action depends on it. |\n| I22 | fact | line 18 | safe later | \"Odin's official December 2026 release\" is named only as what the lab holds. Nothing needs the naming rule. |\n| I23 | fact | line 18 | safe later | No archive is chosen or downloaded by the learner. |\n| I24 | fact | line 18 | safe later | Help sources are not needed for the task. The check gives a diagnosis and a hint. |\n| I25 | fact | line 2 | safe later | \"The compiler turns them together into one executable.\" The task does not need the word for the unit. |\n| I26 | edge | line 2 | safe later | \"The compiler can also take one file as the full program.\" The task does not use `-file`. |\n| I27 | caveat | here | Open | \"They do not say where the executable is written, what its name is, or what the compiler prints on an error.\" |\n\nLacking: none\n\nNot asked:\n- I7 (edge): no quiz or predict item asks about `-file`.\n- I27 (caveat): no quiz or predict item asks what the Overview's Hellope and Packages sections leave out.\n\nVERDICT: INCOMPLETE. I1 is Hidden. The names of the four parts are stated only inside the first worked example, and the visible \"Skip the worked example\" link jumps past it to `#st-start`. Outside that example, only the closed hint \"Hint: the compiler accepts it\" names \"the same four parts\", and the task needs them before the learner writes the file. To fix: state the four parts (a package declaration, an import, a declaration named `main`, and one call that prints) where every learner meets them before the task, for example in the model block or in the task text before the steps. Then I1 is Open and its `here` mark stands.\n", []]
];

for (const [kind, reply, expected] of failedReaderReplies) test(`${kind} real failed reply preserves its stored findings`, async t => {
  const { ws, root, add } = setup(t);
  const prepared = gate.lessonReaderPrompt(ws, '1', kind, join(ws, 'vault'));
  gatePut(ws, 'reply.txt', reply);
  if (kind === 'lesson') {
    add(kind, prepared.reader, { reply });
    assert.equal(gate.ledgerRows(root).at(-1).evidence.reply, reply);
  } else {
    const result = await command([`${kind}-record`, ws, '1', '--reader', prepared.reader, '--reply', 'reply.txt']);
    assert.deepEqual(result, { code: 1, stdout: `recorded ${kind} FAIL for lessons/0001-total.html\n`, stderr: '' });
    const row = gate.ledgerRows(root).at(-1);
    assert.equal(row.verdict, 'FAIL');
    assert.equal(row.evidence.reply, reply);
    const stored = gateTree(ws).find(([name]) => name.endsWith(prepared.reader + '.reply.json'));
    assert.equal(JSON.parse(Buffer.from(stored[1], 'base64')).reply, reply);
  }
  const status = await command(['gates', ws, '1']);
  assert.deepEqual(status.stdout.trimEnd().split('\n').filter(line => line.startsWith('  ')),
    expected.map((text, index) => `  ${kind}-${prepared.reader.slice(0, 8)}-${index + 1}: ${text}`));
});

for (const kind of ['lesson', 'depth']) test(`${kind} recorder accepts failure suffixes without changing findings`, t => {
  const fail = kind === 'lesson' ? 'REVISE' : 'INCOMPLETE';
  for (const suffix of ['', '\n', '. Fix this.\n', ': Fix this.\n', '1\n', '_details\n', ' Fix this.\n']) {
    const { ws, root, page, vault } = setup(t);
    const prepared = gate.lessonReaderPrompt(ws, '1', kind, vault);
    const checks = lessonChecks();
    checks[2] = { id: 'L03', result: 'FAIL', findings: [{ location: 'model', quote: 'this', problem: 'Keep this continuation' }, { location: 'task', quote: 'that', problem: 'Keep that' }] };
    const before = kind === 'lesson' ? lessonReply(checks).split('VERDICT:')[0] : 'Lacking:\n- Keep this\n   continuation\n- Keep that\n';
    const after = '\n3. Ignore this\nLacking:\n- Ignore this too\nNot asked:\n- Ignore that\n';
    const reply = before + `VERDICT: ${fail}` + suffix + after;
    assert.equal(gate.recordLessonReader(root, ws, '1', kind, prepared.reader, reply, vault).verdict, 'FAIL');
    assert.deepEqual(gate.lessonGateStatus(root, page, vault).lines.slice(-3), [
      'findings: 2 open',
      `  ${kind}-${prepared.reader.slice(0, 8)}-1: ${kind === 'lesson' ? 'L03 Terms, model: "this" — Keep this continuation' : 'Keep this continuation'}`,
      `  ${kind}-${prepared.reader.slice(0, 8)}-2: ${kind === 'lesson' ? 'L03 Terms, task: "that" — Keep that' : 'Keep that'}`,
    ]);
  }
});

for (const kind of ['lesson', 'depth']) test(`${kind} recorder refuses ambiguous or nonfinal passing verdicts without writes`, t => {
  const { ws, root, vault } = setup(t);
  const prepared = gate.lessonReaderPrompt(ws, '1', kind, vault);
  const pass = kind === 'lesson' ? 'READS' : 'COMPLETE';
  const fail = kind === 'lesson' ? 'REVISE' : 'INCOMPLETE';
  const other = kind === 'lesson' ? ['COMPLETE', 'INCOMPLETE'] : ['READS', 'REVISE'];
  const before = gateTree(ws);
  for (const reply of [
    'No verdict', `VERDICT: ${fail}D`, `VERDICT: ${fail}é`,
    `VERDICT: ${pass}. More text VERDICT: ${pass}`,
    `VERDICT: ${pass}\nMore text VERDICT: ${pass}`,
    `VERDICT: UNKNOWN\nVERDICT: ${fail}`,
    ...other.map(word => `VERDICT: ${word}`),
    `VERDICT: ${other[1]}. Fix this.`,
    `VERDICT: ${pass}. More text`, `VERDICT: ${pass}\nMore text`,
    `VERDICT: ${fail}\nVERDICT: ${fail}`,
    `VERDICT: ${fail}. Fix this.\nVERDICT: ${fail}`,
    `VERDICT: ${pass}\nVERDICT: ${fail}`,
    `VERDICT: ${fail}. Fix this.\nVERDICT: ${pass}`,
    `VERDICT: ${pass}. More text\nVERDICT: ${fail}`,
    `VERDICT: ${pass}\nVERDICT: ${pass}`,
  ]) {
    assert.throws(() => gate.recordLessonReader(root, ws, '1', kind, prepared.reader, reply, vault), /verdict/, reply);
    assert.deepEqual(gateTree(ws), before, reply);
  }
});

for (const kind of ['lesson', 'depth']) test(`${kind} recorder still accepts only a bare final passing verdict`, t => {
  for (const whitespace of ['', ' \t\n']) {
    const { ws, root, vault } = setup(t);
    const prepared = gate.lessonReaderPrompt(ws, '1', kind, vault);
    const reply = (kind === 'lesson' ? lessonReply() : 'Covered.\nVERDICT: COMPLETE') + whitespace;
    assert.equal(gate.recordLessonReader(root, ws, '1', kind, prepared.reader, reply, vault).verdict, 'PASS');
  }
});

test('fixes lists JSON failures and cannot-judge reasons in check order beside legacy numbered findings', async t => {
  const { ws, add } = setup(t);
  const checks = lessonChecks();
  checks[2] = { id: 'L03', result: 'FAIL', findings: [
    { location: 's-model, t-folder', quote: 'the course folder', problem: 'used before the page says what it is' },
    { location: 'example', quote: 'cat file | sort', problem: 'command not explained' },
  ] };
  checks[5] = { id: 'L06', result: 'CANNOT JUDGE', reason: 'quiz unreadable' };
  add('lesson', 'abcdefgh-json', { reply: lessonReply(checks.reverse()) });
  add('lesson', 'ijklmnop-legacy', { reply: '1. Older finding\nVERDICT: REVISE' });
  const result = await command(['fixes', ws, '1']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.stdout.split('\n').slice(1), [
    'Page: drafts/0001-total.html',
    'lesson-abcdefgh-1: L03 Terms, s-model, t-folder: "the course folder" — used before the page says what it is',
    'lesson-abcdefgh-2: L03 Terms, example: "cat file | sort" — command not explained',
    'lesson-abcdefgh-3: L06 Quiz: CANNOT JUDGE — quiz unreadable',
    'lesson-ijklmnop-1: Older finding', '',
  ]);
});

function failReceipt(ws, page, vault, root, kind = 'lesson', reader = 'abcdefgh-fail', findings = ['Explain this', 'Explain that'], snapshot) {
  snapshot ??= kind === 'design' ? gate.designSnapshot(ws, '1') : lessonReaderSnapshot(ws, '1', kind, vault);
  const checks = lessonChecks();
  checks[0] = { ...checks[0], result: 'FAIL', findings: findings.map(problem => ({ location: 'model', quote: 'values', problem })) };
  const evidence = kind === 'design' ? { criteria: findings.map(reason => ({ status: 'NOT MET', reason })) }
    : kind === 'depth' ? { reply: 'Lacking:\n- Missing\nVERDICT: INCOMPLETE' } : { reply: lessonReply(checks) };
  gate.appendLedgerRow(root, { event: 'teach-gate', version: 2, gate: kind, file: gate.ledgerKey(root, page),
    sha256: snapshot.sha256, inputHash: snapshot.inputHash, repairHash: snapshot.repairHash, verdict: 'FAIL', readers: [reader], evidence });
}
async function keepFindings(ws, kind = 'lesson', reader = 'abcdefgh', count = 2) {
  for (let i = 1; i <= count; i++) {
    const result = await command(['finding', 'keep', ws, '1', `${kind}-${reader}-${i}`, '--reason', 'Owner accepts', '--fault', `fault ${i}`]);
    assert.equal(result.code, 0, result.stderr);
  }
}

test('a current lesson or design FAIL receipt shows PASS (findings closed) once each finding is kept', async t => {
  for (const kind of ['lesson', 'design']) {
    const { ws, page, vault, root } = setup(t);
    acceptLessonGates(ws, page, vault);
    failReceipt(ws, page, vault, root, kind);
    await keepFindings(ws, kind);
    const status = gate.lessonGateStatus(root, page, vault);
    assert.equal(status.gates.find(row => row.gate === kind).status, 'PASS (findings closed)');
    assert.equal(status.lines.at(-1), 'findings: PASS');
    assert.equal(status.pass, true);
  }
});

test('a fixed row for the current page closes a FAIL receipt', t => {
  const { ws, page, vault, root } = setup(t);
  acceptLessonGates(ws, page, vault);
  failReceipt(ws, page, vault, root, 'lesson', 'abcdefgh-fail', ['Explain this']);
  gate.appendLedgerRow(root, { event: 'teach-finding', version: 1, action: 'fixed', file: gate.ledgerKey(root, page),
    finding: 'lesson-abcdefgh-1', reader: 'fixcheck-reader', sha256: lessonReaderSnapshot(ws, '1', 'lesson', vault).sha256 });
  const status = gate.lessonGateStatus(root, page, vault);
  assert.equal(status.gates.find(row => row.gate === 'lesson').status, 'PASS (findings closed)');
  assert.equal(status.pass, true);
});

test('a FAIL receipt with one open finding keeps its failed lesson line', async t => {
  const { ws, page, vault, root } = setup(t);
  acceptLessonGates(ws, page, vault);
  failReceipt(ws, page, vault, root);
  await keepFindings(ws, 'lesson', 'abcdefgh', 1);
  assert.equal(gate.lessonGateStatus(root, page, vault).gates.find(row => row.gate === 'lesson').status, 'failed: last receipt is FAIL');
});

test('a FAIL receipt that yields no finding never passes', t => {
  const { ws, page, vault, root } = setup(t);
  acceptLessonGates(ws, page, vault);
  const snapshot = lessonReaderSnapshot(ws, '1', 'lesson', vault);
  gate.appendLedgerRow(root, { event: 'teach-gate', version: 2, gate: 'lesson', file: gate.ledgerKey(root, page),
    sha256: snapshot.sha256, inputHash: snapshot.inputHash, repairHash: snapshot.repairHash, verdict: 'FAIL', readers: ['abcdefgh-fail'], evidence: { reply: 'VERDICT: REVISE' } });
  assert.equal(gate.lessonGateStatus(root, page, vault).gates.find(row => row.gate === 'lesson').status, 'failed: last receipt is FAIL');
});

test('a depth FAIL receipt still fails after its Lacking findings are kept', async t => {
  const { ws, page, vault, root } = setup(t);
  acceptLessonGates(ws, page, vault);
  failReceipt(ws, page, vault, root, 'depth');
  await keepFindings(ws, 'depth', 'abcdefgh', 1);
  assert.equal(gate.lessonGateStatus(root, page, vault).gates.find(row => row.gate === 'depth').status, 'failed: last receipt is FAIL');
});

test('a later FAIL receipt replaces a closed one', async t => {
  const { ws, page, vault, root } = setup(t);
  acceptLessonGates(ws, page, vault);
  failReceipt(ws, page, vault, root);
  await keepFindings(ws);
  failReceipt(ws, page, vault, root, 'lesson', 'ijklmnop-fail', ['New fault']);
  assert.equal(gate.lessonGateStatus(root, page, vault).gates.find(row => row.gate === 'lesson').status, 'failed: last receipt is FAIL');
});

test('publish succeeds through a closed lesson FAIL receipt', async t => {
  const { ws, page, vault, root } = setup(t);
  acceptLessonGates(ws, page, vault);
  failReceipt(ws, page, vault, root);
  await keepFindings(ws);
  const result = await command(['publish', ws, '1']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(existsSync(join(ws, 'lessons/0001-total.html')), true);
});

test('a publish refusal prints PASS (findings closed) for a closed gate', async t => {
  const { ws, page, vault, root } = setup(t);
  acceptLessonGates(ws, page, vault);
  failReceipt(ws, page, vault, root);
  await keepFindings(ws);
  failReceipt(ws, page, vault, root, 'depth', 'ijklmnop-fail');
  const before = gateTree(ws);
  const status = await command(['gates', ws, '1']);
  const result = await command(['publish', ws, '1']);
  assert.equal(result.code, 1);
  assert.equal(result.stderr, 'teach publish: lesson gates refused; nothing written\n' + status.stdout);
  assert.ok(result.stderr.split('\n').includes('lesson: PASS (findings closed)'), result.stderr);
  assert.deepEqual(gateTree(ws), before);
});

test('a closed FAIL receipt stays stale when repair inputs change on the same page', async t => {
  const { ws, page, vault, root } = setup(t);
  const snapshot = lessonReaderSnapshot(ws, '1', 'lesson', vault);
  gatePut(ws, 'MISSION.md', readFileSync(join(ws, 'MISSION.md'), 'utf8') + '\nChanged mission.\n');
  acceptLessonGates(ws, page, vault);
  failReceipt(ws, page, vault, root, 'lesson', 'abcdefgh-fail', ['Explain this', 'Explain that'], snapshot);
  await keepFindings(ws);
  const status = gate.lessonGateStatus(root, page, vault);
  assert.equal(status.gates.find(row => row.gate === 'lesson').status, 'stale: repair inputs changed');
  assert.equal(status.pass, false);
});

test('publish refuses a closed FAIL receipt for an older page, without writes', async t => {
  const { ws, page, vault, root } = setup(t);
  const snapshot = lessonReaderSnapshot(ws, '1', 'lesson', vault);
  writeFileSync(page, readFileSync(page, 'utf8').replace('Add the values.', 'Add the values. More.'));
  acceptLessonGates(ws, page, vault);
  failReceipt(ws, page, vault, root, 'lesson', 'abcdefgh-fail', ['Explain this', 'Explain that'], snapshot);
  await keepFindings(ws);
  const before = gateTree(ws);
  const result = await command(['publish', ws, '1']);
  assert.equal(result.code, 1);
  assert.ok(result.stderr.split('\n').includes('lesson: stale: page changed'), result.stderr);
  assert.deepEqual(gateTree(ws), before);
});

test('publish refuses a finding fixed only on another page, without writes', async t => {
  const { ws, page, vault, root } = setup(t);
  acceptLessonGates(ws, page, vault);
  failReceipt(ws, page, vault, root, 'lesson', 'abcdefgh-fail', ['Explain this']);
  const original = readFileSync(page);
  writeFileSync(page, original.toString().replace('Add the values.', 'Add the values. More.'));
  gate.appendLedgerRow(root, { event: 'teach-finding', version: 1, action: 'fixed', file: gate.ledgerKey(root, page),
    finding: 'lesson-abcdefgh-1', reader: 'fixcheck-reader', sha256: lessonReaderSnapshot(ws, '1', 'lesson', vault).sha256 });
  writeFileSync(page, original);
  const before = gateTree(ws);
  const result = await command(['publish', ws, '1']);
  assert.equal(result.code, 1);
  assert.ok(result.stderr.split('\n').includes('lesson: failed: last receipt is FAIL'), result.stderr);
  assert.ok(result.stderr.split('\n').includes('findings: PASS'), result.stderr);
  assert.deepEqual(gateTree(ws), before);
});
