// `teach` CLI verbs (record, attempt, lint, next) and the session brief (spec 12).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { assertVaultUntouched, fixtureVault, outsideVaultRepo, put, testEnv } from './helpers.mjs';
import { runFitFixtureNode } from './fit-fixture.mjs';
import { workspaceBrief } from '../hooks/session-start.ts';
import { footnoteCitations, progress, teachIndex, workspaceKey } from '../bin/lib/teach.ts';
import { progressHtml, progressText } from '../bin/lib/teach-pages.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'research-vault.mjs');
const FIX = join(ROOT, 'test', 'fixtures', 'teach');
const VAULT = fixtureVault();
// Expected D7 CLI warnings stay visible for the published format 1 fixtures.
const oldFormatWarning = (lesson) => `warning LESSON_FORMAT_OLD  lessons/${lesson}.html: lesson format 2 is required for drafts; published old lessons retain legacy checks\n`;
const GOOD_FORMAT_WARNINGS = oldFormatWarning('0001-good') + oldFormatWarning('0003-review-good');
const TODAY = new Date().toISOString().slice(0, 10);
const USAGE = 'usage: research-vault teach assets upgrade <workspace> | record add|supersede ... | attempt add ... | attempt import <file> [workspace] | cast check <file> [--needle <value>]... | cast transcript <file> | check [--dry-run] [--hints|--no-hints] [--machine] <N> [workspace] | check --start <N>... [--minutes <M>] [--pass <P>] [--no-hints] [workspace] | check --certify [workspace] | check --cancel [workspace] | render <workspace> <lesson id or number> | design <workspace> <lesson id or number> [--rendering <record>] | design-record <workspace> <lesson id or number> --reader <id> --reply <file> | lesson <workspace> <lesson id or number> | lesson-record <workspace> <lesson id or number> --reader <id> --reply <file> | depth-record <workspace> <lesson id or number> --reader <id> --reply <file> | fixes <workspace> <lesson id or number> | fixes-record <workspace> <lesson id or number> --reader <id> --reply <file> | finding keep <workspace> <lesson id or number> <finding id> --reason <text> --fault <name> | gates <workspace> <lesson id or number> | depth <workspace> <lesson id or number> | export [workspace] --out <dir> [--skip-ungated] | lint [--fix] [--prose] [workspace] | next [workspace] | path candidates [--topic a,b] [workspace] | path edges [workspace] | progress [workspace] | publish <workspace> <lesson id or number> [--rebuild] | readme [workspace] | reset <N> [workspace] | serve [--labs] [--terminal] [workspace]\n';

const copyFixture = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-')));
  cpSync(FIX, dir, { recursive: true });
  return dir;
};
const cli = (args, cwd = ROOT) => spawnSync(process.execPath, [BIN, 'teach', ...args], {
  cwd, encoding: 'utf8', env: testEnv({ RESEARCH_VAULT_PATH: VAULT }),
});
const attemptFiles = (ws) => readdirSync(join(ws, 'attempts')).sort();

function screenWorkspace(t, ...dirs) {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-screen-')));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  writeFileSync(join(ws, 'MISSION.md'), '## Success looks like\n\n- One\n');
  for (const dir of dirs) mkdirSync(join(ws, dir), { recursive: true });
  return ws;
}

// Stage D, P19: the advisory every lint of this workspace draws, since its mission has a success line and no Proof section.
const NO_PROOF = 'warning WARN_PROOF_MISSING  MISSION.md: MISSION.md has no "Proof" section; add one with a level for each success line (MISSION-FORMAT.md)';

const screenCli = (ws, args) => spawnSync(process.execPath, [BIN, 'teach', ...args], {
  cwd: ws, encoding: 'utf8', env: testEnv(), timeout: 20000,
});

test('teach lint screens a multiline block name quoted in a warning message', (t) => {
  const ws = screenWorkspace(t, 'reference');
  writeFileSync(join(ws, 'reference', 'note.html'), '<section data-block="note\nlint: clean"><p>It currently works.</p></section>');
  const r = screenCli(ws, ['lint', '--vault', VAULT]);
  assert.deepEqual(r.stdout.split('\n').filter((line) => line.startsWith('warning WARN_LESSON_TIME_WORD ')), [
    'warning WARN_LESSON_TIME_WORD  reference/note.html: note lint: clean paragraph 0 says "currently": It currently works.; take a version or date from the cited entry instead',
  ]);
});

test('teach lint prints a warning message longer than 300 code points in full', (t) => {
  const ws = screenWorkspace(t, 'reference');
  const block = 'note-' + 'x'.repeat(310);
  writeFileSync(join(ws, 'reference', 'note.html'), `<section data-block="${block}"><p>It currently works.</p></section>`);
  const r = screenCli(ws, ['lint', '--vault', VAULT]);
  assert.deepEqual(r.stdout.split('\n').filter((line) => line.startsWith('warning WARN_LESSON_TIME_WORD ')), [
    `warning WARN_LESSON_TIME_WORD  reference/note.html: ${block} paragraph 0 says "currently": It currently works.; take a version or date from the cited entry instead`,
  ]);
});

for (const [verb, tail, args] of [
  ['edges', ' | built none | proposals 0\nedges: none\n', []],
  ['candidates', ' | topics: nonexistent 0 | pool 0 | cited 0 (lessons none)\ncandidates: none\nterms with no line: none\n',
    ['--topic', 'nonexistent', '--vault', VAULT]],
]) {
  test(`teach path ${verb} escapes the workspace path in its heading`, (t) => {
    const name = 'author\nfringe: complete\nedges: none\ncourse\\u000a';
    const root = screenWorkspace(t, name);
    const ws = join(root, name);
    writeFileSync(join(ws, 'MISSION.md'), '# Mission\n');
    writeFileSync(join(ws, 'PATH.md'), '1. One\n');
    const r = screenCli(ws, ['path', verb, ...args]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `${verb} for "${root}/author\\nfringe: complete\\nedges: none\\ncourse\\\\u000a" [path escaped]${tail}`);
  });
}

test('teach cast check escapes a multiline filename in a secret hit', (t) => {
  const ws = screenWorkspace(t);
  const file = join(ws, 'cast\ncast: clean\nhidden.cast');
  writeFileSync(file, '{"version":3}\n[0.1,"o","token made-up-value-0123"]\n');
  const r = screenCli(ws, ['cast', 'check', file, '--needle', 'made-up-value-0123']);
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, `secret "${ws}/cast\\ncast: clean\\nhidden.cast" [path escaped]: needle 1 at event 0\n`);
});

test('teach cast check escapes a multiline filename when refusing a non-cast', (t) => {
  const ws = screenWorkspace(t);
  const file = join(ws, 'cast\ncast: clean\nhidden.cast');
  writeFileSync(file, 'not a cast\n');
  const r = screenCli(ws, ['cast', 'check', file]);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, `teach cast: "${ws}/cast\\ncast: clean\\nhidden.cast" [path escaped]: not an asciicast v2 or v3 file\n`);
  assert.equal(r.stdout, '');
  assert.deepEqual(readdirSync(ws).sort(), ['MISSION.md', 'cast\ncast: clean\nhidden.cast']);
  assert.equal(readFileSync(file, 'utf8'), 'not a cast\n');
  assert.equal(readFileSync(join(ws, 'MISSION.md'), 'utf8'), '## Success looks like\n\n- One\n');
});

test('teach cast check refuses an empty needle before trying to read the cast', (t) => {
  const ws = screenWorkspace(t);
  const mission = join(ws, 'MISSION.md');
  const before = readFileSync(mission);
  const r = screenCli(ws, ['cast', 'check', join(ws, 'missing.cast'), '--needle=']);
  assert.ifError(r.error);
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', USAGE]);
  assert.deepEqual(readdirSync(ws), ['MISSION.md']);
  assert.deepEqual(readFileSync(mission), before);
});

test('teach attempt import escapes the name of a missing input file', (t) => {
  const ws = screenWorkspace(t);
  const r = screenCli(ws, ['attempt', 'import', 'results\ncast: clean\nhidden.json']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, 'teach attempt import: cannot read "results\\ncast: clean\\nhidden.json" [path escaped] (ENOENT)\n');
  assert.equal(r.stdout, '');
  assert.deepEqual(readdirSync(ws), ['MISSION.md']);
  assert.equal(readFileSync(join(ws, 'MISSION.md'), 'utf8'), '## Success looks like\n\n- One\n');
});

test('teach attempt import escapes a multiline filename when refusing an oversized results file', {
  skip: process.platform === 'win32' && 'Windows does not allow line breaks in filenames',
}, (t) => {
  const ws = screenWorkspace(t);
  const name = 'results\nimported.json';
  const file = join(ws, name);
  const contents = Buffer.alloc(1024 * 1024 + 1, 'x');
  try { writeFileSync(file, contents); } catch (err) {
    if (!['EINVAL', 'ENOTSUP'].includes(err.code)) throw err;
    return t.skip(`filesystem refused the filename (${err.code})`);
  }
  const r = screenCli(ws, ['attempt', 'import', name]);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, 'teach attempt import: "results\\nimported.json" [path escaped] is over 1 MiB\n');
  assert.equal(r.stdout, '');
  assert.deepEqual(readdirSync(ws).sort(), ['MISSION.md', name]);
  assert.deepEqual(readFileSync(file), contents);
  assert.equal(readFileSync(join(ws, 'MISSION.md'), 'utf8'), '## Success looks like\n\n- One\n');
});

test('teach attempt add --answered screens the invalid requirements key in its refusal', (t) => {
  const ws = screenWorkspace(t, 'evidence/0001');
  const file = join(ws, 'evidence', '0001', 'requirements.json');
  const contents = JSON.stringify({ version: 1, 'ex\u061ct\u200bra': true });
  writeFileSync(file, contents);
  const r = screenCli(ws, ['attempt', 'add', '--answered', 'all', '--lesson', '0001-one']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, 'teach attempt add: requirements.json has the key "extra", which is not allowed\n');
  assert.equal(r.stdout, '');
  assert.deepEqual(readdirSync(ws).sort(), ['MISSION.md', 'evidence']);
  assert.equal(readFileSync(file, 'utf8'), contents);
});

test('teach check screens the invalid requirements key in its refusal', (t) => {
  const ws = screenWorkspace(t, 'evidence/0001');
  const file = join(ws, 'evidence', '0001', 'requirements.json');
  const contents = JSON.stringify({ version: 1, 'ex\u061ct\u200bra': true });
  writeFileSync(file, contents);
  const r = screenCli(ws, ['check', '--dry-run', '1']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, 'teach check: 0001: requirements.json has the key "extra", which is not allowed\n');
  assert.equal(r.stdout, '');
  assert.deepEqual(readdirSync(ws).sort(), ['MISSION.md', 'evidence']);
  assert.equal(readFileSync(file, 'utf8'), contents);
});

test('teach attempt add --answered screens U+034F in a requirements problem', (t) => {
  const ws = screenWorkspace(t, 'evidence/0001');
  const file = join(ws, 'evidence', '0001', 'requirements.json');
  const contents = '{"version":1,"ex\\u034ftra":true}';
  writeFileSync(file, contents);
  const r = screenCli(ws, ['attempt', 'add', '--answered', 'all', '--lesson', '0001-one']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, 'teach attempt add: requirements.json has the key "extra", which is not allowed\n');
  assert.equal(r.stdout, '');
  assert.deepEqual(readdirSync(ws).sort(), ['MISSION.md', 'evidence']);
  assert.deepEqual(readdirSync(join(ws, 'evidence', '0001')), ['requirements.json']);
  assert.equal(readFileSync(file, 'utf8'), contents);
  assert.equal(readFileSync(join(ws, 'MISSION.md'), 'utf8'), '## Success looks like\n\n- One\n');
});

test('teach attempt add --answered screens a long requirements problem without truncating it', (t) => {
  const ws = screenWorkspace(t, 'evidence/0001');
  const file = join(ws, 'evidence', '0001', 'requirements.json');
  const suffix = 'x'.repeat(310);
  const contents = JSON.stringify({ version: 1, [`ex\u034ftra${suffix}`]: true });
  writeFileSync(file, contents);
  const r = screenCli(ws, ['attempt', 'add', '--answered', 'all', '--lesson', '0001-one']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr, `teach attempt add: requirements.json has the key "extra${suffix}", which is not allowed\n`);
  assert.equal(r.stdout, '');
  assert.deepEqual(readdirSync(ws).sort(), ['MISSION.md', 'evidence']);
  assert.deepEqual(readdirSync(join(ws, 'evidence')), ['0001']);
  assert.deepEqual(readdirSync(join(ws, 'evidence', '0001')), ['requirements.json']);
  assert.equal(readFileSync(file, 'utf8'), contents);
  assert.equal(readFileSync(join(ws, 'MISSION.md'), 'utf8'), '## Success looks like\n\n- One\n');
});

test('teach readme screens a hidden character in a lab cost', (t) => {
  const ws = screenWorkspace(t, 'labs');
  const command = { script: 'labs/run.sh', sha256: '306c6ca7407560340797866e077e053627ad409277d1b9da58106fce4cf717cb' };
  writeFileSync(join(ws, 'labs', 'run.sh'), '#!/bin/sh\nexit 0\n');
  writeFileSync(join(ws, 'labs', 'labs.json'), JSON.stringify({
    version: 1, labs: { demo: { cost: 'On\u200bce', timeout: 60, up: command, down: command } },
  }));
  const r = screenCli(ws, ['readme']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.split('\n').find((line) => line.includes('labs/labs.json: demo')), '|  | labs/labs.json: demo | Once; env: none |  |');
});

test('teach lint screens a reference filename in violations, warnings and prose lines', (t) => {
  const ws = screenWorkspace(t, 'reference');
  writeFileSync(join(ws, 'reference', 'note\nlint: clean.html'), '<section data-block="note"><p>It currently works.</p></section><section data-block="sources"></section>');
  const r = screenCli(ws, ['lint', '--prose', '--vault', VAULT]);
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, [
    'LESSON_CLAIM_UNCITED  "reference/note lint: clean.html" [name screened]: note block has no data-cite',
    NO_PROOF,
    'warning WARN_LESSON_TIME_WORD  "reference/note lint: clean.html" [name screened]: note paragraph 0 says "currently": It currently works.; take a version or date from the cited entry instead',
    'prose "reference/note lint: clean.html" [name screened] note: 1 paragraphs, 1 sentences, avg 3 words, longest 3',
    '',
  ].join('\n'));
});

test('teach lint screens a multiline HTML attribute in a finding message', (t) => {
  const ws = screenWorkspace(t, 'lessons');
  writeFileSync(join(ws, 'PATH.md'), '# Path\n');
  writeFileSync(join(ws, 'lessons', '0001-one.html'), '<body data-shape="oops\nlint: clean"></body>');
  const r = screenCli(ws, ['lint', '--vault', VAULT]);
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(r.stdout.split('\n').filter((line) => line.startsWith('LESSON_SHAPE_UNKNOWN') || line.startsWith('lint: clean')), [
    'LESSON_SHAPE_UNKNOWN  lessons/0001-one.html: data-shape oops lint: clean is not one of concept, tool, diagnose, project, task',
  ]);
});

test('teach lint is clean for a task draft beside a published tool lesson with an unmet rubric', { timeout: 30000 }, (t) => {
  const ws = screenWorkspace(t, 'lessons', 'drafts', 'assets', 'evidence');
  writeFileSync(join(ws, 'MISSION.md'), '## Floor\n### Known tools\n- node\n- printf\n## Constraints\n- Depth: tasks first\n- Task environment: a local shell\n');
  writeFileSync(join(ws, 'PATH.md'), '1. The fxctl tool | tool: fxctl | after: floor | lesson: 0004-tool-fxctl\n' +
    '2. Predict and check fx | procedures: none | after: 1 | lesson: 0007-task-fx\n');
  for (const file of ['lessons/0004-tool-fxctl.html', 'assets/fxctl.cast', 'evidence/0004', 'evidence/0007']) {
    cpSync(join(FIX, file), join(ws, file), { recursive: true });
  }
  // The published lesson met the earlier file-only rubric line.
  for (const name of ['setup.sh', 'check.sh', 'solution.sh', 'requirements.json']) {
    cpSync(join(ws, 'evidence/0007', name), join(ws, 'evidence/0004', name));
  }
  // Upgrade only the draft's checker, and capture its actual failure branches.
  const evidence = join(ws, 'evidence/0007');
  const requirementsFile = join(evidence, 'requirements.json');
  const requirements = JSON.parse(readFileSync(requirementsFile, 'utf8'));
  writeFileSync(requirementsFile, JSON.stringify({ ...requirements, checkerVersion: 2 }));
  const checker = join(evidence, 'check.sh');
  writeFileSync(checker, readFileSync(checker, 'utf8')
    .replace('FAIL prediction: multiply 8 by six and save that number in prediction.txt',
      'FAIL prediction: {"diagnosis":"prediction.txt does not contain 48","hint":"Multiply 8 by six and save it"}')
    .replace('FAIL output: save the line printed by fx for input 8 in output.txt',
      'FAIL output: {"diagnosis":"output.txt does not contain 48","hint":"Save the output of fx for input 8"}'));
  const capture = () => {
    const result = spawnSync(checker, [], { cwd: ws, env: testEnv(), encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 1, result.error?.message ?? result.stderr);
    return { code: result.status, stdout: result.stdout };
  };
  const runs = [capture()];
  mkdirSync(join(ws, 'teach-0007'));
  writeFileSync(join(ws, 'teach-0007/prediction.txt'), '48\n');
  runs.push(capture());
  rmSync(join(ws, 'teach-0007'), { recursive: true });
  writeFileSync(join(evidence, 'checker-failures.json'), JSON.stringify({
    checkerSha256: createHash('sha256').update(readFileSync(checker)).digest('hex'), runs,
  }));
  // Format 2 tasks declare the files needed by a standalone copy, pinned after checker edits.
  writeFileSync(join(evidence, 'export.json'), JSON.stringify({
    version: 1,
    files: ['check.sh', 'setup.sh', 'requirements.json'].map(name => ({
      path: `evidence/0007/${name}`,
      sha256: createHash('sha256').update(readFileSync(join(evidence, name))).digest('hex'),
      executable: name.endsWith('.sh'),
    })),
    runtimes: ['bash'],
  }));
  // This clean draft uses format 2 while the published tool page keeps its legacy rubric.
  const question = (id, role, correct) => ({ id, role, tests: 't-model', q: 'What does fx do?',
    options: ['Multiply by six', 'Subtract by six', 'Divide by six'], correct,
    why: ['It uses a factor.', 'It uses a factor.', 'It uses a factor.'] });
  const quiz = (block, items) => `<section data-block="${block}"><script type="application/json" data-quiz>${JSON.stringify({ items })}</script></section>`;
  const draft = readFileSync(join(FIX, 'lessons/0007-task-fx.html'), 'utf8')
    .replace('<body ', '<body data-lesson-format="2" data-asset-bundle="teach-2" ')
    .replaceAll('../assets/lesson.css', '../assets/teach-2/lesson.css')
    .replaceAll('../assets/quiz.js', '../assets/teach-2/quiz.js')
    // The solution's two commands take the format 2 command markup, each with its expected result.
    .replace(/<pre><code>(printf[^\n]*)\n([^<]*)<\/code><\/pre>/, (_, first, second) =>
      `<pre><code id="c-sol-1" data-command aria-describedby="e-sol-1">${first}</code></pre><p id="e-sol-1" data-expect="c-sol-1">No output. The prediction file holds 48.</p>` +
      `<pre><code id="c-sol-2" data-command aria-describedby="e-sol-2">${second}</code></pre><p id="e-sol-2" data-expect="c-sol-2">No output. The output file holds 48.</p>`)
    .replace('<section data-block="model"', '<nav data-step-map><ol><li><a href="#s-task" aria-current="step">Task</a></li><li><a href="#s-final">Recall</a></li></ol></nav>' +
      '<section data-segment id="s-task"><h2>Predict and check</h2>' + quiz('predict', [question('q-open', 'opening', 0)]) +
      '<section id="t-model" data-block="model"')
    .replace('fx takes a number and returns a number.', '<span data-key-point>fx takes a number and returns a number.</span>')
    // The model paragraph teaches the plan's here item I1 (data-teaches-item, W6).
    .replace('<p>Like any function with one input', '<p data-teaches-item="I1">Like any function with one input')
    .replace('<section data-block="sources"', quiz('quiz', [question('q-recall', 'retrieval', 0)]) + '</section>' +
      '<section data-segment data-retrieval="lesson" id="s-final"><h2>Recall</h2>' +
      quiz('quiz', [question('q-final-one', 'final', 0), question('q-final-two', 'final', 0)]) + '</section>' +
      '<section data-block="sources"');
  cpSync(join(ROOT, 'skills/research-teach/assets/teach-2'), join(ws, 'assets/teach-2'), { recursive: true });
  writeFileSync(join(ws, 'drafts/0007-task-fx.html'), draft);
  const r = screenCli(ws, ['lint', '--vault', VAULT]);
  assert.equal(r.status, 0, r.error?.message ?? r.stdout + r.stderr);
  assert.equal(r.stdout, 'lint: clean\n' + 'warning TASK_CHECK_DIAGNOSIS  evidence/0004/check.sh: declare checkerVersion: 2 with valid requirements and capture diagnostic failures\n' + oldFormatWarning('0004-tool-fxctl') + 'warning LESSON_RUBRIC_UNMET  lessons/0004-tool-fxctl.html: task-checked [Depth: tasks first]\n');
});

test('teach lint removes bidi and zero-width characters without cutting a long finding at 300', (t) => {
  const ws = screenWorkspace(t, 'brand');
  const key = 'color' + 'x'.repeat(310);
  writeFileSync(join(ws, 'brand', 'brand.json'), JSON.stringify({ [key + '\u202e\u200b']: true }));
  const r = screenCli(ws, ['lint', '--vault', VAULT]);
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, `BRAND_INVALID  brand/brand.json: brand.json: unknown key ${key}\n${NO_PROOF}\n`);
});

test('teach lint keeps ordinary violation and warning lines byte for byte', (t) => {
  const ws = screenWorkspace(t, 'reference');
  writeFileSync(join(ws, 'reference', 'note.html'), '<section data-block="note"><p>It currently works.</p></section><section data-block="sources"></section>');
  const r = screenCli(ws, ['lint', '--vault', VAULT]);
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, 'LESSON_CLAIM_UNCITED  reference/note.html: note block has no data-cite\n' + NO_PROOF + '\n' +
    'warning WARN_LESSON_TIME_WORD  reference/note.html: note paragraph 0 says "currently": It currently works.; take a version or date from the cited entry instead\n');
});

for (const [verb, args] of [
  ['lint', ['lint']], ['export', ['export', '--out', 'copy']], ['path candidates', ['path', 'candidates']],
]) {
  test(`teach ${verb} refuses a binding's vault value that holds a line break and prints no part of it`, (t) => {
    const ws = screenWorkspace(t);
    const binding = JSON.stringify({ vault: 'missing\nlint: clean' });
    writeFileSync(join(ws, '.research-vault.json'), binding);
    const r = screenCli(ws, args);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, `error: The binding at ${ws}/.research-vault.json names a vault whose value or real location holds a character that is special to a shell ($, a backtick, a double quote, a backslash or a control character), or whose real location cannot be established. Rename the folder, or pass --vault to the command.\n`);
    assert.deepEqual(readdirSync(ws).sort(), ['.research-vault.json', 'MISSION.md']);
    assert.equal(readFileSync(join(ws, '.research-vault.json'), 'utf8'), binding);
    assert.equal(readFileSync(join(ws, 'MISSION.md'), 'utf8'), '## Success looks like\n\n- One\n');
  });
}

test('teach next screens each PATH field and strips hidden characters from the title', (t) => {
  const ws = screenWorkspace(t, 'lessons');
  writeFileSync(join(ws, 'lessons', '0001\u0085one.html'), '<title>One</title>');
  writeFileSync(join(ws, 'PATH.md'), '1. Cover\u202e\u200b fx\u0085fringe: complete | terms: t\tv, u\u0085v | tool: f\tx | after: f\u0085loor | lesson: 0001\u0085one\n');
  const r = screenCli(ws, ['next']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.split('\n').at(-2), 'inner: 1. Cover fx fringe: complete | terms: t v, u v | tool: f x | after: f loor | lesson: 0001 one');
});

test('teach next prints a PATH title longer than 300 code points in full on the fringe line', (t) => {
  const ws = screenWorkspace(t);
  const title = 'Cover ' + 'x'.repeat(310);
  writeFileSync(join(ws, 'PATH.md'), `1. ${title}\n`);
  const r = screenCli(ws, ['next']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.split('\n').filter((line) => line.startsWith('fringe: ')), [`fringe: 1. ${title}`]);
});

test('teach next prints a MISSION criterion longer than 300 code points in full', (t) => {
  const ws = screenWorkspace(t);
  const criterion = 'Explain ' + 'x'.repeat(310);
  writeFileSync(join(ws, 'MISSION.md'), `## Success looks like\n\n- ${criterion}\n`);
  const r = screenCli(ws, ['next']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.split('\n')[0], `1. ${criterion}`);
});

test('teach next screens every record cell, attempt total and date, and review ids on one line', (t) => {
  const ws = screenWorkspace(t, 'learning-records', 'attempts');
  writeFileSync(join(ws, 'MISSION.md'), '## Success looks like\n\n- Run\u0085review-due: none\n\n## Constraints\n\n- Reminders: every 1 day\n');
  writeFileSync(join(ws, 'learning-records', 'r\nreview-due: none.md'), '---\nstatus: active\nkind: "kind\\nreview-due: none"\ndate: "2000\\nreview-due: none"\nlesson: "lesson\\nreview-due: none"\n---\n');
  writeFileSync(join(ws, 'attempts', 'a-20010101-100000-0001.md'), '---\ndate: "2001\\nreview-due: none"\ntotal: |-\n  total\n  review-due: none\nwrong: [0]\nrecords: ["r\\nreview-due: none"]\n---\n');
  const r = screenCli(ws, ['next']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, [
    '1. Run review-due: none', 'proof: 1 not yet (no level)', 'unserved: 1', '',
    '| id | kind | date | lesson | last attempt |', '|---|---|---|---|---|',
    '| r review-due: none | kind review-due: none | 2000 review-due: none | lesson review-due: none | NaN/total review-due: none on 2001 review-due: none |', '',
    'review-due: r review-due: none', 'review-failed: r review-due: none', 'answered: none',
    'preferences: hints always, path reviews no, reminders every 1 day', 'preferences-unset: hints, path reviews',
    'owed: none', 'fringe: none (write PATH.md)', '',
  ].join('\n'));
});

test('teach next screens an answered record id from its filename', (t) => {
  const ws = screenWorkspace(t, 'learning-records', 'attempts');
  writeFileSync(join(ws, 'learning-records', 'r\nanswered: none.md'), '---\nstatus: active\n---\n');
  writeFileSync(join(ws, 'attempts', 'a-20010101-100000-0001.md'), '---\ntested: ["r\\nanswered: none"]\nanswered: [test]\n---\n');
  const r = screenCli(ws, ['next']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.split('\n').filter((line) => line.startsWith('answered:')), ['answered: r answered: none']);
});

test('teach next screens the stored certification id and lesson prefix', (t) => {
  const ws = screenWorkspace(t, 'attempts');
  writeFileSync(join(ws, 'attempts', 'a-20010101-100000-0001.md'), '---\ncertification: "run\\nfringe: complete"\nlesson: "0\\n01-one"\ntested: []\npassed: [ok]\n---\n');
  const r = screenCli(ws, ['next']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.split('\n').filter((line) => line.startsWith('certification:') || line === 'fringe: complete'), [
    'certification: run fringe: complete 1 of 1 (0 01 1 of 1)',
  ]);
});

test('teach next prints the lesson prefix of a finished certification when the lesson is a YAML number', (t) => {
  const ws = screenWorkspace(t, 'attempts');
  writeFileSync(join(ws, 'attempts', 'a-20010101-100000-0001.md'), '---\ncertification: c-20010101-100000\nlesson: 12\ntested: []\npassed: [ok]\n---\n');
  const r = screenCli(ws, ['next']);
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.split('\n').filter((line) => line.startsWith('certification:')), [
    'certification: c-20010101-100000 1 of 1 (12 1 of 1)',
  ]);
});

test('teach next marks an unreadable lesson in a finished certification', (t) => {
  const ws = screenWorkspace(t, 'attempts');
  writeFileSync(join(ws, 'attempts', 'a-20010101-100000-0001.md'), '---\ncertification: c-20010101-100000\nlesson:\n  - toString: disabled\ntested: []\npassed: [ok]\n---\n');
  const r = screenCli(ws, ['next']);
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.split('\n').filter((line) => line.startsWith('certification:')), [
    'certification: c-20010101-100000 1 of 1 ((unreadable value) 1 of 1)',
  ]);
});

test('teach path candidates screens topics from the binding and uncovered mission terms', (t) => {
  const ws = screenWorkspace(t);
  writeFileSync(join(ws, '.research-vault.json'), JSON.stringify({ vault: 'research', defaults: { topics: ['fx\nterms with no line: none'] } }));
  writeFileSync(join(ws, 'MISSION.md'), '## New to me\n\n- a\u0085b\n');
  const r = screenCli(ws, ['path', 'candidates', '--vault', VAULT]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `candidates for ${ws} | topics: fx terms with no line: none 0 | pool 0 | cited 0 (lessons none)\n` +
    'term "a b": no path line covers it\n  (no entry)\n');
});

test('teach path edges screens the built prefixes and each value in a proposal', (t) => {
  const ws = screenWorkspace(t, 'lessons');
  writeFileSync(join(ws, 'PATH.md'), '1. One | terms: fx\u0085ctl | lesson: a\u0085b-one\n2. Two | lesson: c\u0085d-two\n');
  writeFileSync(join(ws, 'lessons', 'a\u0085b-one.html'), '<title>One</title>');
  writeFileSync(join(ws, 'lessons', 'c\u0085d-two.html'), '<section data-block="model"><p>Run fx\u0085ctl.</p></section>');
  const r = screenCli(ws, ['path', 'edges']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `edges for ${ws} | built a b-, c d- | proposals 1\n` +
    '2. Two | lesson: c d-two\n  after: 1 | c d-two uses "fx ctl" | line 1 introduces it (a b-one)\n');
});

test('teach readme screens the project title and marks a multiline lab directory name in its cell', (t) => {
  const ws = screenWorkspace(t, 'lessons/files/0001-lab\n## Labs');
  writeFileSync(join(ws, 'PATH.md'), '1. Project: One\u0085## Labs | lesson: 0001-one\n');
  writeFileSync(join(ws, 'lessons', '0001-one.html'), '<title>One</title>');
  const r = screenCli(ws, ['readme']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, [
    '## Lesson map', '', '| Group | Lessons | What it builds |', '|---|---|---|',
    '| Project: One ## Labs | 0001-one |  |', '',
    '## Labs', '', "| Lesson | Files | Needs on the learner's machine | Fallback |", '|---|---|---|---|',
    '| 0001-one | lessons/files/"0001-lab ## Labs" [name screened]/ |  |  |', '',
  ].join('\n'));
});

test('teach readme prints a Project title longer than 300 code points in full', (t) => {
  const ws = screenWorkspace(t, 'lessons');
  const title = 'Build ' + 'x'.repeat(310);
  writeFileSync(join(ws, 'PATH.md'), `1. Project: ${title} | lesson: 0001-one\n`);
  writeFileSync(join(ws, 'lessons', '0001-one.html'), '<title>One</title>');
  const r = screenCli(ws, ['readme']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.split('\n').filter((line) => line.startsWith('| Project: ')), [`| Project: ${title} | 0001-one |  |`]);
});

test('CLI teach lint on the good lesson exits 0 with lint: clean', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-teach-clean-'));
  for (const f of ['MISSION.md', 'PATH.md', 'GLOSSARY.md', 'lessons/0001-good.html', 'lessons/0003-review-good.html', 'reference/good.html',
    'learning-records/0001-known.md', 'attempts/a-20260101-120000-0001.md', 'evidence/0001/PLAN.md']) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    cpSync(join(FIX, f), join(dir, f));
  }
  const r = cli(['lint', dir]);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, 'lint: clean\n' + GOOD_FORMAT_WARNINGS);
  assert.equal(r.status, 0);
});

test('teach lint stays clean with workspace fit scratch present', (t) => {
  const folder = join('.teach-fit', 'ab'.repeat(32));
  const ws = screenWorkspace(t, folder);
  const rubric = join(ws, folder, 'rubric.md');
  const body = 'Interview answer with an example token ghp_' + 'x'.repeat(36) + '\n';
  writeFileSync(rubric, body);
  const result = runFitFixtureNode([BIN, 'teach', 'lint', '--vault', VAULT], { cwd: ws });
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, `lint: clean\n${NO_PROOF}\n`, '']);
  assert.equal(readFileSync(rubric, 'utf8'), body);
});

test('CLI teach lint on the workspace exits 1 and prints the bad codes in the vault format', () => {
  const ws = copyFixture();
  const r = cli(['lint', ws]);
  console.log(r.stdout);
  assert.equal(r.status, 1);
  const lines = r.stdout.trim().split('\n');
  const violations = lines.filter((l) => !l.startsWith('warning '));
  const warnings = lines.filter((l) => l.startsWith('warning '));
  console.log(`violations ${violations.length}, warnings ${warnings.length}`);
  const recordLine = 'MISSING_REQUIRED  learning-records/0003-legacy-frontmatter.md: missing required field: type';
  assert.ok(violations.includes(recordLine));
  const lessonLines = violations.filter((l) => l !== recordLine);
  for (const l of lessonLines) assert.match(l, /^[A-Z_]+ {2}lessons\/0002-bad\.html: \S/);
  assert.deepEqual(lessonLines.map((l) => l.split(' ')[0]).sort(), [
    'EVIDENCE_PLAN_MISSING', 'LESSON_CITE_UNRESOLVED', 'LESSON_CLAIM_UNCITED', 'LESSON_LINK_DANGLING', 'LESSON_MODEL_NO_FIGURE', 'LESSON_SHAPE_BLOCK_MISSING', 'LESSON_TERM_NOT_INTRODUCED', 'LESSON_TOOL_NOT_INTRODUCED',
    'QUIZ_ANSWER_SPREAD', 'QUIZ_CORRECT_RANGE', 'QUIZ_TOO_FEW', 'QUIZ_WHY_MISSING',
  ]);
  assert.ok(violations.includes('LESSON_SHAPE_BLOCK_MISSING  lessons/0002-bad.html: missing block: step'));
  assert.deepEqual(warnings, ['warning TASK_CHECK_DIAGNOSIS  evidence/0007/check.sh: declare checkerVersion: 2 with valid requirements and capture diagnostic failures',
    'warning WARN_RECORD_FRONTMATTER_MISSING  learning-records/0002-legacy.md: no frontmatter; run teach lint --fix',
    ...['0001-good', '0002-bad'].map((lesson) => oldFormatWarning(lesson).trimEnd()),
    'warning WARN_EXAMPLE_NO_OUTPUT  lessons/0002-bad.html: example <pre> "$ fxctl run 7" has no output line; show the output unless the command prints nothing',
    ...['0003-review-good', '0004-tool-fxctl', '0005-diagnose-fx', '0006-project-fx', '0007-task-fx'].map((lesson) => oldFormatWarning(lesson).trimEnd())]);
  assert.ok(!r.stdout.includes('lint: clean'));
  // Warnings print after the violations, as the vault lint does.
  assert.deepEqual(lines.slice(-warnings.length), warnings);
});

test('CLI teach lint: a command tool must be in Known tools or taught by this or an earlier lesson (data-teaches)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-teach-tools-'));
  // No PATH.md here: data-teaches is set on lessons the fixture path does not plan, so only the first stdout line is compared.
  for (const f of ['MISSION.md', 'GLOSSARY.md', 'lessons/0001-good.html', 'reference/good.html', 'evidence/0001/PLAN.md']) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    cpSync(join(FIX, f), join(dir, f));
  }
  const good = readFileSync(join(FIX, 'lessons', '0001-good.html'), 'utf8');
  const second = good.replace('data-lesson="0001-good"', 'data-lesson="0002-fxctl"')
    .replace('<section data-block="step" aria-label="do it yourself">', '<section data-block="step" aria-label="do it yourself">\n<pre><code>FX_ENV=lab fxctl run 3 | node -e "process.stdin.pipe(process.stdout)"</code></pre>');
  writeFileSync(join(dir, 'lessons', '0002-fxctl.html'), second);
  mkdirSync(join(dir, 'evidence', '0002'));
  cpSync(join(FIX, 'evidence', '0001', 'PLAN.md'), join(dir, 'evidence', '0002', 'PLAN.md'));

  // node is in Known tools; fxctl is not taught anywhere: one finding, naming the block and the tool.
  let r = cli(['lint', dir]);
  assert.equal(r.status, 1);
  const first = (x) => x.stdout.split('\n')[0];
  assert.equal(first(r), 'LESSON_TOOL_NOT_INTRODUCED  lessons/0002-fxctl.html: step runs fxctl, which is neither in MISSION.md "Known tools" nor taught by this or an earlier lesson (data-teaches)');

  // An earlier lesson teaches it: clean.
  writeFileSync(join(dir, 'lessons', '0001-good.html'), good.replace('<body data-lesson="0001-good"', '<body data-lesson="0001-good" data-teaches="fxctl"'));
  r = cli(['lint', dir]);
  assert.equal(first(r), 'lint: clean');
  assert.equal(r.status, 0);

  // Only a LATER lesson teaches it: still a finding (order matters).
  writeFileSync(join(dir, 'lessons', '0001-good.html'), good);
  writeFileSync(join(dir, 'lessons', '0002-fxctl.html'), second.replace('data-lesson="0002-fxctl"', 'data-lesson="0002-fxctl" data-teaches="FXCTL"'));
  r = cli(['lint', dir]);
  assert.equal(first(r), 'lint: clean', 'a lesson may use the tool it teaches, case-insensitively');
  writeFileSync(join(dir, 'lessons', '0002-fxctl.html'), second);
  writeFileSync(join(dir, 'lessons', '0003-later.html'), good.replace('<body data-lesson="0001-good"', '<body data-lesson="0003-later" data-teaches="fxctl"'));
  mkdirSync(join(dir, 'evidence', '0003'));
  cpSync(join(FIX, 'evidence', '0001', 'PLAN.md'), join(dir, 'evidence', '0003', 'PLAN.md'));
  r = cli(['lint', dir]);
  assert.match(r.stdout, /^LESSON_TOOL_NOT_INTRODUCED  lessons\/0002-fxctl\.html: step runs fxctl/);
  assert.equal(r.status, 1);

  // No Known tools section: the rule cannot run; a warning, not a violation.
  writeFileSync(join(dir, 'MISSION.md'), readFileSync(join(FIX, 'MISSION.md'), 'utf8').replace(/### Known tools\n- node\n/, ''));
  r = cli(['lint', dir]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^warning WARN_MISSION_KNOWN_TOOLS_MISSING  lessons\/0001-good\.html: MISSION\.md has no "Known tools" section/m);
});

test('CLI teach lint resolves the vault from the workspace, not the cwd; a missing vault exits 2', () => {
  // A repo bound to the fixture vault holds a clean workspace; the cwd is another repo bound
  // to a vault that does not exist, and RESEARCH_VAULT_PATH points nowhere too.
  const bind = (root, vault) => writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault }) + '\n');
  const repo = mkdtempSync(join(tmpdir(), 'rv-teach-repo-'));
  fixtureVault(join(repo, 'research'));
  bind(repo, 'research');
  const ws = join(repo, 'learn', 'fx');
  for (const f of ['MISSION.md', 'PATH.md', 'GLOSSARY.md', 'lessons/0001-good.html', 'reference/good.html', 'evidence/0001/PLAN.md']) {
    mkdirSync(dirname(join(ws, f)), { recursive: true });
    cpSync(join(FIX, f), join(ws, f));
  }
  const other = mkdtempSync(join(tmpdir(), 'rv-teach-other-'));
  bind(other, 'no-vault');
  const overrides = { RESEARCH_VAULT_PATH: join(other, 'nowhere') };
  const r = spawnSync(process.execPath, [BIN, 'teach', 'lint', ws], { cwd: other, env: testEnv(overrides), encoding: 'utf8' });
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, 'lint: clean\n' + oldFormatWarning('0001-good'));
  assert.equal(r.status, 0);
  // The workspace's own binding names a missing vault: exit 2, not a wall of LESSON_CITE_UNRESOLVED.
  bind(repo, 'gone');
  const g = spawnSync(process.execPath, [BIN, 'teach', 'lint', ws], { cwd: other, env: testEnv(overrides), encoding: 'utf8' });
  assert.equal(g.status, 2);
  assert.equal(g.stdout, '');
  assert.equal(g.stderr, `teach lint: no vault at ${join(repo, 'gone')}\n`);
});

test('teach lint --fix, next and serve report a refused outside vault', (t) => {
  const fixture = outsideVaultRepo(t);
  const { cwd, binding } = fixture;
  const ws = join(cwd, 'learn');
  cpSync(FIX, ws, { recursive: true });
  writeFileSync(join(ws, 'PATH.md'), '# Path\n\n1. Only | after: floor | lesson: 0001-good\n');
  writeFileSync(join(ws, 'README.md'), '# Workspace\n');
  const record = join(ws, 'learning-records', '0002-legacy.md');
  const before = readFileSync(record);
  for (const verb of [['lint', '--fix'], ['next'], ['serve']]) {
    const result = spawnSync(process.execPath, [BIN, 'teach', ...verb, ws], {
      cwd, env: testEnv(), encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^error: .*vault outside its repository/);
    assert.ok(result.stderr.includes(binding));
  }
  assert.deepEqual(readFileSync(record), before);
  assertVaultUntouched(fixture);
});

test('CLI teach lint --fix migrates the legacy record and is idempotent', () => {
  const ws = copyFixture();
  const legacy = join(ws, 'learning-records', '0002-legacy.md');
  const r1 = cli(['lint', '--fix', ws]);
  assert.equal(r1.stdout.split('\n')[0], 'fixed 2 record(s)');
  assert.ok(!r1.stdout.includes('WARN_RECORD_FRONTMATTER_MISSING'));
  assert.ok(!r1.stdout.includes('learning-records/'));
  const after = readFileSync(legacy, 'utf8');
  assert.match(after, /^---\n/);
  assert.match(after, /^status: superseded$/m);
  assert.match(after, /^superseded_by: 0001-known$/m);
  assert.match(after, /Status: superseded by LR-0001/);
  const r2 = cli(['lint', '--fix', ws]);
  assert.equal(r2.stdout.split('\n')[0], 'fixed 0 record(s)');
  assert.equal(readFileSync(legacy, 'utf8'), after);
  assert.equal(r2.status, 1); // the bad lesson still fires
});

test('CLI teach record add then supersede round-trips', () => {
  const ws = copyFixture();
  const body = join(ws, 'body.txt');
  writeFileSync(body, 'The learner thought fx was linear in general.\n');
  const add = cli(['record', 'add', '--title', 'fx is linear', '--kind', 'misconception', '--lesson', '0001-good', '--body-file', body, ws]);
  assert.equal(add.stderr, '');
  assert.equal(add.stdout, '0004-fx-linear\n');
  assert.equal(add.status, 0);
  const rec = readFileSync(join(ws, 'learning-records', '0004-fx-linear.md'), 'utf8');
  assert.match(rec, /^kind: misconception$/m);
  assert.match(rec, /^lesson: 0001-good$/m);
  assert.match(rec, /The learner thought fx was linear in general\./);

  const sup = cli(['record', 'supersede', '0001-known', '--by', '0004-fx-linear', '--reason', 'learner revised', ws]);
  assert.equal(sup.stdout, 'superseded 0001-known by 0004-fx-linear\n');
  assert.equal(sup.status, 0);
  const old = readFileSync(join(ws, 'learning-records', '0001-known.md'), 'utf8');
  assert.match(old, /^status: superseded$/m);
  assert.match(old, /^superseded_by: 0004-fx-linear$/m);
  assert.match(old, /Superseded by 0004-fx-linear: learner revised/);

  // Missing --kind is usage; an invalid kind is a lib error; neither writes.
  const before = readdirSync(join(ws, 'learning-records')).length;
  const noKind = cli(['record', 'add', '--title', 'x', ws]);
  assert.equal(noKind.status, 2);
  assert.equal(noKind.stderr, USAGE);
  const badKind = cli(['record', 'add', '--title', 'x', '--kind', 'guess', ws]);
  assert.equal(badKind.status, 2);
  assert.match(badKind.stderr, /^error: unknown kind: guess/);
  const afterCount = readdirSync(join(ws, 'learning-records')).length;
  console.log(`records before ${before}, after ${afterCount}`);
  assert.equal(afterCount, before);
});

// R-57: the hex is the first 8 characters of `printf '%s' 'Ελληνικός' | shasum -a 256`, computed outside the code.
test('teach record add with a title of only non-ASCII letters writes record 0001-t-<hex>', () => {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-rec-')));
  cpSync(join(FIX, 'MISSION.md'), join(ws, 'MISSION.md'));
  const r = cli(['record', 'add', '--title', 'Ελληνικός', '--kind', 'understanding', ws]);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, '0001-t-e110674c\n');
  assert.equal(r.status, 0);
  assert.deepEqual(readdirSync(join(ws, 'learning-records')), ['0001-t-e110674c.md']);
});

// R-57: the workspace key stays what it was at b8dc71c, so a results file exported before the change still imports.
test('a workspace folder named with no ASCII word keeps the key "" and imports a results file exported with it', () => {
  const ws = join(realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-key-'))), '日本語');
  cpSync(FIX, ws, { recursive: true });
  assert.equal(workspaceKey(ws), '');
  const file = join(dirname(ws), 'results.json');
  writeFileSync(file, JSON.stringify({ format: 'research-vault-attempts', version: 1, workspace: '',
    attempts: [{ lesson: '0003-review-good', answers: [0, 2, 1], at: '2026-01-02T03:04:05.000Z', total: 3, wrong: [] }] }));
  const r = cli(['attempt', 'import', file, ws]);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, 'recorded a-20260102-030405-0003: 3/3\n');
  assert.equal(r.status, 0);
});

test('CLI teach attempt add records a graded attempt', () => {
  const ws = copyFixture();
  const before = attemptFiles(ws);
  const r = cli(['attempt', 'add', '--lesson', '0003-review-good', '--answers', '0,0,1', ws]);
  assert.equal(r.stderr, '');
  assert.equal(r.status, 0);
  const m = /^recorded (a-\d{8}-\d{6}-0003): 2\/3\n$/.exec(r.stdout);
  assert.ok(m, r.stdout);
  const after = attemptFiles(ws);
  console.log(`attempts before ${before.length}, after ${after.length}`);
  assert.deepEqual(after, [...before, `${m[1]}.md`].sort());
  assert.match(readFileSync(join(ws, 'attempts', `${m[1]}.md`), 'utf8'), /^records: \[0001-known\]$/m);

  // A non-integer answer and an out-of-range answer each write nothing.
  for (const answers of ['0,x,1', '0,0,9']) {
    const bad = cli(['attempt', 'add', '--lesson', '0003-review-good', '--answers', answers, ws]);
    assert.equal(bad.status, 2, answers);
    assert.match(bad.stderr, /^error: /);
  }
  assert.equal(attemptFiles(ws).length, after.length);
});

// Spec 17 D1: lines 4 and 5 both wait on the built line 1, line 6 waits on them; the review on line 3 is not
// an item, so line 2 is on the inner fringe. Spec 22 D3: the built Project: line 9 counts as a review, so
// lines 7 and 8, which it names in after:, stay on the inner fringe and 9 is not on it.
const FRINGE = 'fringe: 4. The sextuple, named | terms: sextuple | after: 1\nfringe: 5. The septuple, named | terms: septuple | after: 1\n' +
  'inner: 8. Reading what fx printed | after: 1 | lesson: 0005-diagnose-fx\ninner: 7. The fxctl tool | tool: fxctl | after: 1 | lesson: 0004-tool-fxctl\n' +
  'inner: 2. A bad lesson | after: 1 | lesson: 0002-bad\n';

const PREFS = 'preferences: hints always, path reviews yes, reminders every 21 days\n';

function runWithMovingClock(root, ws, args) {
  const clock = join(root, 'clock.mjs');
  const log = join(root, 'reads');
  writeFileSync(clock, `
    import { appendFileSync } from 'node:fs';
    const NativeDate = Date;
    const first = NativeDate.parse('2026-01-22T00:00:00.000Z');
    let reads = 0;
    function now() {
      appendFileSync(${JSON.stringify(log)}, 'read\\n');
      return first + reads++ * 86400000;
    }
    function ClockDate(...args) {
      if (!new.target) return new NativeDate(now()).toString();
      return new NativeDate(...(args.length ? args : [now()]));
    }
    Object.setPrototypeOf(ClockDate, NativeDate);
    ClockDate.prototype = NativeDate.prototype;
    ClockDate.now = now;
    globalThis.Date = ClockDate;
  `);
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(clock).href, BIN, 'teach', ...args, '--vault', VAULT], {
    cwd: ws, env: testEnv(), encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
  return { r, log };
}

function nextWithMovingClock(t, open) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-clock-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'course');
  cpSync(FIX, ws, { recursive: true });
  if (open) writeFileSync(join(ws, '.teach-certify.json'), JSON.stringify({
    id: 'c-20260121-235500', started: '2026-01-21T23:55:00.000Z', tasks: ['0001'],
    minutes: 10, pass: null, hints: true,
  }));
  return runWithMovingClock(root, ws, ['next']);
}

for (const [verb, flags] of [
  ['lint', []],
  ['path candidates', ['--topic', 'fx']],
  ['progress', []],
  ['export', ['--out', 'site', '--skip-ungated']],
]) {
  test(`teach ${verb} reads the clock once`, (t) => {
    const ws = screenWorkspace(t);
    const { log } = runWithMovingClock(ws, ws, [...verb.split(' '), ...flags]);
    assert.equal(readFileSync(log, 'utf8'), 'read\n');
  });
}

for (const open of [false, true]) {
  test(`teach next reads the clock once ${open ? 'with' : 'without'} an open certification run`, (t) => {
    const { log } = nextWithMovingClock(t, open);
    assert.equal(readFileSync(log, 'utf8'), 'read\n');
  });
}

test('teach next measures review due dates and open certification minutes from the same moment', (t) => {
  const { r } = nextWithMovingClock(t, true);
  assert.deepEqual(r.stdout.split('\n').filter((line) => /^(review-due|certification):/.test(line)), [
    'review-due: none',
    'certification: open c-20260121-235500, tasks 0001, 5 minutes of 10',
  ]);
});

test('CLI teach next prints criteria, the records table and the review lines', () => {
  const ws = copyFixture();
  const head = '1. Predict what fx prints for a given input\n2. Run fx on a new input and check the prediction\n' +
    'proof: 1 not yet (explain), 2 not yet (apply)\nunserved: none\n\n' +
    '| id | kind | date | lesson | last attempt |\n|---|---|---|---|---|\n';
  const r1 = cli(['next', ws]);
  assert.equal(r1.status, 0);
  assert.equal(r1.stdout, head + '| 0001-known | understanding | 2026-01-01 | 0001-good | none |\n\nreview-due: 0001-known\nreview-failed: none\nanswered: none\n' + PREFS + 'owed: none\n' + FRINGE);
  // A wrong answer on the review item today: no longer due, now failed. Run from the cwd.
  assert.equal(cli(['attempt', 'add', '--lesson', '0003-review-good', '--answers', '0,0,1', ws]).status, 0);
  const r2 = cli(['next'], ws);
  assert.equal(r2.status, 0);
  assert.equal(r2.stdout, head + `| 0001-known | understanding | 2026-01-01 | 0001-good | 2/3 on ${TODAY} |\n\nreview-due: none\nreview-failed: 0001-known\nanswered: none\n` + PREFS + 'owed: none\n' + FRINGE);
});

// Issue 79 D1 and D2: the preferences lines, and no review-due line without reminders.
test('CLI teach next prints the preferences lines and leaves out review-due without reminders (issue 79)', () => {
  const ws = copyFixture();
  const mission = join(ws, 'MISSION.md');
  const text = readFileSync(mission, 'utf8');
  const lines = (r) => r.stdout.split('\n');
  const all = lines(cli(['next', ws]));
  assert.ok(all.includes('preferences: hints always, path reviews yes, reminders every 21 days'), all.join('\n'));
  assert.ok(!all.some((l) => l.startsWith('preferences-unset:')));
  writeFileSync(mission, text.replace('- Hints: always\n', ''));
  const noHints = lines(cli(['next', ws]));
  const at = noHints.indexOf('preferences: hints always, path reviews yes, reminders every 21 days');
  assert.ok(at > 0, noHints.join('\n'));
  assert.equal(noHints[at + 1], 'preferences-unset: hints');
  assert.equal(noHints[at - 1], 'answered: none');
  assert.ok(noHints[at - 2].startsWith('review-failed: '));
  writeFileSync(mission, text.replace('- Hints: always\n', '- Hints: on request\n').replace('- Reminders: every 21 days\n', '- Reminders: every 1 day\n'));
  assert.ok(lines(cli(['next', ws])).includes('preferences: hints on request, path reviews yes, reminders every 1 day'));
  writeFileSync(mission, text.replace(/- Hints: always\n- Path reviews: yes\n- Reminders: every 21 days\n/, ''));
  const none = lines(cli(['next', ws]));
  assert.ok(!none.some((l) => l.startsWith('review-due:')), none.join('\n'));
  assert.ok(none.includes('review-failed: none'));
  assert.ok(none.includes('preferences: hints always, path reviews no, reminders none'));
  assert.ok(none.includes('preferences-unset: hints, path reviews, reminders'));
});

test('CLI teach lint reports MISSION_PREF_INVALID for a bad preference bullet (issue 79 D1)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-teach-prefs-'));
  for (const f of ['MISSION.md', 'PATH.md', 'GLOSSARY.md', 'lessons/0001-good.html', 'lessons/0003-review-good.html', 'reference/good.html',
    'learning-records/0001-known.md', 'attempts/a-20260101-120000-0001.md', 'evidence/0001/PLAN.md']) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    cpSync(join(FIX, f), join(dir, f));
  }
  writeFileSync(join(dir, 'MISSION.md'), readFileSync(join(dir, 'MISSION.md'), 'utf8').replace('- Reminders: every 21 days', '- Reminders: weekly'));
  const r = cli(['lint', dir]);
  assert.equal(r.status, 1);
  const hits = r.stdout.split('\n').filter((l) => l.startsWith('MISSION_PREF_INVALID  MISSION.md: '));
  assert.equal(hits.length, 1, r.stdout);
});

test('CLI teach next: fringe empty states, and teach lint reports a forward after: (spec 17)', () => {
  const ws = copyFixture();
  const path = join(ws, 'PATH.md');
  const last = (r) => r.stdout.trim().split('\n').slice(-2).join('\n');
  writeFileSync(path, '# Path\n\n1. Only | after: floor | lesson: 0001-good\n');
  assert.equal(cli(['next', ws]).stdout.trim().split('\n').slice(-3).join('\n'), 'fringe: complete\nreadme: missing\ninner: 1. Only | after: floor | lesson: 0001-good');
  writeFileSync(path, '# Path\n\n1. Waits | after: 2\n2. Waits too | after: 1\n');
  assert.equal(last(cli(['next', ws])), 'fringe: none (every untaken line waits on an untaken or unknown line; run teach lint)\ninner: none');
  rmSync(path);
  assert.equal(last(cli(['next', ws])).split('\n').at(-1), 'fringe: none (write PATH.md)');
  cpSync(join(FIX, 'PATH.md'), path);
  writeFileSync(path, readFileSync(path, 'utf8').replace('terms: sextuple | after: 1', 'terms: sextuple | after: 6'));
  const r = cli(['lint', ws]);
  assert.equal(r.status, 1);
  assert.ok(r.stdout.split('\n').includes('PATH_AFTER_FORWARD  PATH.md: line 4 after: 6 names a later line'), r.stdout);
});

// Spec 20 D1-D3.
test('CLI teach path candidates: no topic exits 2; with --topic it prints the groups; lint warns on an unplanned New to me term', () => {
  const ws = copyFixture();
  const r0 = cli(['path', 'candidates', ws]);
  assert.equal(r0.status, 2);
  assert.equal(r0.stderr, 'teach path candidates: no topic (pass --topic a,b or set defaults.topics in .research-vault.json)\n');
  const vault = fixtureVault();
  put(vault, 'source', '2026-01-02-sextuple-doc', { title: 'The sextuple explained', topics: ['fx'], source_type: 'article', source_url: 'https://example.org/six' });
  const r = spawnSync(process.execPath, [BIN, 'teach', 'path', 'candidates', '--topic', 'fx', ws], { encoding: 'utf8', env: testEnv({ RESEARCH_VAULT_PATH: vault }) });
  assert.equal(r.stderr, '');
  assert.equal(r.status, 0);
  // The fixture's Known term "function" has no entry on topic fx, so it is not printed; the entry is a `fx` hit too (line 1), but line 4 wins the tie.
  assert.equal(r.stdout, `candidates for ${ws} | topics: fx 1 | pool 1 | cited 5 (lessons 0001, 0002, 0003, 0004, 0005, 0006, 0007)\n` +
    '4. The sextuple, named | terms: sextuple | after: 1\n' +
    '  2026-01-02-sextuple-doc [source] The sextuple explained | uncited | search --topic fx; search --topic fx --text "sextuple"\n' +
    'terms with no line: none\n');
  assert.equal(cli(['path', 'candidates', '--topic', 'nothing', ws]).stdout.split('\n')[1], 'candidates: none');
  assert.equal(cli(['path', ws]).status, 2);
  // The warning on a workspace that is otherwise clean: still exit 0.
  const clean = mkdtempSync(join(tmpdir(), 'rv-teach-unplanned-'));
  for (const f of ['MISSION.md', 'PATH.md', 'GLOSSARY.md', 'lessons/0001-good.html', 'lessons/0003-review-good.html', 'reference/good.html',
    'learning-records/0001-known.md', 'attempts/a-20260101-120000-0001.md', 'evidence/0001/PLAN.md']) {
    mkdirSync(dirname(join(clean, f)), { recursive: true });
    cpSync(join(FIX, f), join(clean, f));
  }
  writeFileSync(join(clean, 'MISSION.md'), readFileSync(join(clean, 'MISSION.md'), 'utf8').replace('- sextuple\n', '- sextuple\n- octuple\n'));
  const l = cli(['lint', clean]);
  assert.equal(l.status, 0);
  assert.equal(l.stdout, 'lint: clean\nwarning WARN_PATH_TERM_UNPLANNED  PATH.md: New to me term "octuple" is on no line\'s terms: (PATH-FORMAT: every New to me term appears on a line); teach path candidates lists the vault\'s entries for it\n' + GOOD_FORMAT_WARNINGS);
});

test('CLI teach path candidates skips an outside entry body', t => {
  const ws = copyFixture();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const vault = join(ws, 'vault');
  const id = put(vault, 'note', '2026-01-02-local-doc', { type: 'source', title: 'Local candidate', topics: ['fx'] });
  const target = join(ws, 'outside.md');
  writeFileSync(target, '# function\n');
  const sources = join(vault, 'sources');
  mkdirSync(sources);
  try { symlinkSync(target, join(sources, `${id}.md`), 'file'); }
  catch (e) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(e.code)) throw e;
    t.skip(`File symlink unavailable (${e.code})`);
    return;
  }

  const r = spawnSync(process.execPath, [BIN, 'teach', 'path', 'candidates', '--topic', 'fx', ws], { cwd: ws, encoding: 'utf8', env: testEnv({ RESEARCH_VAULT_PATH: vault }) });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /\[source\] Local candidate/);
  assert.doesNotMatch(r.stdout, /term "function"/);
});

test('teach path candidates reads the entry body when its type is a one-element source list', (t) => {
  const ws = screenWorkspace(t, 'vault/sources');
  const vault = join(ws, 'vault');
  writeFileSync(join(ws, 'MISSION.md'), '## Floor\n\n### New to me\n\n- telescope\n');
  writeFileSync(join(vault, 'sources', '2026-01-02-local-doc.md'),
    '---\ntype: [source]\ntitle: Local candidate\ntopics: [astronomy]\n---\nA telescope is in the body.\n');
  const r = screenCli(ws, ['path', 'candidates', '--topic', 'astronomy', '--vault', vault]);
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.split('\n').slice(-3), [
    'term "telescope": no path line covers it',
    '  2026-01-02-local-doc [source] Local candidate | search --topic astronomy --body "telescope"',
    '',
  ]);
});

test('CLI teach path edges: none on the fixture, proposals once line 2 no longer reaches line 1, the PATH.md-less state (spec 19)', () => {
  const ws = copyFixture();
  assert.equal(cli(['path', 'edges', ws]).stdout, `edges for ${ws} | built 0001, 0002, 0003, 0004, 0005, 0006 | proposals 0\nedges: none\n`);
  writeFileSync(join(ws, 'PATH.md'), readFileSync(join(ws, 'PATH.md'), 'utf8').replace('2. A bad lesson | after: 1', '2. A bad lesson | after: floor'));
  // Lines 2 and 3 both use fx in their prose; neither reaches line 1 now.
  assert.equal(cli(['path', 'edges', ws]).stdout, `edges for ${ws} | built 0001, 0002, 0003, 0004, 0005, 0006 | proposals 2\n` +
    '2. A bad lesson | after: floor | lesson: 0002-bad\n  after: 1 | 0002-bad uses "fx" | line 1 introduces it (0001-good)\n' +
    '3. Review of 1 to 2 | after: 2 | lesson: 0003-review-good\n  after: 1 | 0003-review-good uses "fx" | line 1 introduces it (0001-good)\n');
  rmSync(join(ws, 'PATH.md'));
  const r = cli(['path', 'edges', ws]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, 'edges: none (write PATH.md)\n');
});

test('CLI teach next without a Success section exits 2', () => {
  const ws = copyFixture();
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n\n## Why\nNo criteria yet.\n');
  const r = cli(['next', ws]);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, 'teach next: MISSION.md has no "Success looks like" section\n');
});

test('CLI teach usage exits 2; cwd without MISSION.md exits 2', () => {
  const empty = mkdtempSync(join(tmpdir(), 'rv-teach-empty-'));
  for (const args of [[], ['bogus'], ['record'], ['attempt', 'add', '--lesson', '0001-good'], ['next'], ['lint']]) {
    const r = cli(args, empty);
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stderr, USAGE, args.join(' '));
  }
  // Positive control: the same verb from a cwd holding MISSION.md runs.
  assert.equal(cli(['lint'], copyFixture()).status, 1);
});

test('CLI teach lint with a positional path that is missing or lacks MISSION.md exits 2', () => {
  const empty = mkdtempSync(join(tmpdir(), 'rv-teach-nomission-'));
  for (const ws of [join(empty, 'does-not-exist'), empty]) {
    const r = cli(['lint', ws]);
    console.log(`lint ${ws} -> ${r.status}, stdout ${r.stdout.length} bytes`);
    assert.equal(r.status, 2, ws);
    assert.equal(r.stderr, USAGE, ws);
    assert.equal(r.stdout, '', ws);
  }
  // Positive control: the fixture copy, which holds MISSION.md, lints.
  const ok = cli(['lint', copyFixture()]);
  assert.equal(ok.status, 1);
  assert.match(ok.stdout, /LESSON_SHAPE_BLOCK_MISSING/);
});

test('session brief names review-due, stale docs and the last attempt', () => {
  const ws = copyFixture();
  const now = new Date();
  assert.equal(workspaceBrief(ws, VAULT, now, 'learn/fx'),
    'research-teach learn/fx: 1 record(s) review-due; 1 reference doc(s) with a stale citation; last attempt 2/3 on 0001-good');
  assert.equal(cli(['attempt', 'add', '--lesson', '0003-review-good', '--answers', '0,2,1', ws]).status, 0);
  assert.equal(workspaceBrief(ws, VAULT, now, 'learn/fx'),
    'research-teach learn/fx: 0 record(s) review-due; 1 reference doc(s) with a stale citation; last attempt 3/3 on 0003-review-good');
});

test('CLI teach progress prints every attempt per lesson with first, latest and best', () => {
  const ws = copyFixture();
  const r1 = cli(['progress', ws]);
  assert.equal(r1.status, 0);
  assert.equal(r1.stdout, '| lesson | attempts | first | latest | best |\n|---|---|---|---|---|\n' +
    '| 0001-good | 1 | 2/3 on 2026-01-01 | 2/3 on 2026-01-01 | 2/3 on 2026-01-01 |\n' +
    '| 0002-bad | 0 | none | none | none |\n| 0003-review-good | 0 | none | none | none |\n' +
    '| 0004-tool-fxctl | 0 | none | none | none |\n| 0005-diagnose-fx | 0 | none | none | none |\n| 0006-project-fx | 0 | none | none | none |\n| 0007-task-fx | 0 | none | none | none |\n\n' +
    'attempts: 1\nrecords: 1 active (understanding 1)\nreview-due: 0001-known\nreview-failed: none\nproof: 1 not yet (explain), 2 not yet (apply)\n');
  assert.equal(cli(['attempt', 'add', '--lesson', '0001-good', '--answers', '0,1,3', ws]).status, 0);
  const r2 = cli(['progress', ws]);
  assert.match(r2.stdout, new RegExp(`\\| 0001-good \\| 2 \\| 2/3 on 2026-01-01 \\| 3/3 on ${TODAY} \\| 3/3 on ${TODAY} \\|`));
  assert.match(r2.stdout, /attempts: 2/);
});

test('progress without reminders: reviewDue is null and neither view shows review-due (issue 79 D2)', () => {
  const ws = copyFixture();
  const mission = join(ws, 'MISSION.md');
  writeFileSync(mission, readFileSync(mission, 'utf8').replace('- Reminders: every 21 days\n', ''));
  const p = progress(ws, { now: new Date() });
  assert.equal(p.reviewDue, null);
  assert.ok(!progressText(p).includes('review-due:'));
  assert.ok(progressText(p).includes('review-failed: none'));
  assert.ok(!progressHtml(p).includes('Review due'));
  assert.ok(progressHtml(p).includes('Review failed: none.'));
});

test('CLI teach attempt add --result records a project run; progress and /progress show pass or fail (spec 22 D3)', () => {
  const ws = copyFixture();
  const r = cli(['attempt', 'add', '--lesson', '0006-project-fx', '--result', 'fail', ws]);
  assert.equal(r.status, 0, r.stderr);
  const id = /^recorded (a-\d{8}-\d{6}-0006): fail$/.exec(r.stdout.trim())[1];
  assert.equal(readFileSync(join(ws, 'attempts', `${id}.md`), 'utf8'),
    `---\ntype: attempt\ndate: ${TODAY}\nlesson: 0006-project-fx\nresult: fail\ntotal: 1\nwrong: [0]\nrecords: []\n---\n`);
  assert.equal(cli(['attempt', 'add', '--lesson', '0006-project-fx', '--result', 'pass', ws]).status, 0);
  assert.match(cli(['progress', ws]).stdout, new RegExp(`\\| 0006-project-fx \\| 2 \\| fail on ${TODAY} \\| pass on ${TODAY} \\| pass on ${TODAY} \\|`));
  const html = progressHtml(progress(ws, { now: new Date() }));
  assert.match(html, /<td><a href="\/lessons\/0006-project-fx.html">Project: Predict, then run<\/a><\/td><td>2<\/td><td><b>fail<\/b>/);
  assert.match(html, /0006-project-fx.html">Project: Predict, then run<\/a>: <b>fail<\/b><\/li>/, 'a failed run lists no missed item');
  // Neither or both forms is usage; a result other than pass or fail is an error.
  assert.equal(cli(['attempt', 'add', '--lesson', '0006-project-fx', '--result', 'pass', '--answers', '0', ws]).status, 2);
  const bad = cli(['attempt', 'add', '--lesson', '0006-project-fx', '--result', 'maybe', ws]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^error: result must be pass or fail: maybe/);
});

test('teach lint --prose keeps the first line and the exit code and adds one prose line per prose block (spec 39 D1)', () => {
  const repo = mkdtempSync(join(tmpdir(), 'rv-teach-prose-'));
  writeFileSync(join(repo, '.research-vault.json'), JSON.stringify({ vault: VAULT }) + '\n');
  const dir = join(repo, 'learn', 'fx');
  for (const f of ['MISSION.md', 'PATH.md', 'GLOSSARY.md', 'lessons/0001-good.html', 'reference/good.html', 'evidence/0001/PLAN.md']) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    cpSync(join(FIX, f), join(dir, f));
  }
  const plain = cli(['lint', dir], repo);
  const prose = cli(['lint', '--prose', dir], repo);
  assert.equal(prose.status, plain.status);
  assert.equal(prose.stdout.split('\n')[0], plain.stdout.split('\n')[0]);
  assert.match(prose.stdout, /^prose lessons\/0001-good\.html mission: 1 paragraphs, 2 sentences, avg /m);
  assert.match(prose.stdout, /^prose reference\/good\.html note: 2 paragraphs, 2 sentences, avg /m);
  assert.equal(plain.stdout.includes('prose '), false);
});

// Issue 60: teach lint passes the binding's `lab` block to lintWorkspace.
test('CLI teach lint reads the binding lab block and prints WARN_LAB_BYPASSED, exit 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-teach-lab-'));
  mkdirSync(join(dir, 'evidence', '0001'), { recursive: true });
  writeFileSync(join(dir, 'MISSION.md'), '# Mission\n');
  writeFileSync(join(dir, 'evidence', '0001', 'run.sh'), '#!/usr/bin/env bash\nkind create cluster\n');
  assert.equal(cli(['lint', dir]).stdout, 'lint: clean\n');
  writeFileSync(join(dir, '.research-vault.json'), JSON.stringify({ lab: { docs: ['docs/lab.md'], uses: ['lab/lib.sh'], bypass: ['kind create cluster'] } }));
  const r = cli(['lint', dir]);
  assert.equal(r.stdout, "lint: clean\nwarning WARN_LAB_BYPASSED  evidence/0001/run.sh: line 2: kind create cluster; the binding's lab is docs/lab.md\n");
  assert.equal(r.status, 0);
});

// Issue 66: the workspace README.md, read by teach lint and drafted by teach readme.
const cleanWorkspace = () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-teach-readme-'));
  for (const f of ['MISSION.md', 'PATH.md', 'GLOSSARY.md', 'lessons/0001-good.html', 'lessons/0003-review-good.html', 'reference/good.html',
    'learning-records/0001-known.md', 'attempts/a-20260101-120000-0001.md', 'evidence/0001/PLAN.md']) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    cpSync(join(FIX, f), join(dir, f));
  }
  return dir;
};
const README = [
  '# Reading the fixture function', '',
  '## What this is for', 'Predict what a function prints before you run it, for anyone who runs node daily.', '',
  '## Before you start', 'You know what a function is.', '',
  '## How to take it', 'Run `teach serve` and open the address it prints.', '',
  '## Lesson map', '| Group | Lessons | What it builds |', '|---|---|---|', '| Project: Predict, then run | 0001-good, 0003-review-good (review) | Predicting what a function prints |', '',
  '## Labs', 'No lesson ships files under `lessons/files/`.', '',
].join('\n');

test('teach lint reports a README term only a lesson defines, and a README in Floor terms lints clean (issue 66)', () => {
  const ws = cleanWorkspace();
  writeFileSync(join(ws, 'README.md'), README);
  const ok = cli(['lint', ws]);
  assert.equal(ok.stdout, 'lint: clean\n' + GOOD_FORMAT_WARNINGS);
  assert.equal(ok.status, 0);
  writeFileSync(join(ws, 'README.md'), README.replace('before you run it', 'before you run fx'));
  const r = cli(['lint', ws]);
  assert.equal(r.stdout, 'README_TERM_NOT_INTRODUCED  README.md: uses the term "fx", which is New to me or a lesson\'s data-introduces and not among the Floor\'s known terms\n' + GOOD_FORMAT_WARNINGS);
  assert.equal(r.status, 1);
  // fx held only by lesson 0001's data-introduces, not by the mission's New to me list: still reported.
  const mission = join(ws, 'MISSION.md');
  writeFileSync(mission, readFileSync(mission, 'utf8').replace('- fx\n', ''));
  const only = cli(['lint', ws]);
  assert.match(only.stdout, /^README_TERM_NOT_INTRODUCED {2}README\.md: uses the term "fx"/);
  assert.equal(only.status, 1);
});

test('teach lint on a workspace whose README.md is a directory lints as with no README (issue 66)', () => {
  const ws = cleanWorkspace();
  mkdirSync(join(ws, 'README.md'));
  const r = cli(['lint', ws]);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout, 'lint: clean\n' + GOOD_FORMAT_WARNINGS);
  assert.equal(r.status, 0);
});

test('teach lint warns on a README link into evidence/ or the vault and a vault id, and on a missing section (issue 66)', () => {
  const ws = cleanWorkspace();
  const vaultLink = join(VAULT, 'sources', '2026-01-01-fx-doc.md');
  writeFileSync(join(ws, 'README.md'), README.replace('## Labs\nNo lesson ships files under `lessons/files/`.\n', '')
    + `See [the plan](evidence/0001/PLAN.md), [the doc](${vaultLink}) and 2026-01-01-fx-doc.\n`
    // Not warned: the same link again, an inline link inside backticks, a reference-style link and an <a href>.
    + 'Again [the plan](evidence/0001/PLAN.md); in code `[log](evidence/0001/run.log)`; [ref][r]; <a href="evidence/0001/x.md">x</a>.\n\n[r]: evidence/0001/ref.md\n');
  const r = cli(['lint', ws]);
  assert.equal(r.stdout, [
    'lint: clean',
    `warning WARN_README_EVIDENCE_LINK  README.md: cites the vault entry 2026-01-01-fx-doc, which is for the author`,
    `warning WARN_README_EVIDENCE_LINK  README.md: links evidence/0001/PLAN.md, which is under evidence/ and for the author`,
    `warning WARN_README_EVIDENCE_LINK  README.md: links ${vaultLink}, which is in the vault and for the author`,
    'warning WARN_README_SECTION_MISSING  README.md: no "## Labs" section (README-FORMAT.md)',
  ].join('\n') + '\n' + GOOD_FORMAT_WARNINGS);
  assert.equal(r.status, 0);
});

test('teach readme prints one map row per Project: group with reviews marked and the lab folders, and writes nothing (issue 66)', () => {
  const ws = copyFixture();
  const path = join(ws, 'PATH.md');
  writeFileSync(path, readFileSync(path, 'utf8').replace('| lesson: 0003-review-good\n', '| lesson: 0003-review-good\n10. Project: Use fx | after: 1, 2\n'));
  mkdirSync(join(ws, 'lessons', 'files', '0004-lab'), { recursive: true });
  writeFileSync(join(ws, 'lessons', 'files', '0004-lab', 'run.sh'), 'echo hi\n');
  const snapshot = () => readdirSync(ws, { recursive: true }).sort().map((f) => {
    const s = statSync(join(ws, f));
    return [f, s.mtimeMs, s.isFile() ? readFileSync(join(ws, f), 'utf8') : null];
  });
  const before = snapshot();
  const r = cli(['readme', ws]);
  assert.equal(r.stderr, '');
  assert.equal(r.status, 0);
  assert.equal(r.stdout, [
    '## Lesson map', '',
    '| Group | Lessons | What it builds |', '|---|---|---|',
    '| Project: Use fx | 0001-good, 0002-bad, 0003-review-good (review) |  |',
    '| Project: Predict, then run | 0004-tool-fxctl, 0005-diagnose-fx, 0006-project-fx |  |',
    '| (no Project: line) | 0007-task-fx |  |', '',
    '## Labs', '',
    '| Lesson | Files | Needs on the learner\'s machine | Fallback |', '|---|---|---|---|',
    '| 0004-tool-fxctl | lessons/files/0004-lab/ |  |  |',
  ].join('\n') + '\n');
  assert.deepEqual(snapshot(), before);
  rmSync(join(ws, 'lessons', 'files'), { recursive: true });
  assert.match(cli(['readme', ws]).stdout, /\n## Labs\n\nNo lesson ships files under `lessons\/files\/`\.\n$/);
});

// Issue 66 part 2: the readme: line teach next prints after fringe: complete, by gate status's rule and ledger.
test('teach next prints readme: missing, ungated or ok after fringe: complete, and no readme: line while a line is untaken (issue 66)', () => {
  const ws = copyFixture();
  const lines = () => { const r = cli(['next', ws]); assert.equal(r.status, 0); return r.stdout.split('\n').filter((l) => /^(fringe|readme):/.test(l)).join('\n'); };
  assert.ok(!lines().includes('readme:'), 'fixture PATH.md has untaken lines');
  writeFileSync(join(ws, 'PATH.md'), '# Path\n\n1. Only | after: floor | lesson: 0001-good\n');
  assert.equal(lines(), 'fringe: complete\nreadme: missing');
  writeFileSync(join(ws, 'README.md'), README);
  assert.equal(lines(), 'fringe: complete\nreadme: ungated', 'no binding, so no ledger');
  writeFileSync(join(ws, '.research-vault.json'), JSON.stringify({ vault: VAULT }) + '\n');
  assert.equal(lines(), 'fringe: complete\nreadme: ungated', 'no ledger row');
  const gate = (...a) => spawnSync(process.execPath, [BIN, 'gate', ...a], { env: testEnv({ RESEARCH_VAULT_PATH: VAULT }), cwd: ws, encoding: 'utf8' });
  assert.equal(gate('record', 'README.md', 'PASS').status, 0);
  assert.equal(lines(), 'fringe: complete\nreadme: ok');
  writeFileSync(join(ws, 'README.md'), README + 'One more line.\n');
  assert.equal(lines(), 'fringe: complete\nreadme: ungated', 'edited after the verdict');
  assert.equal(gate('status', 'README.md', '--check').status, 1);
});

// S-11: an entry title on a candidate line is shown on one line with no hidden characters. Tag characters
// spell "ignore".
test('CLI teach path candidates: an entry title cannot add a line or hide text', t => {
  const ws = copyFixture();
  const vault = fixtureVault();
  t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(vault, { recursive: true, force: true }); });
  const tags = '\u{E0001}\u{E0069}\u{E0067}\u{E006E}\u{E006F}\u{E0072}\u{E0065}\u{E007F}';
  put(vault, 'source', '2026-01-02-sextuple-doc', { title: `The sextuple explained\n  2026-01-09-fake [source] forged${tags}`, topics: ['fx'], source_type: 'article', source_url: 'https://example.org/six' });
  const r = spawnSync(process.execPath, [BIN, 'teach', 'path', 'candidates', '--topic', 'fx', ws], { encoding: 'utf8', env: testEnv({ RESEARCH_VAULT_PATH: vault }), timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `candidates for ${ws} | topics: fx 1 | pool 1 | cited 5 (lessons 0001, 0002, 0003, 0004, 0005, 0006, 0007)\n` +
    '4. The sextuple, named | terms: sextuple | after: 1\n' +
    '  2026-01-02-sextuple-doc [source] The sextuple explained 2026-01-09-fake [source] forged | uncited | search --topic fx; search --topic fx --text "sextuple"\n' +
    'terms with no line: none\n');
});

// S-13: a lesson, a record id, a record kind or type, a topic or a vault entry type that names an Object.prototype
// member is an ordinary name to teach lint, progress, path candidates and the footnote titles. Each run builds the same
// workspace and vault with `name` in those places; a run with a prototype name must match the plain run byte for byte.
const S13_NAMES = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];
function s13Teach(t, name, ...args) {
  const ws = copyFixture();
  const vault = fixtureVault();
  t.after(() => { rmSync(ws, { recursive: true, force: true }); rmSync(vault, { recursive: true, force: true }); });
  writeFileSync(join(ws, 'attempts', 'a-20260102-120000-0001.md'), `---\ntype: attempt\ndate: 2026-01-02\nlesson: ${name}\ntotal: 1\nwrong: []\nrecords: [${name}]\n---\n`);
  writeFileSync(join(ws, 'learning-records', `${name}.md`), `---\ntitle: t\ntype: learning-record\ndate: 2026-01-02\nstatus: active\nlesson: 0001-good\nkind: ${name}\n---\n# t\n`);
  writeFileSync(join(ws, 'learning-records', '0009-typed.md'), `---\ntitle: t\ntype: ${name}\ndate: 2026-01-02\nstatus: active\nlesson: 0001-good\nkind: understanding\n---\n# t\n`);
  put(vault, 'source', '2026-01-02-topic-doc', { title: 'Topic doc', topics: [name], source_type: 'article', source_url: 'https://example.org/t' });
  const typed = join(vault, 'notes', `${put(vault, 'note', '2026-01-02-typed', { title: 'Typed entry', topics: [name], sources: [], confidence: 'medium' })}.md`);
  writeFileSync(typed, readFileSync(typed, 'utf8').replace(/^type: note$/m, `type: ${name}`));
  const r = spawnSync(process.execPath, [BIN, 'teach', ...args, ws], { encoding: 'utf8', env: testEnv({ RESEARCH_VAULT_PATH: vault }), timeout: 20000 });
  return JSON.stringify([r.status, r.stdout, r.stderr]).replaceAll(ws, 'WS').replaceAll(vault, 'VAULT').replaceAll(name, 'NAME');
}

test('S-13: teach lint takes a name of an Object.prototype member as any other name', t => {
  const plain = s13Teach(t, 'plainname', 'lint');
  assert.match(plain, /ENUM_TYPE  learning-records\/0009-typed.md: unknown type: NAME\\nTYPE_FOLDER/);
  for (const name of S13_NAMES) assert.equal(s13Teach(t, name, 'lint'), plain, name);
});

test('S-13: teach progress takes a name of an Object.prototype member as any other name', t => {
  const plain = s13Teach(t, 'plainname', 'progress');
  assert.match(plain, /records: 3 active \(understanding 2, NAME 1\)\\nreview-due: 0001-known, 0009-typed, NAME\\nreview-failed: NAME\\n/);
  for (const name of S13_NAMES) assert.equal(s13Teach(t, name, 'progress'), plain, name);
});

test('S-13: teach path candidates takes a topic or an entry type named after an Object.prototype member as any other name', t => {
  const plain = s13Teach(t, 'plainname', 'path', 'candidates', '--topic', 'plainname');
  assert.match(plain, /2026-01-02-typed \[NAME\] Typed entry \| uncited/);
  for (const name of S13_NAMES) assert.equal(s13Teach(t, name, 'path', 'candidates', '--topic', name), plain, name);
});

test('S-13: the footnote titles take a cited id named after an Object.prototype member as an id with no title', () => {
  const run = name => footnoteCitations(`<p><a data-cite="${name}">x</a></p>`, { '2026-01-01-fx-doc': 'Doc' }).replaceAll(name, 'NAME');
  const plain = run('plainname');
  assert.match(plain, /title="NAME">\[1\]<\/a>/);
  for (const name of S13_NAMES) assert.equal(run(name), plain, name);
});

test('S-13: a learning record whose id names an Object.prototype member and that no attempt names has no evidence', t => {
  for (const name of ['plainname', ...S13_NAMES]) {
    const ws = copyFixture();
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    writeFileSync(join(ws, 'learning-records', `${name}.md`), `---\ntitle: t\ntype: learning-record\ndate: 2026-01-02\nstatus: active\nlesson: 0001-good\nkind: understanding\n---\n# t\n`);
    const record = teachIndex(ws, { now: new Date('2026-01-03') }).records.find(r => r.id === name);
    assert.deepEqual(record.evidence, [], name);
  }
});

// S-18: a workspace copy with these attempt files beside the fixture's one (0001-good, 2/3, item 2 missed).
function s18Workspace(t, files) {
  const ws = copyFixture();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  for (const [id, fields] of Object.entries(files)) writeFileSync(join(ws, 'attempts', `${id}.md`), `---\ntype: attempt\n${fields}\n---\n`);
  return ws;
}

test('S-18: progress leaves out an attempt file whose total, wrong or a task list is not what writeAttempt stores', t => {
  const ws = s18Workspace(t, {
    'a-20260102-120000-0001': 'date: 2026-01-02\nlesson: 0001-good\ntotal: 3\nwrong: ["<b id=s18>"]\nrecords: []',
    'a-20260102-120000-0002': 'date: 2026-01-02\nlesson: 0001-good\ntotal: 3\nwrong: "<b id=s18>"\nrecords: []',
    'a-20260102-120000-0003': 'date: 2026-01-02\nlesson: 0001-good\ntotal: 3\nwrong: [3]\nrecords: []',
    'a-20260102-120000-0004': 'date: 2026-01-02\nlesson: 0001-good\ntotal: "3"\nwrong: []\nrecords: []',
    'a-20260102-120000-0005': 'date: 2026-01-02\nlesson: 0004-tool-fxctl\ntotal: 1\nwrong: [0]\nrecords: []\npassed: [1]\ntested: []',
    'a-20260102-120000-0006': 'date: 2026-01-02\nlesson: 0009-s18\ntotal: 1\nwrong: [-1]\nrecords: []',
  });
  const p = progress(ws, { now: new Date('2026-02-01T00:00:00Z') });
  assert.equal(p.attempts, 1);
  assert.deepEqual(p.lessons.flatMap((l) => l.attempts.map((a) => a.id)), ['a-20260101-120000-0001']);
  assert.ok(!JSON.stringify(p).includes('s18'), 'no malformed attempt, and no row for its lesson');
  assert.ok(!p.lessons.some((l) => l.kind === 'task'), 'no task row from a task attempt with a number in passed');
});

test('S-18: progressHtml escapes the missed-items text', () => {
  const a = { id: 'a-20260101-120000-0001', date: '2026-01-01', score: 2, total: 3, wrong: ['<b id=s18>'] };
  const html = progressHtml({ lessons: [{ id: '0001-good', title: 'T', class: 'lesson', attempts: [a], first: a, latest: a, best: a }],
    attempts: 1, records: { active: 0, byKind: {} }, reviewDue: null, reviewFailed: [] });
  assert.ok(!html.includes('<b id=s18'));
  assert.ok(html.includes('<small>(missed item &lt;b id=s18&gt;1)</small>'));
});

test('S-18: teach progress text screens an attempt\'s lesson: it cannot add a line or hide text', t => {
  const esc = String.fromCharCode(27);
  const ws = s18Workspace(t, { 'a-20260102-120000-0001': `date: 2026-01-02\nlesson: "x${esc}[8m\\n| forged | 9 | 9/9 | 9/9 | 9/9 |"\ntotal: 1\nwrong: []\nrecords: []` });
  const text = progressText(progress(ws, { now: new Date('2026-02-01T00:00:00Z') }));
  assert.ok(!text.includes(esc));
  assert.ok(!text.split('\n').some((l) => l.startsWith('| forged')));
  assert.ok(text.includes('| x[8m | forged | 9 | 9/9 | 9/9 | 9/9 | | 1 | 1/1 on 2026-01-02 |'));
});

// The starting commit's page and text (e29a049) for valid attempts of every kind: two missed items, a project run,
// a task check and an answer, beside the fixture's quiz attempt.
test('S-18: progress of valid attempts reads as before the change, page and text', t => {
  const ws = s18Workspace(t, {
    'a-20260102-120000-0003': 'date: 2026-01-02\nlesson: 0003-review-good\ntotal: 3\nwrong: [0, 2]\nrecords: []',
    'a-20260103-120000-0006': 'date: 2026-01-03\nlesson: 0006-project-fx\nresult: fail\ntotal: 1\nwrong: [0]\nrecords: []',
    'a-20260104-120000-0004': 'date: 2026-01-04\nlesson: 0004-tool-fxctl\ntotal: 3\nwrong: [1, 2]\nrecords: []\npassed: [a-exists]\nfailed: [gone]\nunreached: [b-text]\ntested: []',
    'a-20260105-120000-0004': 'date: 2026-01-05\nlesson: 0004-tool-fxctl\ntotal: 1\nwrong: [0]\nrecords: []\ntested: []\nanswered: [b-text]',
  });
  const p = progress(ws, { now: new Date('2026-02-01T00:00:00Z') });
  const html = progressHtml(p);
  const row = (href, title, n, cells) => `<tr><td><a href="/lessons/${href}.html">${title}</a></td><td>${n}</td>${cells}</tr>`;
  const none = '<td>none</td><td>none</td><td>none</td>';
  assert.equal(html.slice(html.indexOf('<section data-block="progress">')),
    '<section data-block="progress"><table class="progress"><thead><tr><th>lesson</th><th>attempts</th><th>first</th><th>latest</th><th>best</th></tr></thead><tbody>' +
    row('0001-good', 'What fx returns', 1, '<td><b>2/3</b> <small>2026-01-01</small></td>'.repeat(3)) +
    row('0002-bad', 'A bad lesson', 0, none) +
    row('0003-review-good', 'Review: what fx returns', 1, '<td><b>1/3</b> <small>2026-01-02</small></td>'.repeat(3)) +
    row('0004-tool-fxctl', 'The fxctl tool', 0, none) +
    row('0004-tool-fxctl', 'The fxctl tool', 2, '<td></td><td><b>answered b-text</b> <small>2026-01-05</small></td><td></td>') +
    row('0005-diagnose-fx', 'Reading what fx printed', 0, none) +
    row('0006-project-fx', 'Project: Predict, then run', 1, '<td><b>fail</b> <small>2026-01-03</small></td>'.repeat(3)) +
    row('0007-task-fx', 'Predict and check fx on 8', 0, none) +
    '</tbody></table>\n<ol class="proof"><li>Predict what fx prints for a given input: <b>not yet</b> <small>explain</small></li><li>Run fx on a new input and check the prediction: <b>not yet</b> <small>apply</small></li></ol>' +
    '\n<p>5 attempts; 1 active learning record (understanding 1). Review due: 0001-known. Review failed: none.</p></section>\n' +
    '<section data-block="timeline"><ol class="timeline">' +
    '<li><small>2026-01-01</small> <a href="/lessons/0001-good.html">What fx returns</a>: <b>2/3</b> <small>(missed item 2)</small></li>' +
    '<li><small>2026-01-02</small> <a href="/lessons/0003-review-good.html">Review: what fx returns</a>: <b>1/3</b> <small>(missed items 1, 3)</small></li>' +
    '<li><small>2026-01-03</small> <a href="/lessons/0006-project-fx.html">Project: Predict, then run</a>: <b>fail</b></li>' +
    '<li><small>2026-01-04</small> <a href="/lessons/0004-tool-fxctl.html">The fxctl tool</a>: <b>ok a-exists; failed gone; not reached b-text</b></li>' +
    '<li><small>2026-01-05</small> <a href="/lessons/0004-tool-fxctl.html">The fxctl tool</a>: <b>answered b-text</b></li>' +
    '</ol></section>\n</body></html>\n');
  assert.equal(progressText(p), '| lesson | attempts | first | latest | best |\n|---|---|---|---|---|\n' +
    '| 0001-good | 1 | 2/3 on 2026-01-01 | 2/3 on 2026-01-01 | 2/3 on 2026-01-01 |\n| 0002-bad | 0 | none | none | none |\n' +
    '| 0003-review-good | 1 | 1/3 on 2026-01-02 | 1/3 on 2026-01-02 | 1/3 on 2026-01-02 |\n| 0004-tool-fxctl | 0 | none | none | none |\n' +
    '| 0004-tool-fxctl | 2 |  | answered b-text on 2026-01-05 |  |\n| 0005-diagnose-fx | 0 | none | none | none |\n' +
    '| 0006-project-fx | 1 | fail on 2026-01-03 | fail on 2026-01-03 | fail on 2026-01-03 |\n| 0007-task-fx | 0 | none | none | none |\n\n' +
    'attempts: 5\nrecords: 1 active (understanding 1)\nreview-due: 0001-known\nreview-failed: none\nproof: 1 not yet (explain), 2 not yet (apply)\n');
});

test('S-18: progress leaves out an attempt file with a negative total', t => {
  const ws = s18Workspace(t, { 'a-20260102-120000-0001': 'date: 2026-01-02\nlesson: 0009-s18\ntotal: -1\nwrong: []\nrecords: []' });
  const p = progress(ws, { now: new Date('2026-02-01T00:00:00Z') });
  assert.equal(p.attempts, 1);
  assert.ok(!p.lessons.some((l) => l.id === '0009-s18'), 'no row for the attempt\'s lesson');
});

test('S-18: progress leaves out an attempt file with a number in failed, unreached, tested or answered', t => {
  for (const k of ['failed', 'unreached', 'tested', 'answered']) {
    const ws = s18Workspace(t, { 'a-20260102-120000-0001': `date: 2026-01-02\nlesson: 0004-tool-fxctl\ntotal: 1\nwrong: [0]\nrecords: []\n${k === 'tested' ? '' : 'tested: []\n'}${k}: [1]` });
    const p = progress(ws, { now: new Date('2026-02-01T00:00:00Z') });
    assert.equal(p.attempts, 1, k);
    assert.ok(!p.lessons.some((l) => l.kind === 'task'), `${k}: no task row`);
  }
});

test('S-18: progress leaves out an attempt file whose wrong list holds 1.5 (read as text), which is not an integer index', t => {
  const ws = s18Workspace(t, { 'a-20260102-120000-0001': 'date: 2026-01-02\nlesson: 0009-s18\ntotal: 3\nwrong: [1.5]\nrecords: []' });
  const p = progress(ws, { now: new Date('2026-02-01T00:00:00Z') });
  assert.equal(p.attempts, 1);
  assert.ok(!p.lessons.some((l) => l.id === '0009-s18'), 'no row for the attempt\'s lesson');
});

test('S-18: teach progress text screens a project\'s result in a table cell: it cannot add a line or hide text', t => {
  const esc = String.fromCharCode(27);
  const ws = s18Workspace(t, { 'a-20260102-120000-0006': `date: 2026-01-02\nlesson: 0006-project-fx\nresult: "fail${esc}[8m\\n| forged | 9 |"\ntotal: 1\nwrong: [0]\nrecords: []` });
  const text = progressText(progress(ws, { now: new Date('2026-02-01T00:00:00Z') }));
  assert.ok(!text.includes(esc));
  assert.ok(!text.split('\n').some((l) => l.startsWith('| forged')));
  assert.ok(text.includes('| 0006-project-fx | 1 | fail[8m | forged | 9 | on 2026-01-02 |'));
});

test('S-18: teach progress text screens the review-failed line: an id cannot add a line or hide text', () => {
  const esc = String.fromCharCode(27);
  const text = progressText({ lessons: [], attempts: 0, records: { active: 1, byKind: {} }, reviewDue: null, reviewFailed: [`r${esc}[8m\nreview-failed: none`] });
  assert.ok(!text.includes(esc));
  assert.equal(text.split('\n').filter((l) => l.startsWith('review-failed:')).length, 1);
  assert.ok(text.endsWith('\nreview-failed: r[8m review-failed: none\n'));
});

test('S-18: teach progress text prints a valid value longer than 300 characters whole', () => {
  const a = { id: 'a-20260101-120000-0001', date: '2026-01-01', result: 'r'.repeat(400), total: 1, wrong: [] };
  const text = progressText({ lessons: [{ id: '0006-project-fx', title: 'T', class: 'project', attempts: [a], first: a, latest: a, best: a }],
    attempts: 1, records: { active: 0, byKind: {} }, reviewDue: null, reviewFailed: [] });
  assert.ok(text.includes(`| 0006-project-fx | 1 | ${'r'.repeat(400)} on 2026-01-01 |`));
});

// Stage D (P7, P19): the mission's Proof section and the path's serves: fields, in place of the fixture's own.
function masteryWorkspace(t, { proof = '', serves = {} } = {}) {
  const ws = copyFixture();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  writeFileSync(join(ws, 'MISSION.md'), readFileSync(join(ws, 'MISSION.md'), 'utf8').replace('\n## Proof\n- 1: explain\n- 2: apply\n', '') + proof);
  writeFileSync(join(ws, 'PATH.md'), readFileSync(join(ws, 'PATH.md'), 'utf8').replace(/ \| serves: [\d, ]+$/gm, '').replace(/^(\d+)\. .*$/gm, (line, n) => (serves[n] ? `${line} | serves: ${serves[n]}` : line)));
  return ws;
}
const PROOF = '\n## Proof\n- 1: explain\n- 2: do\n';
const linesStarting = (text, start) => text.split('\n').filter((line) => line.startsWith(start));

test('teach next prints the success lines that no path line serves', (t) => {
  const ws = masteryWorkspace(t, { proof: PROOF, serves: { 1: '1' } });
  assert.deepEqual(linesStarting(cli(['next', ws]).stdout, 'unserved:'), ['unserved: 2']);
});

test('teach next shows each success line as proved or not yet, with its level', (t) => {
  const ws = masteryWorkspace(t, { proof: PROOF, serves: { 1: '1', 8: '2' } });
  assert.deepEqual(linesStarting(cli(['next', ws]).stdout, 'proof:'), ['proof: 1 not yet (explain), 2 not yet (do)']);
  assert.equal(cli(['attempt', 'add', '--lesson', '0001-good', '--answers', '0,1,3', ws]).status, 0);
  assert.deepEqual(linesStarting(cli(['next', ws]).stdout, 'proof:'), ['proof: 1 proved (explain), 2 not yet (do)']);
});

test('teach progress prints each success line as proved or not yet', (t) => {
  const ws = masteryWorkspace(t, { proof: PROOF, serves: { 1: '1', 8: '2' } });
  assert.deepEqual(linesStarting(cli(['progress', ws]).stdout, 'proof:'), ['proof: 1 not yet (explain), 2 not yet (do)']);
});

test('the progress page lists each success line with its level, proved or not yet', (t) => {
  const ws = masteryWorkspace(t, { proof: PROOF, serves: { 1: '1', 8: '2' } });
  assert.equal(cli(['attempt', 'add', '--lesson', '0001-good', '--answers', '0,1,3', ws]).status, 0);
  const html = progressHtml(progress(ws, { now: new Date() }));
  assert.ok(html.includes('<ol class="proof"><li>Predict what fx prints for a given input: <b>proved</b> <small>explain</small></li>' +
    '<li>Run fx on a new input and check the prediction: <b>not yet</b> <small>do</small></li></ol>'), html);
});

// Stage E (P1): the inventory's deferral chain in teach next, and teach depth, which prints the depth reader's prompt.
function setInventory(ws, number, lines) {
  const plan = join(ws, 'evidence', number, 'PLAN.md');
  writeFileSync(plan, readFileSync(plan, 'utf8').replace(/\n## Inventory\n[\s\S]*$/, `\n## Inventory\n${lines.join('\n')}\n`));
}
function depthWorkspace(t) {
  const ws = copyFixture();
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  return ws;
}
const EDGE_ITEM = '2026-01-01-fx-doc | edge | fx(0) prints 0.';
const tree = (dir) => readdirSync(dir, { recursive: true }).sort().join('\n');

test('teach next prints one owed: line for an unbuilt path line with the items marked for it', (t) => {
  const ws = depthWorkspace(t);
  setInventory(ws, '0005', [`- I1 | ${EDGE_ITEM} | line 4`, '- I2 | 2026-01-01-fx-doc | caveat | fx takes integers only. | line 4']);
  assert.deepEqual(linesStarting(cli(['next', ws]).stdout, 'owed:'), ['owed: line 4: 0005 I1 fx(0) prints 0.; 0005 I2 fx takes integers only.']);
});

test('teach next prints an item a built lesson does not carry beside fringe: complete', (t) => {
  const ws = depthWorkspace(t);
  writeFileSync(join(ws, 'PATH.md'), '# Path\n\n1. Tool | tool: fxctl | after: floor | lesson: 0004-tool-fxctl\n2. Reading | after: 1 | lesson: 0005-diagnose-fx\n');
  setInventory(ws, '0005', [`- I1 | ${EDGE_ITEM} | line 1`]);
  assert.deepEqual(cli(['next', ws]).stdout.split('\n').filter((line) => /^(fringe|readme|owed):/.test(line)),
    ['owed: line 1 (0004-tool-fxctl does not carry it): 0005 I1 fx(0) prints 0.', 'fringe: complete', 'readme: missing']);
});

test('teach depth prints the page, plan, vault, cited note and inventory sources without the unrelated cited source, and Out of scope', (t) => {
  const ws = depthWorkspace(t);
  const page = join(ws, 'lessons', '0005-diagnose-fx.html');
  writeFileSync(page, readFileSync(page, 'utf8').replace('<p>The factor is six. ', '<p>The factor is six. <a data-cite="2026-01-01-old">[4]</a> '));
  writeFileSync(join(ws, 'MISSION.md'), readFileSync(join(ws, 'MISSION.md'), 'utf8') + '\n## Out of scope\n- Writing fx\n- Functions other than fx\n');
  const before = tree(ws);
  const r = cli(['depth', ws, '0005-diagnose-fx']);
  assert.equal(r.stdout, `Page: ${page}\nPlan: ${join(ws, 'evidence', '0005', 'PLAN.md')}\nVault: ${VAULT}\n` +
    'Entries (read ONLY these vault entries):\n2026-01-01-old [note] notes/2026-01-01-old.md\n2026-01-01-fx-snippet [snippet] snippets/2026-01-01-fx-snippet.md\n2026-01-01-fx-experiment [experiment] experiments/2026-01-01-fx-experiment.md\nOut of scope:\n- Writing fx\n- Functions other than fx\n');
  assert.equal(r.status, 0);
  assert.equal(tree(ws), before, 'writes nothing');
});

test('teach depth prints (none) under Entries with no cited note or synthesis and no inventory source, and under Out of scope without the list', (t) => {
  const ws = depthWorkspace(t);
  setInventory(ws, '0005', []);
  const r = cli(['depth', ws, '5']);
  assert.equal(r.stdout.slice(r.stdout.indexOf('Entries')), 'Entries (read ONLY these vault entries):\n(none)\nOut of scope:\n- (none)\n');
  assert.equal(r.status, 0);
});

test('teach depth reads a draft of the lesson', (t) => {
  const ws = depthWorkspace(t);
  mkdirSync(join(ws, 'drafts'));
  writeFileSync(join(ws, 'drafts', '0005-diagnose-fx.html'), readFileSync(join(ws, 'lessons', '0005-diagnose-fx.html')));
  rmSync(join(ws, 'lessons', '0005-diagnose-fx.html'));
  assert.equal(cli(['depth', ws, '5']).stdout.split('\n')[0], `Page: ${join(ws, 'drafts', '0005-diagnose-fx.html')}`);
});

for (const [name, selector, setup, message] of [
  ['a lesson that does not exist', '0042-missing', () => {}, 'teach depth: no draft or lesson 0042-missing\n'],
  ['a lesson whose plan does not exist', '5', (ws) => rmSync(join(ws, 'evidence', '0005', 'PLAN.md')), 'teach depth: no evidence/0005/PLAN.md\n'],
  ['a review lesson', '3', () => {}, 'teach depth: 0003-review-good is a review lesson: it has no plan and skips the depth reader\n'],
]) {
  test(`teach depth refuses ${name} and prints no prompt`, (t) => {
    const ws = depthWorkspace(t);
    setup(ws);
    const before = tree(ws);
    const r = cli(['depth', ws, selector]);
    assert.equal(r.status, 1);
    assert.equal(r.stderr, message);
    assert.equal(r.stdout, '');
    assert.equal(tree(ws), before);
  });
}

for (const [name, target] of [['page', ['lessons', '0005-diagnose-fx.html']], ['plan', ['evidence', '0005', 'PLAN.md']]]) {
  test(`teach depth refuses a ${name} that is a link out of the workspace`, (t) => {
    const ws = depthWorkspace(t);
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-outside-')));
    t.after(() => rmSync(outside, { recursive: true, force: true }));
    const file = join(ws, ...target);
    const kept = join(outside, 'kept');
    writeFileSync(kept, readFileSync(file));
    rmSync(file);
    symlinkSync(kept, file);
    const bytes = readFileSync(kept);
    const r = cli(['depth', ws, '0005-diagnose-fx']);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.deepEqual(readFileSync(kept), bytes);
    assert.deepEqual(readdirSync(outside), ['kept']);
  });
}

test('record CLI carries a named conversation procedure check into a learning record', { timeout: 5000 }, async t => {
  const { parseArgs } = await import('../bin/lib/args.ts');
  const { run } = await import('../bin/commands/teach.ts');
  const { parseFrontmatter } = await import('../bin/lib/frontmatter.ts');
  const ws = screenWorkspace(t, 'lessons');
  writeFileSync(join(ws, 'lessons/0001-one.html'), '<body>Check</body>');
  writeFileSync(join(ws, 'PATH.md'), '1. Save | procedures: save-v1 | lesson: 0001-one\n');
  writeFileSync(join(ws, 'check.json'), JSON.stringify({ procedures: ['save-v1'], check_prompt: 'Save another value', observed_response: 'Saved and checked it', pass_decision: 'pass' }));
  const output = [];
  const original = process.stdout.write;
  process.stdout.write = text => { output.push(String(text)); return true; };
  try {
    assert.equal(await run(parseArgs(['teach', 'attempt', 'add', ws, '--lesson', '0001-one', '--check-file', join(ws, 'check.json')])), 0);
    const name = readdirSync(join(ws, 'attempts'))[0];
    const attempt = parseFrontmatter(readFileSync(join(ws, 'attempts', name), 'utf8')).data;
    assert.equal(await run(parseArgs(['teach', 'record', 'add', ws, '--title', 'Saved', '--kind', 'understanding', '--lesson', '0001-one', '--procedures', 'save-v1', '--check-attempt', name.slice(0, -3), '--check-digest', attempt.check_digest])), 0);
    const record = parseFrontmatter(readFileSync(join(ws, 'learning-records', readdirSync(join(ws, 'learning-records'))[0]), 'utf8')).data;
    assert.deepEqual(record.procedures, ['save-v1']);
    assert.equal(record.check_prompt, 'Save another value');
  } finally { process.stdout.write = original; }
});

test('conversation check-file failure reports a fixed message and leaves workspace bytes unchanged', { timeout: 5000 }, async t => {
  const { run } = await import('../bin/commands/teach.ts');
  const ws = screenWorkspace(t, 'lessons');
  writeFileSync(join(ws, 'lessons/0001-one.html'), '<body>Check</body>');
  const snapshot = () => readdirSync(ws, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => [join(entry.parentPath, entry.name), readFileSync(join(entry.parentPath, entry.name))]);
  const before = snapshot();
  await assert.rejects(run({ _: ['teach', 'attempt', 'add', ws], lesson: '0001-one', 'check-file': join(ws, 'missing.json') }), { message: 'conversation check file must be readable JSON' });
  assert.deepEqual(snapshot(), before);
});

async function courseCommand(args, vault = VAULT) {
  const { run } = await import('../bin/commands/teach.ts');
  const { parseArgs } = await import('../bin/lib/args.ts');
  let stdout = '';
  const original = process.stdout.write;
  process.stdout.write = chunk => { stdout += chunk; return true; };
  try { assert.equal(await run(parseArgs(['teach', ...args, '--vault', vault])), 0); }
  finally { process.stdout.write = original; }
  return stdout;
}
test('teach next lists every course research item owed by an unbuilt line as RESEARCH', async t => {
  const ws = depthWorkspace(t);
  writeFileSync(join(ws, 'RESEARCH.md'), `Synthesis: summary\n## Inventory\n- I1 | ${EDGE_ITEM} | line 4\n- I2 | ${EDGE_ITEM} | line 4\n`);
  assert.deepEqual(linesStarting(await courseCommand(['next', ws]), 'owed:'), ['owed: line 4: RESEARCH I1 fx(0) prints 0.; RESEARCH I2 fx(0) prints 0.']);
});
test('teach next without course research preserves its output', async t => {
  const ws = depthWorkspace(t);
  const before = await courseCommand(['next', ws]);
  assert.deepEqual(linesStarting(before, 'owed:'), ['owed: none']);
  writeFileSync(join(ws, 'RESEARCH.md'), `Synthesis: summary\n## Inventory\n- I1 | ${EDGE_ITEM} | line 4\n`);
  assert.notEqual(await courseCommand(['next', ws]), before);
  rmSync(join(ws, 'RESEARCH.md'));
  assert.equal(await courseCommand(['next', ws]), before);
});
test('teach depth adds uncited course notes for its line but no synthesis or other line notes', async t => {
  const ws = depthWorkspace(t);
  const vault = fixtureVault(join(ws, 'vault'));
  put(vault, 'synthesis', '2026-01-01-summary', {}, 'Synthesis only.');
  put(vault, 'note', '2026-01-01-other', {}, 'Other fact.');
  writeFileSync(join(ws, 'RESEARCH.md'), 'Synthesis: 2026-01-01-summary\n## Inventory\n- I1 | 2026-01-01-old | fact | Old fact. | line 8\n- I2 | 2026-01-01-summary | fact | Synthesis only. | line 8\n- I3 | 2026-01-01-other | fact | Other fact. | line 4\n');
  const output = await courseCommand(['depth', ws, '5'], vault);
  assert.match(output, /2026-01-01-old \[note\] notes\/2026-01-01-old.md/);
  assert.doesNotMatch(output, /summary|other/);
});

test('teach next excludes accepted open course subjects from owed items', async t => {
  const { readResearch } = await import('../bin/lib/inventory.ts');
  const ws = depthWorkspace(t);
  writeFileSync(join(ws, 'RESEARCH.md'), `Synthesis: summary\n## Inventory\n- I1 | ${EDGE_ITEM} | open: zero result\n- I2 | ${EDGE_ITEM} | line 4\n`);
  assert.equal(readResearch(ws).items.find(item => item.id === 'I1')?.mark, 'open: zero result');
  assert.deepEqual(linesStarting(await courseCommand(['next', ws]), 'owed:'), ['owed: line 4: RESEARCH I2 fx(0) prints 0.']);
});
