import { claimsFixture } from './helpers.mjs';
// teach lint's advice on short pages (bin/lib/short-advice.ts): a promised time, a start-over part that leaves a later
// block out, a tool version no run printed, and a learner's statement that no longer holds the mission's lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, lstatSync, readlinkSync, chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fixtureVault, REPO_ROOT, testEnv } from './helpers.mjs';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { recordShort, shortSubject } from '../bin/lib/short-checks.ts';
import { lintWorkspace } from '../bin/lib/teach-lint.ts';
import { buildManifest } from '../bin/lib/manifest.ts';
import { learnerParts, namesWrite, rewrittenFiles } from '../bin/lib/short-advice.ts';
import { loadSchema, loadTeachSchema } from '../bin/lib/schema.ts';
import { readEntry } from '../bin/lib/fsutil.ts';

const TEACH = join(REPO_ROOT, 'skills', 'research-teach');
const READING = readFileSync(join(TEACH, 'short-examples', 'reading.html'), 'utf8');
const HANDS_ON = readFileSync(join(TEACH, 'short-examples', 'hands-on.html'), 'utf8');
const COURSE = '<!DOCTYPE html><html><head><title>Course</title></head><body><main><p>Seven short lessons.</p><ol class="lessons"><li><a href="0001-page.html"><span class="state"></span></a></li></ol></main></body></html>';
const MISSION = '# Mission: Go\n\n## Why\nLearn to write a small tool.\n\n## Success looks like\n- Read a few options and a file name.\n\n## Floor\n### Known tools\n- docker\n### Background\n- I have written some code.\n';
const STATEMENT = 'Learn to write a small tool.\nRead a few options and a file name.\nI have written some code.\nGo is not installed on my machine.';
const EXPERIMENT = '2026-01-02-go-session';

// A hands-on page gets a Docker mission and its matching learner statement.
function workspace(t, html, { mission, course = COURSE } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-short-advice-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'ws');
  mkdirSync(ws);
  if (html?.includes('class="run"')) {
    writeFileSync(join(ws, 'MISSION.md'), MISSION + '\n## Constraints\n- Task environment: Docker\n');
  }
  if (mission) writeFileSync(join(ws, 'MISSION.md'), mission);
  const vault = fixtureVault(join(root, 'vault'));
  if (html === null) return { ws, vault };
  mkdirSync(join(ws, 'short'));
  mkdirSync(join(ws, 'assets'));
  for (const asset of ['short.css', 'short.js']) cpSync(join(TEACH, 'assets', asset), join(ws, 'assets', asset));
  writeFileSync(join(ws, 'short', 'index.html'), course);
  writeFileSync(join(ws, 'short', '0001-page.html'), html);
  if (html.includes('class="run"')) confirm({ ws, vault });
  return { ws, vault };
}
function entry(vault, folder, id, fields, body) {
  mkdirSync(join(vault, folder), { recursive: true });
  writeFileSync(join(vault, folder, `${id}.md`), `---\ntitle: "T"\ntype: ${folder.slice(0, -1)}\ncreated: 2026-01-02\nupdated: 2026-01-02\nstatus: active\n${fields}---\n# T (go1.25.14 image)\n\n${body}\n`);
}
const findings = ({ ws, vault }) => lintWorkspace(ws, { vaultPath: vault, entries: buildManifest(vault, new Date('2026-01-03')).entries, schema: loadSchema(REPO_ROOT), teachSchema: loadTeachSchema(REPO_ROOT), now: '2026-01-03' });
const advice = (course) => findings(course).map(({ code, file, warning }) => ({ code, file, warning }));
const changed = (html, from, to) => {
  const edited = html.replace(from, to);
  assert.notEqual(edited, html, 'the edit changed nothing');
  return edited;
};
const opening = (sentence) => changed(READING, '<p>You will follow every word', `<p>${sentence}</p><p>You will follow every word`);

test('an opening that promises the learner a time gets a warning', (t) => {
  assert.deepEqual(advice(workspace(t, opening('In five minutes you will read it all.'))), [{ code: 'WARN_SHORT_TIME', file: 'short/0001-page.html', warning: true }]);
});

for (const sentence of ['Ten minutes into a call, the lead stops.', 'In five minutes the container is gone.', 'The token you get lasts 15 minutes.', 'A full backup takes about two hours.', 'You wait ten minutes each night for the build.']) {
  test(`a duration of the subject in an opening gets no warning: ${sentence}`, (t) => {
    assert.deepEqual(advice(workspace(t, opening(sentence))), []);
  });
}

test('a course page that says how long its lessons take gets a warning', (t) => {
  const course = changed(COURSE, 'Seven short lessons.', 'Seven short lessons, about five minutes each.');
  assert.deepEqual(advice(workspace(t, READING, { course })), [{ code: 'WARN_SHORT_TIME', file: 'short/index.html', warning: true }]);
});

test('a course page label that is only a time gets a warning', (t) => {
  const course = changed(COURSE, '<span class="state"></span>', '<span class="state">5 min</span>');
  assert.deepEqual(advice(workspace(t, READING, { course })), [{ code: 'WARN_SHORT_TIME', file: 'short/index.html', warning: true }]);
});

test('a time inside a script of the course page is not a label', (t) => {
  const course = changed(COURSE, '</main>', '</main><script>const label = "<span>5 min</span>";</script>');
  // The script itself gets the warning on scripts, and its text none on a time.
  assert.deepEqual(advice(workspace(t, READING, { course })), [{ code: 'WARN_LESSON_OWN_SCRIPT', file: 'short/index.html', warning: true }]);
});

test('a course page that cannot be read stops no lint of a lesson page', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  const course = workspace(t, opening('In five minutes you will read it all.'));
  chmodSync(join(course.ws, 'short', 'index.html'), 0);
  assert.deepEqual(advice(course).map(({ code, file }) => `${code} ${file}`), ['WARN_SHORT_TIME short/0001-page.html', 'WARN_SECRET_FILE_UNREADABLE short/index.html']);
});

const LATER = '<pre class="run">ls</pre>\n  <pre class="out">hello.go</pre>';
const DIAGRAM_MISSION = MISSION + '\n## Constraints\n- Task environment: Docker\n- Learns best: diagram first\n';

test('diagram first warns on a hands-on page without an idea figure', (t) => {
  const html = changed(HANDS_ON, '</section>', '<figure>Opening only</figure></section>');
  assert.deepEqual(advice(workspace(t, html, { mission: DIAGRAM_MISSION })),
    [{ code: 'WARN_SHORT_DIAGRAM', file: 'short/0001-page.html', warning: true }]);
});

function warningCourse(t, mission = DIAGRAM_MISSION, html = HANDS_ON) {
  const course = workspace(t, html, { mission });
  assert.deepEqual(advice(course).filter(({ code }) => code === 'WARN_SHORT_DIAGRAM'),
    [{ code: 'WARN_SHORT_DIAGRAM', file: 'short/0001-page.html', warning: true }]);
  return course;
}

test('diagram first accepts a figure in a later idea step', (t) => {
  const course = warningCourse(t);
  const html = changed(HANDS_ON, LATER, `<figure>${'word '.repeat(500)}</figure>${LATER}`);
  writeFileSync(join(course.ws, 'short', '0001-page.html'), html);
  assert.deepEqual(advice(course), []);
});

test('diagram first gives no warning for example first', (t) => {
  const course = warningCourse(t);
  writeFileSync(join(course.ws, 'MISSION.md'), changed(DIAGRAM_MISSION, 'diagram first', 'example first'));
  assert.deepEqual(advice(course), []);
});

test('diagram first leaves a reading page to the picture check', (t) => {
  const html = changed(READING, /<figure\b[^]*?<\/figure>/g, '');
  const course = warningCourse(t, DIAGRAM_MISSION, changed(html, '</section>', '<pre class="run">pwd</pre></section>'));
  writeFileSync(join(course.ws, 'short', '0001-page.html'), html);
  assert.deepEqual(advice(course).map(({ code }) => code), ['SHORT_PICTURE', 'SHORT_PICTURE']);
});

test('diagram first ignores a fence marker followed by a comment inside a fence', (t) => {
  const course = warningCourse(t);
  writeFileSync(join(course.ws, 'MISSION.md'), changed(DIAGRAM_MISSION, '- Learns best: diagram first', '~~~\n~~~ <!-- example -->\n- Learns best: diagram first\n~~~'));
  assert.deepEqual(advice(course), []);
});

test('learner parts check fence openers before masking comments', () => {
  assert.equal(learnerParts('## Why\n<!-- example --> ~~~\nReal reason'), '## Why\n<!-- example --> ~~~\nReal reason');
});

test('diagram first accepts bare and labelled interview answers', (t) => {
  for (const answer of ['- diagram first', '- How they learn best: Diagram first.', '+ Preference: diagram first', '1) diagram first']) {
    warningCourse(t, changed(DIAGRAM_MISSION, '- Learns best: diagram first', answer));
  }
});

test('diagram first warns for combined or formatted answers', (t) => {
  for (const answer of [
    '- 15-minute sessions, high level, diagram first.',
    '- Session length: 45 minutes; diagram first',
    '- **Learns best:** diagram first',
    '- Learns best: `diagram first`',
  ]) {
    warningCourse(t, changed(DIAGRAM_MISSION, '- Learns best: diagram first', answer));
  }
});

test('diagram first ends before a separate paragraph', (t) => {
  warningCourse(t, DIAGRAM_MISSION + '\nOther notes.');
});

test('diagram first includes an immediate qualification', (t) => {
  const course = warningCourse(t);
  writeFileSync(join(course.ws, 'MISSION.md'), DIAGRAM_MISSION + 'only on Fridays.');
  assert.deepEqual(advice(course), []);
});

test('diagram first skips a second recognised answer in any list form', (t) => {
  const course = warningCourse(t);
  for (const answer of ['+ example first', '1) example first', '* Choice: read', '2. Try and predict.', '- diagram first']) {
    writeFileSync(join(course.ws, 'MISSION.md'), DIAGRAM_MISSION + answer);
    assert.deepEqual(advice(course), [], answer);
  }
});

const rewriting = (command) => changed(HANDS_ON, LATER, `<pre class="run" data-silent>${command}\npackage main\nEOF</pre>${LATER}`);

test('a start-over part that does not name the later block writing the file again gets a warning', (t) => {
  assert.deepEqual(advice(workspace(t, rewriting('cat &gt; hello.go &lt;&lt;\'EOF\''))), [{ code: 'WARN_SHORT_RESET', file: 'short/0001-page.html', warning: true }]);
});

test('a start-over part that names the later block gets no warning', (t) => {
  const html = changed(rewriting('cat &gt; hello.go &lt;&lt;\'EOF\''), 'and the block above,', 'and the block above, then the block that starts with <code>cat &gt; hello.go</code>,');
  assert.deepEqual(advice(workspace(t, html)), []);
});

test('a later block that adds to the file does not call for the warning', (t) => {
  assert.deepEqual(advice(workspace(t, rewriting('cat &gt;&gt; hello.go &lt;&lt;\'EOF\''))), []);
});

test('a later block that writes the file by a quoted name calls for the warning', (t) => {
  assert.deepEqual(advice(workspace(t, rewriting('cat &gt; "hello.go" &lt;&lt;\'EOF\''))).map(({ code }) => code), ['WARN_SHORT_RESET']);
});

test('each file that later blocks write again has to be named', () => {
  assert.deepEqual(rewrittenFiles(['dir=$(mktemp -d)\ncat > a.go <<X\nX\ncat > b.go <<X\nX', 'cat > a.go <<X\nX', 'cat > b.go <<X\nX']), ['a.go', 'b.go']);
});

test('a longer file name in the start-over part does not name the block', () => {
  assert.equal(namesWrite('Paste cat > main.go.old again.', 'main.go'), false);
  assert.equal(namesWrite('Paste cat > main.go.', 'main.go'), true);
});

test('a later block that writes another file does not call for the warning', (t) => {
  assert.deepEqual(advice(workspace(t, rewriting('cat &gt; other.go &lt;&lt;\'EOF\''))), []);
});

// The hands-on example without the command that prints the version, its close citing one experiment.
const UNPRINTED = changed(changed(HANDS_ON, /<pre class="run">go version<\/pre>\s*<pre class="out">[^<]*<\/pre>/, ''),
  '<section data-step="close" data-cite="2026-01-01-example-source">', `<section data-step="close" data-cite="${EXPERIMENT}">`);

test('a version in the sources that the cited run shows only as an image tag gets a warning', (t) => {
  const course = workspace(t, UNPRINTED);
  entry(course.vault, 'experiments', EXPERIMENT, '', '$ docker run --rm golang:1.25.14 bash\nHello from Go.');
  assert.deepEqual(advice(course), [{ code: 'WARN_SHORT_VERSION', file: 'short/0001-page.html', warning: true }]);
});

test('a version in the sources that a cited run printed gets no warning', (t) => {
  const course = workspace(t, UNPRINTED);
  entry(course.vault, 'experiments', EXPERIMENT, '', '$ go version\ngo version go1.25.14 linux/amd64');
  assert.deepEqual(advice(course), []);
});

// The stored body includes two fences of three backticks and two line breaks.
const AT_THRESHOLD = STATEMENT.padEnd(200 - 8, 'x');
const statement = ({ ws, vault }, address = join(ws, 'MISSION.md'), text = AT_THRESHOLD) =>
  entry(vault, 'sources', '2026-01-02-learner', `source_type: article\nsource_url: "file://${address}"\n`, `\`\`\`\n${text}\n\`\`\``);
const LEARNER = [{ code: 'WARN_SHORT_LEARNER', file: 'MISSION.md', warning: true }];

test('a learner\'s statement that holds the mission\'s lines gets no warning', (t) => {
  const course = workspace(t, READING, { mission: MISSION });
  confirm(course);
  assert.deepEqual(advice(course), []);
});

for (const [part, from, to] of [['Why', 'a small tool', 'a large tool'], ['success lines', 'a few options', 'one option'], ['Background', 'some code', 'a lot of code']]) {
  test(`a change of the mission's ${part} after the statement was stored gets a warning`, (t) => {
    const course = workspace(t, READING, { mission: changed(MISSION, from, to) });
    statement(course);
    assert.deepEqual(advice(course), LEARNER);
  });
}

test('a mission line that is only a part of a stored line is not held by it', (t) => {
  const course = workspace(t, READING, { mission: changed(MISSION, 'I have written some code.', 'I have written') });
  statement(course);
  assert.deepEqual(advice(course), LEARNER);
});

test('the warning on the statement points to item 7 without printing mission text', (t) => {
  const token = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`;
  const { ws } = workspace(t, READING, { mission: changed(MISSION, 'some code', token) });
  const [found] = lintWorkspace(ws, { entries: [], schema: loadSchema(REPO_ROOT), teachSchema: loadTeachSchema(REPO_ROOT), now: '2026-01-03' }).filter(({ code }) => code === 'WARN_SHORT_LEARNER');
  assert.match(found.message, /after the yes to the mission \(item 7\), capture .*missing: a line under Why/);
  assert.ok(!found.message.includes('ghp_') && !found.message.includes('small tool'));
});

test('a statement stored under the folder\'s real path counts when the workspace is reached by a link', { skip: process.platform === 'win32' }, (t) => {
  const course = workspace(t, READING, { mission: MISSION });
  confirm(course);
  symlinkSync(course.ws, `${course.ws}-link`);
  assert.deepEqual(advice({ ...course, ws: `${course.ws}-link` }), []);
});

test('a statement stored for another workspace\'s mission does not count', (t) => {
  const course = workspace(t, READING, { mission: MISSION });
  statement(course, '/elsewhere/MISSION.md');
  assert.deepEqual(advice(course), LEARNER);
});

function tree(path) {
  const info = lstatSync(path);
  if (info.isSymbolicLink()) return ['link', readlinkSync(path)];
  if (info.isDirectory()) return ['directory', readdirSync(path).sort().map((name) => [name, tree(join(path, name))])];
  return ['file', readFileSync(path)];
}

function bind({ ws }) {
  writeFileSync(join(ws, '.research-vault.json'), '{"vault":"../vault"}\n');
}

function confirm(course) {
  bind(course);
  statement(course);
  const result = learner(course, ['--confirm'], true);
  assert.equal(result.status, 0, result.stderr);
}

const learner = (course, flags = [], write = false) => runTeach(course, ['learner', course.ws, ...flags], write);

function runTeach({ ws, vault }, words, write = false) {
  // The fixture root includes the workspace, vault and any outside link targets.
  const snapshot = () => tree(dirname(ws));
  const before = snapshot();
  const result = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'teach', ...words, '--vault', vault],
    { encoding: 'utf8', env: testEnv(), timeout: 15000 });
  if (!write) assert.deepEqual(snapshot(), before);
  return result;
}

const RETIRE = 'verify --id 2026-01-02-learner --method human-spot-check --result outdated --superseded-by 2026-01-03-learner';
const NEW_STATEMENT = STATEMENT.replace('Go is not installed', 'Go is now installed').padEnd(210, 'x');

function secondStatement({ ws, vault }, text = NEW_STATEMENT) {
  entry(vault, 'sources', '2026-01-03-learner', `source_type: article\nsource_url: "file://${ws}/MISSION.md"\n`, text);
}

function retireOlder({ vault }) {
  const result = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'verify',
    '--id', '2026-01-02-learner', '--method', 'human-spot-check', '--result', 'outdated',
    '--superseded-by', '2026-01-03-learner', '--vault', vault], { encoding: 'utf8', env: testEnv(), timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
}

test('two active statements block confirmation without quoting either statement or the mission', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  bind(course);
  statement(course);
  secondStatement(course);
  writeFileSync(join(course.ws, '.research-vault-ledger.jsonl'), '{}\n');
  const { status, stdout, stderr } = learner(course, ['--confirm']);
  assert.equal(status, 1);
  assert.match(stdout, /^open exactly one active statement for this mission$/m);
  assert.ok(stdout.endsWith(`next: ${RETIRE} --vault '${course.vault}'\n`));
  for (const line of [MISSION, AT_THRESHOLD, NEW_STATEMENT].join('\n').split('\n').filter(Boolean)) {
    assert.ok(!(stdout + stderr).includes(line));
  }
});

test('two active statements allow confirmation after verify retires the older one', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  bind(course);
  statement(course, undefined, 'Earlier account.');
  secondStatement(course);
  assert.match(learner(course).stdout, /^open exactly one active statement for this mission$/m);
  retireOlder(course);
  const result = learner(course, ['--confirm'], true);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^ok exactly one active statement for this mission$/m);
});

test('two active statements leave the mission confirmed through retirement', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  confirm(course);
  secondStatement(course);
  const both = learner(course);
  assert.equal(both.status, 1);
  assert.match(both.stdout, /^ok this mission is confirmed$/m);
  retireOlder(course);
  const remaining = learner(course);
  assert.equal(remaining.status, 0, remaining.stderr);
  assert.match(remaining.stdout, /^ok this mission is confirmed$/m);
});

test('two active statements direct lint to teach learner without ids', (t) => {
  const course = workspace(t, READING, { mission: MISSION });
  confirm(course);
  secondStatement(course, 'Earlier account.');
  assert.deepEqual(advice(course), LEARNER);
  assert.match(findings(course)[0].message, /run teach learner/);
  assert.doesNotMatch(findings(course)[0].message, /2026-01|verify/);
});

test('teach learner reads matching text through a stored workspace link', { skip: process.platform === 'win32' }, (t) => {
  const course = workspace(t, null, { mission: MISSION });
  const link = `${course.ws} link`;
  symlinkSync(course.ws, link);
  statement(course, join(link, 'MISSION.md'));
  const { stdout } = learner(course);
  assert.match(stdout, /^ok one active statement holds all mission lines\nok stored text of at least 200 characters$/m);
});

for (const route of ['real path', 'link']) {
  test(`two active statements across a workspace link block confirmation and publication via the ${route}`, { skip: process.platform === 'win32' }, (t) => {
    const { course } = readyPage(t);
    assert.equal(learner(course, ['--confirm'], true).status, 0);
    const link = `${course.ws} link`;
    symlinkSync(course.ws, link);
    secondStatement({ ...course, ws: route === 'link' ? link : encodeURI(link) });
    const target = route === 'link' ? { ...course, ws: link } : course;
    for (const flags of [[], ['--confirm']]) {
      const result = learner(target, flags);
      assert.equal(result.status, 1);
      assert.match(result.stdout, /^ok one active statement holds all mission lines\nok stored text.*\nopen exactly one active statement for this mission$/m);
    }
    const refused = runTeach(target, ['publish', target.ws, 'short/0001-page.html']);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /teach learner/);
  });
}

function captured(course, id, date) {
  entry(course.vault, 'sources', id, `source_url: "file://${course.ws}/MISSION.md"\nverifications:\n  - date: "${date}"\n    method: captured\n`, NEW_STATEMENT);
}

test('teach learner orders captures by time and quotes the vault for each older id', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  course.vault = fixtureVault(join(dirname(course.ws), "Pat's vault"));
  statement(course);
  captured(course, '2026-01-03-z', '2026-01-03T10:00:00Z');
  captured(course, '2026-01-03-a', '2026-01-03T11:00:00Z');
  const { stdout } = learner(course);
  assert.deepEqual(stdout.split('\n').filter(line => line.startsWith('next:')), ['2026-01-02-learner', '2026-01-03-z'].map(id =>
    `next: verify --id ${id} --method human-spot-check --result outdated --superseded-by 2026-01-03-a --vault '${dirname(course.ws)}/Pat'\\''s vault'`));
});

test('two mission addresses differing only in case block confirmation on a case-insensitive disk', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  const alternate = join(dirname(course.ws), 'Ws');
  if (!existsSync(alternate)) return t.skip('case-sensitive temporary folder');
  bind(course);
  statement(course);
  secondStatement({ ...course, ws: alternate });
  const result = learner(course, ['--confirm']);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^open exactly one active statement for this mission$/m);
});

for (const suffix of ['#v2', '?v=2']) {
  test(`a mission address ending in ${suffix} counts against confirmation`, (t) => {
    const course = workspace(t, null, { mission: MISSION });
    bind(course);
    statement(course, join(course.ws, 'MISSION.md') + suffix);
    secondStatement(course);
    const result = learner(course, ['--confirm']);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^open exactly one active statement for this mission$/m);
  });
}

test('a raw mission address still matches when decoding it finds another file', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  const root = dirname(course.ws);
  for (const name of ['a b', 'a%20b']) cpSync(course.ws, join(root, name), { recursive: true });
  course.ws = join(root, 'a%20b');
  statement(course);
  const { stdout } = learner(course);
  assert.match(stdout, /^ok one active statement holds all mission lines\nok stored text of at least 200 characters$/m);
});

test('teach learner withholds retirement when only the older statement holds the mission lines', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  statement(course);
  secondStatement(course, NEW_STATEMENT.replace('some code', 'something else'));
  const { stdout } = learner(course);
  assert.doesNotMatch(stdout, /verify --id/);
  assert.match(stdout, /keep the statement whose text holds the mission's present lines/i);
});

test('teach learner leaves a same-day tie to the session', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  statement(course);
  captured(course, '2026-01-02-other', '2026-01-02T10:00:00Z');
  const { stdout } = learner(course);
  assert.doesNotMatch(stdout, /verify --id 2026-/);
  assert.match(stdout, /2026-01-02-learner.*2026-01-02-other.*Keep.*present lines/);
});

test('teach learner gives a verify form for two real captures on the same day', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  const ids = [AT_THRESHOLD, NEW_STATEMENT].map((body, index) => {
    const result = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'capture',
      '--vault', course.vault, '--type', 'source', '--title', index ? 'Later account' : 'First account',
      '--url', `file://${course.ws}/MISSION.md`, '--subject-name', 'Mission', '--subject-version', index ? '2026-01-02.2' : '2026-01-02',
      '--content', body, '--store-body', '--ack-data-egress'], { encoding: 'utf8', env: testEnv(), timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^created /);
    return result.stdout.match(/([\w-]+)\.md/)[1];
  });
  assert.equal(ids[0].slice(0, 10), ids[1].slice(0, 10));
  const { stdout } = learner(course);
  for (const id of ids) assert.ok(stdout.includes(id));
  assert.match(stdout, /Keep the statement whose text holds the mission's present lines\. If both do, keep the one captured last \(the higher subject version\)\./);
  assert.ok(stdout.includes(`verify --id <retire-id> --method human-spot-check --result outdated --superseded-by <keep-id> --vault '${course.vault}'`));
});

const INTERVIEW = readFileSync(join(TEACH, 'LEARNER-INTERVIEW.md'), 'utf8');
const STATEMENT_RECIPE = INTERVIEW.split('\n## The learner\'s statement\n')[1] ?? '';

function statementRecipe({ ws, vault }, { date, body, previous, author = false }) {
  const folder = join(ws, 'evidence');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'statement.txt');
  writeFileSync(file, body);
  const values = {
    'the workspace\'s folder name': basename(ws), 'absolute path of MISSION.md': join(ws, 'MISSION.md'),
    'the file': file, 'the workspace\'s topic': 'go', domain: 'software-engineering',
    date, 'the old id': previous, workspace: ws,
  };
  const run = (prefix) => {
    const recipe = STATEMENT_RECIPE.match(new RegExp('(?:`|^\\s*)(' + RegExp.escape(prefix) + '[^\n`]*)', 'm'))?.[1];
    assert.ok(recipe, `missing learner statement recipe: ${prefix}`);
    const words = recipe.match(/"[^"]*"|<[^>]+>(?:\.<[^>]+>)?|\S+/g)
      .map((word) => word.replace(/^"|"$/g, '').replace(/<([^>]+)>/g, (_, name) => {
        assert.ok(Object.hasOwn(values, name), name);
        return values[name];
      }));
    if (author && prefix.startsWith('verify') && words.includes('--notes')) {
      const note = STATEMENT_RECIPE.match(/For a fixed course, use the note "([^"]+)"/)?.[1];
      assert.ok(note);
      words[words.indexOf('--notes') + 1] = note.replace('<date>', date);
    }
    const result = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), ...words, '--vault', vault], {
      cwd: ws, encoding: 'utf8', env: testEnv(), timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.stdout;
  };
  const listed = run('search --type source');
  values.number = [...listed.matchAll(/\[source\]  Learner statement \d+:/g)].length + 1;
  const capture = run('capture --type source');
  const entry = capture.match(/^created (.+\.md)$/m)?.[1];
  assert.ok(entry, capture);
  values['the new id'] = basename(entry, '.md');
  run('verify --id <the new id>');
  if (previous) run('verify --id <the old id>');
  assert.match(run('teach learner <workspace> --confirm'), /^ok this mission is confirmed$/m);
  return readEntry(entry);
}

test("the interview guide's commands keep one active learner statement after two same-day corrections", { timeout: 60000 }, (t) => {
  const course = workspace(t, null, { mission: MISSION });
  bind(course);
  const date = '2026-12-31';
  const sources = join(course.vault, 'sources');
  const existing = readdirSync(sources);
  const ids = [];
  for (const [index, situation] of ['Go is not installed yet.', 'Go is installed on my laptop.', 'Go runs on both of my machines.'].entries()) {
    const body = [
      STATEMENT.replace('Go is not installed on my machine.', situation),
      'I maintain a small shell script for the team and want to replace it with a tool that can report a useful error when a file is missing.',
    ].join('\n');
    const { id, data } = statementRecipe(course, { date, body, previous: ids.at(-1) });
    assert.equal(data.title, `Learner statement ${index + 1}: ws`);
    assert.equal(data.subject.version, `${date}.${index + 1}`);
    ids.push(id);
  }
  assert.equal(new Set(ids.map((id) => id.slice(0, 10))).size, 1);
  assert.deepEqual(readdirSync(sources).sort(), [...existing, ...ids.map((id) => `${id}.md`)].sort());
  for (const [index, id] of ids.entries()) {
    const { data } = readEntry(join(sources, `${id}.md`));
    assert.equal(data.status, index === ids.length - 1 ? 'active' : 'superseded');
    assert.equal(data.superseded_by, ids[index + 1]);
  }
});

test('a fixed course uses the author statement to publish and export without a prior-knowledge record', { timeout: 60000 }, (t) => {
  assert.match(INTERVIEW, /\*\*A fixed course\*\*.*items 1, 2, 3, 6 and 7.*Skip the knowledge questions and the `prior-knowledge` record/);
  const why = 'This course is for people who are about to run their first application on a cluster.';
  const success = 'Explain which machine can run an application when another machine is unavailable.';
  const background = 'The course assumes the reader has opened a terminal and has used a web application.';
  const mission = `# Mission: Read a deployment\n\n## Why\n${why}\n\n## Success looks like\n- ${success}\n\n## Floor\n### Known tools\n- terminal\n### New to me\n- container\n- node\n- cluster\n### Background\n- ${background}\n`;
  const course = workspace(t, null, { mission });
  bind(course);
  const { ws } = course;
  statementRecipe(course, { date: '2026-12-31', body: [why, success, background].join('\n'), author: true });
  writeFileSync(join(ws, 'PATH.md'), '1. Read a deployment | terms: container, node, cluster | after: floor | serves: 1\n');
  mkdirSync(join(ws, 'assets'));
  for (const asset of ['short.css', 'short.js']) cpSync(join(TEACH, 'assets', asset), join(ws, 'assets', asset));
  const generated = runTeach(course, ['course', ws], true);
  assert.equal(generated.status, 0, generated.stderr);
  const name = 'short/0001-page.html';
  const page = join(ws, name);
  writeFileSync(page, READING);
  for (const verdict of [[], ['GETS THROUGH'], ['FIXED']]) {
    const read = runTeach(course, ['reader', page, ...verdict], true);
    assert.equal(read.status, 0, read.stderr);
  }
  claimsFixture(teachGate, ws, page, 'PASS');
  const published = runTeach(course, ['publish', ws, name], true);
  assert.equal(published.status, 0, published.stderr);
  const out = join(dirname(ws), 'copy');
  const exported = runTeach(course, ['export', ws, '--out', out], true);
  assert.equal(exported.status, 0, exported.stdout + exported.stderr);
  assert.ok(existsSync(join(out, name)));
  assert.equal(existsSync(join(ws, 'learning-records')), false);
});

test('teach learner prints an absolute vault for a relative argument', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  statement(course);
  secondStatement(course);
  const { stdout } = learner({ ...course, vault: relative(process.cwd(), course.vault) });
  assert.ok(stdout.endsWith(`next: ${RETIRE} --vault '${course.vault}'\n`));
});

test('teach learner withholds a command changed by screening', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  statement(course);
  captured(course, '2026-01-03-hidden\u200b', '2026-01-03');
  const { stdout } = learner(course);
  assert.doesNotMatch(stdout, /verify|\u200b/);
  assert.match(stdout, /cannot be printed safely/);
});

test('teach learner accepts a matching body at the gate threshold before short exists', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  confirm(course);
  const { status, stdout, stderr } = learner(course);
  assert.equal(status, 0, stderr);
  assert.match(stdout, /^(ok [^\n]+\n){6}next: write lesson 1\n$/);
});

test('teach learner reports an empty Background without printing personal text', (t) => {
  const course = workspace(t, null, { mission: MISSION.replace('I have written some code.', '') });
  statement(course);
  const { status, stdout, stderr } = learner(course);
  assert.equal(status, 1, stderr);
  assert.match(stdout, /^open Background\n(ok [^\n]+\n){4}open this mission is confirmed\nnext: .*Background/);
  assert.doesNotMatch(stdout + stderr, /small tool|few options|some code|installed/);
});

for (const heading of ['Why', 'Success looks like']) {
  test(`teach learner requires text under ${heading}`, (t) => {
    const course = workspace(t, null, { mission: MISSION.replace(`## ${heading}`, '## Other') });
    statement(course);
    const { status, stdout } = learner(course);
    assert.equal(status, 1);
    assert.match(stdout, /^open Why and success$/m);
    assert.ok(stdout.split('next: ')[1].includes(heading));
  });
}

test('teach learner needs one statement holding every mission line', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  statement(course, undefined, STATEMENT.replace('some code', 'something else'));
  entry(course.vault, 'sources', '2026-01-03-other', `source_url: "file://${course.ws}/MISSION.md"\n`, STATEMENT.replace('small tool', 'large tool'));
  const { status, stdout } = learner(course);
  assert.equal(status, 1);
  assert.match(stdout, /^open one active statement/m);
});

test('teach learner cannot borrow length from a different statement', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  statement(course, undefined, AT_THRESHOLD.slice(0, -1));
  entry(course.vault, 'sources', '2026-01-03-other', `source_url: "file://${course.ws}/MISSION.md"\n`, 'unrelated '.repeat(30));
  const { status, stdout } = learner(course);
  assert.equal(status, 1);
  assert.match(stdout, /^ok one active statement[^\n]*\nopen stored text.*\nopen exactly one active statement for this mission\nopen this mission is confirmed\nnext: .*too short/m);
});

for (const [problem, mission, body, reason] of [
  ['missing Background', MISSION.split('### Background')[0], undefined, /Background/],
  ['short statement', MISSION, STATEMENT, /too short/],
]) {
  test(`lint names teach learner for a ${problem}`, (t) => {
    const course = workspace(t, READING, { mission });
    statement(course, undefined, body);
    const [warning] = findings(course);
    assert.equal(warning?.code, 'WARN_SHORT_LEARNER');
    assert.ok(warning.warning);
    assert.match(warning.message, reason);
    assert.match(warning.message, /teach learner/);
  });
}

test('teach learner refuses a missing vault without printing conditions', (t) => {
  const { ws } = workspace(t, null, { mission: MISSION });
  const { status, stdout } = learner({ ws, vault: join(dirname(ws), 'absent') });
  assert.equal(status, 2);
  assert.equal(stdout, '');
});

test('teach learner ignores bare list marks in Background', (t) => {
  const course = workspace(t, null, { mission: changed(MISSION, '- I have written some code.', '-\n*\n1.') });
  statement(course);
  const { status, stdout } = learner(course);
  assert.equal(status, 1);
  assert.match(stdout, /^open Background\nok Why and success\nok one active statement/);
});

test('teach learner refuses a linked mission without changing its target', { skip: process.platform === 'win32' }, (t) => {
  const course = workspace(t, null);
  const outside = join(dirname(course.ws), 'outside.md');
  writeFileSync(outside, MISSION);
  symlinkSync(outside, join(course.ws, 'MISSION.md'));
  const { status, stdout } = learner(course);
  assert.equal(status, 2);
  assert.equal(stdout, '');
});

test('mission confirmation waits for item 7 without quoting the mission', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  bind(course);
  statement(course);
  const { status, stdout, stderr } = learner(course);
  assert.equal(status, 1);
  assert.match(stdout, /open this mission is confirmed\nnext: .*item 7.*teach learner <workspace> --confirm/);
  assert.doesNotMatch(stdout + stderr, /small tool|few options|some code|docker/);
});

test('mission confirmation refuses a short statement without appending', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  bind(course);
  statement(course, undefined, STATEMENT);
  const ledger = join(course.ws, '.research-vault-ledger.jsonl');
  writeFileSync(ledger, '{}\n');
  const result = learner(course, ['--confirm']);
  assert.equal(readFileSync(ledger, 'utf8'), '{}\n');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /next: .*too short/);
});

test('teach learner explains how to replace a ledger link inside the root', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  bind(course);
  statement(course);
  const ledger = join(course.ws, '.research-vault-ledger.jsonl');
  const target = join(course.ws, 'target.jsonl');
  writeFileSync(target, '{}\n');
  symlinkSync(target, ledger, 'file');
  const before = readFileSync(target);
  for (const flags of [[], ['--confirm']]) {
    const result = learner(course, flags);
    assert.deepEqual(readFileSync(target), before);
    assert.equal(result.status, 2);
    assert.equal(result.stderr, `teach learner: ${ledger}: symbolic link, replace it with a regular file\n`);
  }
});

test('mission confirmation requires a ledger root', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  statement(course);
  const result = learner(course, ['--confirm']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /no ledger/);
});

test('mission confirmation records only a timestamp, event, mission path and digest', (t) => {
  const course = workspace(t, null, { mission: MISSION });
  confirm(course);
  const row = JSON.parse(readFileSync(join(course.ws, '.research-vault-ledger.jsonl'), 'utf8'));
  assert.equal(new Date(row.ts).toISOString(), row.ts);
  assert.deepEqual(row, {
    ts: row.ts, event: 'learner-confirmed', file: 'MISSION.md',
    sha256: createHash('sha256').update('## Why\nLearn to write a small tool.\n## Success looks like\n- Read a few options and a file name.\n## Floor\n### Known tools\n- docker\n### Background\n- I have written some code.').digest('hex'),
  });
});

test('mission confirmation survives preference edits', (t) => {
  const mission = MISSION + '## Constraints\n- Hints: always\n- Path reviews: yes\n- Reminders: none\n- Depth: quizzes\n';
  const course = workspace(t, null, { mission });
  confirm(course);
  writeFileSync(join(course.ws, 'MISSION.md'), MISSION + '## Constraints\n- Hints: on request\n- Path reviews: no\n- Reminders: every 7 days\n- Depth: tasks first\n');
  assert.equal(learner(course).status, 0);
});

test('mission confirmation survives nested Constraints edits', (t) => {
  const mission = MISSION + '### Constraints\n- Hints: always\n';
  const course = workspace(t, null, { mission });
  confirm(course);
  writeFileSync(join(course.ws, 'MISSION.md'), changed(mission, 'always', 'on request'));
  assert.equal(learner(course).status, 0);
});

for (const [part, word, mission = MISSION] of [
  ['Why', 'small'], ['success', 'options'], ['Floor', 'docker'], ['Background', 'code'],
  ['Known tools beside Floor', 'docker', changed(MISSION, '### Known tools', '## Known tools')],
  ['Background after Constraints', 'code', changed(MISSION, '### Background', '## Constraints\n- Hints: always\n### Background')],
  ['Floor after a fenced example', 'docker', changed(MISSION, '### Known tools', '```md\n## Example\n```\n### Known tools')],
]) {
  test(`mission confirmation reopens on a change to ${part}`, (t) => {
    const course = workspace(t, null, { mission });
    confirm(course);
    assert.match(learner(course).stdout, /^ok this mission is confirmed$/m);
    writeFileSync(join(course.ws, 'MISSION.md'), changed(mission, word, 'different'));
    assert.match(learner(course).stdout, /^open this mission is confirmed$/m);
  });
}

test('mission confirmation warns in lint before the learner answers', (t) => {
  const course = workspace(t, READING, { mission: MISSION });
  bind(course);
  statement(course);
  assert.deepEqual(advice(course), LEARNER);
});

test('mission confirmation keeps a bare Never. in Background', (t) => {
  const course = workspace(t, null, { mission: changed(MISSION, 'I have written some code.', 'Never.') });
  statement(course, undefined, changed(AT_THRESHOLD, 'I have written some code.', 'Never.').padEnd(200, 'x'));
  assert.match(learner(course).stdout, /^ok Background$/m);
});

test('mission confirmation warns in teach lint when the ledger cannot be read', (t) => {
  const course = workspace(t, READING, { mission: MISSION });
  bind(course);
  statement(course);
  mkdirSync(join(course.ws, '.research-vault-ledger.jsonl'));
  const result = runTeach(course, ['lint', course.ws]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /warning WARN_SHORT_LEARNER .*ledger/);
});

test('mission confirmation accepts language experience in Background', (t) => {
  const course = workspace(t, null, { mission: MISSION + '- Python: daily\n- Rust: never\n' });
  assert.match(learner(course).stdout, /^ok Background$/m);
});

test('mission confirmation accepts a bare have run it in Background', (t) => {
  const course = workspace(t, null, { mission: changed(MISSION, 'I have written some code.', 'Have run it!') });
  assert.match(learner(course).stdout, /^ok Background$/m);
});

test('mission confirmation flags a tool answer in Background', (t) => {
  for (const answer of ['sqlite3: have run it', '`sqlite3`: have run it.', '**jq**: have run it!', '[jq]: have run it',
    'docker compose: Have run it...', 'sqlite3 (have run it)']) {
    const course = workspace(t, READING, { mission: MISSION + '- ' + answer + '\n' });
    assert.match(findings(course)[0].message, /move .* to Tools tried/, answer);
  }
});

test('mission confirmation reports an unreadable mission ledger in teach status', (t) => {
  const course = workspace(t, READING, { mission: MISSION });
  bind(course);
  statement(course);
  mkdirSync(join(course.ws, '.research-vault-ledger.jsonl'));
  const result = runTeach(course, ['status', join(course.ws, 'short', '0001-page.html')]);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /cannot read the mission ledger/);
});

function readyPage(t) {
  const course = workspace(t, READING, { mission: MISSION });
  bind(course);
  statement(course);
  const page = join(course.ws, 'short', '0001-page.html');
  const subject = shortSubject(page);
  recordShort(subject, course.vault, { event: 'reader', verdict: 'GETS THROUGH', sha256: 'read' }, new Date());
  claimsFixture(teachGate, course.ws, page, 'PASS');
  return { course, page };
}

test('mission confirmation blocks publication before any write', (t) => {
  const { course } = readyPage(t);
  const result = runTeach(course, ['publish', course.ws, 'short/0001-page.html']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /teach learner/);
});

test('mission confirmation appears in status even after publication', (t) => {
  const { course, page } = readyPage(t);
  const sha256 = createHash('sha256').update(READING).digest('hex');
  recordShort(shortSubject(page), course.vault, { event: 'publish', sha256 }, new Date());
  const result = runTeach(course, ['status', page]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^open learner: .*\n[^]*next: teach learner/m);
});
