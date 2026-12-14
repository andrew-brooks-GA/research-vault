// Lesson parser and lint: lessons, reference docs and the workspace store (spec 12 "Lesson lint").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, rmSync, renameSync, chmodSync, readdirSync, symlinkSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { REPO_ROOT, fixtureVault, tmpVault, put, testEnv, watchFileOpens } from './helpers.mjs';
import { gateTree } from './teach-gate-fixture.mjs';
import { buildManifest } from '../bin/lib/manifest.ts';
import { loadSchema, loadTeachSchema } from '../bin/lib/schema.ts';
import { checkCitations } from '../bin/commands/check.ts';
import { lessonIndex } from '../bin/lib/teach-pages.ts';
import { exportPage } from '../bin/lib/teach-export.ts';
import {
  lessonClass, parseLesson, lintLesson, lintStore, lintWorkspace as rawLintWorkspace, proseMetrics, QUIZ_MIN_ITEMS, QUIZ_SPREAD_MAX, MAX_INTRODUCES, readPath, missionFloor, pathFringe, lintPath,
  lintPathTerms, pathCandidates, topicSlug, pathEdges, lessonUses, taughtTools, SHAPES, FIGURE_VIEWBOX_MAX, FIGURE_LABEL_MIN, FIGURE_LABEL_MAX,
} from '../bin/lib/lesson.ts';

const FIX = join(REPO_ROOT, 'test', 'fixtures', 'teach');
const NOW = '2026-10-26';
const schema = loadSchema(REPO_ROOT);
const teachSchema = loadTeachSchema(REPO_ROOT);
const VAULT = fixtureVault();
const entries = buildManifest(VAULT).entries;
const ctxFor = (workspaceDir, extra = {}) => ({ workspaceDir, vaultPath: VAULT, entries, schema, teachSchema, now: NOW, ...extra });
const copyFixture = () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-lesson-'));
  cpSync(FIX, dir, { recursive: true });
  return dir;
};
const codes = (findings) => findings.map((f) => f.code).sort();
// Format 1 rule tests keep their published fixtures; D7's format warning is tested separately below.
const legacyFindings = (findings) => findings.filter(({ code, warning }) => code !== 'LESSON_FORMAT_OLD' && !(code === 'TASK_CHECK_DIAGNOSIS' && warning));
const lintFile = (dir, rel, ctx = ctxFor(dir)) => legacyFindings(lintLesson(join(dir, rel), ctx));
const lintWorkspace = (...args) => legacyFindings(rawLintWorkspace(...args));

const TASK_SHAPE_LESSON = 'lessons/0007-task-fx.html';
const TASK_CHECK_SENTENCE = '<p>Run <code>./check 7</code> from the workspace to check both files.</p>';
const PREDICTION_HINT = /<details data-hint="prediction">[^]*?<\/details>\n/;
const TASK_BLOCK = /<section data-block="task"[^]*?<\/section>\n\n/;
const LAB_BLOCK = /<section data-block="lab"[^]*?<\/section>\n/;
const DEBRIEF_BLOCK = /<section data-block="debrief"[^]*?<\/section>\n\n/;

function taskShapeFixture(t, edit = (html) => html) {
  const dir = copyFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const page = join(dir, TASK_SHAPE_LESSON);
  writeFileSync(page, edit(readFileSync(page, 'utf8')));
  return dir;
}

test('the task fixture lints clean under its mission', () => {
  assert.deepEqual(lintFile(FIX, TASK_SHAPE_LESSON), []);
});

test('the task fixture reference run leaves the first learner check failing', (t) => {
  const dir = taskShapeFixture(t);
  const wrapper = '#!/usr/bin/env bash\n' +
    `exec "${process.execPath}" "${join(REPO_ROOT, 'bin/research-vault.mjs')}" teach check "$@"\n`;
  writeFileSync(join(dir, 'check'), wrapper, { mode: 0o755 });
  const run = (script, args) => spawnSync(script, args, {
    cwd: dir, env: testEnv(), stdio: 'ignore', timeout: 20000,
  });
  const result = run('evidence/0007/run.sh', []);
  assert.equal(result.status, 0, result.error?.message ?? 'the reference run failed');
  const firstCheck = run('./check', ['--dry-run', '--hints', '7']);
  assert.equal(firstCheck.status, 1, firstCheck.error?.message ?? 'the check should fail before the learner starts');
  assert.deepEqual(readdirSync(join(dir, 'teach-0007')), []);
});

for (const [name, edit, code, message] of [
  ['a pre outside details in task', (html) => html.replace(TASK_CHECK_SENTENCE, TASK_CHECK_SENTENCE + '<pre>48</pre>'), 'LESSON_TASK_COMMAND', /task/],
  ['a pre in open details in task', (html) => html.replace(TASK_CHECK_SENTENCE, TASK_CHECK_SENTENCE + '<details open><summary>Output</summary><pre>48</pre></details>'), 'LESSON_TASK_COMMAND', /task/],
  ['a pre in model', (html) => html.replace('<figure>', '<pre>48</pre><figure>'), 'LESSON_TASK_COMMAND', /model/],
  ['a debrief before the task', (html) => html.replace(TASK_BLOCK, '').replace(DEBRIEF_BLOCK, `$&${html.match(TASK_BLOCK)[0]}`), 'LESSON_TASK_ORDER', /debrief/],
  ['a missing solution', (html) => html.replace(/<details data-solution>[^]*?<\/details>/, ''), 'LESSON_TASK_SOLUTION', /solution/],
  ['two solutions', (html) => html.replace(/<details data-solution>[^]*?<\/details>/, '$&$&'), 'LESSON_TASK_SOLUTION', /solution/],
  ['an open solution', (html) => html.replace('data-solution>', 'data-solution open>'), 'LESSON_TASK_SOLUTION', /solution/],
  ['an open hint', (html) => html.replace('data-hint="prediction">', 'data-hint="prediction" open="false">'), 'LESSON_TASK_SOLUTION', /prediction/],
  ['two hints for one requirement', (html) => html.replace(PREDICTION_HINT, '$&$&'), 'LESSON_TASK_SOLUTION', /prediction/],
  ['a missing requirement text', (html) => html.replace('contains the predicted value of fx for input 8.', 'contains your answer.'), 'LESSON_TASK_INCOMPLETE', /requirement prediction/],
  ['a check command only in the closed solution', (html) => html.replace(TASK_CHECK_SENTENCE, '').replace('</code></pre>', '\n./check 7</code></pre>'), 'LESSON_TASK_INCOMPLETE', /task has no line \.\/check 7/],
]) {
  test(`task lint reports ${name}`, (t) => {
    const dir = taskShapeFixture(t, edit);
    const findings = lintFile(dir, TASK_SHAPE_LESSON).filter((finding) => finding.code === code);
    assert.equal(findings.length, 1);
    assert.match(findings[0].message, message);
  });
}

for (const [name, edit] of [
  ['a pre in a model figure', (html) => html.replace('<figure>', '<figure><pre>input → output</pre>')],
  ['a pre in a closed task hint', (html) => html.replace(PREDICTION_HINT, (hint) => hint.replace('</details>', '<pre>48</pre></details>'))],
  ['a pre in a hidden block', (html) => html.replace('data-block="model"', 'data-block="model" hidden').replace('<figure>', '<pre>48</pre><figure>')],
]) {
  test(`task lint allows ${name}`, (t) => {
    assert.ok(!codes(lintFile(taskShapeFixture(t, edit), TASK_SHAPE_LESSON)).includes('LESSON_TASK_COMMAND'));
  });
}

function assignTask(t, edit, { tool = '', environment = 'Task environment: a local shell\n' } = {}) {
  const dir = taskShapeFixture(t, edit);
  const mission = join(dir, 'MISSION.md');
  writeFileSync(mission, `${readFileSync(mission, 'utf8')}- Depth: tasks first\n${environment ? '- ' + environment : ''}`);
  writeFileSync(join(dir, 'PATH.md'), `10. Predict and check fx | after: floor | ${tool}lesson: 0007-task-fx\n`);
  return dir;
}

test('a task that teaches its path line\'s tool may show a worked example before the task', (t) => {
  const example = '<section data-block="example" aria-label="worked example">\n<p>Run fx on 7 through fxctl:</p>\n<pre>$ fxctl run 7\n42\n</pre>\n<p>The one line of output is fx(7), from the experiment <a data-cite="2026-01-01-fx-experiment">[2]</a>.</p>\n</section>\n\n';
  const dir = assignTask(t, (html) => html.replace('<body ', '<body data-teaches="fxctl" ').replace(TASK_BLOCK, (task) => example + task), { tool: 'tool: fxctl | ' });
  assert.deepEqual(lintFile(dir, TASK_SHAPE_LESSON), []);
});

test('a task may teach the tool assigned by its path line', (t) => {
  const dir = assignTask(t, (html) => html.replace('<body ', '<body data-teaches="fxctl" '), { tool: 'tool: fxctl | ' });
  assert.deepEqual(lintFile(dir, TASK_SHAPE_LESSON), []);
});

test('a concept with data-teaches still gets a shape mismatch', (t) => {
  const dir = assignTask(t, (html) => html.replace('data-shape="task"', 'data-shape="concept" data-teaches="fxctl"'), { tool: 'tool: fxctl | ' });
  assert.ok(lintFile(dir, TASK_SHAPE_LESSON).some((finding) => finding.code === 'LESSON_SHAPE_MISMATCH'));
});

test('a task without check.sh gets the checked-task finding', (t) => {
  const dir = taskShapeFixture(t);
  rmSync(join(dir, 'evidence/0007/check.sh'));
  assert.ok(lintFile(dir, TASK_SHAPE_LESSON).some(({ code, message }) =>
    code === 'LESSON_TASK_INCOMPLETE' && message === 'evidence/0007/check.sh is missing'));
});

test('a task without check.sh misses the Tasks course rubric line', (t) => {
  const dir = assignTask(t);
  rmSync(join(dir, 'evidence/0007/check.sh'));
  assert.ok(lintFile(dir, TASK_SHAPE_LESSON).some(({ code, message }) =>
    code === 'LESSON_RUBRIC_UNMET' && message.startsWith('task-checked ')));
});

function taskWithLab(t, { verify = true, shellCheck = true, output = '', edit = (html) => html } = {}) {
  const start = '<p>On the live lesson, first start the lab with <strong>Run</strong> in the lab box above the task.</p>';
  const check = '<p>Use Check my work on the live lesson to check both files.</p>';
  const section = `<section data-block="lab" aria-label="lab" data-lab="demo"><p>The lab sets up the task folder. <a data-cite="2026-01-01-fx-experiment">[2]</a></p>${output}</section>\n`;
  const dir = taskShapeFixture(t, (html) => edit(html.replace(/<p>[^<]*<code>evidence\/0007\/setup\.sh<\/code>[^<]*<\/p>/, start)
    .replace(TASK_CHECK_SENTENCE, (shellCheck ? TASK_CHECK_SENTENCE : '') + check)
    .replace(TASK_BLOCK, `${section}$&`)));
  declareLicense(dir);
  const path = join(dir, 'labs/labs.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  if (verify) {
    const wrapper = '#!/usr/bin/env bash\ncd "$(dirname "$0")/.." && exec ./check 7\n';
    writeFileSync(join(dir, 'labs/verify-0007.sh'), wrapper, { mode: 0o755 });
    manifest.labs.demo.verify = { script: 'labs/verify-0007.sh', sha256: createHash('sha256').update(wrapper).digest('hex') };
    writeFileSync(path, JSON.stringify(manifest));
  }
  const pin = createHash('sha256').update(JSON.stringify(['demo', manifest.labs.demo])).digest('hex');
  editTask(dir, TASK_SHAPE_LESSON, 'data-lab="demo">', `data-lab="demo"><data class="lab-pin" value="${pin}"></data>`);
  return dir;
}

test('task lint allows a lab between the task and debrief', (t) => {
  const dir = taskWithLab(t, { edit: html => html.replace(LAB_BLOCK, '').replace(TASK_BLOCK, match =>
    match.replace(/<p>On the live lesson,[^]*?<\/p>/, '') + html.match(LAB_BLOCK)[0]) });
  assert.deepEqual(lintFile(dir, TASK_SHAPE_LESSON).filter(({ code }) =>
    ['LESSON_TASK_ORDER', 'WARN_LAB_AFTER_USE'].includes(code)), []);
});

test('task lint allows a lab before the first task use', (t) => {
  const dir = taskWithLab(t, { edit: html => html.replace(LAB_BLOCK, '')
    .replace(TASK_BLOCK, match => html.match(LAB_BLOCK)[0] + match) });
  assert.deepEqual(lintFile(dir, TASK_SHAPE_LESSON).filter(({ code }) =>
    ['LESSON_TASK_ORDER', 'LESSON_BLOCK_ORDER', 'WARN_LAB_AFTER_USE'].includes(code)), []);
});

for (const use of ['Start the <strong>lab</strong> with Run.', '<code data-command>./odin run demo</code>', '<pre><code>./odin run demo</code></pre>']) {
  test(`lint warns when a lab follows its first use: ${use}`, t => {
    const dir = taskWithLab(t, { edit: html => html.replace('<section data-block="lab"',
      `<div data-block="example"><p>${use}</p></div><section data-block="lab"`) });
    const findings = lintFile(dir, TASK_SHAPE_LESSON).filter(({ code }) => code === 'WARN_LAB_AFTER_USE');
    assert.equal(findings.length, 1);
    assert.equal(findings[0].warning, true);
  });
}

test('format 2 allows the page-wide lab inside or before the first-use segment', t => {
  const lab = '<div data-block="lab" data-lab="demo"><p>Lab setup.</p></div>';
  for (const anchor of ['<section data-segment id="s-rule">', '<div data-block="step">']) {
    const html = segmentPage().replace(anchor, lab + anchor).replace('Run it.', 'Start the lab with Run.');
    assert.deepEqual(segmentLint(t, html).filter(({ code }) =>
      ['LESSON_BLOCK_ORDER', 'LESSON_SEGMENT_MISSING', 'LESSON_BLOCK_REPEATED', 'WARN_LAB_AFTER_USE'].includes(code)), []);
  }
});

test('a task lab requires verify', (t) => {
  assert.ok(codes(lintFile(taskWithLab(t, { verify: false }), TASK_SHAPE_LESSON)).includes('LAB_VERIFY_MISSING'));
});

test('a task lab with verify still requires a shell check instruction', (t) => {
  const findings = lintFile(taskWithLab(t, { shellCheck: false }), TASK_SHAPE_LESSON);
  assert.ok(findings.some(({ code, message }) =>
    code === 'LESSON_TASK_INCOMPLETE' && message === 'task has no line ./check 7'));
});

test('task lint reports a pre in the lab section', (t) => {
  const findings = lintFile(taskWithLab(t, { output: '<pre>48</pre>' }), TASK_SHAPE_LESSON);
  assert.deepEqual(findings.filter(({ code }) => code === 'LESSON_TASK_COMMAND').map(({ message }) => message), ['lab has a visible <pre>']);
});

test('task lint reports a lab block whose own element is a visible pre', (t) => {
  const dir = taskShapeFixture(t, (html) => html.replace(TASK_BLOCK, '$&<pre data-block="lab">48</pre>\n'));
  const findings = lintFile(dir, TASK_SHAPE_LESSON);
  assert.deepEqual(findings.filter(({ code }) => code === 'LESSON_TASK_COMMAND').map(({ message }) => message), ['lab has a visible <pre>']);
});

test('a task lab can carry its citation without a transcript', (t) => {
  assert.deepEqual(lintFile(taskWithLab(t), TASK_SHAPE_LESSON), []);
});

test('a Tasks course with always-on hints accepts a closed hint for each requirement', (t) => {
  assert.deepEqual(lintFile(assignTask(t), TASK_SHAPE_LESSON), []);
});

test('a Tasks course with always-on hints reports the hints rubric line when one hint is removed', (t) => {
  const dir = assignTask(t, (html) => html.replace(PREDICTION_HINT, ''));
  assert.ok(lintFile(dir, TASK_SHAPE_LESSON).some(({ code, message }) =>
    code === 'LESSON_RUBRIC_UNMET' && message.startsWith('hints ')));
});

test('a task hint moved to the debrief does not satisfy the hints rubric line', (t) => {
  const dir = assignTask(t, (html) => html.replace(PREDICTION_HINT, '')
    .replace(DEBRIEF_BLOCK, (block) => block.replace('</section>', html.match(PREDICTION_HINT)[0] + '</section>')));
  assert.ok(lintFile(dir, TASK_SHAPE_LESSON).some(({ code, message }) =>
    code === 'LESSON_RUBRIC_UNMET' && message.startsWith('hints ')));
});

test('the same unmet rubric line is a violation in drafts and a warning in lessons', (t) => {
  const dir = assignTask(t, (html) => html.replace('data-shape="task"', 'data-shape="tool"'));
  const draft = TASK_SHAPE_LESSON.replace('lessons/', 'drafts/');
  mkdirSync(join(dir, 'drafts'));
  const rubricFindings = (page) => lintFile(dir, page).filter(({ code }) => code === 'LESSON_RUBRIC_UNMET');
  assert.deepEqual(rubricFindings(TASK_SHAPE_LESSON), [{
    file: TASK_SHAPE_LESSON, code: 'LESSON_RUBRIC_UNMET', message: 'task-checked [Depth: tasks first]', warning: true,
  }]);
  renameSync(join(dir, TASK_SHAPE_LESSON), join(dir, draft));
  assert.deepEqual(rubricFindings(draft), [{
    file: draft, code: 'LESSON_RUBRIC_UNMET', message: 'task-checked [Depth: tasks first]', warning: false,
  }]);
});

test('a Tasks course without an environment keeps the file-only rubric rule', (t) => {
  const dir = assignTask(t, (html) => html.replace('data-shape="task"', 'data-shape="tool"'), { environment: '' });
  assert.ok(!codes(lintFile(dir, TASK_SHAPE_LESSON)).includes('LESSON_RUBRIC_UNMET'));
});

test('a Task environment bullet needs a colon and value to require the task shape', (t) => {
  const unmet = ['Task environment\n', 'Task environment: \n'].flatMap((environment) => {
    const dir = assignTask(t, (html) => html.replace('data-shape="task"', 'data-shape="tool"'), { environment });
    return lintFile(dir, TASK_SHAPE_LESSON).filter(({ code }) => code === 'LESSON_RUBRIC_UNMET').map(() => environment.trim());
  });
  assert.deepEqual(unmet, []);
});

test('a reading course can omit the task block', (t) => {
  const dir = taskShapeFixture(t, (html) => html.replace(TASK_BLOCK, ''));
  const mission = join(dir, 'MISSION.md');
  writeFileSync(mission, readFileSync(mission, 'utf8') + '- Depth: reading\n');
  assert.deepEqual(lintFile(dir, TASK_SHAPE_LESSON), []);
});

test('constants match the spec', () => {
  assert.equal(MAX_INTRODUCES, 3);
  assert.equal(QUIZ_MIN_ITEMS, 3);
  assert.equal(QUIZ_SPREAD_MAX, 1.6);
  assert.equal(FIGURE_VIEWBOX_MAX, 440);
  assert.equal(FIGURE_LABEL_MIN, 14);
  assert.equal(FIGURE_LABEL_MAX, 40);
});

test('lessonClass by file name', () => {
  assert.equal(lessonClass('/w/lessons/0001-good.html'), 'lesson');
  assert.equal(lessonClass('/w/lessons/0003-review-good.html'), 'review');
  assert.equal(lessonClass('/w/reference/good.html'), 'reference');
  assert.equal(lessonClass('/w/lessons/notes.html'), null);
  assert.equal(lessonClass('/w/lessons/0001-Good.html'), null);
  assert.equal(lessonClass('/w/lessons/0001-good.md'), null);
  assert.equal(lessonClass('/w/other/0001-good.html'), null);
  assert.equal(lessonClass('/w/reference/good.md'), null);
});

test('parseLesson finds blocks, quiz, cites and links', () => {
  const p = parseLesson(readFileSync(join(FIX, 'lessons', '0001-good.html'), 'utf8'));
  assert.deepEqual([...p.blocks.keys()].sort(), ['example', 'fact', 'followup', 'mission', 'model', 'prereq', 'quiz', 'sources', 'step']);
  assert.equal(p.quiz.items.length, 3);
  assert.deepEqual(p.cites, ['2026-01-01-fx-doc', '2026-01-01-fx-snippet', '2026-01-01-fx-experiment']);
  assert.ok(p.links.includes('https://example.org/fx'));
  assert.ok(p.links.includes('../GLOSSARY.md#term'));
  assert.ok(p.links.includes('../reference/good.html'));
});

test('a good lesson lints clean', () => {
  const lessons = ['lessons/0001-good.html', 'lessons/0003-review-good.html', 'reference/good.html',
    'lessons/0004-tool-fxctl.html', 'lessons/0005-diagnose-fx.html', 'lessons/0006-project-fx.html'];
  for (const rel of lessons) {
    const f = lintFile(FIX, rel);
    console.log(`${rel}: ${f.length} finding(s)`);
    assert.deepEqual(f, [], rel);
  }
});

test('a bad lesson reports each expected code exactly once', () => {
  const f = lintFile(FIX, 'lessons/0002-bad.html');
  const expected = [
    'EVIDENCE_PLAN_MISSING', 'LESSON_CITE_UNRESOLVED', 'LESSON_CLAIM_UNCITED',
    'LESSON_LINK_DANGLING', 'LESSON_MODEL_NO_FIGURE', 'LESSON_SHAPE_BLOCK_MISSING', 'LESSON_TERM_NOT_INTRODUCED', 'LESSON_TOOL_NOT_INTRODUCED', 'QUIZ_ANSWER_SPREAD', 'QUIZ_CORRECT_RANGE', 'QUIZ_TOO_FEW', 'QUIZ_WHY_MISSING',
    'WARN_EXAMPLE_NO_OUTPUT',
  ];
  for (const x of f) console.log(`${x.code}  ${x.file}: ${x.message}`);
  assert.deepEqual(codes(f), expected);
  const by = Object.fromEntries(f.map((x) => [x.code, x]));
  assert.equal(by.LESSON_SHAPE_BLOCK_MISSING.message, 'missing block: step');
  assert.match(by.LESSON_CITE_UNRESOLVED.message, /2026-01-01-nope/);
  assert.match(by.LESSON_LINK_DANGLING.message, /0009-missing\.html/);
  assert.equal(by.LESSON_TOOL_NOT_INTRODUCED.message, 'example runs fxctl, which is neither in MISSION.md "Known tools" nor taught by this or an earlier lesson (data-teaches)');
  assert.match(by.LESSON_TERM_NOT_INTRODUCED.message, /"sextuple"/);
  assert.match(by.LESSON_MODEL_NO_FIGURE.message, /<figure>/);
  assert.match(by.QUIZ_CORRECT_RANGE.message, /item 0/);
  assert.match(by.QUIZ_ANSWER_SPREAD.message, /item 1/);
  assert.match(by.QUIZ_WHY_MISSING.message, /item 1/);
  assert.ok(f.every((x) => x.file === 'lessons/0002-bad.html' && x.warning === (x.code === 'WARN_EXAMPLE_NO_OUTPUT')));
});

test('followup requires Claude and the course terminal on published lessons', (t) => {
  const dir = copyFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rel = 'lessons/0001-good.html';
  const file = join(dir, rel);
  const sentence = 'You can ask Claude follow-up questions in the terminal where this course runs.';
  const html = readFileSync(file, 'utf8').replace(/You can ask[^<]+terminal(?: where this course runs)?\./, sentence);
  writeFileSync(file, html);
  assert.deepEqual(lintFile(dir, rel), []);
  const old = html.replace(sentence, sentence.replace('Claude ', '').replace(' where this course runs', ''));
  writeFileSync(file, old);
  assert.deepEqual(codes(lintFile(dir, rel)), ['LESSON_FOLLOWUP_MISSING']);
  assert.equal(readFileSync(file, 'utf8'), old, 'lint leaves the published page unchanged');
});

test('lesson-specific codes fire on their own fixture and not on the good lesson', () => {
  const dir = copyFixture();
  const good = readFileSync(join(dir, 'lessons', '0001-good.html'), 'utf8');
  const variant = (name, edit) => {
    writeFileSync(join(dir, 'lessons', `0001-good.html`), edit(good));
    const f = lintFile(dir, 'lessons/0001-good.html');
    console.log(`${name}: ${codes(f).join(', ') || 'clean'}`);
    return f;
  };
  // Positive control: the unedited copy is clean.
  assert.deepEqual(variant('unchanged', (h) => h), []);
  assert.deepEqual(codes(variant('no fixed sentence', (h) => h.replace('You can ask Claude follow-up questions in the terminal where this course runs.', 'Ask me anything.'))), ['LESSON_FOLLOWUP_MISSING']);
  const noFollowup = variant('no followup block', (h) => h.replace(/<section data-block="followup" aria-label="follow up">[\s\S]*?<\/section>/, ''));
  assert.deepEqual(codes(noFollowup), ['LESSON_SHAPE_BLOCK_MISSING']);
  assert.equal(noFollowup[0].message, 'missing block: followup');
  assert.deepEqual(codes(variant('two options', (h) => h.replace('["42", "13", "49"]', '["42", "13"]').replace(', "That squares seven."]', ']'))), ['QUIZ_OPTION_COUNT']);
  assert.deepEqual(codes(variant('bad glossary anchor', (h) => h.replace('GLOSSARY.md#term', 'GLOSSARY.md#nope'))), ['LESSON_LINK_DANGLING']);
  assert.deepEqual(codes(variant('dangling reference', (h) => h.replace('../reference/good.html', '../reference/gone.html#x'))), ['LESSON_LINK_DANGLING']);
  // Hrefs outside lessons/, reference/ and GLOSSARY.md are not checked.
  assert.deepEqual(variant('external hrefs', (h) => h.replace('</body>', '<a href="https://example.org/x">x</a><a href="#top">t</a><a href="mailto:a@b">m</a><a href="../assets/none.css">c</a></body>')), []);
  // A reference note block without data-cite.
  const ref = readFileSync(join(dir, 'reference', 'good.html'), 'utf8');
  writeFileSync(join(dir, 'reference', 'good.html'), ref.replace(' data-cite="2026-01-01-old"', ''));
  const rf = lintFile(dir, 'reference/good.html');
  console.log(`reference without data-cite: ${codes(rf).join(', ')}`);
  assert.deepEqual(codes(rf), ['LESSON_CLAIM_UNCITED']);
  assert.equal(rf[0].message, 'note block has no data-cite');
});

// Spec 22 D1-D2: one fixture lesson per shape (0001-good is concept by default); each code on an edited copy.
test('lesson shapes: SHAPES table, shape codes, complete, predict and the Elements part', () => {
  assert.deepEqual(SHAPES, {
    concept: ['model', 'fact', 'quiz'], tool: ['model', 'example', 'complete', 'step'],
    diagnose: ['predict', 'model', 'fact', 'quiz'], project: ['step'], task: ['model', 'task', 'debrief'],
  });
  const dir = copyFixture();
  const run = (rel, edit) => {
    const path = join(dir, rel);
    const before = readFileSync(path, 'utf8');
    writeFileSync(path, edit(before));
    const f = lintFile(dir, rel).map((x) => `${x.code} ${x.message}`).sort();
    writeFileSync(path, before);
    console.log(`${rel}: ${f.join(' | ') || 'clean'}`);
    return f;
  };
  const tool = 'lessons/0004-tool-fxctl.html';
  const diag = 'lessons/0005-diagnose-fx.html';
  const proj = 'lessons/0006-project-fx.html';
  assert.deepEqual(run('lessons/0001-good.html', (h) => h.replace('<body ', '<body data-shape="lab" ')), [
    'LESSON_PLAN_NO_ELEMENTS evidence/0001/PLAN.md has no Elements part',
    `LESSON_SHAPE_UNKNOWN data-shape lab is not one of concept, tool, diagnose, project, task`,
  ]);
  // A declared concept lesson needs no connect (stage D, P20); the old list's example and step become optional.
  // Its shape requires a quiz, so the items without tests draw the advisory (P11).
  assert.deepEqual(run('lessons/0001-good.html', (h) => h.replace('<body ', '<body data-shape="concept" ')), [
    'LESSON_PLAN_NO_ELEMENTS evidence/0001/PLAN.md has no Elements part',
    'WARN_QUIZ_TESTS_MISSING quiz items 0, 1, 2 have no "tests" naming the fact paragraph each tests ("tests": "fact:N")',
  ]);
  // Dropping or adding data-teaches also breaks the PATH.md line (and the tool rule), so only the shape finding is compared.
  const shapeOnly = (f) => f.filter((x) => x.startsWith('LESSON_SHAPE_'));
  assert.deepEqual(shapeOnly(run(tool, (h) => h.replace(' data-teaches="fxctl"', ''))), ['LESSON_SHAPE_MISMATCH shape tool needs data-teaches naming the tool it teaches']);
  assert.deepEqual(shapeOnly(run(diag, (h) => h.replace('<body ', '<body data-teaches="fxctl" '))), ['LESSON_SHAPE_MISMATCH shape diagnose carries data-teaches; only a tool or task lesson does']);
  assert.deepEqual(run(tool, (h) => h.replace(/<section data-block="complete"[\s\S]*?<\/section>/, '')), ['LESSON_SHAPE_BLOCK_MISSING missing block: complete (shape tool)']);
  assert.deepEqual(run(tool, (h) => h.replace('fxctl <mark aria-label="withheld">____</mark> 7', 'fxctl <mark aria-label="withheld">____</mark> 8')),
    ['LESSON_COMPLETE_NOT_WORKED complete command "fxctl ____ 8" with the withheld part filled is no command the example block ran']);
  assert.deepEqual(run(tool, (h) => h.replace('<mark aria-label="withheld">____</mark>', 'run')),
    ['LESSON_COMPLETE_NOT_WORKED complete block has no <pre> command with <mark aria-label="withheld">']);
  assert.deepEqual(run(diag, (h) => h.replace('"correct": 0,\n    "why": ["Seven', '"correct": 0, "why": ["x", "y", "z"] },\n  { "q": "Again?", "options": ["7", "6", "36"], "correct": 0,\n    "why": ["Seven')),
    ['LESSON_PREDICT_INVALID predict block needs one <pre> output and a data-quiz with one item']);
  // The predict item is prose for the term rule; the quiz block, not the predict block, is the lesson's quiz.
  assert.deepEqual(run(diag, (h) => h.replace('Which input was it given?', 'Is 7 a sextuple?')),
    ['LESSON_TERM_NOT_INTRODUCED uses the term "sextuple" before this or an earlier lesson introduces it (data-introduces) and it is not in the Floor\'s known terms; introduce it here (data-introduces and PATH.md terms) or reword']);
  // Spec 22 D3: a later project carries no scaffold, so a project lesson without one is clean.
  assert.deepEqual(run(proj, (h) => h.replace(/<section data-block="scaffold"[\s\S]*?<\/section>/, '')), []);
  const plan = join(dir, 'evidence', '0006', 'PLAN.md');
  writeFileSync(plan, readFileSync(plan, 'utf8').replace(/## Elements[\s\S]*?(?=\n## Inventory)/, ''));
  assert.deepEqual(codes(lintFile(dir, proj)), ['LESSON_PLAN_NO_ELEMENTS']);
  // A review lesson keeps its list whatever it declares.
  assert.deepEqual(run('lessons/0003-review-good.html', (h) => h.replace('<body ', '<body data-shape="tool" ')), []);
});

function readingFixture(t) {
  const dir = copyFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'MISSION.md'), '## Constraints\n- Depth: reading\n');
  return dir;
}

test('lintWorkspace accepts a reading concept lesson without asking blocks', (t) => {
  const dir = readingFixture(t);
  const file = 'lessons/0001-good.html';
  const path = join(dir, file);
  const html = readFileSync(path, 'utf8').replace('<body ', '<body data-shape="concept" ')
    .replace(/<section data-block="(?:quiz|step)"[\s\S]*?<\/section>/g, '');
  writeFileSync(path, html);
  const missing = lintWorkspace(dir, ctxFor(dir))
    .filter((f) => f.file === file && f.code === 'LESSON_SHAPE_BLOCK_MISSING');
  assert.deepEqual(missing.map((f) => f.message), []);
});

test('lintLesson still requires a model block in a reading concept lesson', (t) => {
  const dir = readingFixture(t);
  const file = 'lessons/0001-good.html';
  const path = join(dir, file);
  const html = readFileSync(path, 'utf8').replace('<body ', '<body data-shape="concept" ')
    .replace(/<section data-block="model"[\s\S]*?<\/section>/, '');
  writeFileSync(path, html);
  const missing = lintFile(dir, file).filter((f) => f.code === 'LESSON_SHAPE_BLOCK_MISSING');
  assert.ok(missing.some((f) => f.message === 'missing block: model (shape concept)'), 'expected a missing model block finding');
});

test('lintLesson still reports a two-item quiz in a reading course', (t) => {
  const dir = readingFixture(t);
  const file = 'lessons/0002-bad.html';
  const findings = lintFile(dir, file).filter((f) => f.code === 'QUIZ_TOO_FEW');
  assert.deepEqual(findings.map((f) => f.message), ['quiz has 2 item(s), need at least 3']);
});

test('lintWorkspace accepts Depth: reading without a mission preference finding', (t) => {
  const dir = readingFixture(t);
  const findings = lintWorkspace(dir, ctxFor(dir)).filter((f) => f.code === 'MISSION_PREF_INVALID');
  assert.deepEqual(findings.map((f) => f.message), []);
});

test('malformed quiz JSON is QUIZ_JSON_INVALID, not a throw', () => {
  const dir = copyFixture();
  const path = join(dir, 'lessons', '0001-good.html');
  const good = readFileSync(path, 'utf8');
  const shapes = {
    truncated: (h) => h.replace('{ "items": [', '{ "items": [ {'),
    'no items': (h) => h.replace('{ "items": [', '{ "things": ['),
    'item without options': (h) => h.replace('"options": ["42", "13", "49"]', '"choices": ["42", "13", "49"]'),
    'no script': (h) => h.replace(/<script type="application\/json" data-quiz>[\s\S]*?<\/script>/, ''),
  };
  for (const [name, edit] of Object.entries(shapes)) {
    writeFileSync(path, edit(good));
    const f = lintFile(dir, 'lessons/0001-good.html');
    const quiz = f.filter((x) => x.code.startsWith('QUIZ_'));
    console.log(`${name}: ${quiz.length} quiz finding(s): ${codes(quiz).join(', ')}`);
    assert.deepEqual(codes(quiz), ['QUIZ_JSON_INVALID'], name);
    assert.deepEqual(codes(f), ['QUIZ_JSON_INVALID'], name);
  }
  const p = parseLesson('<section data-block="quiz"><script type="application/json" data-quiz>{</script></section>');
  assert.ok(p.quiz.error);
});

test('a stale or superseded cited id still resolves', () => {
  // Stale: the reference doc cites 2026-01-01-old, which checkCitations reports stale.
  const [row] = checkCitations([{ type: 'id', value: '2026-01-01-old' }], entries, schema, NOW);
  console.log(`2026-01-01-old status: ${row.status}`);
  assert.equal(row.status, 'stale');
  assert.deepEqual(lintFile(FIX, 'reference/good.html'), []);

  // Superseded: a second vault where the cited note is superseded.
  const v = tmpVault('rv-lesson-sup-');
  const note = { sources: [], confidence: 'medium' };
  put(v, 'note', '2026-01-02-new', note);
  put(v, 'note', '2026-01-01-sup', { ...note, status: 'superseded', superseded_by: '2026-01-02-new' });
  const ents = buildManifest(v).entries;
  assert.equal(ents.find((e) => e.id === '2026-01-01-sup').status, 'superseded');
  const dir = copyFixture();
  const ref = join(dir, 'reference', 'good.html');
  writeFileSync(ref, readFileSync(ref, 'utf8').replaceAll('2026-01-01-old', '2026-01-01-sup'));
  const ctx = ctxFor(dir, { vaultPath: v, entries: ents });
  const f = lintFile(dir, 'reference/good.html', ctx);
  console.log(`superseded cite: ${f.length} finding(s)`);
  assert.deepEqual(f, []);
  // Negative control: an id absent from that vault is unresolved.
  writeFileSync(ref, readFileSync(ref, 'utf8').replaceAll('2026-01-01-sup', '2026-01-01-gone'));
  assert.deepEqual(codes(lintFile(dir, 'reference/good.html', ctx)), ['LESSON_CITE_UNRESOLVED']);
});

test('a review lesson needs its four blocks; an unknown record is QUIZ_RECORD_UNRESOLVED', () => {
  const dir = copyFixture();
  const path = join(dir, 'lessons', '0003-review-good.html');
  const good = readFileSync(path, 'utf8');
  const run = (h) => { writeFileSync(path, h); return lintFile(dir, 'lessons/0003-review-good.html'); };
  // Positive control: clean with no step, fact or example and no evidence folder.
  assert.deepEqual(run(good), []);
  for (const b of ['mission', 'quiz', 'followup', 'sources']) {
    const f = run(good.replace(new RegExp(`<section data-block="${b}">[\\s\\S]*?</section>`), ''));
    console.log(`review without ${b}: ${codes(f).join(', ')}`);
    assert.deepEqual(f.map((x) => x.message), [`missing block: ${b}`]);
  }
  const unknown = run(good.replace('"record": "0001-known" },\n  { "q": "What does fx(4)', '"record": "0099-unknown" },\n  { "q": "What does fx(4)'));
  assert.deepEqual(codes(unknown), ['QUIZ_RECORD_UNRESOLVED']);
  assert.match(unknown[0].message, /item 0/);
  const none = run(good.replace(', "record": "0001-known" },\n  { "q": "What does fx(4)', ' },\n  { "q": "What does fx(4)'));
  assert.deepEqual(none.map((x) => x.message), ['item 0 has no record']);
  assert.deepEqual(codes(run(good.replace('"record": "0001-known" },\n  { "q": "What does fx(4)', '"record": "../x" },\n  { "q": "What does fx(4)'))), ['QUIZ_RECORD_UNRESOLVED']);
});

test('a lesson with no evidence folder gets the advisory WARN_EVIDENCE_FOLDER_MISSING', () => {
  const dir = copyFixture();
  assert.deepEqual(lintFile(dir, 'lessons/0001-good.html'), []);
  rmSync(join(dir, 'evidence', '0001'), { recursive: true });
  const f = lintFile(dir, 'lessons/0001-good.html');
  console.log(`no evidence folder: ${f.map((x) => `${x.code} warning=${x.warning}`).join(', ')}`);
  assert.deepEqual(f.map((x) => [x.code, x.warning]), [['WARN_EVIDENCE_FOLDER_MISSING', true]]);
});

test('lintStore reports PARSE, MISSING_REQUIRED, ENUM_KIND, ENUM_STATUS, ENUM_TYPE, DANGLING_REF, SUPERSEDE, STORED_DERIVED, TYPE_FOLDER and the frontmatter warning', () => {
  const dir = copyFixture();
  const rec = (extra) => ['---', 'title: x', 'type: learning-record', 'date: 2026-01-01', ...extra, '---', '# x', ''].join('\n');
  const att = (extra) => ['---', 'type: attempt', 'date: 2026-01-01', 'lesson: 0001-good', 'total: 3', 'wrong: []', ...extra, '---', ''].join('\n');
  const files = {
    'learning-records/0010-parse.md': '---\ntitle: x\n',
    'learning-records/0011-missing.md': rec(['status: active']),
    'learning-records/0012-enum.md': rec(['status: active', 'kind: guess']),
    'learning-records/0013-dangling.md': rec(['status: active', 'lesson: 0099-nope', 'kind: understanding']),
    'learning-records/0014-supersede.md': rec(['status: superseded', 'kind: understanding']),
    'learning-records/0015-active-by.md': rec(['status: active', 'superseded_by: 0001-known', 'kind: understanding']),
    'attempts/a-20260101-120000-0002.md': att(['records: []', 'score: 3']),
    'attempts/a-20260101-120000-0003.md': att(['records: [0099-nope]']),
    'learning-records/0016-typed.md': att(['records: []']),
    'learning-records/0017-enum-status.md': rec(['status: gone', 'kind: understanding']),
    'learning-records/0018-enum-type.md': ['---', 'title: x', 'type: nope', 'date: 2026-01-01', 'status: active', 'kind: understanding', '---', '# x', ''].join('\n'),
  };
  for (const [rel, text] of Object.entries(files)) writeFileSync(join(dir, rel), text);
  const f = lintStore(dir, ctxFor(dir));
  for (const x of f) console.log(`${x.warning ? 'warning ' : ''}${x.code}  ${x.file}: ${x.message}`);
  const byFile = {};
  for (const x of f) (byFile[x.file] ??= []).push(x.code);
  assert.deepEqual(byFile, {
    'learning-records/0002-legacy.md': ['WARN_RECORD_FRONTMATTER_MISSING'],
    'learning-records/0003-legacy-frontmatter.md': ['MISSING_REQUIRED'],
    'learning-records/0010-parse.md': ['PARSE'],
    'learning-records/0011-missing.md': ['MISSING_REQUIRED'],
    'learning-records/0012-enum.md': ['ENUM_KIND'],
    'learning-records/0013-dangling.md': ['DANGLING_REF'],
    'learning-records/0014-supersede.md': ['SUPERSEDE'],
    'learning-records/0015-active-by.md': ['SUPERSEDE'],
    'attempts/a-20260101-120000-0002.md': ['STORED_DERIVED'],
    'attempts/a-20260101-120000-0003.md': ['DANGLING_REF'],
    'learning-records/0016-typed.md': ['TYPE_FOLDER'],
    'learning-records/0017-enum-status.md': ['ENUM_STATUS'],
    // An unknown type is both outside the enum and outside the type-to-folder map.
    'learning-records/0018-enum-type.md': ['ENUM_TYPE', 'TYPE_FOLDER'],
  });
  // The good record and the good attempt fire nothing.
  console.log(`good record/attempt findings: ${f.filter((x) => /0001-known|0001\.md$/.test(x.file)).length}`);
  assert.ok(!byFile['learning-records/0001-known.md'] && !byFile['attempts/a-20260101-120000-0001.md']);
  const msg = (file) => f.find((x) => x.file === file).message;
  assert.equal(msg('learning-records/0011-missing.md'), 'missing required field: kind');
  assert.equal(msg('learning-records/0012-enum.md'), 'unknown kind: guess');
  assert.equal(msg('learning-records/0013-dangling.md'), 'lesson -> missing id 0099-nope');
  assert.equal(msg('attempts/a-20260101-120000-0003.md'), 'records -> missing id 0099-nope');
  assert.equal(msg('attempts/a-20260101-120000-0002.md'), 'stored derived field: score');
  assert.equal(msg('learning-records/0016-typed.md'), 'type attempt in folder learning-records');
  assert.equal(msg('learning-records/0017-enum-status.md'), 'unknown status: gone');
  assert.equal(msg('learning-records/0018-enum-type.md'), 'unknown type: nope');
  assert.equal(f.find((x) => x.code === 'WARN_RECORD_FRONTMATTER_MISSING').warning, true);
  assert.ok(f.filter((x) => x.code !== 'WARN_RECORD_FRONTMATTER_MISSING').every((x) => x.warning === false));
});

test('lintWorkspace walks lessons, reference, records and attempts', () => {
  const f = lintWorkspace(FIX, ctxFor(FIX));
  const rows = f.map((x) => `${x.file} ${x.code}`);
  for (const r of rows) console.log(r);
  assert.deepEqual(rows, [
    'learning-records/0002-legacy.md WARN_RECORD_FRONTMATTER_MISSING',
    'learning-records/0003-legacy-frontmatter.md MISSING_REQUIRED',
    'lessons/0002-bad.html EVIDENCE_PLAN_MISSING',
    'lessons/0002-bad.html LESSON_CITE_UNRESOLVED',
    'lessons/0002-bad.html LESSON_CLAIM_UNCITED',
    'lessons/0002-bad.html LESSON_LINK_DANGLING',
    'lessons/0002-bad.html LESSON_MODEL_NO_FIGURE',
    'lessons/0002-bad.html LESSON_SHAPE_BLOCK_MISSING',
    'lessons/0002-bad.html LESSON_TERM_NOT_INTRODUCED',
    'lessons/0002-bad.html LESSON_TOOL_NOT_INTRODUCED',
    'lessons/0002-bad.html QUIZ_ANSWER_SPREAD',
    'lessons/0002-bad.html QUIZ_CORRECT_RANGE',
    'lessons/0002-bad.html QUIZ_TOO_FEW',
    'lessons/0002-bad.html QUIZ_WHY_MISSING',
    'lessons/0002-bad.html WARN_EXAMPLE_NO_OUTPUT',
  ]);
  // A reference doc and an attempt break and are picked up by the walk.
  const dir = copyFixture();
  renameSync(join(dir, 'lessons', '0002-bad.html'), join(dir, 'bad.html'));
  writeFileSync(join(dir, 'reference', 'good.html'), readFileSync(join(dir, 'reference', 'good.html'), 'utf8').replace(/<section data-block="sources">[\s\S]*?<\/section>/, ''));
  writeFileSync(join(dir, 'attempts', 'a-20260101-120000-0001.md'), att2());
  const g = lintWorkspace(dir, ctxFor(dir)).map((x) => `${x.file} ${x.code}`);
  console.log(g.join('\n'));
  assert.deepEqual(g, [
    'attempts/a-20260101-120000-0001.md MISSING_REQUIRED',
    'learning-records/0002-legacy.md WARN_RECORD_FRONTMATTER_MISSING',
    'learning-records/0003-legacy-frontmatter.md MISSING_REQUIRED',
    'reference/good.html LESSON_SHAPE_BLOCK_MISSING',
  ]);
});

function att2() {
  return ['---', 'type: attempt', 'date: 2026-01-01', 'lesson: 0001-good', 'total: 3', 'wrong: []', '---', ''].join('\n');
}

test('missionFloor reads the two Floor term lists and readPath parses every field', () => {
  const floor = missionFloor(FIX);
  assert.deepEqual([...floor.knownTerms], ['function']);
  assert.deepEqual([...floor.newTerms], ['fx', 'sextuple']);
  const path = readPath(FIX);
  assert.equal(path.length, 9);
  assert.deepEqual(path[0], { n: 1, title: 'What fx returns', terms: ['fx'], tool: null, after: ['floor'], lesson: '0001-good', serves: ['1', '2'] });
  assert.deepEqual(path[3], { n: 4, title: 'The sextuple, named', terms: ['sextuple'], tool: null, after: ['1'], lesson: null });
  assert.equal(readPath(join(tmpdir(), 'nowhere-' + Date.now())), null);
});

test('term rule: a tracked term is allowed by the Floor or by data-introduces on this or an earlier lesson; the model block needs a figure and a doc citation; PATH mismatch is reported', () => {
  const dir = copyFixture();
  const good = readFileSync(join(dir, 'lessons', '0001-good.html'), 'utf8');
  // 0002-bad uses "sextuple" (New to me, introduced nowhere): finding. Line 4 of PATH introduces it later, which does not help a lower-numbered lesson.
  assert.ok(codes(lintFile(dir, 'lessons/0002-bad.html')).includes('LESSON_TERM_NOT_INTRODUCED'));
  // A lesson 0004 that introduces sextuple with a dfn and a figure, built against PATH line 4: clean.
  const four = good.replace('data-lesson="0001-good" data-introduces="fx"', 'data-lesson="0004-sextuple" data-introduces="sextuple"')
    .replace('<dfn>fx</dfn> is the fixture function', 'fx is the fixture function, and a <dfn>sextuple</dfn> is six times a number');
  writeFileSync(join(dir, 'lessons', '0004-sextuple.html'), four);
  writeFileSync(join(dir, 'PATH.md'), readFileSync(join(dir, 'PATH.md'), 'utf8').replace('terms: sextuple | after: 1', 'terms: sextuple | after: 1 | lesson: 0004-sextuple'));
  let f = lintFile(dir, 'lessons/0004-sextuple.html');
  assert.deepEqual(codes(f).filter((c) => !c.startsWith('WARN_')), []);
  // Declaring a term without a dfn, and more than three terms, are findings; a PATH line that disagrees is a finding.
  writeFileSync(join(dir, 'lessons', '0004-sextuple.html'), four.replace('data-introduces="sextuple"', 'data-introduces="sextuple,a,b,c"'));
  f = lintFile(dir, 'lessons/0004-sextuple.html');
  assert.ok(codes(f).includes('LESSON_INTRODUCES_TOO_MANY'));
  assert.ok(codes(f).includes('LESSON_DFN_MISSING'));
  assert.ok(codes(f).includes('LESSON_PATH_MISMATCH'));
  // A model block that cites only an experiment warns; one with no figure and no data-no-figure fails.
  writeFileSync(join(dir, 'lessons', '0004-sextuple.html'), four.replace('<a data-cite="2026-01-01-fx-doc">[1]</a></p>\n</section>\n\n<section data-block="fact"', '<a data-cite="2026-01-01-fx-experiment">[3]</a></p>\n</section>\n\n<section data-block="fact"').replace(/<figure>[\s\S]*?<\/figure>/, ''));
  f = lintFile(dir, 'lessons/0004-sextuple.html');
  assert.ok(codes(f).includes('LESSON_MODEL_NO_FIGURE'));
  assert.ok(codes(f).includes('WARN_MODEL_LAB_ONLY'));
  // A workspace with lessons and no PATH.md warns once.
  rmSync(join(dir, 'PATH.md'));
  assert.ok(lintWorkspace(dir, ctxFor(dir)).some((x) => x.code === 'WARN_PATH_MISSING' && x.file === 'PATH.md'));
});

test('figure warnings: each fires on its own svg, once per figure, and not on the good lesson', () => {
  const dir = copyFixture();
  const good = readFileSync(join(dir, 'lessons', '0001-good.html'), 'utf8');
  const svg = /<svg[\s\S]*?<\/svg>/;
  const cases = {
    WARN_FIGURE_FIXED_SIZE: (h) => h.replace('<svg viewBox="0 0 200 60"', '<svg viewBox="0 0 200 60" width="200"'),
    WARN_FIGURE_VIEWBOX_WIDE: (h) => h.replace('viewBox="0 0 200 60"', 'viewBox="0 0 441 60"'),
    WARN_FIGURE_LABEL_SMALL: (h) => h.replace('font-size="14">fx<', 'font-size="13">fx<'),
    WARN_FIGURE_LABEL_LONG: (h) => h.replace('>6n</text>', '>6n<tspan>, which is the input value scaled by a factor of six</tspan></text>'),
    WARN_FIGURE_COLOR: (h) => h.replace('fill="none" stroke="currentColor"', 'fill="none" stroke="#c00"'),
    WARN_FIGURE_NO_ALT: (h) => h.replace(' role="img"', ''),
    WARN_FIGURE_TEXT_NO_FILL: (h) => h.replace(/ fill="currentColor"(?= x=)/g, ''),
    // Spec issue #55: 'the function fx' is 15 characters at 14 units, about 105 wide centred at x=100 in a 60-wide rect.
    WARN_FIGURE_TEXT_OVERFLOW: (h) => h.replace('>fx</text>', '>the function fx</text>'),
  };
  for (const [code, edit] of Object.entries(cases)) {
    writeFileSync(join(dir, 'lessons', '0001-good.html'), edit(good));
    const f = lintFile(dir, 'lessons/0001-good.html');
    for (const x of f) console.log(`${x.code}  ${x.message}`);
    assert.deepEqual(codes(f), [code], code);
    assert.ok(f[0].warning && f[0].message.startsWith('figure 1: '), code);
  }
  // Issue #56: a pair with the paragraph before the figure cannot wrap (the good lesson's figure wrapped in a pair after a <p>); figure first is clean.
  writeFileSync(join(dir, 'lessons', '0001-good.html'), good.replace(/(<figure>[\s\S]*?<\/figure>)/, '<div class="pair"><p>The figure.</p>$1</div>'));
  assert.deepEqual(codes(lintFile(dir, 'lessons/0001-good.html')), ['WARN_PAIR_FIGURE_LAST']);
  writeFileSync(join(dir, 'lessons', '0001-good.html'), good.replace(/(<figure>[\s\S]*?<\/figure>)/, '<div class="pair">$1<p>The figure.</p></div>'));
  assert.deepEqual(codes(lintFile(dir, 'lessons/0001-good.html')), []);
  // Labels resolve their size through an ancestor's font-size; no font-size anywhere is unknown and warns.
  const grouped = good.replace(svg, (m) => m.replace(/ font-size="14"/g, '').replace('<rect', '<g font-size="16"><rect').replace('</svg>', '</g></svg>'));
  writeFileSync(join(dir, 'lessons', '0001-good.html'), grouped);
  assert.deepEqual(lintFile(dir, 'lessons/0001-good.html'), []);
  writeFileSync(join(dir, 'lessons', '0001-good.html'), good.replace(/ font-size="14"/g, ''));
  assert.match(lintFile(dir, 'lessons/0001-good.html')[0].message, /3 label\(s\) under 14 units or of unknown size \(unknown\)/);
  // var(--muted) is allowed; a second figure is numbered on its own.
  writeFileSync(join(dir, 'lessons', '0001-good.html'), good.replace('stroke="currentColor"/>', 'stroke="var(--muted)"/>').replace(/<figure>[\s\S]*?<\/figure>/, (m) => m + m.replace(' role="img"', '')));
  assert.deepEqual(lintFile(dir, 'lessons/0001-good.html').map((x) => x.message), ['figure 2: <svg> needs role="img" and an aria-label']);
});

test('LESSON_CITE_NUMBER: an authored [n] must be the id\'s position in the sources list', () => {
  const dir = copyFixture();
  const good = readFileSync(join(dir, 'lessons', '0001-good.html'), 'utf8');
  writeFileSync(join(dir, 'lessons', '0001-good.html'), good.replace('<a data-cite="2026-01-01-fx-doc">[1]</a>', '<a data-cite="2026-01-01-fx-doc">[2]</a>')
    .replace('Called with 7, fx returns 42. <a data-cite="2026-01-01-fx-experiment">[3]</a>', 'Called with 7, fx returns 42. <a data-cite="2026-01-01-fx-gone">[4]</a>'));
  const f = lintFile(dir, 'lessons/0001-good.html');
  assert.deepEqual(f.map((x) => `${x.code} ${x.message}`), [
    'LESSON_CITE_NUMBER data-cite 2026-01-01-fx-doc is numbered [2] but is source 1 in the sources list',
    'LESSON_CITE_NUMBER data-cite 2026-01-01-fx-gone is numbered [4] but is not in the sources list',
  ]);
  assert.ok(f.every((x) => x.warning === false));
});

test('a parked lesson still resolves the lesson field of records and attempts', () => {
  const dir = copyFixture();
  renameSync(join(dir, 'lessons', '0001-good.html'), join(dir, 'lessons', '0001-gone.html'));
  assert.ok(codes(lintStore(dir, ctxFor(dir))).includes('DANGLING_REF'), 'a missing lesson dangles');
  mkdirSync(join(dir, 'parked'), { recursive: true });
  renameSync(join(dir, 'lessons', '0001-gone.html'), join(dir, 'parked', '0001-good.html'));
  assert.ok(!codes(lintStore(dir, ctxFor(dir))).includes('DANGLING_REF'), 'a parked lesson resolves');
});

// Spec 17 D1 and D2, over inline paths; the probe workspaces of 2026-11-01-probe-teach-next-teach-lint-at.
test('pathFringe offers every ready line and the built non-review lines nothing depends on; lintPath names forward, missing, own and cyclic after:', (t) => {
  const ws = mkdtempSync(join(tmpdir(), 'rv-fringe-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  mkdirSync(join(ws, 'lessons'));
  for (const id of ['0001-good', '0001-a', '0002-b', '0003-c']) writeFileSync(join(ws, 'lessons', id + '.html'), '');
  const L = (n, after, lesson = null) => ({ n, title: `L${n}`, terms: [], tool: null, after, lesson });
  const ns = (ls) => ls.map((l) => l.n);
  // The probe's branching path: 2 and 3 are ready, 4 waits; 1 is the inner fringe.
  const a = [L(1, ['floor'], '0001-good'), L(2, ['1']), L(3, ['1']), L(4, ['2', '3'])];
  assert.deepEqual(ns(pathFringe(ws, a).fringe), [2, 3]);
  assert.deepEqual(ns(pathFringe(ws, a).inner), [1]);
  assert.deepEqual(lintPath(a), []);
  // The fixture path as extended: the review on 3 is not an item, so 2 is inner; the Project: line 9 on 7 and 8
  // counts as a review (spec 22 D3), so 7 and 8 stay inner and 9 is not; 4 and 5 are ready, 6 waits.
  const fx = readPath(FIX);
  assert.deepEqual(ns(pathFringe(FIX, fx).fringe), [4, 5]);
  assert.deepEqual(ns(pathFringe(FIX, fx).inner), [8, 7, 2]);
  assert.deepEqual(lintPath(fx), []);
  // PATH_PROJECT_AFTER: a Project: line whose after: names fewer than two lines (floor is not a line).
  assert.deepEqual(lintPath([L(1, ['floor']), { ...L(2, ['1', 'floor']), title: 'Project: one' }, { ...L(3, ['1', '2']), title: 'project: two' }])
    .map((f) => `${f.code} ${f.message}`), ['PATH_PROJECT_AFTER line 2 is a Project: line whose after: names 1 line(s); a project integrates at least two']);
  // No after: is ready; a value naming no line never is; a published line is taken; all taken gives an empty fringe; most recent inner first.
  assert.deepEqual(ns(pathFringe(ws, [L(1, []), L(2, ['9'])]).fringe), [1]);
  assert.deepEqual(ns(pathFringe(ws, [L(1, ['floor'], '0001-a'), L(2, ['1'], '0002-b'), L(3, ['2'])]).fringe), [3]);
  const done = pathFringe(ws, [L(1, ['floor'], '0001-a'), L(2, ['floor'], '0002-b'), L(3, ['floor'], '0003-c')]);
  assert.deepEqual(done.fringe, []);
  assert.deepEqual(ns(done.inner), [3, 2, 1]);
  // The probe's workspace B.
  const b = [L(1, ['floor'], '0001-good'), L(2, ['3']), L(3, ['2']), L(4, ['9']), L(5, ['5'])];
  assert.deepEqual(ns(pathFringe(ws, b).fringe), []);
  assert.deepEqual(lintPath(b).map((f) => `${f.code} ${f.message}`).sort(), [
    'PATH_AFTER_CYCLE lines 2 -> 3 -> 2 form an after: cycle',
    'PATH_AFTER_CYCLE lines 5 -> 5 form an after: cycle',
    'PATH_AFTER_FORWARD line 2 after: 3 names a later line',
    'PATH_AFTER_FORWARD line 4 after: 9 names no line',
    'PATH_AFTER_FORWARD line 5 after: 5 names itself',
  ]);
  assert.ok(lintPath(b).every((f) => f.file === 'PATH.md' && f.warning === false));
  // Through lintWorkspace, with file PATH.md.
  const dir = copyFixture();
  writeFileSync(join(dir, 'PATH.md'), readFileSync(join(dir, 'PATH.md'), 'utf8').replace('terms: sextuple | after: 1', 'terms: sextuple | after: 6'));
  assert.ok(lintWorkspace(dir, ctxFor(dir)).some((f) => f.code === 'PATH_AFTER_FORWARD' && f.file === 'PATH.md' && f.message === 'line 4 after: 6 names a later line'));
});

// Spec 20 D2-D3: candidates from the vault's own filters and traversal, grouped by the line they would follow.
test('pathCandidates pools by topic and term slugs, groups by the strongest --text match, lists uncovered terms and linked notes', () => {
  const L = (n, title, extra = {}) => ({ n, title, terms: [], tool: null, after: ['floor'], lesson: null, ...extra });
  const row = (id, type, title, topics, extra = {}) => ({ id, type, title, topics, status: 'active', summary: null, ...extra });
  const lines = [
    L(1, 'Two control planes', { lesson: '0001-a' }),
    L(2, 'The vcluster CLI', { tool: 'vcluster' }),
    L(3, 'Private nodes: real nodes joined', {}),
    L(4, 'Platform', { terms: ['platform agent'] }),
  ];
  const floor = { knownTerms: new Set(['private node', 'standalone']), newTerms: new Set(['platform agent', 'backing store']) };
  const entries = [
    row('2026-01-01-cited', 'source', 'vCluster docs', ['vcluster']),
    row('2026-01-02-cli', 'source', 'vcluster connect reference', ['vcluster'], { summary: 'lists all virtual clusters' }),
    row('2026-01-03-pn', 'source', 'X private-node architecture', ['vcluster']),
    row('2026-01-04-agent', 'source', 'Agent chart', ['vcluster-platform'], { summary: 'the Platform Agent chart' }),
    row('2026-01-05-sa', 'source', 'Standalone guide', ['standalones']),
    row('2026-01-06-old', 'source', 'Old vcluster page', ['vcluster'], { status: 'superseded' }),
    row('2026-01-07-note', 'note', 'A note over the cited doc', ['other']),
    row('2026-01-08-syn', 'synthesis', 'A synthesis over the note', ['other']),
    row('2026-01-09-body', 'source', 'Unrelated title', ['vcluster']),
    row('2026-01-10-far', 'note', 'Three hops away', ['other']),
  ];
  const edges = [
    { from: '2026-01-07-note', rel: 'sources', to: '2026-01-01-cited' },
    { from: '2026-01-08-syn', rel: 'contributing_ids', to: '2026-01-07-note' },
    { from: '2026-01-10-far', rel: 'sources', to: '2026-01-08-syn' },
  ];
  const readBody = (id) => (id === '2026-01-09-body' ? 'The backing store is etcd.' : '');
  const r = pathCandidates({ lines, floor, cites: ['2026-01-01-cited'], manifest: { entries, edges, backlinks: {} }, topics: ['vcluster'], readBody });
  // Pool: the given topic, plus `standalone` through its plural (the slug of a Known term); platform-agent is on no entry, so it does not widen.
  assert.deepEqual(r.poolTopics, [['vcluster', 4], ['standalones', 1]]);
  assert.equal(r.pool, 5);
  assert.deepEqual(r.cited, ['2026-01-01-cited']);
  const group = (n) => r.groups.find((g) => g.line.n === n)?.candidates.map((c) => c.id) ?? [];
  // The CLI reference matches line 2 through its tool and nothing stronger; "private node" meets "private-node" in a title via the slug query.
  assert.deepEqual(group(2), ['2026-01-02-cli', '2026-01-09-body']);
  assert.deepEqual(group(3), ['2026-01-03-pn']);
  const pn = r.groups.find((g) => g.line.n === 3).candidates[0];
  assert.deepEqual(pn.reasons, ['uncited']);
  assert.deepEqual(pn.queries, ['search --topic vcluster', 'search --topic vcluster --text "private-node"']);
  // A body-only hit is evidence, not grouping: the unrelated title lands on line 2 through `vcluster` in its title, not on line 4 through "backing store".
  assert.ok(r.groups.find((g) => g.line.n === 2).candidates.find((c) => c.id === '2026-01-09-body').queries.includes('search --topic vcluster --text "vcluster"'));
  // The linked note and synthesis (distance 1 and 2 from the cited id) are candidates outside the pool; the third hop is not; the cited entry and the superseded one never are.
  const ids = [...r.groups.flatMap((g) => g.candidates), ...r.noLine].map((c) => c.id);
  assert.ok(ids.includes('2026-01-07-note') && ids.includes('2026-01-08-syn'));
  assert.ok(!ids.includes('2026-01-10-far') && !ids.includes('2026-01-01-cited') && !ids.includes('2026-01-06-old'));
  const syn = r.noLine.find((c) => c.id === '2026-01-08-syn');
  assert.deepEqual(syn.reasons, ['linked']);
  assert.deepEqual(syn.queries, ['related 2026-01-01-cited --depth 2']);
  // The Standalone guide is in the pool through the plural topic and matches no line.
  assert.ok(r.noLine.some((c) => c.id === '2026-01-05-sa' && c.queries.includes('search --topic standalones')));
  // Uncovered mission terms: "standalone" (Known, no line names it, one hit) and "backing store" (New to me, body-only hit). "platform agent" and "private node" are covered.
  assert.deepEqual(r.uncovered.map((u) => [u.term, u.hits.map((h) => h.id)]), [['standalone', ['2026-01-05-sa']], ['backing store', ['2026-01-09-body']]]);
  assert.deepEqual(r.uncovered[1].hits[0].queries, ['search --topic vcluster --body "backing store"']);
  // A Known term with no entry is not printed; a New to me term with none is, with no hits.
  const f2 = { knownTerms: new Set(['nowhere']), newTerms: new Set(['also nowhere']) };
  assert.deepEqual(pathCandidates({ lines, floor: f2, cites: [], manifest: { entries, edges, backlinks: {} }, topics: ['vcluster'] }).uncovered, [{ term: 'also nowhere', hits: [] }]);
  // Empty everything.
  const none = pathCandidates({ lines: [], floor: { knownTerms: null, newTerms: null }, cites: [], manifest: { entries: [], edges: [], backlinks: {} }, topics: ['x'] });
  assert.deepEqual(none, { poolTopics: [['x', 0]], pool: 0, cited: [], groups: [], noLine: [], uncovered: [] });
  assert.equal(topicSlug(' vCluster Platform! '), 'vcluster-platform');
});

test('lintPathTerms warns for a New to me term on no line and is quiet on the fixture (spec 20 D5)', () => {
  assert.deepEqual(lintPathTerms(readPath(FIX), missionFloor(FIX).newTerms), []);
  const f = lintPathTerms(readPath(FIX), new Set(['fx', 'octuple']));
  assert.deepEqual(f.map((x) => [x.code, x.file, x.warning]), [['WARN_PATH_TERM_UNPLANNED', 'PATH.md', true]]);
  assert.match(f[0].message, /^New to me term "octuple" is on no line's terms:/);
  const dir = copyFixture();
  writeFileSync(join(dir, 'MISSION.md'), readFileSync(join(dir, 'MISSION.md'), 'utf8').replace('- sextuple\n', '- sextuple\n- octuple\n'));
  assert.ok(lintWorkspace(dir, ctxFor(dir)).some((x) => x.code === 'WARN_PATH_TERM_UNPLANNED' && x.file === 'PATH.md'));
});

test('pathEdges proposes after: for a term, tool or title use across a missing edge; lessonUses reads the prose as the term rule does (spec 19)', () => {
  const L = (n, after, lesson = null, extra = {}) => ({ n, title: `L${n}`, terms: [], tool: null, after, lesson, ...extra });
  const lines = [L(1, ['floor'], '0001-a', { terms: ['fx'] }), L(2, ['1'], '0002-b', { tool: 'kind' }), L(3, ['2'], '0003-c'), L(4, ['floor'], '0004-d'), L(5, ['floor'], null, { terms: ['six'] }), L(6, ['floor'], null, { title: 'The six and the fx' })];
  const run = (uses) => pathEdges({ lines, uses: new Map(Object.entries(uses).map(([k, v]) => [Number(k), v])) }).map((g) => [g.line.n, g.proposals.map((p) => [p.after, p.term, p.via, p.by.n])]);
  // A built line using a term an earlier unreached line introduces; one reached through a chain gives none.
  assert.deepEqual(run({ 4: [{ term: 'fx', via: 'uses' }], 3: [{ term: 'fx', via: 'uses' }] }), [[4, [[1, 'fx', 'uses', 1]]]]);
  // A tool run against the line whose tool: matches; an unbuilt title naming an introducer; sorted by after then term.
  assert.deepEqual(run({ 4: [{ term: 'kind', via: 'runs' }, { term: 'fx', via: 'uses' }], 6: [{ term: 'six', via: 'names' }, { term: 'fx', via: 'names' }] }),
    [[4, [[1, 'fx', 'uses', 1], [2, 'kind', 'runs', 2]]], [6, [[1, 'fx', 'names', 1], [5, 'six', 'names', 5]]]]);
  // A tool both named in the prose and run in the commands is one proposal, the first way it was used.
  assert.deepEqual(run({ 4: [{ term: 'kind', via: 'uses' }, { term: 'kind', via: 'runs' }] }), [[4, [[2, 'kind', 'uses', 2]]]]);
  // The line's own term, an introducer on a later line, a term no line introduces: nothing.
  assert.deepEqual(run({ 1: [{ term: 'fx', via: 'uses' }], 4: [{ term: 'six', via: 'uses' }, { term: 'nope', via: 'uses' }] }), []);
  // Spec 22 D3: a Project: line gets no proposals, whatever it uses.
  const proj = lines.map((l) => (l.n === 4 ? { ...l, title: 'Project: the fx kind' } : l));
  assert.deepEqual(pathEdges({ lines: proj, uses: new Map([[4, [{ term: 'fx', via: 'uses' }]]]) }), []);
  // A floor or unknown after: value contributes nothing to reach; a term on two lines takes the lower as its
  // introducer, so line 2's own use of fx proposes line 1 and line 3, which reaches only line 2, proposes line 1 too.
  const dup = [L(1, ['floor'], '0001-a', { terms: ['fx'] }), L(2, ['9'], '0002-b', { terms: ['fx'] }), L(3, ['2'], '0003-c')];
  assert.deepEqual(pathEdges({ lines: dup, uses: new Map([[3, [{ term: 'fx', via: 'uses' }]], [2, [{ term: 'fx', via: 'uses' }]]]) }).map((g) => [g.line.n, g.proposals.map((p) => p.after)]), [[2, [1]], [3, [1]]]);
  const good = readFileSync(join(FIX, 'lessons', '0001-good.html'), 'utf8');
  assert.deepEqual(lessonUses(good, ['fx', 'sextuple', 'fx']), ['fx']);
});

test('WARN_LESSON_TIME_WORD: a time-relative word in a paragraph outside pre and code warns once, naming the block and paragraph; sources and code are skipped (spec 37 D1)', () => {
  const dir = copyFixture();
  const good = readFileSync(join(dir, 'lessons', '0001-good.html'), 'utf8');
  const run = (edit) => { writeFileSync(join(dir, 'lessons', '0001-good.html'), edit(good)); return lintFile(dir, 'lessons/0001-good.html').filter((f) => f.code === 'WARN_LESSON_TIME_WORD'); };
  const w = run((h) => h.replace('<p>A function takes an input and gives back an output.', '<p>This is currently true. A function takes an input and gives back an output.'));
  assert.equal(w.length, 1);
  assert.equal(w[0].warning, true);
  assert.match(w[0].message, /^model paragraph 0 says "currently": This is currently true/);
  assert.deepEqual(run((h) => h.replace('<p>A function takes an input and gives back an output.', '<p><code>currently</code> A function takes an input and gives back an output.')), []);
  assert.equal(run((h) => h.replace('<p>A function takes an input and gives back an output.', '<p>As of today a function takes an input and gives back an output.'))[0].message.slice(0, 40), 'model paragraph 0 says "as of today": As');
  assert.deepEqual(run((h) => h.replace('<section data-block="sources"', '<section data-block="sources"><p>recently</p').replace('><p>recently</p', '><p>recently</p>')), []);
  const ref = readFileSync(join(dir, 'reference', 'good.html'), 'utf8');
  writeFileSync(join(dir, 'reference', 'good.html'), ref.replace('<p>The fixture function reads', '<p>Nowadays the fixture function reads'));
  const r = lintFile(dir, 'reference/good.html').filter((f) => f.code === 'WARN_LESSON_TIME_WORD');
  assert.equal(r.length, 1);
  assert.match(r[0].message, /^note paragraph 0 says "nowadays"/);
});

test('proseMetrics counts paragraphs, sentences, average and longest per prose block over the spec 37 text (spec 39 D1)', () => {
  const rows = proseMetrics(FIX);
  const row = (file, block) => rows.find((r) => r.file === file && r.block === block);
  assert.equal(row('lessons/0001-good.html', 'mission').paragraphs, 1);
  const note = row('reference/good.html', 'note');
  assert.deepEqual([note.paragraphs, note.sentences], [2, 2]);
  const dir = copyFixture();
  const good = readFileSync(join(dir, 'lessons', '0001-good.html'), 'utf8');
  const mission = row('lessons/0001-good.html', 'mission');
  assert.equal(mission.sentences, 2);
  const onlyFirst = (() => { const copy = copyFixture(); writeFileSync(join(copy, 'lessons', '0001-good.html'), good.replace(/<section data-block="model" aria-label="the model">[\s\S]*?<\/section>/, '<section data-block="model" aria-label="the model"><p>One two three. Four five! Six <code>skipped words here</code>seven eight nine? Ten<pre>not counted at all</pre></p></section>')); return proseMetrics(copy).find((r) => r.file === 'lessons/0001-good.html' && r.block === 'model'); })();
  assert.deepEqual([onlyFirst.paragraphs, onlyFirst.sentences, onlyFirst.longest, onlyFirst.avg], [1, 3, 4, 3]);
});

// Spec 42 D4: a document-claims lesson (fact cites a source only, plan says `none: document claims`) lints clean; no rule requires a snippet or an experiment.
test('a fact block citing only a source, with a plan whose probe part is none, lints clean (spec 42)', () => {
  const dir = copyFixture();
  const rel = 'lessons/0005-diagnose-fx.html';
  const path = join(dir, rel);
  writeFileSync(path, readFileSync(path, 'utf8')
    .replace('<p>The body of fx is <code>return n * 6;</code>. <a data-cite="2026-01-01-fx-snippet">[2]</a></p>', '<p>The reference says fx returns six times its input. <a data-cite="2026-01-01-fx-doc">[1]</a></p>')
    .replace('<p>Called with 7, fx returns 42. <a data-cite="2026-01-01-fx-experiment">[3]</a></p>', '<p>Its worked example gives 42 for 7. <a data-cite="2026-01-01-fx-doc">[1]</a></p>')
    .replace(/<li><a data-cite="2026-01-01-fx-(snippet|experiment)">[^<]*<\/a><\/li>\n/g, ''));
  const plan = join(dir, 'evidence', '0005', 'PLAN.md');
  writeFileSync(plan, readFileSync(plan, 'utf8').replace('Run fx with 7; output 42 supports both claims.', 'none: document claims\n- both claims: 2026-01-01-fx-doc, "fx returns six times its input; fx(7) is 42".'));
  assert.deepEqual(codes(lintFile(dir, rel)), []);
});

// Spec 43 D5: a project lesson whose check is not a command (its step states the result in prose, no <pre>) lints clean.
test('a project step with no command, its result in prose, lints clean (spec 43)', () => {
  const dir = copyFixture();
  const rel = 'lessons/0006-project-fx.html';
  const path = join(dir, rel);
  writeFileSync(path, readFileSync(path, 'utf8').replace(
    '<p>Run the check. You should see <code>30</code> printed.</p>\n<pre><code>node -e "console.log(fx(5))"</code></pre>',
    '<p>Write your prediction for fx(5) beside the number fx printed; the check passes when both are 30.</p>'));
  assert.deepEqual(codes(lintFile(dir, rel)), []);
});

// Issue 79 D9 (after issue 3, spec 46 D4): a checked task is three scripts and requirements.json under evidence/NNNN/,
// a step line ./check N that quotes each requirement's text, and an experiment in sources; LESSON_TASK_INCOMPLETE names
// each missing part, TASK_REQUIREMENTS_INVALID each problem of the file. test/fixtures/teach-task is one such task.
const TASK = join(REPO_ROOT, 'test', 'fixtures', 'teach-task');
const TASK_LESSON = 'lessons/0001-files.html';
const checkedTask = () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-task-'));
  cpSync(TASK, dir, { recursive: true });
  return dir;
};
const editTask = (dir, rel, from, to) => { const p = join(dir, rel); writeFileSync(p, readFileSync(p, 'utf8').replace(from, to)); };


const EXAMPLE_KEY = 'AKIAIOSFODNN7EXAMPLE'; // AWS's documented example key
const DECLARED_LICENSE = 'made-up-license-value';
const TOKEN_LESSON = 'lessons/0001-files.html';
const TOKEN_EVIDENCE = 'evidence/0001/secret-test.txt';
const secretFinding = (file, line, kind = 'aws-access-key') =>
  ({ code: 'LESSON_SECRET', file, message: 'line ' + line + ': ' + kind, warning: false });
function secretWorkspace(t, html = '') {
  const ws = checkedTask();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  if (html) {
    const path = join(ws, TOKEN_LESSON);
    writeFileSync(path, html + '\n' + readFileSync(path, 'utf8'));
  }
  return ws;
}
function lintSecrets(ws, values = [EXAMPLE_KEY]) {
  const findings = lintWorkspace(ws, ctxFor(ws));
  for (const value of values) assert.ok(!JSON.stringify(findings).includes(value));
  return findings;
}
function declareLicense(ws, scriptBody = '#!/bin/sh\nexit 0\n') {
  mkdirSync(join(ws, 'labs'));
  writeFileSync(join(ws, 'labs/up.sh'), scriptBody, { mode: 0o755 });
  const command = { script: 'labs/up.sh', sha256: createHash('sha256').update(scriptBody).digest('hex') };
  writeFileSync(join(ws, 'labs/labs.json'), JSON.stringify({
    version: 1, labs: { demo: { cost: 'Free', timeout: 5, env: ['LAB_LICENSE'], up: command, down: command } },
  }));
}
function lintSecretCli(ws) {
  const { status, stdout, stderr, error } = spawnSync(process.execPath,
    [join(REPO_ROOT, 'bin/research-vault.mjs'), 'teach', 'lint', '--vault', VAULT, ws], {
      env: testEnv({ LAB_LICENSE: DECLARED_LICENSE }), encoding: 'utf8', timeout: 30000,
    });
  assert.ifError(error);
  assert.ok(!(stdout + stderr).includes(DECLARED_LICENSE));
  return [status, stdout.split('\n').filter((line) => line.startsWith('LESSON_SECRET '))];
}

test('teach lint names the line of a token shape in a lesson', (t) => {
  const ws = secretWorkspace(t, '<pre>\nkey ' + EXAMPLE_KEY + '\n</pre>');
  assert.deepEqual(lintSecrets(ws).filter((finding) => finding.code === 'LESSON_SECRET'), [secretFinding(TOKEN_LESSON, 2)]);
});

test('teach lint names the line of a token shape in evidence', (t) => {
  const ws = secretWorkspace(t);
  writeFileSync(join(ws, TOKEN_EVIDENCE), 'Output:\n' + EXAMPLE_KEY);
  assert.deepEqual(lintSecrets(ws).filter((finding) => finding.code === 'LESSON_SECRET'), [secretFinding(TOKEN_EVIDENCE, 2)]);
});

test('teach lint finds a declared environment value in a lab script', (t) => {
  const ws = secretWorkspace(t);
  declareLicense(ws, '#!/bin/sh\n# ' + DECLARED_LICENSE + '\nexit 0\n');
  assert.deepEqual(lintSecretCli(ws), [1, ['LESSON_SECRET  labs/up.sh: line 2: LAB_LICENSE']]);
});

test('the course secret scan skips dot names', async (t) => {
  const ws = secretWorkspace(t);
  const file = join(ws, 'evidence/.hidden');
  writeFileSync(file, EXAMPLE_KEY);
  let findings;
  const opened = await watchFileOpens(t, () => { findings = lintSecrets(ws); });
  assert.ok(!opened.some(([, path]) => path === file), 'the dot file was not read');
  assert.deepEqual(findings, []);
});

test('the course secret scan skips folders outside the named places', async (t) => {
  const ws = secretWorkspace(t);
  mkdirSync(join(ws, 'src'));
  const file = join(ws, 'src/config.txt');
  writeFileSync(file, EXAMPLE_KEY);
  let findings;
  const opened = await watchFileOpens(t, () => { findings = lintSecrets(ws); });
  assert.ok(!opened.some(([, path]) => path === file), 'the file outside the named places was not read');
  assert.deepEqual(findings, []);
});

test('the course secret scan leaves outside files behind file and directory links untouched', async (t) => {
  const ws = secretWorkspace(t);
  const outside = mkdtempSync(join(tmpdir(), 'rv-lesson-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  mkdirSync(join(outside, 'dir'));
  const paths = ['file.txt', 'dir/file.txt'];
  for (const path of paths) writeFileSync(join(outside, path), EXAMPLE_KEY);
  const snapshot = () => [readdirSync(outside).sort(), readdirSync(join(outside, 'dir')).sort(),
    paths.map((path) => readFileSync(join(outside, path)))];
  const before = snapshot();
  const fileLink = join(ws, 'evidence/file-link.txt');
  const dirLink = join(ws, 'evidence/dir-link');
  symlinkSync(join(outside, 'file.txt'), fileLink, 'file');
  symlinkSync(join(outside, 'dir'), dirLink, 'dir');
  let findings;
  const opened = await watchFileOpens(t, () => { findings = lintSecrets(ws); });
  assert.ok(!opened.some(([, path]) => path === fileLink || path.startsWith(dirLink + '/') || path.startsWith(outside + '/')),
    'a file behind a link was not read');
  assert.deepEqual(findings, []);
  assert.deepEqual(snapshot(), before);
});

test('the course secret scan warns and skips a file over 8 MiB', async (t) => {
  const ws = secretWorkspace(t);
  const file = join(ws, TOKEN_EVIDENCE);
  writeFileSync(file, EXAMPLE_KEY);
  truncateSync(file, 8 * 1024 * 1024 + 1);
  let findings;
  const opened = await watchFileOpens(t, () => { findings = lintSecrets(ws); });
  assert.ok(!opened.some(([, path]) => path === file), 'the file over the size cap was not read');
  assert.deepEqual(findings, [{
    code: 'WARN_SECRET_FILE_TOO_LARGE', file: TOKEN_EVIDENCE, message: 'over 8 MiB and skipped by the secret check', warning: true,
  }]);
});

test('the course secret scan warns when a file cannot be read', (t) => {
  const ws = secretWorkspace(t);
  const file = join(ws, TOKEN_EVIDENCE);
  writeFileSync(file, EXAMPLE_KEY);
  chmodSync(file, 0o000);
  try {
    readFileSync(file);
    t.skip('this process can read the file after chmod');
    return;
  } catch (error) {
    assert.equal(error.code, 'EACCES');
  }
  assert.deepEqual(lintSecrets(ws), [{
    code: 'WARN_SECRET_FILE_UNREADABLE', file: TOKEN_EVIDENCE, message: 'cannot be read by the secret check', warning: true,
  }]);
});

test('a token inside a longer marked pre is cleared there and in evidence', (t) => {
  const ws = secretWorkspace(t, '<pre data-example-secret>Authorization: Bearer <code>' + EXAMPLE_KEY + '</code>\nNext line.</pre>');
  writeFileSync(join(ws, TOKEN_EVIDENCE), EXAMPLE_KEY);
  assert.deepEqual(lintSecrets(ws), []);
});

test('the same unmarked token is a finding in both files', (t) => {
  const ws = secretWorkspace(t, '<pre>Authorization: Bearer ' + EXAMPLE_KEY + '</pre>');
  writeFileSync(join(ws, TOKEN_EVIDENCE), EXAMPLE_KEY);
  assert.deepEqual(lintSecrets(ws).filter((finding) => finding.code === 'LESSON_SECRET'),
    [secretFinding(TOKEN_EVIDENCE, 1), secretFinding(TOKEN_LESSON, 1)]);
});

test('a declared environment value still counts in a marked element', (t) => {
  const ws = secretWorkspace(t, '<pre data-example-secret>' + EXAMPLE_KEY + '</pre>');
  declareLicense(ws);
  const findings = lintWorkspace(ws, ctxFor(ws, { env: { LAB_LICENSE: EXAMPLE_KEY } }));
  assert.ok(!JSON.stringify(findings).includes(EXAMPLE_KEY));
  assert.deepEqual(findings, [secretFinding(TOKEN_LESSON, 1, 'LAB_LICENSE')]);
});

test('a marked private key does not clear another private key with a different body', (t) => {
  const key = '-----BEGIN PRIVATE KEY-----\nZmFrZQ==\n-----END PRIVATE KEY-----';
  const otherKey = '-----BEGIN PRIVATE KEY-----\nb3RoZXI=\n-----END PRIVATE KEY-----';
  const ws = secretWorkspace(t, '<pre data-example-secret>' + key + '</pre>');
  writeFileSync(join(ws, TOKEN_EVIDENCE), 'Output:\n' + otherKey);
  assert.deepEqual(lintSecrets(ws, [key, otherKey, '-----BEGIN PRIVATE KEY-----']), [secretFinding(TOKEN_EVIDENCE, 2, 'private-key')]);
});

test('the fixture task lints clean, with no LESSON_TOOL_NOT_INTRODUCED for ./check; ./other 1 still gives one', () => {
  const dir = checkedTask();
  assert.deepEqual(lintWorkspace(dir, ctxFor(dir)), []);
  editTask(dir, TASK_LESSON, '<pre><code>./check 1</code></pre>', '<pre><code>./check 0001</code></pre>');
  assert.deepEqual(lintWorkspace(dir, ctxFor(dir)), [], './check with leading zeros');
  editTask(dir, TASK_LESSON, '<pre><code>./check 0001</code></pre>', '<pre><code>./check 1</code></pre>\n<pre><code>./other 1</code></pre>');
  assert.deepEqual(lintFile(dir, TASK_LESSON).map((f) => `${f.code} ${f.message}`),
    ['LESSON_TOOL_NOT_INTRODUCED step runs other, which is neither in MISSION.md "Known tools" nor taught by this or an earlier lesson (data-teaches)']);
});

test('a command of a tool the lesson gives (data-gives) draws no LESSON_TOOL_NOT_INTRODUCED; another tool still does (issue 158)', () => {
  const dir = checkedTask();
  editTask(dir, TASK_LESSON, '<pre><code>./check 1</code></pre>', '<pre><code>./check 1</code></pre>\n<pre><code>./other 1</code></pre>\n<pre><code>cd work</code></pre>');
  editTask(dir, TASK_LESSON, '<body ', '<body data-gives="other, CD" ');
  assert.deepEqual(lintFile(dir, TASK_LESSON), []);
  editTask(dir, TASK_LESSON, 'data-gives="other, CD"', 'data-gives="other"');
  assert.deepEqual(lintFile(dir, TASK_LESSON).map((f) => `${f.code} ${f.message}`),
    ['LESSON_TOOL_NOT_INTRODUCED step runs cd, which is neither in MISSION.md "Known tools" nor taught by this or an earlier lesson (data-teaches)']);
});

test('a checked task missing a part reports one LESSON_TASK_INCOMPLETE naming it', () => {
  const cases = [
    ...['setup', 'check', 'solution'].map((s) => [(dir) => rmSync(join(dir, 'evidence', '0001', `${s}.sh`)), `evidence/0001/${s}.sh is missing`]),
    [(dir) => rmSync(join(dir, 'evidence', '0001', 'requirements.json')), 'evidence/0001/requirements.json is missing'],
    [(dir) => editTask(dir, TASK_LESSON, '<pre><code>./check 1</code></pre>\n', ''), 'step has no line ./check 1'],
    [(dir) => editTask(dir, TASK_LESSON, '<pre><code>./check 1</code></pre>', '<pre><code>./check 2</code></pre>'), 'step has no line ./check 1'],
    [(dir) => editTask(dir, TASK_LESSON, '<li>The file teach-0001/b.txt holds the word hello.</li>\n', ''), 'step does not hold the text of requirement b-text'],
    [(dir) => { editTask(dir, TASK_LESSON, '<li><a data-cite="2026-01-01-fx-experiment">2026-01-01-fx-experiment</a></li>\n', ''); editTask(dir, TASK_LESSON, ' <a data-cite="2026-01-01-fx-experiment">[2]</a>', ''); },
      'sources cites no experiment'],
  ];
  for (const [mutate, message] of cases) {
    const dir = checkedTask();
    mutate(dir);
    const f = lintFile(dir, TASK_LESSON);
    assert.deepEqual(codes(f), ['LESSON_TASK_INCOMPLETE'], message);
    assert.equal(f[0].message, message);
    assert.equal(f[0].warning, false);
  }
});

test('a project lesson with a ./check 1 step line and no script or requirements.json gives a finding for each', () => {
  const dir = checkedTask();
  for (const s of ['setup.sh', 'check.sh', 'solution.sh', 'requirements.json']) rmSync(join(dir, 'evidence', '0001', s));
  assert.deepEqual(lintFile(dir, TASK_LESSON).map((f) => `${f.code} ${f.message}`).sort(), [
    'LESSON_TASK_INCOMPLETE evidence/0001/check.sh is missing', 'LESSON_TASK_INCOMPLETE evidence/0001/requirements.json is missing',
    'LESSON_TASK_INCOMPLETE evidence/0001/setup.sh is missing', 'LESSON_TASK_INCOMPLETE evidence/0001/solution.sh is missing']);
});

test('an invalid requirements.json, an unknown record and a read that names nothing each give TASK_REQUIREMENTS_INVALID on the file', () => {
  const rel = 'evidence/0001/requirements.json';
  const cases = [
    [(dir) => editTask(dir, rel, '"version": 1', '"version": 1, "extra": true'), 'requirements.json has the key "extra", which is not allowed'],
    [(dir) => editTask(dir, rel, '"records": []', '"records": ["0002-nope"]'), 'requirement 3: record 0002-nope is not in learning-records/'],
    [(dir) => editTask(dir, rel, '"records": [], "read": "0001-files.html"', '"records": [], "read": "0009-nothing.html"'),
      'requirement b-text: read 0009-nothing.html names no file of lessons/ or reference/ and no vault entry'],
    [(dir) => editTask(dir, rel, '"records": [], "read": "0001-files.html"', '"records": [], "read": "../MISSION.md"'),
      'requirement b-text: read ../MISSION.md names no file of lessons/ or reference/ and no vault entry'],
  ];
  for (const [mutate, message] of cases) {
    const dir = checkedTask();
    mutate(dir);
    assert.deepEqual(lintWorkspace(dir, ctxFor(dir)), [{ code: 'TASK_REQUIREMENTS_INVALID', file: rel, message, warning: false }], message);
  }
  // A read may name a vault entry, or a file of reference/.
  const dir = checkedTask();
  editTask(dir, rel, '"records": [], "read": "0001-files.html"', '"records": [], "read": "2026-01-01-fx-doc"');
  assert.deepEqual(lintWorkspace(dir, ctxFor(dir)), []);
  const ref = checkedTask();
  mkdirSync(join(ref, 'reference'));
  writeFileSync(join(ref, 'reference', 'files.txt'), 'a reference file\n');
  editTask(ref, rel, '"records": [], "read": "0001-files.html"', '"records": [], "read": "files.txt"');
  assert.deepEqual(lintFile(ref, TASK_LESSON), []);
  assert.deepEqual(lintWorkspace(ref, ctxFor(ref)).filter((f) => f.code === 'TASK_REQUIREMENTS_INVALID'), []);
});

test('a requirements.json with an unknown record and a read that names nothing gets a TASK_REQUIREMENTS_INVALID for each', () => {
  const dir = checkedTask();
  const rel = 'evidence/0001/requirements.json';
  editTask(dir, rel, '"records": ["0001-files"], "read": "0001-files.html" },\n    { "id": "b-exists"', '"records": ["0002-nope"], "read": "0001-files.html" },\n    { "id": "b-exists"');
  editTask(dir, rel, '"records": [], "read": "0001-files.html"', '"records": [], "read": "0009-nothing.html"');
  assert.deepEqual(lintWorkspace(dir, ctxFor(dir)).map((f) => `${f.code} ${f.file}: ${f.message}`), [
    'TASK_REQUIREMENTS_INVALID evidence/0001/requirements.json: requirement 1: record 0002-nope is not in learning-records/',
    'TASK_REQUIREMENTS_INVALID evidence/0001/requirements.json: requirement b-text: read 0009-nothing.html names no file of lessons/ or reference/ and no vault entry']);
});

test('a project lesson with no script and no ./check step line has no LESSON_TASK_INCOMPLETE', () => {
  assert.ok(!codes(lintFile(FIX, 'lessons/0006-project-fx.html')).includes('LESSON_TASK_INCOMPLETE'));
});

// The lab probe (2026-11-18-probe-teach-lint-warn-lab-bypassed) printed both results at commit 1e0ef62.
test('WARN_LAB_BYPASSED on the fixture task: a setup.sh that runs kind create cluster warns; one that sources the lab library does not', () => {
  const dir = checkedTask();
  const lab = { docs: ['LAB.txt'], uses: ['lab/lib.sh'], bypass: ['kind create cluster'] };
  const warned = () => lintWorkspace(dir, ctxFor(dir, { lab })).filter((f) => f.code === 'WARN_LAB_BYPASSED').map((f) => f.file);
  assert.deepEqual(warned(), []);
  writeFileSync(join(dir, 'evidence', '0001', 'setup.sh'), readFileSync(join(dir, 'evidence', '0001', 'setup.sh'), 'utf8') + 'kind create cluster --name teach-0001\n');
  assert.deepEqual(warned(), ['evidence/0001/setup.sh']);
  writeFileSync(join(dir, 'evidence', '0001', 'setup.sh'), readFileSync(join(dir, 'evidence', '0001', 'setup.sh'), 'utf8') + 'source lab/lib.sh\n');
  assert.deepEqual(warned(), []);
});

// Issue 4 (spec 46 D3 rule 2): WARN_TASK_CHECK_MUTATES is an advisory, one per check.sh line that looks like a write.
test('a checked task whose check.sh writes reports one WARN_TASK_CHECK_MUTATES per offending line', () => {
  const dir = checkedTask();
  writeFileSync(join(dir, 'evidence', '0001', 'check.sh'),
    '#!/usr/bin/env bash\nkubectl -n teach-0001 delete pod x\necho "FAIL a-exists: x" >&2\nkubectl get pods | tee out\n');
  const f = lintFile(dir, TASK_LESSON);
  assert.deepEqual(codes(f), ['WARN_TASK_CHECK_MUTATES', 'WARN_TASK_CHECK_MUTATES']);
  assert.ok(f.every((x) => x.warning));
  assert.ok(f[0].message.startsWith('check.sh line 2:'), f[0].message);
  assert.ok(f[1].message.startsWith('check.sh line 4:'), f[1].message);
});

test('WARN_TASK_CHECK_MUTATES reads every segment, the command after timeout, and skips the value of -o', () => {
  const dir = checkedTask();
  writeFileSync(join(dir, 'evidence', '0001', 'check.sh'), '#!/usr/bin/env bash\n' + [
    'kubectl get pods; rm x', 'if kubectl get x; then rm y; fi', 'timeout -s KILL 30 kubectl delete x', 'timeout --signal=KILL 30 kubectl delete x',
    'timeout 30 kubectl get x', 'kubectl -o json get pods', 'kubectl get pods|tee out', 'kubectl get x && kubectl delete y'].join('\n') + '\n');
  assert.deepEqual(lintFile(dir, TASK_LESSON).map((x) => x.message),
    ['check.sh line 2: rm', 'check.sh line 3: rm', 'check.sh line 4: kubectl', 'check.sh line 5: kubectl', 'check.sh line 8: tee', 'check.sh line 9: kubectl']);
});

// Issue 60: WARN_LAB_BYPASSED, advisory, only when the binding's `lab` block reaches the lint context.
const LAB = { docs: ['docs/lab.md'], uses: ['lab/lib.sh'], bypass: ['kind create cluster'] };
const labWs = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-lab-'));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
};
const labFindings = (dir) => lintWorkspace(dir, ctxFor(dir, { lab: LAB })).filter((f) => f.code === 'WARN_LAB_BYPASSED');
const BYPASS = '#!/usr/bin/env bash\n# stand up\nkind create cluster --name t\n';

test('WARN_LAB_BYPASSED: a run.sh that stands up an environment by hand warns once and names its first line', () => {
  const dir = labWs({ 'evidence/0003/run.sh': BYPASS + 'kind create cluster --name u\n' });
  const f = labFindings(dir);
  assert.equal(f.length, 1);
  assert.deepEqual(f[0], { code: 'WARN_LAB_BYPASSED', file: 'evidence/0003/run.sh', message: "line 3: kind create cluster; the binding's lab is docs/lab.md", warning: true });
});

test('WARN_LAB_BYPASSED: a source line naming a uses string, quoted, keeps the file silent', () => {
  const dir = labWs({ 'evidence/0003/run.sh': BYPASS + 'source "$ROOT/lab/lib.sh"\n' });
  assert.deepEqual(labFindings(dir), []);
});

test('WARN_LAB_BYPASSED: an own environment: line in the lesson PLAN.md silences evidence/NNNN/ and lessons/files/NNNN-lab/', () => {
  const dir = labWs({
    'evidence/0003/run.sh': BYPASS, 'evidence/0003/PLAN.md': '# Plan\n\n## Revisions\nown environment: the lab has no Windows node\n',
    'lessons/files/0004-lab/run.sh': BYPASS, 'evidence/0004/PLAN.md': 'own environment: needs a bare Docker daemon\n',
  });
  assert.deepEqual(labFindings(dir), []);
  // No reason, or a different NNNN: still warns.
  writeFileSync(join(dir, 'evidence/0004/PLAN.md'), 'own environment:\nnext line\n');
  assert.equal(labFindings(dir).length, 1);
  writeFileSync(join(dir, 'evidence/0004/PLAN.md'), 'own environment: x\n');
  rmSync(join(dir, 'evidence/0004'), { recursive: true });
  mkdirSync(join(dir, 'evidence/0005'), { recursive: true });
  writeFileSync(join(dir, 'evidence/0005/PLAN.md'), 'own environment: x\n');
  assert.equal(labFindings(dir).length, 1);
});

test('WARN_LAB_BYPASSED: a uses string only in an echo line does not put the file on the lab', () => {
  const dir = labWs({ 'evidence/0003/run.sh': BYPASS + 'echo using lab/lib.sh\n' });
  assert.equal(labFindings(dir).length, 1);
});

test('WARN_LAB_BYPASSED: a bypass string inside quotes, a comment or an escaped echo is silent', () => {
  const dir = labWs({ 'evidence/0003/run.sh': '#!/usr/bin/env bash\n# kind create cluster\necho "### \\$ kind create cluster"\nlog \'kind create cluster\'\n' });
  assert.deepEqual(labFindings(dir), []);
});

test('WARN_LAB_BYPASSED: a bypass string in a # comment above a real bypass line warns once and names the later line', () => {
  const dir = labWs({ 'evidence/0003/run.sh': '#!/usr/bin/env bash\n# kind create cluster\nkind create cluster --name t\n' });
  assert.deepEqual(labFindings(dir).map((f) => f.message), ["line 3: kind create cluster; the binding's lab is docs/lab.md"]);
});

test('WARN_LAB_BYPASSED: only .sh files under evidence/ and lessons/ are read', () => {
  const dir = labWs({ 'evidence/0003/run.txt': BYPASS, 'notes/run.sh': BYPASS });
  assert.deepEqual(labFindings(dir), []);
});

test('WARN_LAB_BYPASSED: a directory named x.sh is skipped, not read', () => {
  const dir = labWs({ 'evidence/0003/x.sh/run.sh': BYPASS });
  assert.deepEqual(labFindings(dir).map((f) => f.file), ['evidence/0003/x.sh/run.sh']);
});

test('a workspace whose binding has no lab block produces exactly the findings it produces today', () => {
  const dir = copyFixture();
  const before = lintWorkspace(dir, ctxFor(dir));
  mkdirSync(join(dir, 'evidence/0003'), { recursive: true });
  writeFileSync(join(dir, 'evidence/0003/run.sh'), BYPASS);
  assert.deepEqual(lintWorkspace(dir, ctxFor(dir)), before);
  assert.equal(lintWorkspace(dir, ctxFor(dir, { lab: LAB })).length, before.length + 1);
});

// Issue #58: image lint. A lesson built in a temp workspace from the good lesson, its figure replaced by an <img> case.
const imgLesson = (dir, fig, { fact = '', png = true } = {}) => {
  const good = readFileSync(join(FIX, 'lessons', '0001-good.html'), 'utf8');
  mkdirSync(join(dir, 'assets'), { recursive: true });
  for (const d of ['lessons', 'reference', 'assets']) if (png) writeFileSync(join(dir, d, 'shot.png'), 'x');
  writeFileSync(join(dir, 'lessons', '0001-good.html'), good.replace(/<figure>[\s\S]*?<\/figure>/, fig).replace('<p>The body of fx', `${fact}<p>The body of fx`));
  return lintFile(dir, 'lessons/0001-good.html');
};
const FIG = (src = 'shot.png', alt = 'the fx page', cap = '<figcaption>fx page.</figcaption>') => `<figure><img src="${src}" alt="${alt}">${cap}</figure>`;
const CITE = ' <a data-cite="2026-01-01-fx-doc">[1]</a>';

test('LESSON_IMG_NO_ALT: an img with an empty or missing alt is an error, one with alt is silent', () => {
  const dir = copyFixture();
  assert.deepEqual(codes(imgLesson(dir, FIG())), []);
  const f = imgLesson(dir, FIG('shot.png', ''));
  assert.deepEqual(codes(f), ['LESSON_IMG_NO_ALT']);
  assert.ok(!f[0].warning);
  assert.deepEqual(codes(imgLesson(dir, '<figure><img src="shot.png"><figcaption>c</figcaption></figure>')), ['LESSON_IMG_NO_ALT']);
});

test('LESSON_IMG_NO_CAPTION: no figcaption in the enclosing figure, or no figure, is an error', () => {
  const dir = copyFixture();
  assert.deepEqual(codes(imgLesson(dir, FIG('shot.png', 'a', ''))), ['LESSON_IMG_NO_CAPTION']);
  assert.deepEqual(codes(imgLesson(dir, '<figure></figure><img src="shot.png" alt="a">')), ['LESSON_IMG_NO_CAPTION']);
  assert.deepEqual(codes(imgLesson(dir, FIG())), []);
});

test('LESSON_IMG_MISSING: a src that does not resolve to a file under lessons, reference or assets is an error', () => {
  const dir = copyFixture();
  assert.deepEqual(codes(imgLesson(dir, FIG('nope.png'))), ['LESSON_IMG_MISSING']);
  assert.deepEqual(codes(imgLesson(dir, FIG('https://example.org/a.png'))), ['LESSON_IMG_MISSING']);
  assert.deepEqual(codes(imgLesson(dir, FIG('../GLOSSARY.md'))), ['LESSON_IMG_MISSING']);
  // As teach serve: the path is percent-decoded, an undecodable one is missing, and a segment starting with a dot is refused.
  imgLesson(dir, FIG());
  writeFileSync(join(dir, 'assets', 'my shot.png'), 'x');
  mkdirSync(join(dir, 'assets', '.hid'), { recursive: true });
  writeFileSync(join(dir, 'assets', '.hid', 'shot.png'), 'x');
  assert.deepEqual(codes(imgLesson(dir, FIG('../assets/my%20shot.png'), { png: false })), []);
  assert.deepEqual(codes(imgLesson(dir, FIG('../assets/.hid/shot.png'), { png: false })), ['LESSON_IMG_MISSING']);
  assert.deepEqual(codes(imgLesson(dir, FIG('../assets/%E0%A4%A.png'), { png: false })), ['LESSON_IMG_MISSING']);
  for (const src of ['shot.png', '../reference/shot.png', '../assets/shot.png', '/assets/shot.png', 'shot.png?v=2']) assert.deepEqual(codes(imgLesson(dir, FIG(src))), [], src);
});

test('an image outside any data-block is WARN_IMG_UNCITED', () => {
  const dir = copyFixture();
  const good = readFileSync(join(FIX, 'lessons', '0001-good.html'), 'utf8');
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'assets', 'shot.png'), 'x');
  writeFileSync(join(dir, 'lessons', '0001-good.html'), good.replace('<h1>', `${FIG('../assets/shot.png')}<h1>`));
  assert.deepEqual(codes(lintFile(dir, 'lessons/0001-good.html')), ['WARN_IMG_UNCITED']);
});

test('WARN_IMG_UNCITED: advisory when the data-block holding the img has no data-cite; a citation in the same block silences it', () => {
  const dir = copyFixture();
  const f = imgLesson(dir, FIG(), { fact: '' });
  assert.deepEqual(codes(f), []); // the model block of the good lesson cites
  const model = readFileSync(join(FIX, 'lessons', '0001-good.html'), 'utf8');
  writeFileSync(join(dir, 'lessons', '0001-good.html'), model.replace('<section data-block="fact"', `<section data-block="mission2"><p>x</p>${FIG()}</section>\n<section data-block="fact"`));
  const g = lintFile(dir, 'lessons/0001-good.html');
  assert.deepEqual(codes(g), ['WARN_IMG_UNCITED']);
  assert.ok(g[0].warning);
  writeFileSync(join(dir, 'lessons', '0001-good.html'), readFileSync(join(dir, 'lessons', '0001-good.html'), 'utf8').replace('<p>x</p>', `<p>x${CITE}</p>`));
  assert.deepEqual(codes(lintFile(dir, 'lessons/0001-good.html')), []);
});

test('WARN_FIGURE_TEXT_NO_FILL: a fill on the text, an ancestor g or the svg silences it', () => {
  const dir = copyFixture();
  const good = readFileSync(join(dir, 'lessons', '0001-good.html'), 'utf8');
  const bare = good.replace(/ fill="currentColor"(?= x=)/g, '');
  const run = (h) => { writeFileSync(join(dir, 'lessons', '0001-good.html'), h); return lintFile(dir, 'lessons/0001-good.html'); };
  const f = run(bare);
  assert.deepEqual(codes(f), ['WARN_FIGURE_TEXT_NO_FILL']);
  assert.ok(f[0].warning);
  assert.deepEqual(codes(run(good)), []);
  assert.deepEqual(codes(run(bare.replace('<text ', '<g fill="currentColor"><text ').replace('<line ', '</g><line '))), []);
  assert.deepEqual(codes(run(bare.replace('<svg ', '<svg fill="currentColor" '))), []);
});

test('a lesson with no image and no svg text draws the findings it drew before (the good review lesson and a text-free figure)', () => {
  const dir = copyFixture();
  assert.deepEqual(lintFile(dir, 'lessons/0003-review-good.html'), []);
  const good = readFileSync(join(dir, 'lessons', '0001-good.html'), 'utf8');
  writeFileSync(join(dir, 'lessons', '0001-good.html'), good.replace(/<text[^]*?<\/text>/g, ''));
  assert.deepEqual(lintFile(dir, 'lessons/0001-good.html'), []);
});

test('LESSON_IMG_MISSING: an image file teach serve cannot read is missing too', (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores mode bits');
  const dir = copyFixture();
  imgLesson(dir, FIG());
  writeFileSync(join(dir, 'assets', 'locked.png'), 'x');
  chmodSync(join(dir, 'assets', 'locked.png'), 0o000);
  t.after(() => chmodSync(join(dir, 'assets', 'locked.png'), 0o644));
  assert.deepEqual(codes(imgLesson(dir, FIG('../assets/locked.png'), { png: false })), ['LESSON_IMG_MISSING']);
});

test('R10 repeated block names are errors in lessons and references', (t) => {
  const dir = copyFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const rel of ['lessons/0001-good.html', 'reference/good.html']) {
    assert.ok(!codes(lintFile(dir, rel)).includes('LESSON_BLOCK_REPEATED'));
    const file = join(dir, rel);
    writeFileSync(file, readFileSync(file, 'utf8') + '<div data-block="sources">again</div>');
    const found = lintFile(dir, rel).filter((f) => f.code === 'LESSON_BLOCK_REPEATED');
    assert.deepEqual(found, [{ code: 'LESSON_BLOCK_REPEATED', file: rel, message: 'block sources occurs 2 times', warning: false }]);
  }
});

function editLesson(t, rel) {
  const ws = realpathSync(copyFixture());
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const path = join(ws, rel);
  const html = readFileSync(path, 'utf8');
  const save = (text) => writeFileSync(path, text);
  // These tests add data-quiz scripts with no type, which a browser runs. The warning for a script
  // that is not the plugin's has its own tests, so it is left out of what they compare.
  return { ws, html, save, lint: () => lintFile(ws, rel).filter((finding) => finding.code !== 'WARN_LESSON_OWN_SCRIPT') };
}

function assertExtraQuiz(t, rel, insert, message) {
  const { html, save, lint } = editLesson(t, rel);
  const original = html.replace('You can ask Claude follow-up questions in the terminal where this course runs.', 'Ask a question.');
  save(original);
  const before = lint();
  assert.deepEqual(before, [{ code: 'LESSON_FOLLOWUP_MISSING', file: rel, message: 'followup block lacks: You can ask Claude follow-up questions in the terminal where this course runs.', warning: false }]);
  save(insert(original));
  const after = lint();
  assert.deepEqual(after.filter((f) => f.code === 'LESSON_QUIZ_SCRIPT_EXTRA'),
    [{ code: 'LESSON_QUIZ_SCRIPT_EXTRA', file: rel, message, warning: false }]);
  assert.deepEqual(after.filter((f) => f.code !== 'LESSON_QUIZ_SCRIPT_EXTRA'), before);
}

test('extra quiz script in the quiz block counts even as raw markup in a pre', (t) => {
  assertExtraQuiz(t, 'lessons/0001-good.html',
    (html) => html.replace('</script>', '</script><pre><script type="text/plain" data-quiz>not JSON</script></pre>'),
    'quiz block has 2 data-quiz scripts; the browser reads them all and the server reads at most one');
});

test('extra quiz script in the predict block counts without a type', (t) => {
  assertExtraQuiz(t, 'lessons/0005-diagnose-fx.html',
    (html) => html.replace('</script>', '</script><script data-quiz>{}</script>'),
    'predict block has 2 data-quiz scripts; the browser reads them all and the server reads at most one');
});

test('extra quiz script outside both blocks counts on a review lesson', (t) => {
  assertExtraQuiz(t, 'lessons/0003-review-good.html',
    (html) => html.replace('</body>', '<script DATA-QUIZ="" type="application/json">{"items":[]}</script></body>'),
    '1 data-quiz script(s) outside the quiz and predict blocks; the browser reads them and the server ignores them');
});

test('one quiz script in each of the quiz and predict blocks is allowed', (t) => {
  const { lint } = editLesson(t, 'lessons/0005-diagnose-fx.html');
  assert.deepEqual(lint(), []);
});

test('quiz scripts after an abruptly closed empty comment count', (t) => {
  assertExtraQuiz(t, 'lessons/0001-good.html',
    (html) => html.replace('<script type="application/json" data-quiz>', '<!--><script data-quiz></script>$&'),
    'quiz block has 2 data-quiz scripts; the browser reads them all and the server reads at most one');
});

test('quiz scripts after an apostrophe in an unquoted attribute count', (t) => {
  assertExtraQuiz(t, 'lessons/0001-good.html',
    (html) => html.replace('</script>', `</script><a href=it's>x</a><script data-quiz></script><p>it's here</p>`),
    'quiz block has 2 data-quiz scripts; the browser reads them all and the server reads at most one');
});

test('quiz scripts after the first angle bracket of HTML CDATA syntax count', (t) => {
  assertExtraQuiz(t, 'lessons/0001-good.html',
    (html) => html.replace('</script>', '</script><![CDATA[example ><script data-quiz></script>'),
    'quiz block has 2 data-quiz scripts; the browser reads them all and the server reads at most one');
});

test('MathML CDATA hides quiz script text until its closing delimiter', (t) => {
  assertExtraQuiz(t, 'lessons/0001-good.html',
    (html) => html.replace('</script>', '</script><math><mrow><![CDATA[example > <script data-quiz></script>]]></mrow></math><script data-quiz></script>'),
    'quiz block has 2 data-quiz scripts; the browser reads them all and the server reads at most one');
});

test('CDATA syntax in an HTML child of an SVG integration point ends at the first angle bracket', (t) => {
  assertExtraQuiz(t, 'lessons/0001-good.html',
    (html) => html.replace('</script>', '</script><svg><foreignObject><div><![CDATA[example ><script data-quiz></script>]]></div></foreignObject></svg>'),
    'quiz block has 2 data-quiz scripts; the browser reads them all and the server reads at most one');
});

test('CDATA directly inside an SVG title hides a closing title tag and quiz script text', (t) => {
  const { html, save, lint } = editLesson(t, 'lessons/0001-good.html');
  save(html.replace('</script>', '</script><svg><title><![CDATA[example > </title><script data-quiz></script>]]></title></svg>'));
  assert.deepEqual(lint(), []);
});

test('without a quiz or predict block two quiz scripts produce no extra-script finding', (t) => {
  const { html, save, lint } = editLesson(t, 'lessons/0001-good.html');
  save(html.replace(' data-block="quiz"', '').replace('</script>', '</script><script data-quiz></script>'));
  assert.deepEqual(lint().filter((f) => f.code === 'LESSON_QUIZ_SCRIPT_EXTRA'), []);
});

test('a quiz script with an incomplete opening tag does not count', (t) => {
  const { html, save, lint } = editLesson(t, 'lessons/0001-good.html');
  save(html + '<script data-quiz ');
  assert.deepEqual(lint(), []);
});

test('data-quiz-x is not a quiz script marker', (t) => {
  const { html, save, lint } = editLesson(t, 'lessons/0001-good.html');
  save(html.replace('</script>', '</script><script data-quiz-x></script>'));
  assert.deepEqual(lint(), []);
});

for (const [name, edit] of [
  ['an HTML comment', (html) => html.replace('</script>', '</script><!-- example > <script data-quiz></script> -->')],
  ['escaped pre text', (html) => html.replace('</script>', '</script><pre>&lt;script data-quiz&gt;&lt;/script&gt;</pre>')],
  ['a JSON string', (html) => html.replace('What does fx(7) return?', 'What does <script data-quiz> return?')],
  ['SVG CDATA', (html) => html.replace('</script>', '</script><svg><desc><![CDATA[example > <script data-quiz></script>]]></desc></svg>')],
]) {
  test(`script text in ${name} adds no quiz scripts`, (t) => {
    const { html, save, lint } = editLesson(t, 'lessons/0001-good.html');
    save(edit(html));
    assert.deepEqual(lint(), []);
  });
}

test('CLI teach lint prints the extra quiz script violation and exits 1', { timeout: 20000 }, (t) => {
  const { ws, html, save } = editLesson(t, 'lessons/0001-good.html');
  rmSync(join(ws, 'lessons', '0002-bad.html'));
  rmSync(join(ws, 'learning-records', '0003-legacy-frontmatter.md'));
  save(html.replace('</script>', '</script><script type="application/json" data-quiz>{"items":[]}</script>'));
  const r = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'teach', 'lint', '--vault', VAULT, ws], {
    cwd: ws, encoding: 'utf8', timeout: 15000, env: testEnv({ RESEARCH_VAULT_PATH: undefined }),
  });
  assert.ifError(r.error);
  assert.equal(r.status, 1);
  assert.deepEqual(r.stdout.split('\n').filter((line) => line.startsWith('LESSON_QUIZ_SCRIPT_EXTRA')),
    ['LESSON_QUIZ_SCRIPT_EXTRA  lessons/0001-good.html: quiz block has 2 data-quiz scripts; the browser reads them all and the server reads at most one']);
});

test('glossary id fragments containing brackets resolve literally', (t) => {
  const { ws, html, save, lint } = editLesson(t, 'lessons/0001-good.html');
  const glossary = join(ws, 'GLOSSARY.md');
  writeFileSync(glossary, '<span id="a[b]"></span>\n');
  save(html.replace('GLOSSARY.md#term', 'GLOSSARY.md#a[b]'));
  assert.deepEqual(lint(), []);
});

test('lessonUses treats a plus in a tracked term literally', () => {
  const html = '<section data-block="model"><p>a+b</p></section>';
  assert.deepEqual(lessonUses(html, ['a+b']), ['a+b']);
});

test('complete commands match brackets outside the withheld part literally', (t) => {
  const { html, save, lint } = editLesson(t, 'lessons/0004-tool-fxctl.html');
  save(html.replace('$ fxctl run 7', '$ fxctl [fx] run 7').replace('$ fxctl <mark', '$ fxctl [fx] <mark'));
  assert.deepEqual(lint(), []);
});

test('export rewrites the fixed followup sentence with whitespace runs and literal punctuation', () => {
  const html = '<p>You can ask Claude follow-up questions in the\n terminal where this course runs.</p><p>You can ask Claude follow-up questions in the terminal where this course runs!</p>';
  assert.equal(exportPage(html, 'index.html', { key: 'test', index: { lessons: [] }, year: 2026 }),
    '<p>You can ask your instructor follow-up questions.</p><p>You can ask Claude follow-up questions in the terminal where this course runs!</p>');
});

test('taughtTools ignores data-teaches inside a title and reads a real data-teaches', (t) => {
  const { ws, html, save } = editLesson(t, 'lessons/0004-tool-fxctl.html');
  save(html.replace('data-teaches="fxctl"', `title="example data-teaches='fxctl'"`));
  assert.deepEqual([...taughtTools(ws, '0004-tool-fxctl')], []);
  save(html);
  assert.deepEqual([...taughtTools(ws, '0004-tool-fxctl')], ['fxctl']);
});

test('taughtTools reads the real body after a commented body tag', (t) => {
  const { ws, html, save } = editLesson(t, 'lessons/0004-tool-fxctl.html');
  save(html.replace('<body ', '<!-- <body> --><body '));
  assert.deepEqual([...taughtTools(ws, '0004-tool-fxctl')], ['fxctl']);
});

test('taughtTools keeps an earlier declaration when a quoted value closes beyond an angle bracket', (t) => {
  const { ws, html, save } = editLesson(t, 'lessons/0004-tool-fxctl.html');
  save(html.replace('data-teaches="fxctl">', `data-teaches="fxctl" title="unfinished>later" t=it's>`));
  assert.deepEqual([...taughtTools(ws, '0004-tool-fxctl')], ['fxctl']);
});

test('lint ignores data-shape inside a title and reads a real data-shape', (t) => {
  const rel = 'lessons/0001-good.html';
  const { html, save, lint } = editLesson(t, rel);
  save(html.replace('<body ', `<body title="example data-shape='lab'" `));
  assert.deepEqual(lint(), []);
  save(html.replace('<body ', '<body data-shape="lab" '));
  assert.deepEqual(lint().filter((f) => f.code === 'LESSON_SHAPE_UNKNOWN'),
    [{ code: 'LESSON_SHAPE_UNKNOWN', file: rel, message: 'data-shape lab is not one of concept, tool, diagnose, project, task', warning: false }]);
});

test('lessonIndex ignores data-shape inside a title and reads a real data-shape', (t) => {
  const { ws, html, save } = editLesson(t, 'lessons/0004-tool-fxctl.html');
  const shape = () => lessonIndex(ws).lessons.find((lesson) => lesson.id === '0004-tool-fxctl').shape;
  save(html.replace('data-shape="tool"', `title="example data-shape='tool'"`));
  assert.equal(shape(), null);
  save(html);
  assert.equal(shape(), 'tool');
});

test('cast lint ignores data-cast inside a title and checks a real data-cast', (t) => {
  const rel = 'lessons/0004-tool-fxctl.html';
  const { html, save, lint } = editLesson(t, rel);
  save(html.replace('data-cast="../assets/fxctl.cast"', `title="example data-cast='../assets/missing.cast'"`));
  assert.deepEqual(lint(), []);
  save(html.replace('../assets/fxctl.cast', '../assets/missing.cast'));
  assert.deepEqual(lint(),
    [{ code: 'LESSON_CAST_MISSING', file: rel, message: 'replay 1: data-cast ../assets/missing.cast is no file under assets/ that teach serve returns', warning: false }]);
});

test('cast lint checks a replay after an apostrophe in an unquoted attribute', (t) => {
  const rel = 'lessons/0004-tool-fxctl.html';
  const { html, save, lint } = editLesson(t, rel);
  save(html.replace('<div data-cast="../assets/fxctl.cast">', `<div t=it's data-cast="../assets/missing.cast">`));
  assert.deepEqual(lint(),
    [{ code: 'LESSON_CAST_MISSING', file: rel, message: 'replay 1: data-cast ../assets/missing.cast is no file under assets/ that teach serve returns', warning: false }]);
});

test('parseLesson keeps the empty value of a quoted href', () => {
  assert.deepEqual(parseLesson('<a href=""></a><a href=unquoted></a>').links, ['']);
});

test('a glossary link strips the query before reading the fragment', (t) => {
  const { html, save, lint } = editLesson(t, 'reference/good.html');
  save(html + '<a href="../GLOSSARY.md#term?v=1">Glossary</a>');
  assert.deepEqual(lint(), []);
});

test('lessonUses omits a string why from prose', () => {
  const html = '<script data-quiz type="application/json">{"items":[{"options":[],"why":"xy"}]}</script>';
  assert.deepEqual(lessonUses(html, ['xy', 'x y']), []);
});

test('lessonUses finds a term only in a quiz explanation list', () => {
  const html = '<script data-quiz type="application/json">{"items":[{"q":"Which is right?","options":["42","13","49"],"why":["Use multiplication.","This adds.","This squares."]}]}</script>';
  assert.deepEqual(lessonUses(html, ['multiplication']), ['multiplication']);
});

test('quiz lint requires every option to be non-empty text', (t) => {
  const { html, save, lint } = editLesson(t, 'lessons/0001-good.html');
  save(html.replace('["42", "13", "49"]', '["42", " ", "49"]'));
  assert.deepEqual(codes(lint()), ['QUIZ_OPTION_COUNT']);
  save(html.replace('["42", "13", "49"]', '["42", 13, "49"]'));
  assert.deepEqual(codes(lint()), ['QUIZ_OPTION_COUNT']);
});

test('quiz lint rejects a correct index equal to the option count', (t) => {
  const { html, save, lint } = editLesson(t, 'lessons/0001-good.html');
  save(html.replace('"correct": 0', '"correct": 3'));
  assert.deepEqual(codes(lint()), ['QUIZ_CORRECT_RANGE']);
});

test('missionFloor strips backticks from a known term', (t) => {
  const dir = labWs({ 'MISSION.md': '## Known terms\n- `Function`\n' });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(missionFloor(dir).knownTerms, new Set(['function']));
});

const numericQuizWhy = (html) => html.replace(/"why": \["Seven times six is 42\."[^\n]*\]/, '"why": 1');

test('lintLesson reports the quiz item whose why is a number', (t) => {
  const { html, save, lint } = editLesson(t, 'lessons/0001-good.html');
  save(numericQuizWhy(html));
  assert.deepEqual(lint(), [
    { code: 'QUIZ_WHY_MISSING', file: 'lessons/0001-good.html', message: 'item 0 needs one non-empty why per option', warning: false },
  ]);
});

test('lessonUses reads quiz prose when an item has a numeric why', () => {
  const html = numericQuizWhy(readFileSync(join(FIX, 'lessons', '0001-good.html'), 'utf8'));
  assert.deepEqual(lessonUses(html, ['adds six to the value', 'seven times six', 'sextuple']), ['adds six to the value']);
});

test('CLI teach lint names the quiz item with a numeric why and exits 1', { timeout: 20000 }, (t) => {
  const { ws, html, save } = editLesson(t, 'lessons/0001-good.html');
  rmSync(join(ws, 'lessons', '0002-bad.html'));
  rmSync(join(ws, 'learning-records', '0003-legacy-frontmatter.md'));
  save(numericQuizWhy(html));
  const r = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'teach', 'lint', '--vault', VAULT, ws], {
    cwd: ws, encoding: 'utf8', timeout: 15000, env: testEnv({ RESEARCH_VAULT_PATH: undefined }),
  });
  assert.ifError(r.error);
  assert.equal(r.status, 1);
  assert.deepEqual(r.stdout.split('\n').filter((line) => line.startsWith('QUIZ_WHY_MISSING')),
    ['QUIZ_WHY_MISSING  lessons/0001-good.html: item 0 needs one non-empty why per option']);
});

test('CLI teach path edges exits 0 when a built lesson has a numeric why', { timeout: 20000 }, (t) => {
  const { ws, html, save } = editLesson(t, 'lessons/0001-good.html');
  save(numericQuizWhy(html));
  const r = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'teach', 'path', 'edges', ws], {
    cwd: ws, encoding: 'utf8', timeout: 15000, env: testEnv({ RESEARCH_VAULT_PATH: undefined }),
  });
  assert.ifError(r.error);
  assert.equal(r.status, 0);
});

test('lintLesson reports a complete block with the withheld mark only inside an attribute', (t) => {
  const { html, save, lint } = editLesson(t, 'lessons/0004-tool-fxctl.html');
  save(html.replace('<pre><code>$ fxctl <mark aria-label="withheld">____</mark> 7</code></pre>',
    `<pre><span title="<mark aria-label='withheld'>___</mark>">x</span></pre>`));
  assert.deepEqual(lint(), [{
    code: 'LESSON_COMPLETE_NOT_WORKED', file: 'lessons/0004-tool-fxctl.html',
    message: 'complete block has no <pre> command with <mark aria-label="withheld">', warning: false,
  }]);
});

test('lintStore uses an array-valued type as its folder key', (t) => {
  const dir = labWs({
    'learning-records/0001-own.md': '---\ntype: [learning-record]\n---\n',
    'learning-records/0002-other.md': '---\ntype: [attempt]\n---\n',
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(lintStore(dir, ctxFor(dir)).filter((f) => f.code === 'TYPE_FOLDER'), [
    { code: 'TYPE_FOLDER', file: 'learning-records/0002-other.md', message: 'type attempt in folder learning-records', warning: false },
  ]);
});

test('lintStore ignores an inherited constructor folder', (t) => {
  const dir = labWs({ 'learning-records/0001-constructor.md': '---\ntype: constructor\n---\n' });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const withInheritedFolder = { ...teachSchema, taxonomy: { ...teachSchema.taxonomy,
    type_folder: Object.create({ constructor: 'learning-records' }),
  } };
  const findings = lintStore(dir, ctxFor(dir, { teachSchema: withInheritedFolder }));
  assert.deepEqual(findings.filter((f) => f.code === 'TYPE_FOLDER').map((f) => f.file), ['learning-records/0001-constructor.md']);
});

test('lintStore reports the frontmatter parser message', (t) => {
  const dir = labWs({ 'learning-records/0001-broken.md': '---\ntitle: Unclosed\n' });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const findings = lintStore(dir, ctxFor(dir));
  assert.equal(findings.find((f) => f.code === 'PARSE')?.message, 'missing or malformed frontmatter');
});

test('a checked task matches the requirement text across whitespace', (t) => {
  const dir = checkedTask();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  editTask(dir, 'evidence/0001/requirements.json', 'holds the word hello.', 'holds  the word hello.');
  assert.deepEqual(lintFile(dir, TASK_LESSON), []);
});

test('lintLesson matches an introduced term to a mixed-case definition', (t) => {
  const { html, save, lint } = editLesson(t, 'lessons/0001-good.html');
  save(html.replace('<dfn>fx</dfn>', '<dfn>Fx</dfn>'));
  assert.deepEqual(lint(), []);
});

test('a checker assignment with a file redirect warns even without a command word', (t) => {
  const dir = checkedTask();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'evidence', '0001', 'check.sh'), 'DEST=>out\n');
  assert.deepEqual(lintFile(dir, TASK_LESSON), [
    { code: 'WARN_TASK_CHECK_MUTATES', file: TASK_LESSON, message: 'check.sh line 1: >', warning: true },
  ]);
});

test('a README evidence link keeps its target before the query and fragment', (t) => {
  const dir = labWs({
    'README.md': '[Plan](evidence?v=1#top)\n',
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(lintWorkspace(dir, ctxFor(dir)).filter((f) => f.code === 'WARN_README_EVIDENCE_LINK'), [
    { code: 'WARN_README_EVIDENCE_LINK', file: 'README.md', message: 'links evidence?v=1#top, which is under evidence/ and for the author', warning: true },
  ]);
});

test('README section names match case-insensitively', (t) => {
  const dir = labWs({
    'README.md': '## what this is for\n## Before you start\n## How to take it\n## Lesson map\n## Labs\n',
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(lintWorkspace(dir, ctxFor(dir)), []);
});

test('SVG overflow uses the numeric prefix of a label position', (t) => {
  const dir = labWs({
    'reference/figure.html': '<figure><svg viewBox="0 0 20 30" role="img" aria-label="A figure">' +
      '<text x="10px" y="10" font-size="14" fill="currentColor">ab</text></svg></figure>',
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(lintFile(dir, 'reference/figure.html').filter((f) => f.code === 'WARN_FIGURE_TEXT_OVERFLOW'), [
    { code: 'WARN_FIGURE_TEXT_OVERFLOW', file: 'reference/figure.html', warning: true,
      message: 'figure 1: 1 label(s) estimated wider than the shape holding them ("ab"); widen the box, shorten the label or break the line' },
  ]);
});

test('an uncovered term hit keeps its manifest type and non-null title', () => {
  const result = pathCandidates({
    lines: [], floor: { knownTerms: null, newTerms: new Set(['odd']) }, cites: [], topics: ['fx'],
    manifest: { entries: [{ id: 'a', type: false, title: 0, topics: ['fx'], summary: 'odd' }], edges: [] },
  });
  assert.deepEqual(result.uncovered, [
    { term: 'odd', hits: [{ id: 'a', type: false, title: 0, queries: ['search --topic fx --text "odd"'] }] },
  ]);
});

test('pathCandidates expands topic aliases in the pool', () => {
  const result = pathCandidates({
    lines: [], floor: { knownTerms: null, newTerms: null }, cites: [], topics: ['short'],
    aliases: { short: 'canonical' },
    manifest: { entries: [{ id: 'a', topics: ['short'] }], edges: [] },
  });
  assert.deepEqual(result.poolTopics, [['canonical', 1]]);
});

test('pathCandidates uses the first pool topic for a term query', () => {
  const result = pathCandidates({
    lines: [], floor: { knownTerms: null, newTerms: new Set(['needle']) }, cites: [], topics: ['alpha', 'beta'],
    manifest: { entries: [{ id: 'a', title: 'Needle', topics: ['beta', 'alpha'] }], edges: [] },
  });
  assert.deepEqual(result.uncovered[0].hits[0].queries, ['search --topic alpha --text "needle"']);
});

test('pathCandidates keeps all pool topics for an entry', () => {
  const result = pathCandidates({
    lines: [], floor: { knownTerms: null, newTerms: null }, cites: [], topics: ['alpha', 'beta'],
    manifest: { entries: [{ id: 'a', topics: ['alpha', 'beta'] }], edges: [] },
  });
  assert.deepEqual(result.noLine[0].queries, ['search --topic alpha', 'search --topic beta']);
});

test('pathCandidates merges uncited and linked reasons for an entry', () => {
  const result = pathCandidates({
    lines: [], floor: { knownTerms: null, newTerms: null }, cites: ['source'], topics: ['alpha'],
    manifest: { entries: [{ id: 'source', topics: [] }, { id: 'note', type: 'note', topics: ['alpha'] }],
      edges: [{ from: 'note', rel: 'sources', to: 'source' }] },
  });
  assert.deepEqual(result.noLine[0].reasons, ['uncited', 'linked']);
});

// A script in a served page can use the terminal and lab routes, so lint names every one that is not the plugin's.
const ownScript = (dir, rel = 'lessons/0001-good.html') => lintFile(dir, rel).filter((finding) => finding.code === 'WARN_LESSON_OWN_SCRIPT').map((finding) => finding.message);
const OWN_SCRIPT_TAIL = '; read it before you serve this page with --terminal or --labs';
const addToPage = (dir, markup, rel = 'lessons/0001-good.html') => {
  const page = readFileSync(join(dir, rel), 'utf8');
  assert.ok(page.includes('</body>'));
  writeFileSync(join(dir, rel), page.replace('</body>', `${markup}\n</body>`));
};

test('teach lint warns on a quiz.js in the workspace that is not the plugin\'s shipped copy, and not on the shipped copy', () => {
  const dir = copyFixture();
  assert.deepEqual(ownScript(dir), [], 'data blocks and a script file the workspace does not hold are not flagged');
  mkdirSync(join(dir, 'assets'), { recursive: true });
  const shipped = readFileSync(join(REPO_ROOT, 'skills', 'research-teach', 'assets', 'quiz.js'));
  writeFileSync(join(dir, 'assets', 'quiz.js'), shipped);
  assert.deepEqual(ownScript(dir), []);
  writeFileSync(join(dir, 'assets', 'quiz.js'), shipped + '\n// changed\n');
  assert.deepEqual(ownScript(dir), [`script ../assets/quiz.js is not the plugin's shipped copy${OWN_SCRIPT_TAIL}`]);
});

test('teach lint warns on an inline script and on a script loaded from another address', () => {
  const dir = copyFixture();
  addToPage(dir, '<script>fetch("/term/stream")</script>\n<script type="module" src="https://x.example/a.js"></script>');
  assert.deepEqual(ownScript(dir), [
    `an inline script${OWN_SCRIPT_TAIL}`,
    `script https://x.example/a.js is loaded from another address${OWN_SCRIPT_TAIL}`,
  ]);
});

test('teach lint warns on event-handler attributes in a lesson page', () => {
  const dir = copyFixture();
  addToPage(dir, '<p onclick="go()" title="an onload= in a value is not one">x</p>\n<img src="x.png" alt="" onerror="go()">');
  assert.deepEqual(ownScript(dir), [`2 event-handler attribute(s), the first onclick on <p>${OWN_SCRIPT_TAIL}`]);
});

for (const [what, markup, expected] of [
  ['an older JavaScript type value', '<script type="text/x-javascript">go()</script>', ['an inline script']],
  ['a base element', '<base href="https://x.example/">', ['a <base> element, which changes where the page loads its scripts from']],
  ['a javascript: address', '<a href=" javascript:go()">x</a>', ['1 javascript: address(es), the first href on <a>']],
  ['an iframe with srcdoc', '<iframe srcdoc="&lt;script&gt;go()&lt;/script&gt;"></iframe>', ['an <iframe> with srcdoc, whose markup can hold a script']],
]) {
  test(`teach lint warns on ${what} in a lesson page`, () => {
    const dir = copyFixture();
    addToPage(dir, markup);
    assert.deepEqual(ownScript(dir), expected.map((message) => message + OWN_SCRIPT_TAIL));
  });
}

test('teach lint names a script path that leaves the workspace whether or not a file is there, and names a repeated script once', () => {
  const dir = copyFixture();
  const outside = mkdtempSync(join(tmpdir(), 'rv-lesson-outside-'));
  const there = '../assets/%2e%2e/%2e%2e/' + outside.split('/').pop() + '/there.js';
  const absent = '../assets/%2e%2e/%2e%2e/' + outside.split('/').pop() + '/absent.js';
  writeFileSync(join(outside, 'there.js'), 'x');
  addToPage(dir, `<script src="${there}"></script>\n<script src="${absent}"></script>\n<script src="${there}"></script>`);
  assert.deepEqual(ownScript(dir), [there, absent].map((src) => `script ${src} is not the plugin's shipped copy${OWN_SCRIPT_TAIL}`));
});

test('teach lint names a workspace script that is a link to a place outside, whether or not a file is there', () => {
  const dir = copyFixture();
  const outside = mkdtempSync(join(tmpdir(), 'rv-lesson-outside-'));
  writeFileSync(join(outside, 'there.js'), 'x');
  mkdirSync(join(dir, 'assets'), { recursive: true });
  symlinkSync(join(outside, 'there.js'), join(dir, 'assets', 'l1.js'));
  symlinkSync(join(outside, 'absent.js'), join(dir, 'assets', 'l2.js'));
  addToPage(dir, '<script src="../assets/l1.js"></script>\n<script src="../assets/l2.js"></script>');
  assert.deepEqual(ownScript(dir), ['../assets/l1.js', '../assets/l2.js'].map((src) => `script ${src} is not the plugin's shipped copy${OWN_SCRIPT_TAIL}`));
});

test('teach lint names one script once when a page repeats it with different query strings or spellings of its path', () => {
  const dir = copyFixture();
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'assets', 'own.js'), 'x');
  addToPage(dir, ['../assets/own.js?1', '../assets/own.js?2', '../assets/./own.js', '../assets/x/../own.js'].map((src) => `<script src="${src}"></script>`).join('\n'));
  assert.deepEqual(ownScript(dir), [`script ../assets/own.js is not the plugin's shipped copy${OWN_SCRIPT_TAIL}`]);
});

test('teach lint warns on a javascript: address written with character references, a tab or an object element', () => {
  const dir = copyFixture();
  addToPage(dir, '<a href="&#106;avascript:go()">a</a>\n<a href="java&#x09;script:go()">b</a>\n<a href="java\tscript:go()">c</a>\n<object data="javascript:go()"></object>');
  assert.deepEqual(ownScript(dir), [`4 javascript: address(es), the first href on <a>${OWN_SCRIPT_TAIL}`]);
});


const TOOL_LESSON = 'lessons/0004-tool-fxctl.html';
const DEPTH_FORMS = 'is not "Depth: <value>" with one of: tasks first, do it unaided, quizzes, explain it with a diagram, apply it to a case, reading';
const missionPrefFindings = (t, constraints) => {
  const dir = readingFixture(t);
  writeFileSync(join(dir, 'MISSION.md'), `## Constraints\n${constraints}`);
  return lintWorkspace(dir, ctxFor(dir)).filter((finding) => finding.code === 'MISSION_PREF_INVALID');
};

test('lintWorkspace reports a Depth: bullet whose value is not a kind of course', (t) => {
  assert.deepEqual(missionPrefFindings(t, '- Depth: read and discuss\n'), [{
    code: 'MISSION_PREF_INVALID', file: 'MISSION.md', message: `line 2: "Depth: read and discuss" ${DEPTH_FORMS}`, warning: false,
  }]);
});

test('lintWorkspace reports a depth bullet whose key is in another letter case', (t) => {
  assert.deepEqual(missionPrefFindings(t, '- depth: reading\n'), [{
    code: 'MISSION_PREF_INVALID', file: 'MISSION.md', message: `line 2: "depth: reading" ${DEPTH_FORMS}`, warning: false,
  }]);
});

test('lintLesson reports middle blocks that are not in the order of the shape', (t) => {
  const { html, save, lint } = editLesson(t, TOOL_LESSON);
  const complete = /<section data-block="complete"[^]*?<\/section>\n\n/;
  save(html.replace(complete, '').replace(/<section data-block="step"[^]*?<\/section>\n\n/, `$&${html.match(complete)[0]}`));
  assert.deepEqual(lint(), [{
    code: 'LESSON_BLOCK_ORDER', file: TOOL_LESSON,
    message: 'blocks model, example, step, complete are not in the order of shape tool: model, example, complete, step', warning: true,
  }]);
});

test('a closed details is LESSON_CONTENT_CLOSED, a violation in drafts and a warning in lessons', (t) => {
  const { ws, html, save } = editLesson(t, TOOL_LESSON);
  save(html.replace('<p>Run fx on 7 through fxctl:</p>', '$&<details><summary>More</summary><p>More.</p></details>'));
  const closed = (page) => lintFile(ws, page).filter(({ code }) => code === 'LESSON_CONTENT_CLOSED');
  const message = '<details> is closed; content must be in the open (only a task\'s solution, a hint for one of its requirement ids and the model answer inside a connect block may be closed). Keeping teaching text open is the owner\'s rule.';
  assert.deepEqual(closed(TOOL_LESSON), [{ code: 'LESSON_CONTENT_CLOSED', file: TOOL_LESSON, message, warning: true }]);
  const draft = TOOL_LESSON.replace('lessons/', 'drafts/');
  mkdirSync(join(ws, 'drafts'));
  renameSync(join(ws, TOOL_LESSON), join(ws, draft));
  assert.deepEqual(closed(draft), [{ code: 'LESSON_CONTENT_CLOSED', file: draft, message, warning: false }]);
});

test('lintLesson reports an element with the hidden attribute in a reference page', (t) => {
  const { html, save, lint } = editLesson(t, 'reference/good.html');
  save(html.replace('</body>', '<p hidden>More.</p></body>'));
  assert.deepEqual(lint(), [{
    code: 'LESSON_CONTENT_CLOSED', file: 'reference/good.html', message: '<p> has the hidden attribute; content must be in the open. Keeping teaching text open is the owner\'s rule.', warning: true,
  }]);
});

test('a closed task hint is exempt from LESSON_CONTENT_CLOSED only for a requirement id', (t) => {
  const dir = taskShapeFixture(t, (html) => html.replace('</details>\n</section>', '</details>\n<details data-hint="extra"><summary>More</summary><p>More.</p></details>\n</section>'));
  assert.deepEqual(lintFile(dir, TASK_SHAPE_LESSON).filter(({ code }) => code === 'LESSON_CONTENT_CLOSED').map(({ message }) => message),
    ['<details> is closed; content must be in the open (only a task\'s solution, a hint for one of its requirement ids and the model answer inside a connect block may be closed). Keeping teaching text open is the owner\'s rule.']);
});

test('lintLesson warns for a complete block with no output after its command', (t) => {
  const { html, save, lint } = editLesson(t, TOOL_LESSON);
  save(html.replace('<pre><code>42</code></pre>\n', ''));
  assert.deepEqual(lint(), [{
    code: 'WARN_COMPLETE_NO_OUTPUT', file: TOOL_LESSON, message: 'complete block has no output <pre> after its command <pre>; show the expected output unless the command prints nothing', warning: true,
  }]);
});

test('lintLesson warns for an example command with no output line', (t) => {
  const { html, save, lint } = editLesson(t, TOOL_LESSON);
  save(html.replace('$ fxctl run 7\n42\n', '$ fxctl run 7\n'));
  assert.deepEqual(lint(), [{
    code: 'WARN_EXAMPLE_NO_OUTPUT', file: TOOL_LESSON, message: 'example <pre> "$ fxctl run 7" has no output line; show the output unless the command prints nothing', warning: true,
  }]);
});

test('lintLesson reports a step command that starts with a prompt', (t) => {
  const { html, save, lint } = editLesson(t, TOOL_LESSON);
  save(html.replace('<pre><code>fxctl run 3', '<pre><code>$ fxctl run 3'));
  assert.deepEqual(lint(), [{
    code: 'LESSON_STEP_PROMPT', file: TOOL_LESSON, message: 'step line "$ fxctl run 3" starts with the prompt "$ "; state the command without it', warning: true,
  }]);
});

test('the tool rule reads a step command after its prompt', (t) => {
  const { html, save, lint } = editLesson(t, TOOL_LESSON);
  save(html.replace('<pre><code>fxctl run 3', '<pre><code>$ jq . out.json'));
  assert.deepEqual(lint().filter(({ code }) => code === 'LESSON_TOOL_NOT_INTRODUCED').map(({ message }) => message),
    ['step runs jq, which is neither in MISSION.md "Known tools" nor taught by this or an earlier lesson (data-teaches)']);
});

// Stage C, P10: an <h3> among the paragraphs of model, fact and debrief is allowed.
test('an <h3> heading among the paragraphs of model, fact and debrief draws no finding', (t) => {
  const dir = taskShapeFixture(t, (html) => html
    .replace('<section data-block="model" aria-label="the model">\n', '$&<h3>One input, one output</h3>\n')
    .replace('<section data-block="debrief" aria-label="what you saw">\n', '$&<h3>Why both files agree</h3>\n'));
  assert.deepEqual(lintFile(dir, TASK_SHAPE_LESSON), []);
  const good = join(dir, 'lessons/0001-good.html');
  writeFileSync(good, readFileSync(good, 'utf8').replace('<section data-block="fact" aria-label="the facts">\n', '$&<h3>The body</h3>\n').replace('<p>Called with 7', '<h3>One call</h3>\n$&'));
  assert.deepEqual(lintFile(dir, 'lessons/0001-good.html'), []);
});

// Stage C, P10: a heading is prose, so the term rule reads it.
test('the term rule reads an <h3> heading in a fact block as prose', (t) => {
  const dir = copyFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const good = join(dir, 'lessons/0001-good.html');
  writeFileSync(good, readFileSync(good, 'utf8').replace('<p>Called with 7', '<h3>The sextuple</h3>\n$&'));
  assert.deepEqual(lintFile(dir, 'lessons/0001-good.html').map(({ code, message }) => `${code} ${message}`),
    ['LESSON_TERM_NOT_INTRODUCED uses the term "sextuple" before this or an earlier lesson introduces it (data-introduces) and it is not in the Floor\'s known terms; introduce it here (data-introduces and PATH.md terms) or reword']);
});

// Stage C, P17: the marker that gives a task command its Copy button on the served page.
test('a task command marked <code data-command> draws no finding', (t) => {
  const dir = taskShapeFixture(t, (html) => html.replace('<code>evidence/0007/setup.sh</code>', '<code data-command>evidence/0007/setup.sh</code>').replace('<code>./check 7</code>', '<code data-command>./check 7</code>'));
  assert.deepEqual(lintFile(dir, TASK_SHAPE_LESSON), []);
});

// Stage D: the mastery chain. Each test writes the mission's Proof section and the path's serves: fields it needs,
// in place of the fixture's own.
const SUCCESS_CODES = ['WARN_SUCCESS_UNSERVED', 'WARN_PATH_SERVES_UNKNOWN', 'WARN_PROOF_MISSING', 'WARN_PROOF_LEVEL', 'WARN_PROOF_UNPROVABLE'];
function masteryFindings(t, { proof = '', serves = {} } = {}) {
  const dir = copyFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'MISSION.md'), readFileSync(join(dir, 'MISSION.md'), 'utf8').replace('\n## Proof\n- 1: explain\n- 2: apply\n', '') + proof);
  const path = readFileSync(join(dir, 'PATH.md'), 'utf8').replace(/ \| serves: [\d, ]+$/gm, '').replace(/^(\d+)\. .*$/gm, (line, n) => (serves[n] ? `${line} | serves: ${serves[n]}` : line));
  writeFileSync(join(dir, 'PATH.md'), path);
  return lintWorkspace(dir, ctxFor(dir)).filter(({ code }) => SUCCESS_CODES.includes(code));
}
const BOTH_SERVED = { 1: '1', 8: '2' };

// P7
test('lintWorkspace warns for a success line that no path line serves', (t) => {
  assert.deepEqual(masteryFindings(t, { proof: '\n## Proof\n- 1: explain\n- 2: explain\n', serves: { 1: '1' } }), [{
    code: 'WARN_SUCCESS_UNSERVED', file: 'PATH.md', message: 'success line 2 of MISSION.md is served by no path line; add "serves: 2" to the line whose lesson proves it', warning: true,
  }]);
});

test('lintWorkspace warns for a serves value that names no success line', (t) => {
  assert.deepEqual(masteryFindings(t, { proof: '\n## Proof\n- 1: explain\n- 2: explain\n', serves: { ...BOTH_SERVED, 7: '3' } }), [{
    code: 'WARN_PATH_SERVES_UNKNOWN', file: 'PATH.md', message: 'line 7 serves: 3 names no success line of MISSION.md', warning: true,
  }]);
});

// P19
test('lintWorkspace warns once for a mission with success lines and no Proof section', (t) => {
  assert.deepEqual(masteryFindings(t, { serves: BOTH_SERVED }), [{
    code: 'WARN_PROOF_MISSING', file: 'MISSION.md', message: 'MISSION.md has no "Proof" section; add one with a level for each success line (MISSION-FORMAT.md)', warning: true,
  }]);
});

test('lintWorkspace warns for each success line without a level in the Proof section', (t) => {
  assert.deepEqual(masteryFindings(t, { proof: '\n## Proof\n- 1: explain\n', serves: BOTH_SERVED }), [{
    code: 'WARN_PROOF_MISSING', file: 'MISSION.md', message: 'success line 2 has no level in the Proof section', warning: true,
  }]);
});

test('lintWorkspace warns for a Proof level that is none of explain, apply and do', (t) => {
  assert.deepEqual(masteryFindings(t, { proof: '\n## Proof\n- 1: explain\n- 2: master\n', serves: BOTH_SERVED }), [{
    code: 'WARN_PROOF_LEVEL', file: 'MISSION.md', message: 'line 27: "2: master" is not "<n>: <level>" with the number of a success line and one of: explain, apply, do', warning: true,
  }]);
});

test('lintWorkspace warns for a success line that no built lesson can prove at its level', (t) => {
  // Line 8's lesson holds a quiz and no checked task: it can prove explain and apply, and not do.
  assert.deepEqual(masteryFindings(t, { proof: '\n## Proof\n- 1: apply\n- 2: do\n', serves: BOTH_SERVED }), [{
    code: 'WARN_PROOF_UNPROVABLE', file: 'MISSION.md', message: 'success line 2 (do): no built lesson whose path line serves it holds a checked task', warning: true,
  }]);
});

// P11
const DIAGNOSE_LESSON = 'lessons/0005-diagnose-fx.html';
const quizTests = ({ code }) => code.startsWith('WARN_QUIZ_TESTS_');
test('lintLesson warns for the quiz items with no tests in a shape that requires a quiz', (t) => {
  const { html, save, lint } = editLesson(t, DIAGNOSE_LESSON);
  save(html.replaceAll('"tests": "fact:0", ', ''));
  assert.deepEqual(lint().filter(quizTests), [{
    code: 'WARN_QUIZ_TESTS_MISSING', file: DIAGNOSE_LESSON, message: 'quiz items 0, 1, 2 have no "tests" naming the fact paragraph each tests ("tests": "fact:N")', warning: true,
  }]);
});

test('lintLesson warns for a quiz item whose tests names no paragraph of the fact block', (t) => {
  const { html, save, lint } = editLesson(t, DIAGNOSE_LESSON);
  save(html.replace('"options": ["12", "66", "78"], "tests": "fact:0"', '"options": ["12", "66", "78"], "tests": "fact:9"'));
  assert.deepEqual(lint().filter(quizTests), [{
    code: 'WARN_QUIZ_TESTS_UNKNOWN', file: DIAGNOSE_LESSON, message: `quiz item 1 tests "fact:9", which names no paragraph of the fact block (2 paragraphs, counted from fact:0)`, warning: true,
  }]);
});

// P20
const CONNECT = '<section data-block="connect" aria-label="say it back">\n<p>Type your answer to Claude Code in the terminal, in a few sentences: how does fx relate to a function?</p>\n';
const ANSWER = '<details data-answer><summary>A model answer</summary><p>fx is a function of one input. <a data-cite="2026-01-01-fx-doc">[1]</a></p></details>\n';
const withConnect = (html, inner) => html.replace('<section data-block="sources"', `${CONNECT}${inner}</section>\n\n$&`);

test('a closed model answer is exempt from LESSON_CONTENT_CLOSED inside a connect block and nowhere else', (t) => {
  const { html, save, lint } = editLesson(t, 'lessons/0001-good.html');
  save(withConnect(html, ANSWER));
  assert.deepEqual(lint(), []);
  save(withConnect(html, ANSWER).replace('<section data-block="sources"', `${ANSWER}$&`));
  assert.deepEqual(lint().map(({ code, message }) => `${code} ${message}`),
    ['LESSON_CONTENT_CLOSED <details> is closed; content must be in the open (only a task\'s solution, a hint for one of its requirement ids and the model answer inside a connect block may be closed). Keeping teaching text open is the owner\'s rule.']);
});

test('lintLesson warns for a connect block with no model answer', (t) => {
  const { html, save, lint } = editLesson(t, 'lessons/0001-good.html');
  save(withConnect(html, ''));
  assert.deepEqual(lint(), [{
    code: 'WARN_CONNECT_NO_ANSWER', file: 'lessons/0001-good.html', message: 'connect block has no closed <details data-answer> holding a model answer with a citation', warning: true,
  }]);
});

// Stage E (P1): the Inventory part of a shaped lesson's plan. The fixture's lesson 0005 is on PATH.md line 8,
// lesson 0004 on line 7, and line 4 has no lesson.
const INVENTORY_LESSON = '0005-diagnose-fx';
const HELD_LINE = '- I1 | 2026-01-01-fx-snippet | fact | fx returns its argument multiplied by six. | here';
const EDGE = '2026-01-01-fx-doc | edge | fx(0) prints 0.';
function inventoryFixture(t, lines, { number = '0005', draft = [] } = {}) {
  const dir = copyFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  setInventory(dir, number, lines);
  mkdirSync(join(dir, 'drafts'));
  for (const id of draft) renameSync(join(dir, 'lessons', `${id}.html`), join(dir, 'drafts', `${id}.html`));
  return dir;
}
function setInventory(dir, number, lines) {
  const plan = join(dir, 'evidence', number, 'PLAN.md');
  writeFileSync(plan, readFileSync(plan, 'utf8').replace(/\n## Inventory\n[\s\S]*$/, lines === null ? '' : `\n## Inventory\n${lines.join('\n')}\n`));
}
const inventoryFindings = (findings) => findings.filter(({ code }) => code === 'LESSON_PLAN_NO_INVENTORY' || code.startsWith('LESSON_INVENTORY_'))
  .map(({ code, file, message, warning }) => `${warning ? 'warning ' : ''}${code} ${file}: ${message}`);

test('a shaped draft whose plan has no Inventory part draws LESSON_PLAN_NO_INVENTORY', (t) => {
  const dir = inventoryFixture(t, null, { draft: [INVENTORY_LESSON] });
  assert.deepEqual(inventoryFindings(lintFile(dir, `drafts/${INVENTORY_LESSON}.html`)),
    [`LESSON_PLAN_NO_INVENTORY drafts/${INVENTORY_LESSON}.html: evidence/0005/PLAN.md has no Inventory part`]);
});

test('a published lesson whose plan has no Inventory part draws LESSON_PLAN_NO_INVENTORY as a warning', (t) => {
  const dir = inventoryFixture(t, null);
  assert.deepEqual(inventoryFindings(lintFile(dir, `lessons/${INVENTORY_LESSON}.html`)),
    [`warning LESSON_PLAN_NO_INVENTORY lessons/${INVENTORY_LESSON}.html: evidence/0005/PLAN.md has no Inventory part`]);
});

for (const [name, line, why] of [
  ['an unknown kind', '- I2 | 2026-01-01-fx-doc | trivia | fx(0) prints 0. | here', 'the kind "trivia" is not fact, step, edge or caveat'],
  ['an unknown mark', `- I2 | ${EDGE} | later`, 'the mark "later" is not here, line N, held: <what> or out of scope: <bullet>'],
  ['a missing field', '- I2 | 2026-01-01-fx-doc | edge | here', 'it needs five fields: I<n> | <note id> | fact|step|edge|caveat | <the item> | <mark>'],
  ['a repeated id', `- I1 | ${EDGE} | here`, 'I1 is given twice'],
]) {
  test(`an inventory line with ${name} draws one LESSON_INVENTORY_LINE naming the line`, (t) => {
    const dir = inventoryFixture(t, [HELD_LINE, line], { draft: [INVENTORY_LESSON] });
    assert.deepEqual(inventoryFindings(lintFile(dir, `drafts/${INVENTORY_LESSON}.html`)),
      [`LESSON_INVENTORY_LINE drafts/${INVENTORY_LESSON}.html: evidence/0005/PLAN.md inventory line "${line}": ${why}`]);
  });
}

test('an inventory mark line N that names no line of PATH.md draws LESSON_INVENTORY_NO_LINE', (t) => {
  const dir = inventoryFixture(t, [HELD_LINE, `- I2 | ${EDGE} | line 12`], { draft: [INVENTORY_LESSON] });
  assert.deepEqual(inventoryFindings(lintFile(dir, `drafts/${INVENTORY_LESSON}.html`)),
    [`LESSON_INVENTORY_NO_LINE drafts/${INVENTORY_LESSON}.html: evidence/0005/PLAN.md marks I2 line 12, and PATH.md has no line 12`]);
});

const OWED = 'evidence/0004/PLAN.md does not carry I2 of lesson 0005 as here: line 7\'s lesson 0004-tool-fxctl owes "fx(0) prints 0." (2026-01-01-fx-doc)';

test('an item marked line N that the draft built for line N does not carry draws LESSON_INVENTORY_OWED on that draft', (t) => {
  const dir = inventoryFixture(t, [HELD_LINE, `- I2 | ${EDGE} | line 7`], { draft: ['0004-tool-fxctl'] });
  assert.deepEqual(inventoryFindings(lintWorkspace(dir, ctxFor(dir))), [`LESSON_INVENTORY_OWED drafts/0004-tool-fxctl.html: ${OWED}`]);
});

test('an item marked line N that line N\'s plan carries as here, with the same note id and sentence, draws nothing', (t) => {
  const dir = inventoryFixture(t, [HELD_LINE, `- I2 | ${EDGE} | line 7`], { draft: ['0004-tool-fxctl'] });
  setInventory(dir, '0004', [`- I1 |  ${EDGE}  | here`]);
  assert.deepEqual(inventoryFindings(lintWorkspace(dir, ctxFor(dir))), []);
});

test('an item a draft marks line N draws LESSON_INVENTORY_OWED when line N\'s published lesson does not carry it', (t) => {
  const dir = inventoryFixture(t, [HELD_LINE, `- I2 | ${EDGE} | line 7`], { draft: [INVENTORY_LESSON] });
  assert.deepEqual(inventoryFindings(lintWorkspace(dir, ctxFor(dir))), [`LESSON_INVENTORY_OWED lessons/0004-tool-fxctl.html: ${OWED}`]);
});

test('an owed item between two published lessons is a warning', (t) => {
  const dir = inventoryFixture(t, [HELD_LINE, `- I2 | ${EDGE} | line 7`]);
  assert.deepEqual(inventoryFindings(lintWorkspace(dir, ctxFor(dir))), [`warning LESSON_INVENTORY_OWED lessons/0004-tool-fxctl.html: ${OWED}`]);
});

test('an item a draft marks line N is a warning when line N\'s lesson was published before inventories existed', (t) => {
  const dir = inventoryFixture(t, [HELD_LINE, `- I2 | ${EDGE} | line 7`], { draft: [INVENTORY_LESSON] });
  setInventory(dir, '0004', null);
  assert.deepEqual(inventoryFindings(lintWorkspace(dir, ctxFor(dir))).filter((line) => line.includes('LESSON_INVENTORY_OWED')),
    ['warning LESSON_INVENTORY_OWED lessons/0004-tool-fxctl.html: evidence/0004/PLAN.md has no Inventory part, so line 7\'s lesson 0004-tool-fxctl does not carry I2 of lesson 0005: "fx(0) prints 0." (2026-01-01-fx-doc)']);
});

// The numbered steps of a task block: one action and its expected result in each item (guidance, not tested).
const STEP_CODES = new Set(['LESSON_STEP_OVERLOADED', 'LESSON_STEP_NO_EXPECT']);
const GOOD_STEP = '<li>Run <code data-command>./reset 7</code> from the course folder. <span data-expect>You see an empty folder teach-0007.</span></li>';
function taskStepFindings(t, items, { draft = false } = {}) {
  const dir = taskShapeFixture(t, (html) => html.replace('<details data-hint="prediction">', `<ol>\n${items.join('\n')}\n</ol>\n$&`));
  let page = TASK_SHAPE_LESSON;
  if (draft) {
    page = TASK_SHAPE_LESSON.replace('lessons/', 'drafts/');
    mkdirSync(join(dir, 'drafts'));
    renameSync(join(dir, TASK_SHAPE_LESSON), join(dir, page));
  }
  return lintFile(dir, page).filter(({ code }) => STEP_CODES.has(code)).map(({ code, message, warning }) => ({ code, message, warning }));
}

test('a task step with two sentences is LESSON_STEP_OVERLOADED', (t) => {
  assert.deepEqual(taskStepFindings(t, [GOOD_STEP, '<li>Write your prediction to the file. The check reads the first line only. <span data-expect>You see the file.</span></li>']),
    [{ code: 'LESSON_STEP_OVERLOADED', message: 'task step 2 holds more than one sentence or more than one command; give each step one action', warning: true }]);
});

test('a task step with two commands is LESSON_STEP_OVERLOADED', (t) => {
  assert.deepEqual(taskStepFindings(t, ['<li>Run <code data-command>./reset 7</code> and <code data-command>./check 7</code> <span data-expect>You see two lines.</span></li>']),
    [{ code: 'LESSON_STEP_OVERLOADED', message: 'task step 1 holds more than one sentence or more than one command; give each step one action', warning: true }]);
});

test('a task step without a data-expect element is LESSON_STEP_NO_EXPECT', (t) => {
  assert.deepEqual(taskStepFindings(t, [GOOD_STEP, '<li>Write your prediction to the file.</li>']),
    [{ code: 'LESSON_STEP_NO_EXPECT', message: 'task step 2 has no data-expect element saying what the learner sees when the step worked', warning: true }]);
});

test('a one-action task step with data-expect draws no step finding; sentences in data-expect and a full stop inside <code> are not counted', (t) => {
  assert.deepEqual(taskStepFindings(t, [
    GOOD_STEP,
    '<li>Save the line <code>fx. Then 48</code> in <code>teach-0007/prediction.txt</code>. <span data-expect>You see one line. It ends with 48.</span></li>',
    '<li>Write your file and run it with the example\'s run command. <span data-expect><code data-command>./check 7</code> prints ok for the output.</span></li>',
  ]), []);
});

test('a list inside a task hint or solution is not read as the task steps', (t) => {
  const dir = taskShapeFixture(t, (html) => html.replace('<details data-solution><summary>Show the solution</summary>', '$&<ol><li>Make the file. Then run it.</li></ol>'));
  assert.deepEqual(lintFile(dir, TASK_SHAPE_LESSON), []);
});

test('the task step findings are violations in drafts and warnings in lessons', (t) => {
  const bad = ['<li>Write your prediction to the file. The check reads the first line only.</li>'];
  assert.deepEqual(taskStepFindings(t, bad).map(({ code, warning }) => [code, warning]), [['LESSON_STEP_OVERLOADED', true], ['LESSON_STEP_NO_EXPECT', true]]);
  assert.deepEqual(taskStepFindings(t, bad, { draft: true }).map(({ code, warning }) => [code, warning]), [['LESSON_STEP_OVERLOADED', false], ['LESSON_STEP_NO_EXPECT', false]]);
});

test('./reset 1 in a step draws no LESSON_TOOL_NOT_INTRODUCED', () => {
  const dir = checkedTask();
  editTask(dir, TASK_LESSON, '<pre><code>evidence/0001/setup.sh</code></pre>', '<pre><code>./reset 1</code></pre>');
  assert.deepEqual(lintFile(dir, TASK_LESSON), []);
});

// P1a page model with the P1b bundle declaration and paths.
function segmentPage() {
  const question = (id, role) => ({ id, role, tests: 't-rule', q: 'Which rule?', options: ['Multiply', 'Subtract', 'Addition'], correct: 0, why: ['Uses a factor.', 'Changes the rule.', 'Uses a sum.'] });
  const block = (name, items) => `<div data-block="${name}"><script type="application/json" data-quiz>${JSON.stringify({ items })}</script></div>`;
  return '<head><link rel="stylesheet" href="../assets/teach-2/lesson.css"></head><body data-lesson-format="2" data-asset-bundle="teach-2" data-shape="concept"><h1>Rule</h1><div data-block="mission">Learn the rule.</div>' +
    '<nav data-step-map><ol><li><a href="#s-rule" aria-current="step">Rule</a></li><li><a href="#s-final">Recall</a></li></ol></nav>' +
    '<section data-segment id="s-rule"><h2>Rule</h2>' + block('predict', [question('q-open', 'opening')]) +
    '<div data-block="model" data-no-figure><p id="t-rule"><span data-key-point>Multiply by six.</span></p></div><div data-block="fact"><p>The result is twelve.</p></div>' +
    '<div data-block="step"><ol><li data-step id="st-run">Run it.<span data-expect="st-run">Twelve.</span><label><input type="checkbox" data-completed>Completed</label></li></ol></div>' +
    block('quiz', [question('q-recall', 'retrieval')]) + '</section>' +
    '<section data-segment data-retrieval="lesson" id="s-final"><h2>Recall</h2>' +
    block('quiz', [question('q-final-one', 'final'), question('q-final-two', 'final')]) + '</section>' +
    '<div data-block="sources"></div><div data-block="followup">You can ask Claude follow-up questions in the terminal where this course runs.</div><script type="module" src="../assets/teach-2/quiz.js"></script></body>';
}

function segmentSnapshot(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => {
      const file = join(entry.parentPath, entry.name);
      return [file, readFileSync(file)];
    }).sort(([left], [right]) => left.localeCompare(right));
}

function segmentLint(t, html = segmentPage(), folder = 'drafts', files = {}) {
  const dir = copyFixture();
  cpSync(join(REPO_ROOT, 'skills/research-teach/assets/teach-2'), join(dir, 'assets/teach-2'), { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, folder), { recursive: true });
  const path = join(dir, folder, '0010-segments.html');
  writeFileSync(path, html);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  const before = gateTree(dir);
  const findings = lintLesson(path, ctxFor(dir));
  assert.deepEqual(gateTree(dir), before, 'lint changes no file names or bytes');
  return findings;
}

test('format 2 accepts repeated quiz blocks in separate segments', t => {
  const findings = segmentLint(t);
  assert.deepEqual(findings.filter(({ code }) => /^(LESSON_BLOCK_REPEATED|LESSON_QUIZ_SCRIPT_EXTRA|LESSON_ASSET_)/.test(code)), []);
});

for (const [name, edit, code] of [
  ['requires segments', html => html.replaceAll('data-segment', 'data-unused'), 'LESSON_SEGMENT_MISSING'],
  ['requires a check in each segment', html => html.replace('</nav>', '</nav><section data-segment id="s-empty"><h2>Empty</h2></section>'), 'LESSON_SEGMENT_CHECK'],
  ['requires a complete ordered step map', html => html.replace('href="#s-final"', 'href="#absent"'), 'LESSON_SEGMENT_MAP'],
  ['requires one h1 and a level-by-level heading outline', html => html.replace('<h2>Rule</h2>', '<h4>Rule</h4>'), 'LESSON_HEADING_OUTLINE'],
  ['requires an opening before teaching', html => html.replace('"role":"opening"', '"role":"retrieval"'), 'LESSON_OPENING_MISSING'],
  ['requires retrieval after teaching', html => html.replace('"role":"retrieval"', '"role":"opening"'), 'LESSON_RETRIEVAL_MISSING'],
  ['requires final retrieval in the last segment', html => html.replaceAll('"role":"final"', '"role":"retrieval"'), 'LESSON_FINAL_RETRIEVAL_MISSING'],
  ['requires an existing HTML question target', html => html.replaceAll('"tests":"t-rule"', '"tests":"absent"'), 'QUIZ_TARGET_INVALID'],
  ['requires a clear completed checkbox on every step', html => html.replace('data-completed', 'data-completed checked'), 'LESSON_STEP_COMPLETED_MISSING'],
  ['rejects duplicate HTML identities', html => html.replace('id="st-run"', 'id="t-rule"'), 'LESSON_ID_INVALID'],
  ['rejects question identities colliding with HTML identities', html => html.replace('"id":"q-open"', '"id":"t-rule"'), 'LESSON_ID_INVALID'],
  ['rejects malformed local identities', html => html.replace('id="st-run"', 'id="Step_Run"'), 'LESSON_ID_INVALID'],
  ['rejects a repeated block inside one segment', html => html.replace('<p id="t-rule">', '<div data-block="model">Extra</div><p id="t-rule">'), 'LESSON_BLOCK_REPEATED'],
  ['keeps frame blocks unique across segments', html => html.replace('<h2>Rule</h2>', '<h2>Rule</h2><div data-block="mission">Extra</div>'), 'LESSON_BLOCK_REPEATED'],
  ['checks opening option explanations', html => html.replace('"why":["Uses a factor.","Changes the rule.","Uses a sum."]', '"why":[]'), 'QUIZ_WHY_MISSING'],
  ['excludes openings from the retrieval minimum', html => html.replace(/,\{"id":"q-final-two"[^]*?\}\]/, ']'), 'QUIZ_TOO_FEW'],
  ['requires model before its facts locally', html => html.replace('<div data-block="model" data-no-figure><p id="t-rule"><span data-key-point>Multiply by six.</span></p></div>', '').replace('</h2>', '</h2><div data-block="fact">Early fact</div>'), 'LESSON_BLOCK_ORDER'],
]) {
  test(`format 2 ${name}`, t => {
    const findings = segmentLint(t, edit(segmentPage()));
    assert.ok(findings.some(finding => finding.code === code && !finding.warning), JSON.stringify(findings));
  });
}

test('format 2 question rules also apply to reading courses', t => {
  const dir = copyFixture();
  cpSync(join(REPO_ROOT, 'skills/research-teach/assets/teach-2'), join(dir, 'assets/teach-2'), { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'MISSION.md'), '# Mission\n## Constraints\n- Depth: reading\n');
  const page = join(dir, 'lessons', '0010-reading.html');
  writeFileSync(page, segmentPage().replace('"role":"opening"', '"role":"retrieval"'));
  const before = segmentSnapshot(dir);
  assert.ok(lintLesson(page, ctxFor(dir)).some(finding => finding.code === 'LESSON_OPENING_MISSING' && !finding.warning));
  assert.deepEqual(segmentSnapshot(dir), before);
});

test('published old format keeps legacy checks and adds one format warning', t => {
  const findings = segmentLint(t, segmentPage().replace('data-lesson-format="2"', '').replace('data-asset-bundle="teach-2"', '').replaceAll('../assets/teach-2/', '../assets/'), 'lessons');
  assert.equal(findings.filter(finding => finding.code === 'LESSON_FORMAT_OLD' && finding.warning).length, 1);
  assert.ok(!findings.some(finding => finding.code === 'LESSON_SEGMENT_MISSING' || finding.code.startsWith('LESSON_ASSET_')));
});

test('a draft without format 2 is an error', t => {
  assert.ok(segmentLint(t, segmentPage().replace('data-lesson-format="2"', '')).some(finding => finding.code === 'LESSON_FORMAT_REQUIRED' && !finding.warning));
});

test('format 2 exposes the step map and authored steps in its page model', () => {
  const parsed = parseLesson(segmentPage());
  assert.deepEqual(parsed.stepMap.map(link => link.target), ['s-rule', 's-final']);
  assert.deepEqual(parsed.steps.map(step => [step.id, step.completedControl]), [['st-run', true]]);
});

test('format 2 requires frame blocks around the segment sequence', t => {
  const html = segmentPage().replace('<div data-block="sources"></div>', '').replace('<h1>Rule</h1>', '<h1>Rule</h1><div data-block="sources"></div>');
  assert.ok(segmentLint(t, html).some(finding => finding.code === 'LESSON_BLOCK_ORDER' && !finding.warning));
});

test('format 2 allows a model in an earlier segment to precede later facts', t => {
  const html = segmentPage().replace('<div data-block="fact"><p>The result is twelve.</p></div>', '')
    .replace('<section data-segment data-retrieval="lesson"', '<section data-segment id="s-facts"><h2>Facts</h2><div data-block="fact"><p>Later fact.</p></div></section><section data-segment data-retrieval="lesson"');
  assert.ok(!segmentLint(t, html).some(finding => finding.code === 'LESSON_BLOCK_ORDER'), 'shape dependencies apply across segments');
});

test('format 2 requires an earlier worked example before an attempt at its procedure', t => {
  const html = segmentPage().replace('<div data-block="step"><ol>', '<div data-block="step"><ol data-procedure="multiply">')
    .replace('</section><section data-segment data-retrieval', '<div data-block="example" data-procedure="multiply">Too late.</div></section><section data-segment data-retrieval');
  assert.ok(segmentLint(t, html).some(finding => finding.code === 'LESSON_BLOCK_ORDER' && !finding.warning));
});

test('format 2 completion refers to an earlier worked command', t => {
  const html = segmentPage().replace('<div data-block="step">', '<div data-block="complete"><code id="c-blank" data-command="incomplete" data-worked="absent" aria-describedby="e-blank">____</code><span id="e-blank" data-expect="c-blank">12</span></div><div data-block="step">');
  assert.ok(segmentLint(t, html).some(finding => finding.code === 'LESSON_COMPLETE_NOT_WORKED' && !finding.warning));
});

test('format 2 requires review pages to declare the review shape', t => {
  const dir = copyFixture();
  cpSync(join(REPO_ROOT, 'skills/research-teach/assets/teach-2'), join(dir, 'assets/teach-2'), { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const page = join(dir, 'lessons', '0010-review-rule.html');
  writeFileSync(page, segmentPage());
  const before = segmentSnapshot(dir);
  assert.ok(lintLesson(page, ctxFor(dir)).some(finding => finding.code === 'LESSON_SHAPE_MISMATCH' && !finding.warning));
  assert.deepEqual(segmentSnapshot(dir), before);
});

test('format 2 rejects teaching prose outside its segments', t => {
  assert.ok(segmentLint(t, segmentPage().replace('</nav>', '</nav><p>Unsegmented teaching.</p>'))
    .some(finding => finding.code === 'LESSON_SEGMENT_MISSING' && !finding.warning));
});

test('format 2 prose metrics include the later occurrence of a block', t => {
  const dir = copyFixture();
  cpSync(join(REPO_ROOT, 'skills/research-teach/assets/teach-2'), join(dir, 'assets/teach-2'), { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'lessons', '0010-segments.html'), segmentPage().replace('<h2>Recall</h2>', '<h2>Recall</h2><div data-block="model"><p>Later prose has five words.</p></div>'));
  const parsed = parseLesson(readFileSync(join(dir, 'lessons', '0010-segments.html'), 'utf8'));
  assert.equal(parsed.segments[1].blocks.get('model').html, '<p>Later prose has five words.</p>');
  assert.equal(proseMetrics(dir).find(row => row.file === 'lessons/0010-segments.html' && row.block === 'model').paragraphs, 2);
});

test('format 2 applies the retrieval minimum across segments', t => {
  assert.ok(!segmentLint(t).some(finding => finding.code === 'QUIZ_TOO_FEW'));
});

test('format 2 accepts a non-diagnose opening without output', t => {
  assert.ok(!segmentLint(t).some(finding => finding.code === 'LESSON_PREDICT_INVALID'));
});

test('format 2 permits unrelated HTML IDs outside the local identity grammar', t => {
  const html = segmentPage().replace('<p id="t-rule">', '<span id="visual_Marker"></span><p id="t-rule">');
  assert.ok(!segmentLint(t, html).some(finding => finding.code === 'LESSON_ID_INVALID'));
});

test('format 2 places its h1 before the lesson frame', t => {
  const html = segmentPage().replace('<h1>Rule</h1>', '').replace('</nav>', '</nav><h1>Rule</h1>');
  assert.ok(segmentLint(t, html).some(finding => finding.code === 'LESSON_BLOCK_ORDER'));
});

test('format 2 checks a repeated model dependency in its own segment', t => {
  const html = segmentPage().replace('<section data-segment data-retrieval="lesson"', '<section data-segment id="s-later"><h2>Later</h2><div data-block="fact"><p>Another fact.</p></div><div data-block="model"><p>Its model comes too late.</p></div></section><section data-segment data-retrieval="lesson"');
  assert.ok(segmentLint(t, html).some(finding => finding.code === 'LESSON_BLOCK_ORDER'));
});

// P1b asset checks use real workspace files and compare names and bytes around lint.
function assetLint(t, edit = html => html, change = () => {}, folder = 'drafts') {
  const dir = copyFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bundle = join(dir, 'assets/teach-2');
  mkdirSync(bundle, { recursive: true });
  cpSync(join(REPO_ROOT, 'skills/research-teach/assets/teach-2'), bundle, { recursive: true });
  mkdirSync(join(dir, folder), { recursive: true });
  const page = join(dir, folder, '0010-segments.html');
  const html = segmentPage().replace('</head>', '<link rel="stylesheet" href="../assets/custom.css"></head>');
  writeFileSync(join(dir, 'assets/custom.css'), 'body { color: black; }');
  writeFileSync(page, html);
  assert.deepEqual(lintLesson(page, ctxFor(dir)).filter(({ code }) => code.startsWith('LESSON_ASSET_')), [], 'a complete bundle and additional local stylesheet are valid');
  writeFileSync(page, edit(html));
  change(bundle);
  const before = segmentSnapshot(dir);
  const findings = lintLesson(page, ctxFor(dir)).filter(({ code }) => code.startsWith('LESSON_ASSET_'));
  assert.deepEqual(segmentSnapshot(dir), before);
  return findings;
}
for (const [name, edit] of [
  ['a missing body bundle', html => html.replace('data-asset-bundle="teach-2"', '')],
  ['an incompatible body bundle', html => html.replace('data-asset-bundle="teach-2"', 'data-asset-bundle="teach-1"')],
  ['an old stylesheet', html => html.replace('teach-2/lesson.css', 'lesson.css')],
  ['an old quiz runtime', html => html.replace('teach-2/quiz.js', 'quiz.js')],
  ['duplicate quiz runtimes', html => html.replace('</body>', '<script src="../assets/teach-2/quiz.js"></script></body>')],
  ['an absolute bundle URL', html => html.replaceAll('../assets/teach-2/', 'http://teach.local/assets/teach-2/')],
  ['a missing stylesheet link', html => html.replace(/<link[^>]*>/, '')],
  ['a non-executable quiz script', html => html.replace('type="module" src=', 'type="application/json" src=')],
  ['a missing quiz runtime', html => html.replace('<script type="module" src="../assets/teach-2/quiz.js"></script>', '')],
]) test(`asset lint rejects ${name}`, t => {
  assert.ok(assetLint(t, edit).some(finding => finding.code === 'LESSON_ASSET_VERSION' && !finding.warning));
});

test('asset lint rejects changed bundle bytes even when the workspace manifest is rewritten', t => {
  const findings = assetLint(t, undefined, bundle => {
    writeFileSync(join(bundle, 'lesson.css'), 'changed');
    const manifest = JSON.parse(readFileSync(join(bundle, 'bundle.json'), 'utf8'));
    manifest.files['lesson.css'] = createHash('sha256').update('changed').digest('hex');
    writeFileSync(join(bundle, 'bundle.json'), JSON.stringify(manifest));
  });
  assert.ok(findings.some(finding => finding.code === 'LESSON_ASSET_HASH' && !finding.warning));
});

test('asset lint reports a missing bundle member on a published format 2 page', t => {
  assert.ok(assetLint(t, undefined, bundle => rmSync(join(bundle, 'reading.html')), 'lessons')
    .some(finding => finding.code === 'LESSON_ASSET_MISSING' && !finding.warning));
});

test('asset lint checks drafts even without their format declaration', t => {
  assert.ok(assetLint(t, html => html.replace('data-lesson-format="2"', '').replace('data-asset-bundle="teach-2"', ''))
    .some(finding => finding.code === 'LESSON_ASSET_VERSION' && !finding.warning));
});


function pauseLesson(t) {
  const page = editLesson(t, 'lessons/0004-tool-fxctl.html');
  const pauses = [{ id: 'pause-one', at: 1, action: 'Run the example' }, { id: 'pause-two', at: 3, action: 'Read its result' }];
  writeFileSync(join(page.ws, 'assets/fxctl.cast'), '{"version":2,"width":80,"height":24}\n[1,"o","first"]\n[3,"o","last"]\n');
  const render = (value, extra = '') => page.html.replace('<body ', '<body data-lesson-format="2" ').replace('data-cast="../assets/fxctl.cast"', `data-cast="../assets/fxctl.cast" ${value === undefined ? '' : `data-cast-pauses='${JSON.stringify(value)}'`}`) + extra;
  const findings = () => page.lint().filter(finding => finding.code === 'LESSON_CAST_PAUSES');
  return { ...page, pauses, render, findings };
}

test('cast pause lint requires a non-empty array with finite positive ordered times within the recording', t => {
  const page = pauseLesson(t);
  for (const value of [undefined, [], {}, [{ id: 'pause-one', at: 0, action: 'Run' }], [{ id: 'pause-one', at: -1, action: 'Run' }], [{ id: 'pause-one', at: '1', action: 'Run' }], [{ id: 'pause-one', at: 4, action: 'Run' }], [page.pauses[1], page.pauses[0]], [page.pauses[0], { ...page.pauses[1], at: 1 }]]) {
    page.save(page.render(value));
    assert.ok(page.findings().some(finding => !finding.warning), JSON.stringify(value));
  }
  page.save(page.render(page.pauses));
  assert.deepEqual(page.findings(), []);
  page.save(page.render(page.pauses).replace('"at":1', '"at":1e999'));
  assert.ok(page.findings().some(finding => !finding.warning));
  page.save(page.render(page.pauses).replace('"at":1', '"at":'));
  assert.ok(page.findings().some(finding => !finding.warning));
});

test('cast pause lint requires local IDs unique across pauses HTML and questions and non-empty action labels', t => {
  const page = pauseLesson(t);
  for (const pauses of [[{ ...page.pauses[0], id: 'Bad_id' }], [page.pauses[0], { ...page.pauses[1], id: 'pause-one' }], [{ ...page.pauses[0], action: '' }]]) {
    page.save(page.render(pauses)); assert.ok(page.findings().length);
  }
  page.save(page.render(page.pauses, '<p id="pause-one">Collision</p>'));
  assert.ok(page.findings().length);
  page.save(page.render(page.pauses, '<div data-block="quiz"><script data-quiz type="application/json">{"items":[{"id":"pause-one","options":[]}]}</script></div>'));
  assert.ok(page.findings().length);
  page.save(page.render(page.pauses, `<div data-cast="../assets/fxctl.cast" data-cast-pauses='${JSON.stringify(page.pauses)}'></div><pre>Transcript</pre>`));
  assert.ok(page.findings().length);
});

test('cast pause lint uses cumulative v3 event times for the recording end', t => {
  const page = pauseLesson(t);
  writeFileSync(join(page.ws, 'assets/fxctl.cast'), '{"version":3,"term":{"cols":80,"rows":24}}\n[1,"o","first"]\n[2,"o","last"]\n');
  page.save(page.render([{ id: 'pause-end', at: 3.1, action: 'End' }]));
  assert.ok(page.findings().length);
  page.save(page.render(page.pauses)); assert.deepEqual(page.findings(), []);
});

test('cast pause lint applies to old-format drafts but leaves published format 1 alone without writes', t => {
  const page = pauseLesson(t);
  mkdirSync(join(page.ws, 'drafts'), { recursive: true });
  const draft = join(page.ws, 'drafts/0004-tool-fxctl.html');
  writeFileSync(draft, page.html);
  const snapshot = (dir = page.ws, prefix = '') => readdirSync(dir, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name)).flatMap(entry => {
    const name = `${prefix}${entry.name}`;
    return entry.isDirectory() ? [[`${name}/`, null], ...snapshot(join(dir, entry.name), `${name}/`)] : [[name, readFileSync(join(dir, entry.name))]];
  });
  const before = snapshot();
  assert.ok(lintLesson(draft, ctxFor(page.ws)).some(finding => finding.code === 'LESSON_CAST_PAUSES' && !finding.warning));
  assert.deepEqual(page.findings(), []);
  assert.deepEqual(snapshot(), before);
});

test('path procedure declarations reject mixed none, duplicates and invalid identities', () => {
  for (const procedures of [['none', 'save-v1'], ['save-v1', 'save-v1'], ['Bad'], []]) {
    assert.ok(lintPath([{ n: 1, title: 'Save', after: [], procedures }]).some(f => f.code === 'PATH_PROCEDURES'));
  }
  assert.deepEqual(lintPath([{ n: 1, title: 'Save', after: [], procedures: ['none'] }]), []);
});

function procedureLint(t, { declaration = 'save-v1', activity = 'save-v1', example = '<a data-skip-example href="#t-attempt">Skip the worked example</a><div data-block="example" data-procedure="save-v1">Another object.</div>', after = false, old = false } = {}) {
  const dir = copyFixture(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(REPO_ROOT, 'skills/research-teach/assets/teach-2'), join(dir, 'assets/teach-2'), { recursive: true });
  writeFileSync(join(dir, 'PATH.md'), `10. Save | procedures: ${declaration} | lesson: 0010-segments\n`);
  let html = segmentPage().replace('<div data-block="step"><ol>', `<div data-block="step"><ol data-procedure="${activity}">`);
  html = after ? html.replace('</ol></div>', `</ol></div>${example}`) : html.replace('<div data-block="step">', example + '<div data-block="step">');
  html = html.replace('<div data-block="step">', '<div data-block="step" id="t-attempt">');
  if (old) html = html.replace('data-lesson-format="2"', '');
  const page = join(dir, 'lessons/0010-segments.html'); writeFileSync(page, html);
  const before = segmentSnapshot(dir);
  const findings = lintLesson(page, ctxFor(dir));
  assert.deepEqual(segmentSnapshot(dir), before);
  return findings.filter(f => /^LESSON_(PROCEDURE_UNKNOWN|EXAMPLE_MISSING|EXAMPLE_ORDER|EXAMPLE_SKIP)$/.test(f.code));
}

function attemptSkipLint(t, { target = 't-attempt', between = '', attempt = true, blockId = true } = {}) {
  const example = `<a data-skip-example href="#${target}">Skip the worked example</a><div data-block="example" data-procedure="save-v1">Example.</div>`;
  const task = `<div data-block="task"${blockId ? ' id="t-attempt"' : ''}><ol data-procedure="save-v1"><li data-step id="st-start">Try.<span data-expect="st-start">Saved.</span></li></ol></div>`;
  const html = segmentPage().replace('<div data-block="step"><ol>', example + between + (attempt ? task : '') + '<div data-block="step"><ol>');
  return segmentLint(t, html, 'drafts', { 'PATH.md': '10. Save | procedures: save-v1 | lesson: 0010-segments\n' })
    .filter(f => f.code === 'LESSON_EXAMPLE_SKIP');
}

test('an example skip lands on the task block holding the first attempt', t => {
  assert.deepEqual(attemptSkipLint(t), []);
  const findings = attemptSkipLint(t, { target: 'st-start', blockId: false });
  assert.deepEqual(findings.map(f => f.warning), [false]);
  assert.match(findings[0].message, /save-v1.*block needs an id/);
});

test('an example skip rejects the first step inside the attempt', t => {
  assert.deepEqual(attemptSkipLint(t), []);
  assert.deepEqual(attemptSkipLint(t, { target: 'st-start' }).map(f => f.warning), [false]);
});

test('an example skip rejects a quiz between the example and attempt', t => {
  const between = '<div data-block="quiz" id="t-between">Recall.</div>';
  assert.deepEqual(attemptSkipLint(t, { between }), []);
  assert.deepEqual(attemptSkipLint(t, { between, target: 't-between' }).map(f => f.warning), [false]);
});

test('an example skip may pass over a fact block to reach the attempt block', t => {
  const between = '<div data-block="fact" id="t-between">Teaching.</div>';
  assert.deepEqual(attemptSkipLint(t, { between }), []);
  assert.deepEqual(attemptSkipLint(t, { between, target: 't-between' }).map(f => f.warning), [false]);
});

test('an example with no later attempt keeps the target-after-example skip rule', t => {
  const between = '<div data-block="fact" id="t-between">Teaching.</div>';
  assert.deepEqual(attemptSkipLint(t, { between, attempt: false, target: 't-between' }), []);
  assert.deepEqual(attemptSkipLint(t, { between, target: 't-between' }).map(f => f.warning), [false]);
  assert.deepEqual(attemptSkipLint(t, { attempt: false, target: 's-rule' }).map(f => f.warning), [false]);
});

test('lesson procedure identities match the path in both directions', t => {
  assert.ok(procedureLint(t, { declaration: 'other-v1' }).some(f => f.code === 'LESSON_PROCEDURE_UNKNOWN'));
  assert.deepEqual(procedureLint(t), []);
});
test('a new practical procedure requires an example even in a concept lesson', t => {
  assert.ok(procedureLint(t, { example: '' }).some(f => f.code === 'LESSON_EXAMPLE_MISSING' && !f.warning));
});
test('a new procedure example precedes its first attempt', t => {
  assert.ok(procedureLint(t, { after: true }).some(f => f.code === 'LESSON_EXAMPLE_ORDER'));
});
test('each worked example needs a visible skip link to a target after it', t => {
  for (const link of ['', '<a data-skip-example href="#s-rule">Skip</a>', '<a hidden data-skip-example href="#t-attempt">Skip</a>']) {
    assert.ok(procedureLint(t, { example: link + '<div data-block="example" data-procedure="save-v1">Example.</div>' }).some(f => f.code === 'LESSON_EXAMPLE_SKIP'));
  }
});
test('published format 1 pages receive no procedure example errors', t => {
  assert.deepEqual(procedureLint(t, { example: '', old: true }), []);
});

test('format 2 activity hints and targeted solutions may stay closed outside a checked task', t => {
  const html = segmentPage().replace('Run it.', 'Run it.<details data-hint="st-run"><summary>Hint</summary>Try.</details><details data-solution data-for="st-run"><summary>Solution</summary>Result.</details>');
  assert.deepEqual(segmentLint(t, html).filter(f => f.code === 'LESSON_CONTENT_CLOSED'), []);
});
test('format 2 worked examples must identify their procedure', t => {
  assert.ok(procedureLint(t, { example: '<a data-skip-example href="#st-run">Skip</a><div data-block="example">Another object.</div>' }).some(f => f.code === 'LESSON_PROCEDURE_UNKNOWN'));
});

test('practical steps identify the procedure they attempt even when an example is named', t => {
  assert.ok(procedureLint(t, { activity: '' }).some(f => f.code === 'LESSON_PROCEDURE_UNKNOWN'));
  const findings = segmentLint(t, segmentPage());
  assert.ok(findings.some(f => f.code === 'LESSON_PROCEDURE_UNKNOWN' && /activity/.test(f.message)));
});

const commandPair = '<pre><code id="c-run" data-command aria-describedby="e-run">fxctl run 2</code></pre><pre id="e-run" data-expect="c-run">12</pre>';
const commandCodes = new Set(['LESSON_COMMAND_MARKUP', 'LESSON_COMMAND_EXPECT', 'LESSON_STEP_NO_EXPECT', 'LESSON_STEP_OVERLOADED', 'LESSON_STEP_PROMPT', 'LESSON_PROCEDURE_LIST']);
const commandLint = (t, content, folder = 'drafts', format = true) => segmentLint(t,
  segmentPage().replace('<div data-block="fact"><p>The result is twelve.</p></div>', `<div data-block="fact">${content}</div>`)
    .replace('data-lesson-format="2"', format ? 'data-lesson-format="2"' : ''), folder).filter(f => commandCodes.has(f.code));

test('format 2 requires classified displayed code in every block including closed content', t => {
  for (const content of ['<pre>fxctl run 2</pre>', '<details data-solution><pre>fxctl run 2</pre></details>', '<details data-hint="st-run"><pre>fxctl run 2</pre></details>']) {
    assert.ok(commandLint(t, content).some(f => f.code === 'LESSON_COMMAND_MARKUP' && !f.warning));
  }
  assert.deepEqual(commandLint(t, commandPair + '<pre data-code>source</pre><pre data-output>12</pre><pre data-transcript>$ fxctl run 2</pre>'), []);
});
test('format 2 command results must agree in both directions and follow in the same action', t => {
  for (const content of [commandPair.replace('e-run">fxctl', 'wrong">fxctl'), commandPair.replace('data-expect="c-run"', 'data-expect="other"'), commandPair.replace('>12</pre>', '></pre>'), commandPair.split('</pre>').slice(0, 1).join('</pre>') + '</pre>', '<ol><li data-step id="st-a">' + commandPair.split('<pre id=')[0] + '</li><li data-step id="st-b"><pre id="e-run" data-expect="c-run">12</pre></li></ol>']) {
    assert.ok(commandLint(t, content).some(f => f.code === 'LESSON_COMMAND_EXPECT'));
  }
  assert.deepEqual(commandLint(t, commandPair), []);
});
test('format 2 commands with blanks must be incomplete', t => {
  assert.ok(commandLint(t, commandPair.replace('fxctl run 2', 'fxctl run ____')).some(f => f.code === 'LESSON_COMMAND_MARKUP'));
  assert.deepEqual(commandLint(t, commandPair.replace('data-command ', 'data-command="incomplete" ').replace('fxctl run 2', 'fxctl run ____')), []);
});
test('format 2 commands cannot contain prompts', t => {
  assert.ok(commandLint(t, commandPair.replace('fxctl run 2', '$ fxctl run 2')).some(f => f.code === 'LESSON_STEP_PROMPT'));
});
test('format 2 every numbered procedure item needs a step identity', t => {
  assert.ok(commandLint(t, '<ol><li>Inspect it.</li></ol>').some(f => f.code === 'LESSON_PROCEDURE_LIST'));
});
test('format 2 every numbered procedure item needs a nonempty result', t => {
  assert.ok(commandLint(t, '<ol><li data-step id="st-inspect">Inspect it.<span data-expect="st-inspect"></span></li></ol>').some(f => f.code === 'LESSON_STEP_NO_EXPECT'));
});
test('format 2 single action rules cover procedures in hints and examples', t => {
  for (const wrapper of [content => content, content => `<details data-hint="st-run">${content}</details>`, content => `<div data-block="example">${content}</div>`]) {
    assert.ok(commandLint(t, wrapper('<ol><li data-step id="st-write">Write your file and run it.<span data-expect="st-write">12</span></li></ol>')).some(f => f.code === 'LESSON_STEP_OVERLOADED'));
  }
});
test('format 2 three marked actions outside a numbered list require a procedure list', t => {
  const content = ['one', 'two', 'three'].map(id => commandPair.replaceAll('c-run', `c-${id}`).replaceAll('e-run', `e-${id}`)).join('');
  assert.ok(commandLint(t, content).some(f => f.code === 'LESSON_PROCEDURE_LIST'));
});
test('published format 1 pages receive none of the new command findings', t => {
  assert.deepEqual(commandLint(t, '<pre>fxctl run 2</pre><ol><li>Write your file and run it.</li></ol>', 'lessons', false), []);
});

test('README command metadata is required only for courses containing a format 2 lesson or draft', t => {
  const dir = copyFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'README.md'), '```sh\nfxctl run 2\n```');
  const readmeCodes = () => {
    const before = segmentSnapshot(dir);
    const findings = lintWorkspace(dir, ctxFor(dir)).filter(f => f.file === 'README.md' && commandCodes.has(f.code));
    assert.deepEqual(segmentSnapshot(dir), before);
    return findings;
  };
  assert.deepEqual(readmeCodes(), []);
  mkdirSync(join(dir, 'drafts'), { recursive: true });
  writeFileSync(join(dir, 'drafts/0010-segments.html'), segmentPage());
  assert.ok(readmeCodes().some(f => f.code === 'LESSON_COMMAND_MARKUP'));
  for (const markdown of ['```sh command=run\nfxctl run 2\n```', '```sh command=run\n$ fxctl run 2\n```\n```text expect=run\n12\n```', '```sh command=run\nfxctl ____\n```\n```text expect=run\n12\n```', '```sh command=run\nfxctl run 2\n```\n```text expect=run\n\n```']) {
    writeFileSync(join(dir, 'README.md'), markdown);
    const before = segmentSnapshot(dir);
    assert.ok(readmeCodes().length);
    assert.deepEqual(segmentSnapshot(dir), before);
  }
  writeFileSync(join(dir, 'README.md'), '```sh command=run\nfxctl run 2\n```\n```text expect=run\n12\n```');
  assert.deepEqual(readmeCodes(), []);
});

test('format 2 explicit non-command procedure actions outside an ordered list need numbering', t => {
  const actions = ['a', 'b', 'c'].map(id => `<div data-step id="st-${id}">Inspect the result.<span data-expect="st-${id}">It holds 12.</span></div>`).join('');
  assert.ok(commandLint(t, actions).some(f => f.code === 'LESSON_PROCEDURE_LIST'));
  assert.ok(commandLint(t, '<ul data-procedure="inspect-v1"><li>Inspect the input.</li><li>Inspect the output.</li><li>Compare the values.</li></ul>').some(f => f.code === 'LESSON_PROCEDURE_LIST'));
});

test('format 2 expected results cannot contain another command action', t => {
  const html = commandPair.replace('>12</pre>', '>12<code id="c-next" data-command aria-describedby="e-next">fxctl next</code><span id="e-next" data-expect="c-next">Next.</span></pre>');
  assert.ok(commandLint(t, html).some(f => f.code === 'LESSON_COMMAND_EXPECT'));
});

test('whole-page commandTools reads every format 2 block occurrence without treating output as tools', async () => {
  const { commandTools } = await import('../bin/lib/lesson.ts');
  const html = '<body data-lesson-format="2"><div data-block="example"><code data-command>firsttool show</code></div>' +
    '<div data-block="example"><code data-command>secondtool show</code><pre data-output>$ outputtool show</pre></div>' +
    '<div data-block="note"><pre data-transcript>$ transcripttool show</pre><code data-command>thirdtool show</code></div></body>';
  assert.deepEqual([...commandTools(html)], [['firsttool', 'example'], ['secondtool', 'example'], ['thirdtool', 'note']]);
});

test('format 2 reference pages also require canonical command markup', t => {
  assert.ok(commandLint(t, '<pre>fxctl run 2</pre>', 'reference').some(f => f.code === 'LESSON_COMMAND_MARKUP'));
});

test('format 2 checked task lint requires its export dependency manifest without executing scripts', t => {
  const dir = taskShapeFixture(t, html => html.replace('<body ', '<body data-lesson-format="2" '));
  const before = readFileSync(join(dir, 'evidence/0007/check.sh'));
  const findings = lintLesson(join(dir, TASK_SHAPE_LESSON), ctxFor(dir));
  assert.ok(findings.some(finding => finding.code === 'TASK_EXPORT_INVALID' && !finding.warning));
  assert.deepEqual(readFileSync(join(dir, 'evidence/0007/check.sh')), before);
});

function keyPointCoverage(t, roles, folder = 'drafts', format2 = true) {
  let html = segmentPage().replace(/"role":"(opening|retrieval|final)","tests":"t-rule"/g,
    (whole, role) => roles.includes(role) ? whole : `"role":"${role}","record":"t-rule"`);
  if (!format2) html = html.replace('data-lesson-format="2"', '');
  return segmentLint(t, html, folder).filter(f => f.code === 'LESSON_KEY_POINT_UNTESTED');
}

for (const role of ['retrieval', 'final']) test(`a key point is covered by a ${role} question testing its paragraph`, t => {
  for (const folder of ['drafts', 'lessons']) {
    assert.deepEqual(keyPointCoverage(t, [role], folder), []);
    const findings = keyPointCoverage(t, [], folder);
    assert.deepEqual(findings.map(f => f.warning), [false]);
    assert.match(findings[0].message, /t-rule.*retrieval or final.*tests/);
  }
});

test('a key point tested only by an opening question is untested', t => {
  assert.deepEqual(keyPointCoverage(t, ['opening', 'retrieval']), []);
  assert.deepEqual(keyPointCoverage(t, ['opening']).map(f => f.warning), [false]);
});

test('a key point no question tests is untested in drafts but keeps published format 1 behavior', t => {
  assert.deepEqual(keyPointCoverage(t, ['final']), []);
  assert.deepEqual(keyPointCoverage(t, []).map(f => f.warning), [false]);
  assert.deepEqual(keyPointCoverage(t, [], 'drafts', false).map(f => f.warning), [false]);
  assert.deepEqual(keyPointCoverage(t, [], 'lessons', false), []);
});

test('key points are required in each teaching segment even without new terms, but not in retrieval or old publications', t => {
  for (const folder of ['drafts', 'lessons']) {
    const findings = segmentLint(t, segmentPage().replace('data-key-point', 'data-unused'), folder);
    assert.deepEqual(findings.filter(f => f.code === 'LESSON_KEY_POINT_MISSING').map(f => f.warning), [false]);
    assert.deepEqual(segmentLint(t, segmentPage(), folder).filter(f => f.code.startsWith('LESSON_KEY_POINT')), []);
  }
  assert.deepEqual(segmentLint(t, segmentPage().replace('data-lesson-format="2"', '').replace('data-key-point', 'data-unused'), 'lessons').filter(f => f.code.startsWith('LESSON_KEY_POINT')), []);
  assert.ok(segmentLint(t, segmentPage().replace('data-lesson-format="2"', '').replace('data-key-point', 'data-unused')).some(f => f.code === 'LESSON_KEY_POINT_MISSING'));
});

test('key-point motion lint rejects page rules and inline motion on marks or ancestors without changing files', t => {
  for (const css of ['[data-key-point] { animation: pulse 1s infinite; }', '#s-rule { transition: opacity 1s; }', 'body { animation-name: pulse; }', '@media screen { span[data-key-point]:hover { transition-duration: 1s; } }']) {
    assert.ok(segmentLint(t, segmentPage().replace('</head>', `<style>${css}</style></head>`)).some(f => f.code === 'LESSON_KEY_POINT_ANIMATED'), css);
  }
  for (const style of ['animation: pulse 1s', String.raw`\61nimation: pulse 1s`]) {
    assert.ok(segmentLint(t, segmentPage().replace('<section data-segment', `<section style="${style}" data-segment`)).some(f => f.code === 'LESSON_KEY_POINT_ANIMATED'));
  }
  assert.deepEqual(segmentLint(t, segmentPage().replace('</head>', '<style>.unrelated { animation: pulse 1s; } [data-key-point] { animation: none; transition: none; }</style></head>')).filter(f => f.code === 'LESSON_KEY_POINT_ANIMATED'), []);
});

test('key-point motion lint follows loaded local styles and imports including brand styles without changing files', t => {
  const html = segmentPage().replace('</head>', '<link rel="stylesheet" href="../brand/lesson.css"></head>');
  const files = { 'brand/lesson.css': '@import "motion.css";', 'brand/motion.css': '[data-segment] { animation: pulse 1s infinite; }' };
  assert.ok(segmentLint(t, html, 'drafts', files).some(f => f.code === 'LESSON_KEY_POINT_ANIMATED'));
});

test('segment maps use ordered-list numbering with unnumbered labels', t => {
  assert.deepEqual(segmentLint(t).filter(f => f.code === 'LESSON_SEGMENT_MAP'), []);
  for (const html of [segmentPage().replace('>Rule</a>', '>1 Rule</a>'), segmentPage().replace('<ol><li><a', '<ul><li><a').replace('</a></li></ol></nav>', '</a></li></ul></nav>')]) {
    assert.ok(segmentLint(t, html).some(f => f.code === 'LESSON_SEGMENT_MAP'));
  }
});

test('lint labels the three-term cap as an untested project limit and keeps its boundary', t => {
  const { html, save, lint } = editLesson(t, 'lessons/0001-good.html');
  save(html.replace('data-introduces="fx"', 'data-introduces="fx,alpha,beta,gamma"'));
  assert.deepEqual(lint().filter(finding => finding.code === 'LESSON_INTRODUCES_TOO_MANY'), [{
    code: 'LESSON_INTRODUCES_TOO_MANY', file: 'lessons/0001-good.html', warning: false,
    message: 'data-introduces names 4 terms (max 3). The three-term cap is an untested project limit.',
  }]);
  save(html.replace('data-introduces="fx"', 'data-introduces="fx,alpha,beta"'));
  assert.deepEqual(lint().filter(finding => finding.code === 'LESSON_INTRODUCES_TOO_MANY'), []);
});

test('lint labels both closed teaching content findings as the owner rule', t => {
  const { html, save, lint } = editLesson(t, 'lessons/0001-good.html');
  save(html.replace('</body>', '<details><summary>More</summary><p>Teaching.</p></details><p hidden>Teaching.</p></body>'));
  const findings = lint().filter(finding => finding.code === 'LESSON_CONTENT_CLOSED');
  assert.equal(findings.length, 2);
  for (const finding of findings) {
    assert.ok(finding.message.endsWith("Keeping teaching text open is the owner's rule."));
    assert.equal(finding.warning, true);
  }
});

function researchInventory(dir, lines) {
  writeFileSync(join(dir, 'RESEARCH.md'), `Synthesis: 2026-01-01-summary\n\n## Inventory\n${lines.join('\n')}\n`);
}
for (const [name, line, code] of [
  ['malformed item', '- I2 | broken', 'LESSON_INVENTORY_LINE'],
  ['here mark', `- I2 | ${EDGE} | here`, 'LESSON_INVENTORY_LINE'],
  ['missing path line', `- I2 | ${EDGE} | line 99`, 'COURSE_RESEARCH_NO_LINE'],
  ['review path line', `- I2 | ${EDGE} | line 99`, 'COURSE_RESEARCH_NO_LINE'],
]) test(`course research reports ${name} as an error naming RESEARCH.md`, t => {
  const dir = inventoryFixture(t, [HELD_LINE]);
  if (name === 'review path line') writeFileSync(join(dir, 'PATH.md'), readFileSync(join(dir, 'PATH.md'), 'utf8') + '\n99. Review of 1 to 8 | after: 8\n');
  researchInventory(dir, [line]);
  const before = gateTree(dir);
  const rows = lintWorkspace(dir, ctxFor(dir)).filter(row => row.file === 'RESEARCH.md');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].code, code);
  assert.equal(rows[0].warning, false);
  assert.match(rows[0].message, /I2/);
  assert.deepEqual(gateTree(dir), before, 'lint errors change no file names or bytes');
});

test('course research accepts setup while lesson inventories refuse it', t => {
  const dir = inventoryFixture(t, [HELD_LINE, `- I2 | ${EDGE} | setup: shell`]);
  researchInventory(dir, [`- I2 | ${EDGE} | setup: shell`]);
  const rows = lintWorkspace(dir, ctxFor(dir));
  assert.deepEqual(rows.filter(row => row.file === 'RESEARCH.md'), []);
  assert.ok(rows.some(row => row.code === 'LESSON_INVENTORY_LINE'));
  // Prove the course parser actually reads this file, rather than ignoring all course marks.
  researchInventory(dir, [`- I2 | ${EDGE} | here`]);
  assert.ok(lintWorkspace(dir, ctxFor(dir)).some(row => row.file === 'RESEARCH.md'));
});
for (const draft of [true, false]) test(`course research owed items are ${draft ? 'errors on drafts' : 'warnings on published lessons'}`, t => {
  const dir = inventoryFixture(t, [HELD_LINE], { draft: draft ? ['0004-tool-fxctl'] : [] });
  researchInventory(dir, [`- I88 | ${EDGE} | line 7`]);
  const rows = lintWorkspace(dir, ctxFor(dir)).filter(row => row.code === 'LESSON_INVENTORY_OWED');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].warning, !draft);
  assert.match(rows[0].message, /I88 of lesson RESEARCH/);
});
test('course research carrying compares note and sentence marked here rather than item id', t => {
  const dir = inventoryFixture(t, [HELD_LINE]);
  researchInventory(dir, [`- I88 | ${EDGE} | line 7`]);
  assert.ok(lintWorkspace(dir, ctxFor(dir)).some(row => row.code === 'LESSON_INVENTORY_OWED'));
  setInventory(dir, '0004', [`- I1 | ${EDGE} | here`]);
  assert.deepEqual(lintWorkspace(dir, ctxFor(dir)).filter(row => row.code === 'LESSON_INVENTORY_OWED'), []);
});
test('absent course research preserves the workspace findings', t => {
  const dir = inventoryFixture(t, [HELD_LINE]);
  const before = rawLintWorkspace(dir, ctxFor(dir));
  assert.deepEqual(inventoryFindings(lintWorkspace(dir, ctxFor(dir))), []);
  researchInventory(dir, [`- I88 | ${EDGE} | line 7`]);
  assert.ok(lintWorkspace(dir, ctxFor(dir)).some(row => row.code === 'LESSON_INVENTORY_OWED'));
  rmSync(join(dir, 'RESEARCH.md'));
  assert.deepEqual(rawLintWorkspace(dir, ctxFor(dir)), before);
});

// D14: open subjects are valid course inventory, never lesson facts.
test('course open subjects lint without fact debt and are refused in lesson plans', t => {
  const dir = inventoryFixture(t, [HELD_LINE, `- I2 | ${EDGE} | open: zero result`]);
  researchInventory(dir, [`- I2 | ${EDGE} | open: zero result`]);
  const before = gateTree(dir);
  const rows = lintWorkspace(dir, ctxFor(dir));
  assert.deepEqual(rows.filter(row => row.file === 'RESEARCH.md' || row.code === 'LESSON_INVENTORY_OWED'), []);
  assert.ok(rows.some(row => row.code === 'LESSON_INVENTORY_LINE' && row.message.includes('open: zero result')));
  assert.deepEqual(gateTree(dir), before, 'refusal changes no file names or bytes');
});

// Owner decision 2026-12-13: output vocabulary can be introduced where readers meet it.
test('the term diagnostic offers a local introduction for prose beside output', (t) => {
  const dir = copyFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const page = join(dir, 'lessons/0001-good.html');
  const html = readFileSync(page, 'utf8');
  for (const word of ['procedure', '<q>procedure</q>', '<code>procedure</code>']) {
    writeFileSync(join(dir, 'PATH.md'), '1. First run | terms: fx | lesson: 0001-good\n5. Procedures | terms: procedure\n');
    writeFileSync(join(dir, 'MISSION.md'), readFileSync(join(FIX, 'MISSION.md'), 'utf8').replace('sextuple', 'procedure'));
    const output = `<pre>Undefined entry point procedure 'main'</pre><p>The message says ${word}.</p>`;
    writeFileSync(page, html.replace('<p>Called with 7', `${output}<p>Called with 7`));
    assert.deepEqual(lintFile(dir, 'lessons/0001-good.html')
      .filter(({ code }) => code === 'LESSON_TERM_NOT_INTRODUCED').map(({ message }) => message),
    ['uses the term "procedure" before this or an earlier lesson introduces it (data-introduces) and it is not in the Floor\'s known terms; introduce it here (data-introduces and PATH.md terms) or reword']);
  }
});

// D1/D2b: paired pages isolate each declaration rule; segmentLint also compares names and bytes.
const ITEM_CITE = '<a data-cite="2026-01-01-fx-doc">source</a>';
const ITEM_TEACHING = `<p id="t-rule" data-teaches-item="I1">Multiply by six. ${ITEM_CITE}</p>`;
function itemPage(content = ITEM_TEACHING) {
  return segmentPage().replace('<p id="t-rule"><span data-key-point>Multiply by six.</span></p>', content);
}
function itemFindings(t, html, code, { folder = 'drafts', inventory = '- I1 | 2026-01-01-fx-doc | fact | Multiply by six. | here', files = {} } = {}) {
  return segmentLint(t, html, folder, {
    'evidence/0010/PLAN.md': inventory === null ? '## Elements\n' : `## Elements\n\n## Inventory\n${inventory}\n`,
    ...files,
  }).filter(finding => finding.code === code);
}
function itemPair(t, code, good, bad, options = {}) {
  assert.deepEqual(itemFindings(t, good, code, options), []);
  const findings = itemFindings(t, bad, code, options);
  assert.ok(findings.length, code);
  assert.ok(findings.every(finding => !finding.warning && /I1|I99|t-rule|q-|sextuple|<div>|<li>/.test(finding.message)), JSON.stringify(findings));
}

test('item index rejects duplicate open teaching locations', t => {
  itemPair(t, 'LESSON_ITEM_DUPLICATE', itemPage(), itemPage(ITEM_TEACHING + ITEM_TEACHING.replace('id="t-rule"', 'id="t-second"')));
});
test('item index requires a declared location for each here item', t => {
  itemPair(t, 'LESSON_ITEM_MISSING', itemPage(), itemPage('<p id="t-rule">Multiply by six.</p>'));
});
test('item index requires teaching before a declared need', t => {
  const need = '<p data-needs="I1">Use the rule.</p>';
  itemPair(t, 'LESSON_NEED_BEFORE_TEACHING', itemPage(ITEM_TEACHING + need), itemPage(need + ITEM_TEACHING));
});
const TERM_DEFINITION = '<p>A <dfn>sextuple</dfn> is six times a value.</p>';
const TERM_USE = '<p>A sextuple gives the result.</p>';
const termPage = content => itemPage(content + ITEM_TEACHING).replace('data-shape="concept"', 'data-shape="concept" data-introduces="sextuple"');
const TERM_FILES = { 'MISSION.md': '## Floor\n### New to me\n- sextuple\n### Known terms\n- number\n' };
test('item index rejects prose use before the definition sentence', t => {
  itemPair(t, 'LESSON_TERM_BEFORE_DEFINITION', termPage(TERM_DEFINITION + TERM_USE), termPage(TERM_USE + TERM_DEFINITION), { files: TERM_FILES });
});
test('item index requires retrieval and final targets to contain teaching links', t => {
  itemPair(t, 'LESSON_TEACHING_TARGET', itemPage(`<div id="t-rule">${ITEM_TEACHING.replace('id="t-rule"', '')}</div>`), itemPage('<p id="t-rule">Recall.</p>' + ITEM_TEACHING.replace('id="t-rule"', '')));
});
test('item index requires a resolving teaching citation', t => {
  itemPair(t, 'LESSON_TEACHING_CITE', itemPage(), itemPage(ITEM_TEACHING.replace(ITEM_CITE, '')));
  assert.ok(itemFindings(t, itemPage(ITEM_TEACHING.replace('2026-01-01-fx-doc', 'missing-entry')), 'LESSON_TEACHING_CITE').length);
});
test('item index restricts teaching and need attributes to their allowed elements', t => {
  for (const tag of ['p', 'li', 'figure']) {
    itemPair(t, 'LESSON_ITEM_ELEMENT', itemPage(ITEM_TEACHING.replaceAll('<p ', `<${tag} `).replace('</p>', `</${tag}>`)), itemPage(ITEM_TEACHING.replaceAll('<p ', '<div ').replace('</p>', '</div>')));
  }
  itemPair(t, 'LESSON_ITEM_ELEMENT', itemPage(ITEM_TEACHING + '<li data-step data-needs="I1">Use it.</li><p data-needs="I1">Recall it.</p>'), itemPage(ITEM_TEACHING + '<li data-needs="I1">Use it.</li>'));
});
for (const folder of ['drafts', 'lessons']) test(`item index rejects unknown IDs on ${folder}`, t => {
  for (const attribute of ['data-teaches-item', 'data-needs']) {
    itemPair(t, 'LESSON_ITEM_UNKNOWN', itemPage(), itemPage(ITEM_TEACHING + `<p ${attribute}="I99">Unknown.</p>`), { folder });
  }
});
test('item index treats all declared IDs as unknown without an Inventory', t => {
  itemPair(t, 'LESSON_ITEM_UNKNOWN', itemPage('<p id="t-rule">Rule.</p>'), itemPage(), { inventory: null });
  assert.deepEqual(itemFindings(t, itemPage(), 'LESSON_ITEM_MISSING', { inventory: null }), []);
});
test('item index exempts Floor known terms from definition order', t => {
  const html = termPage(TERM_USE + TERM_DEFINITION);
  assert.deepEqual(itemFindings(t, html, 'LESSON_TERM_BEFORE_DEFINITION', { files: { 'MISSION.md': '### Known terms\n- sextuple\n### New to me\n- sextuple\n' } }), []);
  assert.ok(itemFindings(t, html, 'LESSON_TERM_BEFORE_DEFINITION', { files: TERM_FILES }).length);
});
test('item index exempts earlier lessons terms but not the published rebuild itself', t => {
  const html = termPage(TERM_USE + TERM_DEFINITION);
  const earlier = '<body data-introduces="sextuple"></body>';
  assert.deepEqual(itemFindings(t, html, 'LESSON_TERM_BEFORE_DEFINITION', { files: { ...TERM_FILES, 'lessons/0009-earlier.html': earlier } }), []);
  assert.ok(itemFindings(t, html, 'LESSON_TERM_BEFORE_DEFINITION', { files: { ...TERM_FILES, 'lessons/0010-segments.html': earlier } }).length);
});
test('item index allows first use in the definition sentence', t => {
  for (const sentence of ['A sextuple, or <dfn>sextuple</dfn>, is six times a value.', 'The sextuple of 1.5 is nine; a <dfn>sextuple</dfn> is six times a value.']) {
    itemPair(t, 'LESSON_TERM_BEFORE_DEFINITION', termPage(`<p>${sentence}</p>`), termPage(TERM_USE + TERM_DEFINITION), { files: TERM_FILES });
  }
});
test('item index excludes pre and code from term uses', t => {
  itemPair(t, 'LESSON_TERM_BEFORE_DEFINITION', termPage('<pre>sextuple</pre><p><code>sextuple</code></p>' + TERM_DEFINITION), termPage(TERM_USE + TERM_DEFINITION), { files: TERM_FILES });
});
for (const attr of ['data-hint="q-open"', 'data-solution', 'data-answer']) test(`item index ignores teaching hidden in closed ${attr}`, t => {
  itemPair(t, 'LESSON_ITEM_MISSING', itemPage(), itemPage(`<details ${attr}><summary>Show</summary>${ITEM_TEACHING}</details>`));
  assert.deepEqual(itemFindings(t, itemPage(ITEM_TEACHING + `<details ${attr}>${ITEM_TEACHING}</details>`), 'LESSON_ITEM_DUPLICATE'), []);
});
test('item index permits task solving steps in the closed solution only', t => {
  const html = itemPage(`<details data-solution>${ITEM_TEACHING}</details>`).replace('data-shape="concept"', 'data-shape="task"');
  const inventory = '- I1 | 2026-01-01-fx-doc | step | Multiply by six. | here';
  itemPair(t, 'LESSON_ITEM_MISSING', html, html.replace('data-solution', 'data-hint="q-open"'), { inventory });
  assert.ok(itemFindings(t, html, 'LESSON_ITEM_MISSING').length);
});
test('item index exempts opening question targets', t => {
  const good = itemPage().replace('"id":"q-open","role":"opening","tests":"t-rule"', '"id":"q-open","role":"opening","tests":"st-run"');
  itemPair(t, 'LESSON_TEACHING_TARGET', good, good.replace('"role":"opening"', '"role":"retrieval"'));
});
test('item index exempts review questions naming records', t => {
  const dir = copyFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'drafts'), { recursive: true });
  mkdirSync(join(dir, 'evidence/0010'), { recursive: true });
  writeFileSync(join(dir, 'evidence/0010/PLAN.md'), '## Inventory\n- I1 | 2026-01-01-fx-doc | fact | Multiply by six. | here\n');
  const path = join(dir, 'drafts/0010-review-rule.html');
  writeFileSync(path, itemPage('<p id="t-rule">Recall.</p>').replace('data-shape="concept"', 'data-shape="review"').replaceAll('"tests":"t-rule"', '"record":"2026-01-01-rule"'));
  assert.deepEqual(lintLesson(path, ctxFor(dir)).filter(f => f.code === 'LESSON_TEACHING_TARGET'), []);
  assert.ok(itemFindings(t, itemPage('<p id="t-rule">Recall.</p>'), 'LESSON_TEACHING_TARGET').length);
});
test('item index permits debrief teaching unless an earlier element needs it', t => {
  const html = itemPage('<p id="t-rule">Try it.</p>').replace('<div data-block="sources">', `<div data-block="debrief">${ITEM_TEACHING.replace('id="t-rule"', '')}</div><div data-block="sources">`);
  itemPair(t, 'LESSON_NEED_BEFORE_TEACHING', html, html.replace('<p id="t-rule">', '<p id="t-rule" data-needs="I1">'));
});
test('item index accepts citations in the enclosing block', t => {
  const html = itemPage(ITEM_TEACHING.replace(ITEM_CITE, '') + ITEM_CITE);
  itemPair(t, 'LESSON_TEACHING_CITE', html, html.replace(ITEM_CITE, ''));
});
test('item index leaves published format 2 location checks unchanged', t => {
  const html = itemPage('<p id="t-rule">Rule.</p>');
  assert.deepEqual(itemFindings(t, html, 'LESSON_ITEM_MISSING', { folder: 'lessons' }), []);
  assert.ok(itemFindings(t, html, 'LESSON_ITEM_MISSING').length);
});
test('item index allows needs of held deferred and out of scope items without locations', t => {
  for (const mark of ['held: number', 'line 11', 'out of scope: advanced']) {
    const inventory = `- I1 | 2026-01-01-fx-doc | fact | Multiply by six. | ${mark}`;
    const html = itemPage('<p id="t-rule" data-needs="I1">Rule.</p>');
    assert.deepEqual(itemFindings(t, html, 'LESSON_ITEM_MISSING', { inventory }), []);
    assert.deepEqual(itemFindings(t, html, 'LESSON_ITEM_UNKNOWN', { inventory }), []);
    assert.ok(itemFindings(t, html, 'LESSON_ITEM_MISSING').length);
  }
});
test('item index lint writes no index file or other workspace changes', t => {
  // segmentLint compares the full file tree and each file's bytes for both pages.
  itemPair(t, 'LESSON_ITEM_MISSING', itemPage(), itemPage('<p id="t-rule">Rule.</p>'));
});
