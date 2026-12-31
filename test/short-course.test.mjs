import { claimsFixture, reopenClaimsFixture } from './helpers.mjs';
// The generated course page of a short course (bin/lib/short-course.ts): what teach course and teach publish write, what
// they leave alone, and what teach lint and teach export say of a page that is not what the command writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureVault, REPO_ROOT, testEnv, vaultSnapshot } from './helpers.mjs';
import { createServer } from '../bin/lib/teach-server.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { recordShort, shortSubject } from '../bin/lib/short-checks.ts';
import { courseFindings, writeCourse } from '../bin/lib/short-course.ts';

const TEACH = join(REPO_ROOT, 'skills', 'research-teach');
const PAGE = readFileSync(join(TEACH, 'short-examples', 'reading.html'), 'utf8');
const LEDGER = '.research-vault-ledger.jsonl';
const FIRST = 'short/0001-run-a-program.html';
const SECOND = 'short/0002-start-a-module.html';
const MISSION = `# Mission: Go & the \`flag\` package

## Why
A reason that is the learner's own.

## Success looks like
- Write a tool that reads <file> and \`-n\`.
- Refuse bad input.

## Floor
### Known tools
- docker
- git
### Background
- I have written some code.

## Constraints
- Depth: tasks first
- Task environment: Docker on this machine
`;
const PATH_MD = `# Path: Go

1. Run a program | tool: go | after: floor | serves: 1
2. Start a module | terms: Module, package | after: 1 | serves: 1
3. Project: the tool from line 2 | after: 1, 2 | serves: 1
`;
const INSTALL = `  <p>To install Docker, follow <a href="https://docs.docker.com/get-docker/">Docker's own instructions</a>.</p>\n`;
const PASTE = `  <p>To run a lesson's commands, open your computer's terminal app. For each command block, copy the whole block, paste it into that window and press Enter. The first time you run a lesson's <code>docker run</code> line, Docker may download files and print lines that the lesson does not show. Paste the next block only when this has ended without an error.</p>\n`;
const TERMS = `  <h2>Terms</h2>
  <dl class="terms">
    <dt>cluster</dt><dd>A cluster is a pool of machines, and Kubernetes is the software in charge of it. The team tells it what should be running. Kubernetes decides which machine runs each box, and replaces any that stop. <a href="0001-run-a-program.html#4">Lesson 1, step 4</a></dd>
    <dt>container</dt><dd>A container is one piece of a product, packed with everything it needs to run. <a href="0001-run-a-program.html#2">Lesson 1, step 2</a></dd>
    <dt>node</dt><dd>A node is one computer, usually rented from a cloud provider. One node runs several containers at once. <a href="0001-run-a-program.html#3">Lesson 1, step 3</a></dd>
  </dl>
`;
const WHOLE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="research-vault teach course">
<title>Go &amp; the flag package</title>
<link rel="stylesheet" href="../assets/short.css">
</head>
<body>
<main>
  <div class="where">Course</div>
  <h1>Go &amp; the <code>flag</code> package</h1>
  <p>What you will be able to do:</p>
  <ul>
    <li>Write a tool that reads &lt;file&gt; and <code>-n</code>.</li>
    <li>Refuse bad input.</li>
  </ul>
  <p>What you need: Docker on this machine, git.</p>
${INSTALL}${PASTE}  <p>3 short lessons.</p>
  <p id="progress" class="where"></p>
  <ol class="lessons">
    <li><a href="0001-run-a-program.html"><span class="n">1</span><span>Run a program</span><span class="state"></span></a></li>
    <li><div class="soon"><span class="n">2</span><span>Start a module<small>Module, package</small></span><span class="state">not built yet</span></div></li>
    <li><div class="soon"><span class="n">3</span><span>Project: the tool from line 2</span><span class="state">not built yet</span></div></li>
  </ol>
</main>
<script type="module" src="../assets/short.js"></script>
</body>
</html>
`;
// A bound repo that is one workspace, with one built lesson, published unless `published` is false, and no course page unless
// `course` is given.
function workspace(t, { mission = MISSION, path = PATH_MD, page = PAGE, course, published = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-short-course-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'ws');
  mkdirSync(join(ws, 'short'), { recursive: true });
  mkdirSync(join(ws, 'assets'));
  const vault = fixtureVault(join(ws, 'research'));
  writeFileSync(join(ws, '.research-vault.json'), JSON.stringify({ vault: 'research' }) + '\n');
  writeFileSync(join(ws, 'MISSION.md'), mission);
  writeFileSync(join(ws, 'PATH.md'), path);
  for (const asset of ['short.css', 'short.js']) cpSync(join(TEACH, 'assets', asset), join(ws, 'assets', asset));
  writeFileSync(join(ws, FIRST), page);
  const index = join(ws, 'short', 'index.html');
  if (course !== undefined) writeFileSync(index, course);
  const ledger = () => (existsSync(join(ws, LEDGER)) ? readFileSync(join(ws, LEDGER), 'utf8') : '');
  // Stores the mission as the learner's statement, then asks for the confirmation.
  const askConfirm = () => {
    mkdirSync(join(vault, 'sources'), { recursive: true });
    writeFileSync(join(vault, 'sources', '2026-01-02-learner.md'), `---\ntitle: "T"\ntype: source\ncreated: 2026-01-02\nupdated: 2026-01-02\nstatus: active\nsource_url: "file://${ws}/MISSION.md"\n---\n# T\n\n${mission}\n`);
    return cli('learner', ws, '--confirm');
  };
  const confirm = () => {
    const result = askConfirm();
    assert.equal(result.status, 0, result.stderr + result.stdout);
  };
  // The reader's verdict (none printed before it) and the claims verdict.
  const checked = (file) => {
    const subject = shortSubject(join(ws, file));
    recordShort(subject, vault, { event: 'reader', sha256: createHash('sha256').update(readFileSync(subject.abs)).digest('hex'), verdict: 'GETS THROUGH' }, new Date('2026-12-21T12:00:00Z'));
    claimsFixture(teachGate, ws, subject.abs, 'PASS');
  };
  if (published) recordShort(shortSubject(join(ws, FIRST)), vault, { event: 'publish', sha256: createHash('sha256').update(page).digest('hex') }, new Date('2026-12-21T13:00:00Z'));
  return { root, ws, index, ledger, checked, askConfirm, confirm, course: () => readFileSync(index, 'utf8') };
}
const cli = (...words) => spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'teach', ...words], { encoding: 'utf8', env: testEnv(), timeout: 15000 });
const CLI = { timeout: 60000 };
const write = (ws) => writeCourse(ws, join(ws, 'research'));
const publishRow = (ws, file) => {
  const subject = shortSubject(join(ws, file));
  const sha256 = createHash('sha256').update(readFileSync(subject.abs)).digest('hex');
  recordShort(subject, join(ws, 'research'), { event: 'publish', sha256 }, new Date('2026-12-21T13:00:00Z'));
};
const codes = (ws) => courseFindings(ws, join(ws, 'research')).map(({ code, warning }) => ({ code, warning }));
const edit = (file, from, to) => {
  const text = readFileSync(file, 'utf8');
  assert.ok(text.includes(from), 'the edit changed nothing');
  writeFileSync(file, text.replace(from, to));
};

// Drive the HTTP request handler on one server instance without taking a TCP port.
function courseRequests(t, ws) {
  const server = createServer(ws, { vaultPath: join(ws, 'research') });
  t.mock.method(server, 'address', () => ({ address: '127.0.0.1', family: 'IPv4', port: 9000 }));
  return (url = '/short/index.html') => {
    const result = {};
    server.emit('request', { method: 'GET', headers: { host: '127.0.0.1:9000' }, url }, {
      writeHead(status, headers) { Object.assign(result, { status, headers }); },
      end(body) { result.body = body.toString('utf8'); },
    });
    return result;
  };
}

test('CLI teach course writes the page from the mission, the path and the published lessons', CLI, (t) => {
  const { ws, course, checked } = workspace(t);
  checked(FIRST);
  const { status, stdout } = cli('course', ws);
  assert.deepEqual([status, stdout], [0, 'wrote short/index.html\n']);
  assert.equal(course(), WHOLE.replace('</main>', TERMS + '</main>'));
});

const definitionPage = (term, words) => `<section data-step="idea"><h1>An idea</h1><p>A <dfn>${term}</dfn> ${words}.</p></section>`;

test('CLI teach course drops a reopened lesson’s term and keeps a current lesson’s term', CLI, (t) => {
  const { ws, course, checked } = workspace(t, { page: definitionPage('pod', 'holds one or more containers') });
  writeFileSync(join(ws, SECOND), definitionPage('module', 'groups source files'));
  publishRow(ws, SECOND);
  checked(FIRST);
  checked(SECOND);
  assert.equal(cli('course', ws).status, 0);
  assert.match(course(), /<dt>pod<\/dt>/);
  reopenClaimsFixture(teachGate, ws, join(ws, FIRST), 'sec:an-idea');
  assert.equal(cli('course', ws).status, 0);
  assert.doesNotMatch(course(), /<dt>pod<\/dt>/);
  assert.match(course(), /<li><a href="0001-run-a-program\.html">/);
  assert.match(course(), /<dt>module<\/dt><dd>A module groups source files\. <a href="0002-start-a-module\.html#1">Lesson 2, step 1<\/a><\/dd>/);
});

test('the first lesson’s definition wins when two publish the same term', (t) => {
  const { ws, course, checked } = workspace(t, { page: definitionPage('Module', 'groups source files') });
  writeFileSync(join(ws, SECOND), definitionPage('module', 'is the unit of distribution'));
  publishRow(ws, SECOND);
  checked(SECOND);
  checked(FIRST);
  write(ws);
  assert.match(course(), /<dt>Module<\/dt><dd>A Module groups source files\. <a href="0001-run-a-program\.html#1">Lesson 1, step 1<\/a><\/dd>/);
  assert.doesNotMatch(course(), /unit of distribution/);
});

test('writeCourse quotes the bytes checked for publication after a later disk edit', (t) => {
  const { ws, course } = workspace(t, { published: false, page: definitionPage('module', 'is the unit of distribution') });
  const content = Buffer.from(definitionPage('module', 'groups source files'));
  assert.equal(writeCourse(ws, join(ws, 'research'), { file: FIRST, content }), 'wrote');
  assert.match(course(), /<dt>module<\/dt><dd>A module groups source files\. <a href="0001-run-a-program\.html#1">Lesson 1, step 1<\/a><\/dd>/);
  assert.doesNotMatch(course(), /unit of distribution/);
});

test('a course page before the first lesson lists every line as not built', (t) => {
  const { ws, course } = workspace(t);
  rmSync(join(ws, 'short'), { recursive: true });
  assert.equal(write(ws), 'wrote');
  assert.equal(course().match(/not built yet/g).length, 3);
  assert.ok(!course().includes('<li><a '));
});

test('a mission that names no environment and no tool gets no sentence on what is needed', (t) => {
  const { ws, course } = workspace(t, { mission: MISSION.replace(/- docker\n- git\n/, '').replace(/- Task environment.*\n/, '') });
  write(ws);
  assert.ok(!course().includes('What you need'));
});

test('the course page links how to install Docker when it is the task place', (t) => {
  const { ws, course } = workspace(t, { mission: MISSION.replace('Docker on this machine', 'Docker or kind on this machine') });
  write(ws);
  assert.ok(course().includes(`  <p>What you need: Docker or kind on this machine, git.</p>\n${INSTALL}`), course());
});

test('the course page says how to paste a command when Docker is the task place', (t) => {
  const { ws, course } = workspace(t, { mission: MISSION.replace('Docker on this machine', 'Docker') });
  write(ws);
  assert.ok(course().includes(`${PASTE}  <p>3 short lessons.</p>\n`), course());
});

test('the course page says what a first docker run may print and when to paste the next block', (t) => {
  const { ws, course } = workspace(t);
  write(ws);
  assert.ok(course().includes(`press Enter. The first time you run a lesson's <code>docker run</code> line, Docker may download files and print lines that the lesson does not show. Paste the next block only when this has ended without an error.</p>\n  <p>3 short lessons.</p>\n`), course());
});

for (const [name, bullet, need] of [
  ['with another task place', '- Task environment: a VM I can reset\n', 'a VM I can reset, docker, git'],
  ['with no task place', '', 'docker, git'],
]) {
  test(`the course page of a course ${name} has no help with Docker`, (t) => {
    const { ws, course } = workspace(t, { mission: MISSION.replace('- Task environment: Docker on this machine\n', bullet) });
    write(ws);
    assert.equal(course(), WHOLE.replace(INSTALL + PASTE, '').replace('Docker on this machine, git', need));
  });
}

// A profile of the older shape, as a course starts from it: three Floor headings, a kind and preferences a short course does
// not have, and a path with a line for the task place's tool, a project and a review.
const PROFILE_MISSION = `# Mission: Search text with grep

## Why
For people on a support team. They can find the line that matters in a long log.

## Success looks like
- Find every line of a log that holds a word.
- Count the matches in a file.

## Floor
### Known tools
### Known terms
### New to me

## Constraints
- Draft: 2026-01-01-profile-search-text
- Depth: do it unaided
- Session length: 20 minutes
- Learns best: example first
- Hints: always
- Path reviews: yes
- Reminders: every 14 days

## Out of scope
- awk and sed.
`;
const PROFILE_PATH = `# Path: Search text with grep

1. Start a container | tool: docker | after: floor
2. Print the lines that hold a word | tool: grep | after: 1
3. Say what a pattern matches | terms: Regular expression | after: 2
4. Project: find the failure in a log | after: 2, 3
5. Review of 1 to 3 | after: 4
6. Count the matches | terms: Match count | after: 4
`;
// The same two files adapted for a short course whose learner chose to run the commands in Docker and said the rest in the interview.
const ADAPTED_MISSION = `# Mission: Search text with grep

## Why
I answer support tickets and lose time in long logs.

## Success looks like
- Find every line of a log that holds a word.
- Count the matches in a file.

## Floor
### Known tools
- docker (runs the lessons; assumed, not asked)
### Known terms
### New to me
- Regular expression
- Match count
### Background
- I search logs with the find box of my editor.

## Constraints
- Task environment: Docker on this machine
- Session length: 20 minutes
- Learns best: example first
- Hints: on request

## Out of scope
- awk and sed.
`;
const ADAPTED_PATH = `# Path: Search text with grep

1. Print the lines that hold a word | tool: grep | after: floor
2. Say what a pattern matches | terms: Regular expression | after: 1
3. Count the matches | terms: Match count | after: 1, 2
`;

test('CLI teach learner does not confirm an older profile\'s mission that has no Background', CLI, (t) => {
  const { ws, ledger, askConfirm } = workspace(t, { mission: PROFILE_MISSION, path: PROFILE_PATH, published: false });
  const { status, stdout } = askConfirm();
  assert.equal(status, 1);
  assert.match(stdout, /^open Background\n(ok [^\n]+\n){4}open the learner confirmed this mission\n/);
  assert.equal(ledger(), '');
  assert.equal(readFileSync(join(ws, 'MISSION.md'), 'utf8'), PROFILE_MISSION);
});

test('CLI teach learner confirms the mission of a short course adapted from an older profile', CLI, (t) => {
  const { ws, askConfirm } = workspace(t, { mission: ADAPTED_MISSION, path: ADAPTED_PATH, published: false });
  assert.equal(askConfirm().status, 0);
  const { status, stdout } = cli('learner', ws);
  assert.deepEqual([status, stdout.split('\n').at(-2)], [0, 'next: write lesson 1']);
});

test('CLI teach course leaves a course page written by hand as it is', CLI, (t) => {
  const byHand = '<!DOCTYPE html><title>Mine</title>';
  const { ws, course } = workspace(t, { course: byHand });
  const { status, stdout, stderr } = cli('course', ws);
  assert.deepEqual([status, stdout], [1, '']);
  assert.match(stderr, /written by hand and was left as it is/);
  assert.equal(course(), byHand);
});

test('a hand-written page that ends in an unclosed generator tag is left as it is', (t) => {
  const byHand = '<!DOCTYPE html><title>Mine</title><meta name="generator" content="research-vault teach course"';
  const { ws, course } = workspace(t, { course: byHand });
  assert.equal(write(ws), 'by hand');
  assert.equal(course(), byHand);
});

test('what stands under an indented heading after the known tools is not on the course page', (t) => {
  const { ws, course } = workspace(t, { mission: MISSION.replace('### Background', '  ### Background') });
  write(ws);
  assert.ok(!course().includes('I have written some code'));
});

test('a known tool the environment names before a full stop is not said twice', (t) => {
  const { ws, course } = workspace(t, { mission: MISSION.replace('Docker on this machine', 'a shell with Docker.') });
  write(ws);
  assert.match(course(), /<p>What you need: a shell with Docker, git\.<\/p>/);
});

test('teach course keeps the page while short/ cannot be listed', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  const { ws, course } = workspace(t);
  write(ws);
  chmodSync(join(ws, 'short'), 0o300);
  try { assert.throws(() => write(ws), /EACCES/); } finally { chmodSync(join(ws, 'short'), 0o700); }
  assert.equal(course(), WHOLE);
});

const REFUSED = [
  ['a mission with no topic', { mission: MISSION.replace(/^# Mission.*/, '# Mission') }, /no "# Mission: <topic>" heading/],
  ['a mission with no success line', { mission: MISSION.replace(/- Write.*\n- Refuse.*\n/, '') }, /no line under "Success looks like"/],
  ['a path with no line', { path: '# Path\n' }, /PATH\.md has no lesson line/],
  ['a path with one number twice', { path: PATH_MD.replace('3. Project', '2. Project') }, /two lines numbered 2/],
  ['a built lesson with no line of its number', { path: PATH_MD.replace('1. Run', '4. Run') }, /0001-run-a-program\.html has no line 1/],
  ['text that looks like a secret', { mission: MISSION.replace('Refuse bad input', `Use ghp_${'a1B2'.repeat(9)}`) }, /looks like a secret/],
];
for (const [name, files, why] of REFUSED) {
  test(`teach course writes nothing for ${name}`, (t) => {
    const { ws, index } = workspace(t, files);
    assert.throws(() => write(ws), why);
    assert.equal(existsSync(index), false);
  });
}

test('teach course writes nothing while two built lessons have one number', (t) => {
  const { ws, index } = workspace(t);
  writeFileSync(join(ws, 'short', '0001-other.html'), PAGE);
  assert.throws(() => write(ws), /0001-other\.html and short\/0001-run-a-program\.html have one number/);
  assert.equal(existsSync(index), false);
});

test('teach course does not follow a mission that is a link', { skip: process.platform === 'win32' }, (t) => {
  const { ws, index } = workspace(t);
  writeFileSync(join(ws, 'other.md'), MISSION);
  rmSync(join(ws, 'MISSION.md'));
  symlinkSync('other.md', join(ws, 'MISSION.md'));
  assert.throws(() => write(ws), /MISSION\.md is not a regular file/);
  assert.equal(existsSync(index), false);
  assert.equal(readFileSync(join(ws, 'other.md'), 'utf8'), MISSION);
});

test('teach course writes nothing through a course page that is a link', { skip: process.platform === 'win32' }, (t) => {
  const { root, ws, index } = workspace(t);
  const outside = join(root, 'outside.html');
  writeFileSync(outside, 'theirs');
  symlinkSync(outside, index);
  assert.throws(() => write(ws), /outside its workspace folder/);
  assert.equal(readFileSync(outside, 'utf8'), 'theirs');
});

test('teach course writes nothing into a short/ folder that is a link', { skip: process.platform === 'win32' }, (t) => {
  const { root, ws } = workspace(t);
  rmSync(join(ws, 'short'), { recursive: true });
  mkdirSync(join(root, 'outside'));
  symlinkSync(join(root, 'outside'), join(ws, 'short'));
  assert.throws(() => write(ws), /outside its workspace folder/);
  assert.deepEqual(readdirSync(join(root, 'outside')), []);
});

test('teach lint reports a generated course page that the path has moved on from', CLI, (t) => {
  const { ws } = workspace(t);
  write(ws);
  assert.deepEqual(codes(ws), []);
  edit(join(ws, 'PATH.md'), 'Start a module', 'Name a module');
  assert.match(cli('lint', ws).stdout, /^SHORT_COURSE_STALE {2}short\/index\.html: /m);
  write(ws);
  assert.deepEqual(codes(ws), []);
});

test('teach lint finds no script of another in a generated course page', CLI, (t) => {
  const { ws } = workspace(t);
  write(ws);
  const { stdout } = cli('lint', ws);
  assert.ok(stdout.length > 0);
  assert.doesNotMatch(stdout, /WARN_LESSON_OWN_SCRIPT/);
});

test('teach lint reports a generated course page that was edited by hand', (t) => {
  const { ws, index } = workspace(t);
  write(ws);
  edit(index, '<span class="state"></span>', '<span class="state">5 min</span>');
  assert.deepEqual(codes(ws), [{ code: 'SHORT_COURSE_STALE', warning: false }]);
});

test('teach lint reports a generated course page that links a lesson no longer there', (t) => {
  const { ws } = workspace(t);
  write(ws);
  rmSync(join(ws, FIRST));
  assert.deepEqual(codes(ws), [{ code: 'SHORT_COURSE_STALE', warning: false }]);
});

test('a lesson still being built does not make the course page stale', (t) => {
  const { ws } = workspace(t);
  write(ws);
  writeFileSync(join(ws, SECOND), PAGE);
  assert.deepEqual(codes(ws), []);
});

test('a course page checked out with CRLF line ends is not stale', (t) => {
  const { ws, index, course } = workspace(t);
  write(ws);
  writeFileSync(index, course().replaceAll('\n', '\r\n'));
  assert.deepEqual(codes(ws), []);
});

test('a course page written by hand gets a warning where the command could write one', (t) => {
  const { ws } = workspace(t, { course: '<!DOCTYPE html><title>Mine</title>' });
  assert.deepEqual(codes(ws), [{ code: 'WARN_SHORT_COURSE', warning: true }]);
  writeFileSync(join(ws, 'PATH.md'), '# Path\n');
  assert.deepEqual(codes(ws), []);
});

test('CLI teach publish lists the lesson on the course page', CLI, (t) => {
  const { ws, checked, course, confirm } = workspace(t);
  confirm();
  write(ws);
  writeFileSync(join(ws, SECOND), PAGE);
  checked(SECOND);
  const { status, stdout, stderr } = cli('publish', ws, SECOND);
  assert.deepEqual([status, stdout, stderr], [0, `published ${SECOND}\nwrote short/index.html\n`, '']);
  assert.match(course(), /<a href="0002-start-a-module\.html">/);
});

test('CLI teach publish records nothing when the course page cannot be written', CLI, (t) => {
  const { ws, ledger, checked, course, confirm } = workspace(t);
  confirm();
  write(ws);
  checked(FIRST);
  writeFileSync(join(ws, 'PATH.md'), '# Path\n');
  const before = [ledger(), course()];
  const { status, stdout, stderr } = cli('publish', ws, FIRST);
  assert.deepEqual([status, stdout], [1, '']);
  assert.match(stderr, /^teach publish: PATH\.md has no lesson line/);
  assert.deepEqual([ledger(), course()], before);
});

test('CLI teach export writes nothing while the generated course page is stale', CLI, (t) => {
  const { root, ws, checked } = workspace(t);
  checked(FIRST);
  write(ws);
  edit(join(ws, 'MISSION.md'), 'Refuse bad input', 'Refuse a bad option');
  const { status, stdout } = cli('export', ws, '--out', join(root, 'out'));
  assert.equal(status, 1);
  assert.match(stdout, /^course short\/index\.html: not what teach course writes now/m);
  assert.equal(existsSync(join(root, 'out')), false);
});

test('CLI teach export writes nothing when a reopened lesson makes the course page stale', CLI, (t) => {
  const { root, ws, checked } = workspace(t);
  checked(FIRST);
  write(ws);
  reopenClaimsFixture(teachGate, ws, join(ws, FIRST), 'rest');
  const out = join(root, 'out');
  const { status, stdout } = cli('export', ws, '--out', out, '--skip-ungated');
  assert.equal(existsSync(out), false);
  assert.equal(status, 1);
  assert.match(stdout, /^course short\/index\.html: not what teach course writes now; run teach lint$/m);
});

test('CLI teach status names teach course for a checked published lesson with a stale course page', CLI, (t) => {
  const { ws, index, checked, confirm } = workspace(t);
  confirm();
  checked(FIRST);
  write(ws);
  edit(index, '<span class="state"></span>', '<span class="state">5 min</span>');
  const { status, stdout, stderr } = cli('status', join(ws, FIRST));
  assert.equal(status, 0, stderr + stdout);
  assert.equal(stdout.split('\n').at(-2), 'next: teach course <workspace>');
});

// Lesson 1 published and on the course page, lesson 2 built with its checks held and no publish row.
function secondUnpublished(t) {
  const made = workspace(t);
  writeFileSync(join(made.ws, SECOND), PAGE);
  made.checked(FIRST);
  made.checked(SECOND);
  write(made.ws);
  return made;
}

test('CLI teach export writes nothing while a lesson of the copy is not published', CLI, (t) => {
  const { root, ws } = secondUnpublished(t);
  const { status, stdout } = cli('export', ws, '--out', join(root, 'out'));
  assert.equal(status, 1);
  assert.match(stdout, /^ungated short\/0002-start-a-module\.html: its present content is not published/m);
  assert.equal(existsSync(join(root, 'out')), false);
});

test('CLI teach export --skip-ungated leaves out a lesson that is not published', CLI, (t) => {
  const { root, ws } = secondUnpublished(t);
  const { status, stdout, stderr } = cli('export', ws, '--out', join(root, 'out'), '--skip-ungated');
  assert.equal(status, 0, stdout + stderr);
  assert.deepEqual(readdirSync(join(root, 'out', 'short')).sort(), ['0001-run-a-program.html', 'index.html']);
});

test('CLI teach export --skip-ungated leaves out a published lesson edited since, also with a new verdict', CLI, (t) => {
  const { root, ws, checked } = workspace(t);
  edit(join(ws, FIRST), '</main>', '<!-- edited --></main>');
  write(ws);
  checked(FIRST);
  const { status, stdout, stderr } = cli('export', ws, '--out', join(root, 'out'), '--skip-ungated');
  assert.equal(status, 0, stdout + stderr);
  assert.deepEqual(readdirSync(join(root, 'out', 'short')), ['index.html']);
  assert.match(readFileSync(join(root, 'out', 'short', 'index.html'), 'utf8'), /<div class="soon"><span class="n">1<\/span>.*not current/);
});

test('CLI teach export asks for no publication beside a course page written by hand', CLI, (t) => {
  const { root, ws, checked } = workspace(t, { published: false, course: '<!DOCTYPE html><title>Mine</title>' });
  checked(FIRST);
  const { status, stdout, stderr } = cli('export', ws, '--out', join(root, 'out'));
  assert.equal(status, 0, stdout + stderr);
  assert.ok(existsSync(join(root, 'out', FIRST)));
});

test('teach course does not link a built lesson that was never published', (t) => {
  const { ws, course } = workspace(t);
  writeFileSync(join(ws, SECOND), PAGE);
  write(ws);
  assert.equal(course(), WHOLE);
});

test('teach course shows a published lesson edited since as not current, without a link', (t) => {
  const { ws, course } = workspace(t);
  edit(join(ws, FIRST), '</main>', '<!-- edited --></main>');
  write(ws);
  assert.equal(course(), WHOLE.replace('<a href="0001-run-a-program.html">', '<div class="soon">').replace('<span class="state"></span></a>', '<span class="state">not current</span></div>'));
});

test('CLI teach publish does not link another built lesson that was never published', CLI, (t) => {
  const { ws, checked, course, confirm } = workspace(t, { published: false });
  confirm();
  write(ws);
  writeFileSync(join(ws, SECOND), PAGE);
  checked(FIRST);
  const { status, stderr } = cli('publish', ws, FIRST);
  assert.equal(status, 0, stderr);
  assert.equal(course(), WHOLE.replace('</main>', TERMS + '</main>'));
});

test('teach lint reports a course page that links a lesson with no publish row', (t) => {
  const { ws, index } = workspace(t, { published: false });
  writeFileSync(index, WHOLE);
  assert.deepEqual(codes(ws), [{ code: 'SHORT_COURSE_STALE', warning: false }]);
});

test('teach lint reports a course page that links a published lesson edited since', (t) => {
  const { ws, index } = workspace(t);
  writeFileSync(index, WHOLE);
  edit(join(ws, FIRST), '</main>', '<!-- edited --></main>');
  assert.deepEqual(codes(ws), [{ code: 'SHORT_COURSE_STALE', warning: false }]);
});

// A first publish whose row the ledger did not take, with what the command and the ledger were left with.
function rowNotRecorded(t) {
  const made = workspace(t, { published: false });
  const { ws, ledger, checked, confirm } = made;
  confirm();
  write(ws);
  checked(FIRST);
  const before = ledger();
  chmodSync(join(ws, LEDGER), 0o400);
  let failed;
  try { failed = cli('publish', ws, FIRST); } finally { chmodSync(join(ws, LEDGER), 0o600); }
  assert.deepEqual([failed.status, failed.stdout, ledger()], [1, '', before]);
  return made;
}
const NEEDS_MODES = { ...CLI, skip: process.platform === 'win32' || process.getuid?.() === 0 };

test('CLI a first publish whose row cannot be recorded leaves a course page that lint reports', NEEDS_MODES, (t) => {
  const { ws, course } = rowNotRecorded(t);
  assert.equal(course(), WHOLE.replace('</main>', TERMS + '</main>'));
  assert.deepEqual(codes(ws), [{ code: 'SHORT_COURSE_STALE', warning: false }]);
});

test('CLI publishing again after a row that could not be recorded leaves nothing for lint to report', NEEDS_MODES, (t) => {
  const { ws } = rowNotRecorded(t);
  assert.equal(cli('publish', ws, FIRST).stdout, `published ${FIRST}\nunchanged short/index.html\n`);
  assert.deepEqual(codes(ws), []);
});

// A current course page, and beside it a built lesson with no line in PATH.md that was never published.
const NO_LINE = 'short/0009-no-line.html';

test('teach serve drops a reopened lesson’s definition on the next request without writing', (t) => {
  const { ws, checked } = workspace(t);
  checked(FIRST);
  write(ws);
  writeFileSync(join(ws, NO_LINE), PAGE);
  const request = courseRequests(t, ws);
  const before = vaultSnapshot(ws);
  const first = request();
  assert.equal(first.status, 200);
  assert.match(first.body, /<dt>cluster<\/dt>/);
  assert.deepEqual(vaultSnapshot(ws), before);

  reopenClaimsFixture(teachGate, ws, join(ws, FIRST), 'rest');
  const reopened = vaultSnapshot(ws);
  const next = request();
  assert.equal(next.status, 200);
  assert.doesNotMatch(next.body, /<dt>cluster<\/dt>/);
  assert.deepEqual(vaultSnapshot(ws), reopened);
});

test('teach serve omits a definition after a first publication whose row could not be written', NEEDS_MODES, (t) => {
  const { ws, course } = rowNotRecorded(t);
  assert.match(course(), /<dt>cluster<\/dt>/);
  const before = vaultSnapshot(ws);
  const { status, body } = courseRequests(t, ws)();
  assert.equal(status, 200);
  assert.doesNotMatch(body, /<dt>cluster<\/dt>/);
  assert.deepEqual(vaultSnapshot(ws), before);
});

test('teach serve refuses a generated course page it can no longer make', (t) => {
  const { ws } = workspace(t);
  write(ws);
  edit(join(ws, 'MISSION.md'), '# Mission: ', '# ');
  const before = vaultSnapshot(ws);
  const { status, body } = courseRequests(t, ws)();
  assert.deepEqual([status, body], [403, 'short/index.html is not shown: it cannot be made from MISSION.md, PATH.md and the lessons; run teach lint\n']);
  assert.deepEqual(vaultSnapshot(ws), before);
});

function exportedTerms(t, { root, ws }, expected) {
  const out = join(root, 'out');
  const { status, stdout, stderr } = cli('export', ws, '--out', out, '--skip-ungated');
  assert.equal(status, 0, stdout + stderr);
  const script = readFileSync(join(out, 'assets', 'short.js'), 'utf8');
  assert.equal(script.split('\n', 1)[0], `globalThis.courseTerms = ${JSON.stringify(expected)};`);
  assert.equal(script.match(/^globalThis\.courseTerms = /gm)?.length, 1);
  return out;
}

function servedTerms(t, ws, expected) {
  const { status, headers, body } = courseRequests(t, ws)('/short/terms.json');
  assert.deepEqual([status, headers['Content-Type']], [200, 'application/json']);
  assert.deepEqual(JSON.parse(body), expected);
}

function courseWithIneligibleTerms(t) {
  const made = workspace(t, { page: definitionPage('flag', 'sets <code>-n</code> for `count`') });
  const { ws, checked } = made;
  const third = 'short/0003-project.html';
  writeFileSync(join(ws, SECOND), definitionPage('module', 'groups files').replace('</section>', '<a href="../lessons/old.html">Old lesson</a></section>'));
  writeFileSync(join(ws, third), definitionPage('package', 'groups modules'));
  publishRow(ws, SECOND);
  for (const file of [FIRST, SECOND, third]) checked(file);
  write(ws);
  return made;
}
const ELIGIBLE_TERMS = [{
  term: 'flag', step: 1, definition: [
    { text: 'A flag sets ', code: false },
    { text: '-n', code: true },
    { text: ' for `count`.', code: false },
  ], page: '0001-run-a-program.html',
}];

test('terms.json contains only the terms of eligible lessons', (t) => {
  const { ws } = courseWithIneligibleTerms(t);
  servedTerms(t, ws, ELIGIBLE_TERMS);
});

test('the exported script contains only the terms of eligible lessons', CLI, (t) => {
  exportedTerms(t, courseWithIneligibleTerms(t), ELIGIBLE_TERMS);
});

const HAND_WRITTEN_TERMS = '<!DOCTYPE html>\r\n<title>Mine</title><h2>Terms</h2><dl class="terms"><dt>Pod</dt><dd>A pod holds containers.</dd></dl>\r\n';
function handWrittenTerms(t) {
  const made = workspace(t, { course: HAND_WRITTEN_TERMS });
  made.checked(FIRST);
  return made;
}

test('terms.json is empty for a hand-written course page even with a terms list', (t) => {
  const { ws } = handWrittenTerms(t);
  assert.equal(courseRequests(t, ws)().body, HAND_WRITTEN_TERMS);
  servedTerms(t, ws, []);
});

test('the exported script has an empty collection for a hand-written course page even with a terms list', CLI, (t) => {
  const made = handWrittenTerms(t);
  const out = exportedTerms(t, made, []);
  assert.equal(readFileSync(join(out, 'short', 'index.html'), 'utf8'), HAND_WRITTEN_TERMS);
});

function lessonWithNoLine(t) {
  const made = workspace(t);
  write(made.ws);
  writeFileSync(join(made.ws, NO_LINE), PAGE);
  return made;
}

test('teach lint reports no course page for an unlinked lesson with no path line that was never published', (t) => {
  assert.deepEqual(codes(lessonWithNoLine(t).ws), []);
});

test('CLI teach export --skip-ungated writes the copy beside an unlinked lesson with no path line that was never published', CLI, (t) => {
  const { root, ws, checked } = workspace(t);
  checked(FIRST);
  write(ws);
  writeFileSync(join(ws, NO_LINE), PAGE);
  const { status, stdout, stderr } = cli('export', ws, '--out', join(root, 'out'), '--skip-ungated');
  assert.equal(status, 0, stdout + stderr);
  assert.deepEqual(readdirSync(join(root, 'out', 'short')).sort(), ['0001-run-a-program.html', 'index.html']);
});

test('teach course refuses a built lesson with no path line also while the course page is current', (t) => {
  const { ws, course } = lessonWithNoLine(t);
  assert.throws(() => write(ws), /0009-no-line\.html has no line 9/);
  assert.equal(course(), WHOLE);
});
