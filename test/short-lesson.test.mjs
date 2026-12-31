// The short lesson format (SHORT-FORMAT.md): teach lint's checks for a workspace's short/ folder, the
// long format's publish leaving that folder alone, and the page script's pure functions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT } from './helpers.mjs';
import { publishLesson } from '../bin/commands/teach.ts';
import { SHORT_LESSON_WORDS, SHORT_WORD_LIMITS } from '../bin/lib/short-lesson.ts';
import { lintWorkspace } from '../bin/lib/lesson.ts';
import { loadSchema, loadTeachSchema } from '../bin/lib/schema.ts';
import { courseStates, stepFromHash, storageKey, whereLabel } from '../skills/research-teach/assets/short.js';

const TEACH = join(REPO_ROOT, 'skills', 'research-teach');
const READING = readFileSync(join(TEACH, 'short-examples', 'reading.html'), 'utf8');
const HANDS_ON = readFileSync(join(TEACH, 'short-examples', 'hands-on.html'), 'utf8');
const PAGE = 'short/0001-page.html';
const WORDS = (count) => Array(count).fill('word').join(' ');

// A workspace with the shipped assets, the course page and one short page.
function workspace(t, html, name = PAGE) {
  const root = mkdtempSync(join(tmpdir(), 'rv-short-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'ws');
  mkdirSync(join(ws, 'short'), { recursive: true });
  mkdirSync(join(ws, 'assets'));
  for (const asset of ['short.css', 'short.js']) cpSync(join(TEACH, 'assets', asset), join(ws, 'assets', asset));
  writeFileSync(join(ws, 'short', 'index.html'), '<!DOCTYPE html><title>Course</title>');
  writeFileSync(join(ws, name), html);
  return { root, ws };
}
const lint = (ws, env = {}) => lintWorkspace(ws, { env, entries: [], schema: loadSchema(REPO_ROOT), teachSchema: loadTeachSchema(REPO_ROOT), now: '2026-12-21' });
// The codes teach lint gives a page made from an example with one change. The change must apply.
function codesAfter(t, example, from, to) {
  const html = example.replace(from, to);
  assert.notEqual(html, example, 'the edit changed nothing');
  const { ws } = workspace(t, html);
  if (example === HANDS_ON) writeFileSync(join(ws, 'MISSION.md'), '## Constraints\n- Task environment: Docker\n');
  return lint(ws).filter(({ code }) => code !== 'WARN_SHORT_LEARNER').map(({ code }) => code);
}

test('teach lint passes the shipped reading example as a short page', (t) => {
  assert.deepEqual(lint(workspace(t, READING).ws), []);
});

test('teach lint passes the shipped hands-on example as a short page', (t) => {
  const { ws } = workspace(t, HANDS_ON);
  writeFileSync(join(ws, 'MISSION.md'), '## Constraints\n- Task environment: Docker\n');
  assert.deepEqual(lint(ws).filter(({ file }) => file === PAGE), []);
});

test('teach lint reports a short page finding with its file, as an error', (t) => {
  const { ws } = workspace(t, READING.replace('data-cite="2026-01-01-example-source"', 'data-cite=""'));
  assert.deepEqual(lint(ws).map(({ code, file, warning }) => ({ code, file, warning })), [{ code: 'SHORT_UNCITED', file: PAGE, warning: false }]);
});

test('a page in short/ whose name is not NNNN-slug.html is named, and the course page is not', (t) => {
  const { ws } = workspace(t, READING, 'short/notes.html');
  assert.deepEqual(lint(ws).map(({ code, file }) => ({ code, file })), [{ code: 'SHORT_NAME', file: 'short/notes.html' }]);
});

test('a collapsed part inside another one is refused', (t) => {
  assert.ok(codesAfter(t, READING, '</details>', '<details><summary>More</summary></details></details>').includes('SHORT_NESTING'));
});

test('a block that is not closed is refused', (t) => {
  assert.ok(codesAfter(t, HANDS_ON, '<nav class="onward">', '<pre class="run" data-silent>pwd<nav class="onward">').includes('SHORT_NESTING'));
  assert.ok(codesAfter(t, READING, '</details>', '</details-other>').includes('SHORT_NESTING'));
});

test('a step that names no vault entry is refused', (t) => {
  assert.deepEqual(codesAfter(t, HANDS_ON, '<section data-step="turn" data-cite="2026-01-01-example-source">', '<section data-step="turn" data-cite=" ">'), ['SHORT_UNCITED']);
});

test('a data-cite that holds no vault id is refused', (t) => {
  assert.deepEqual(codesAfter(t, HANDS_ON, '<section data-step="turn" data-cite="2026-01-01-example-source">', '<section data-step="turn" data-cite="bogus">'), ['SHORT_UNCITED']);
});

test('a > inside an attribute before data-cite does not hide the citation', (t) => {
  assert.deepEqual(codesAfter(t, HANDS_ON, '<section data-step="turn" data-cite="2026-01-01-example-source">', '<section data-step="turn" title="a > b" data-cite="2026-01-01-example-source">'), []);
});

test('a tab character in a command to paste is refused', (t) => {
  assert.deepEqual(codesAfter(t, HANDS_ON, '    fmt.Println', '\tfmt.Println'), ['SHORT_COMMAND_TAB']);
});

test('a tab written as a character reference in a command is refused', (t) => {
  assert.deepEqual(codesAfter(t, HANDS_ON, '    fmt.Println', '&Tab;fmt.Println'), ['SHORT_COMMAND_TAB']);
});

test('a tab inside a tag of a command is not a tab the learner pastes', (t) => {
  assert.deepEqual(codesAfter(t, HANDS_ON, '    fmt.Println', '<b title="a\tb">    </b>fmt.Println'), []);
});

test('steps out of the fixed order are refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, /<section data-step="idea"[^>]*>\s*<h1>A node[^]*?<\/section>\s*<section data-step="idea"[^>]*>[^]*?<\/section>/, ''), ['SHORT_ORDER']);
});

test('a page that does not load the format stylesheet is refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, '<link rel="stylesheet" href="../assets/short.css">', ''), ['SHORT_ASSETS']);
});

test('a script other than the format script is refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, '</main>', '</main><script>document.title = "x";</script>'), ['SHORT_SCRIPT', 'WARN_LESSON_OWN_SCRIPT']);
});

test('a link to a page that is not there is refused, and passes once the page exists', (t) => {
  const { ws } = workspace(t, READING.replace('<nav class="onward">', '<nav class="onward"><a class="go" href="0002-next.html">Lesson 2</a>'));
  assert.deepEqual(lint(ws).map(({ code, message }) => ({ code, message })), [{ code: 'SHORT_LINK_DANGLING', message: '0002-next.html names no file' }]);
  writeFileSync(join(ws, 'short', '0002-next.html'), READING);
  assert.deepEqual(lint(ws), []);
});

test('a link to a file outside the workspace is refused though the file exists', (t) => {
  const { root, ws } = workspace(t, READING.replace('<nav class="onward">', '<nav class="onward"><a href="../../outside.html">Out</a>'));
  writeFileSync(join(root, 'outside.html'), 'outside');
  assert.deepEqual(lint(ws).map(({ code }) => code), ['SHORT_LINK_DANGLING']);
  assert.equal(readFileSync(join(root, 'outside.html'), 'utf8'), 'outside');
});

test('a step with two headings is refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, '<h1>What Kubernetes is</h1>', '<h1>What Kubernetes is</h1><h1>Again</h1>'), ['SHORT_HEADING']);
});

test('an idea step over 75 words is refused', (t) => {
  // The example's first idea has 42 words; 34 more make 76.
  const html = READING.replace('<p>When a lead says', `<p>${WORDS(34)}</p><p>When a lead says`);
  const { ws } = workspace(t, html);
  assert.deepEqual(lint(ws).map(({ code, message }) => ({ code, message })), [{ code: 'SHORT_WORDS', message: 'idea 1 has 76 words (at most 75); cut, or move the rest to another lesson' }]);
});

test('an idea step of exactly 75 words passes', (t) => {
  assert.deepEqual(codesAfter(t, READING, '<p>When a lead says', `<p>${WORDS(33)}</p><p>When a lead says`), []);
});

test('words in code, a picture and a collapsed part of an idea step are not counted', (t) => {
  const extra = `<pre>${WORDS(80)}</pre><figure>${WORDS(80)}</figure><details><summary>More</summary>${WORDS(80)}</details>`;
  assert.deepEqual(codesAfter(t, READING, '<p>When a lead says', `${extra}<p>When a lead says`), []);
});

test('words in the turn\'s collapsed answer are counted', (t) => {
  // The example's turn has 107 words with its answer; 19 more make 126.
  assert.deepEqual(codesAfter(t, READING, '<p>Two limits worth knowing.', `<p>${WORDS(19)}</p><p>Two limits worth knowing.`), ['SHORT_WORDS']);
});

test('a page over 450 words is refused though each step is within its limit', (t) => {
  // The example has 369 words: open 37, ideas 42, 47 and 41. 22 + 33 + 28 + 34 more make 486.
  const html = READING.replace('<p>On a first call', `<p>${WORDS(22)}</p><p>On a first call`).replace('<p>When a lead says', `<p>${WORDS(33)}</p><p>When a lead says`)
    .replace('<p>One machine is never', `<p>${WORDS(28)}</p><p>One machine is never`).replace('<p>The pool is a', `<p>${WORDS(34)}</p><p>The pool is a`);
  const { ws } = workspace(t, html);
  assert.deepEqual(lint(ws).map(({ code, message }) => ({ code, message })), [{ code: 'SHORT_LESSON_WORDS', message: 'the page has 486 words (at most 450); cut, or split it into two lessons' }]);
});

test('an idea step that defines two terms is refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, 'One node runs several containers', 'One node runs several <dfn>workloads</dfn>'), ['SHORT_TERMS']);
});

test('a turn whose answer is not collapsed is refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, /<details>\s*<summary>Show the answer<\/summary>([^]*?)<\/details>/, '<div>$1</div>'), ['SHORT_TURN_ANSWER']);
});

test('a turn with no right choice is refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, 'data-ok="1"', 'data-ok="0"'), ['SHORT_TURN_CHOICES']);
});

test('a turn that shows its result before the learner answers is refused', (t) => {
  assert.deepEqual(codesAfter(t, HANDS_ON, 'go run hello.go</pre>\n  <details>', 'go run hello.go</pre>\n  <pre class="out">Hello again.</pre>\n  <details>'), ['SHORT_TURN_RESULT_SHOWN']);
});

test('a reading page whose turn does not show the picture is refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, /(<h1>At 3 a\.m\., Node 2 dies<\/h1>\s*)<figure[^]*?<\/figure>/, '$1'), ['SHORT_PICTURE']);
});

test('a close without the link to the course page is refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, '<a href="index.html">All lessons</a>', ''), ['SHORT_CLOSE_ONWARD']);
});

test('a page that talks about the lesson itself is refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, '<p>When a lead says', '<p>In this lesson we look at boxes.</p><p>When a lead says'), ['SHORT_SELF_DESCRIPTION']);
});

test('a link to another site in the text is refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, 'rented from a cloud provider', 'rented from <a href="https://example.com/">a cloud provider</a>'), ['SHORT_SOURCE_IN_TEXT']);
});

test('a hands-on page with no command in its opening is refused', (t) => {
  assert.deepEqual(codesAfter(t, HANDS_ON, /<pre class="run" data-silent>docker[^<]*<\/pre>/, ''), ['SHORT_RUN_FIRST']);
});

test('a command with no recorded output and no stated silence is refused', (t) => {
  assert.deepEqual(codesAfter(t, HANDS_ON, '<pre class="out">hello.go</pre>', ''), ['SHORT_OUTPUT_MISSING']);
});

test('a hands-on turn without the unaided task\'s collapsed answer is refused', (t) => {
  assert.deepEqual(codesAfter(t, HANDS_ON, /<details>\s*<summary>Show me<\/summary>[^]*?<\/details>/, ''), ['SHORT_TASK_MISSING']);
});

test('a hands-on page without the start-over part is refused', (t) => {
  assert.deepEqual(codesAfter(t, HANDS_ON, '<details class="reset">', '<details>'), ['SHORT_RESET']);
});

test('a command that removes a folder is refused', (t) => {
  assert.deepEqual(codesAfter(t, HANDS_ON, '<pre class="run">ls</pre>', '<pre class="run">rm -rf ../hello; ls</pre>'), ['SHORT_COMMAND_REMOVES']);
});

test('inline code followed by a full stop is one word, not two', (t) => {
  // 33 words bring the first idea to 75; "Run go." written as <code>go</code>. must add two words, not three.
  assert.deepEqual(codesAfter(t, READING, '<p>When a lead says', `<p>${WORDS(31)} Run <code>go</code>.</p><p>When a lead says`), []);
});

test('text outside the steps is refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, '</main>', `<p>${WORDS(5)}</p></main>`), ['SHORT_OUTSIDE_STEPS']);
});

test('a format script loaded without type="module" is refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, '<script type="module" src', '<script src'), ['SHORT_ASSETS', 'SHORT_SCRIPT']);
});

test('a script inside a comment is not a script', (t) => {
  assert.deepEqual(codesAfter(t, READING, '</main>', '</main><!-- <script>1</script> -->'), []);
});

test('a link to another site written without quotes is refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, 'rented from a cloud provider', 'rented from <a href=https://example.com/>a cloud provider</a>'), ['SHORT_SOURCE_IN_TEXT']);
});

test('a turn answer that starts open is refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, /<details>(\s*<summary>Show the answer)/, '<details open>$1'), ['SHORT_TURN_ANSWER']);
});

test('choice buttons outside the choices group are refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, '<div class="choices">', '<div class="choices"></div><div>'), ['SHORT_TURN_CHOICES']);
});

test('a removal with its options in separate groups is refused', (t) => {
  assert.deepEqual(codesAfter(t, HANDS_ON, '<pre class="run">ls</pre>', '<pre class="run">rm -v -rf hello; ls</pre>'), ['SHORT_COMMAND_REMOVES']);
});

test('a removal with a long recursive option is refused', (t) => {
  assert.deepEqual(codesAfter(t, HANDS_ON, '<pre class="run">ls</pre>', '<pre class="run">rm --recursive hello; ls</pre>'), ['SHORT_COMMAND_REMOVES']);
});

test('a new folder not joined to the line that writes into it is refused', (t) => {
  assert.deepEqual(codesAfter(t, HANDS_ON, 'cd "$dir" &amp;&amp;\n', 'cd "$dir"\n'), ['SHORT_COMMAND_UNGUARDED']);
});

test('entering a new folder as cd "$(mktemp -d)" is refused', (t) => {
  assert.deepEqual(codesAfter(t, HANDS_ON, 'dir=$(mktemp -d) &amp;&amp; cd "$dir" &amp;&amp;', 'cd "$(mktemp -d)" &amp;&amp;'), ['SHORT_COMMAND_UNGUARDED']);
});

test('a choices group that encloses the answer is refused', (t) => {
  assert.deepEqual(codesAfter(t, READING, /(<div class="choices">)([^]*?)<\/div>(\s*<details>[^]*?<\/details>)/, '$1<div>$2</div>$3</div>'), ['SHORT_TURN_CHOICES']);
});

test('a picture only inside the turn\'s collapsed answer does not count as shown', (t) => {
  assert.deepEqual(codesAfter(t, READING, /(<h1>At 3 a\.m\., Node 2 dies<\/h1>\s*)(<figure[^]*?<\/figure>)([^]*?<summary>Show the answer<\/summary>)/, '$1$3$2'), ['SHORT_PICTURE']);
});

test('a link that names a folder is refused', (t) => {
  const { ws } = workspace(t, READING.replace('<nav class="onward">', '<nav class="onward"><a class="go" href="0002-next.html">Lesson 2</a>'));
  mkdirSync(join(ws, 'short', '0002-next.html'));
  assert.deepEqual(lint(ws).map(({ code }) => code), ['SHORT_LINK_DANGLING']);
});

test('a short page that is a link to a file outside the workspace is not read', (t) => {
  const { root, ws } = workspace(t, READING);
  const outside = join(root, 'outside.html');
  const broken = READING.replace('data-cite="2026-01-01-example-source"', 'data-cite=""');
  writeFileSync(outside, broken);
  symlinkSync(outside, join(ws, 'short', '0002-linked.html'));
  assert.deepEqual(lint(ws), []);
  assert.equal(readFileSync(outside, 'utf8'), broken);
});

test('a folder named like a short page does not stop the lint', (t) => {
  const { ws } = workspace(t, READING);
  mkdirSync(join(ws, 'short', '0002-folder.html'));
  assert.deepEqual(lint(ws), []);
});

test('teach lint finds a token shape in a short page', (t) => {
  const key = 'AKIAIOSFODNN7EXAMPLE'; // AWS's documented example key
  const { ws } = workspace(t, READING.replace('<p>When a lead says', `<pre>key ${key}</pre><p>When a lead says`));
  const findings = lint(ws);
  assert.deepEqual(findings.map(({ code, file }) => ({ code, file })), [{ code: 'LESSON_SECRET', file: PAGE }]);
  assert.ok(!JSON.stringify(findings).includes(key));
});

test('teach publish does not take a page of short/ for a draft with that id', (t) => {
  const { root, ws } = workspace(t, READING);
  mkdirSync(join(ws, 'drafts'));
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n');
  writeFileSync(join(ws, 'PATH.md'), '1. What Kubernetes is | after: floor | lesson: 0001-page\n');
  assert.throws(() => publishLesson(ws, '0001-page', join(root, 'vault')), /no draft/);
  assert.equal(readFileSync(join(ws, PAGE), 'utf8'), READING);
  assert.equal(existsSync(join(ws, 'lessons')), false);
});

test('stepFromHash opens on the numbered step and stays inside the page', () => {
  assert.equal(stepFromHash('#3', 6), 2);
  assert.equal(stepFromHash('', 6), 0);
  assert.equal(stepFromHash('#99', 6), 5);
  assert.equal(stepFromHash('#0', 6), 0);
});

test('storageKey holds the folder the course is served from, not the page', () => {
  assert.equal(storageKey('/k8s/short/0001-what.html', 'done:0001-what.html'), 'short:/k8s/short/:done:0001-what.html');
  assert.notEqual(storageKey('/go/short/0001-what.html', 'x'), storageKey('/k8s/short/0001-what.html', 'x'));
});

test('whereLabel numbers idea steps and says Step on a hands-on page', () => {
  assert.equal(whereLabel('open', 0, 3, false, 'Kubernetes · lesson 1'), 'Kubernetes · lesson 1');
  assert.equal(whereLabel('idea', 2, 3, false, ''), 'Idea 2 of 3');
  assert.equal(whereLabel('idea', 2, 3, true, ''), 'Step 2 of 3');
  assert.equal(whereLabel('turn', 0, 3, false, ''), 'Your turn');
  assert.equal(whereLabel('close', 0, 3, false, ''), 'Done');
});

test('courseStates marks done lessons and one place to start', () => {
  assert.deepEqual(courseStates([true, false, false]), ['Done', 'Start here', '']);
  assert.deepEqual(courseStates([true, true]), ['Done', 'Done']);
});

// The tables of docs/REFERENCE.md under "## Short lessons" whose first header cell is `header`, each as rows of cells.
const referenceTables = (header) => (readFileSync(join(REPO_ROOT, 'docs', 'REFERENCE.md'), 'utf8').split(/^## /m).find((part) => part.startsWith('Short lessons\n')) ?? '')
  .split('\n\n').filter((block) => block.startsWith(`| ${header} |`))
  .map((block) => block.trim().split('\n').slice(2).map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim())));

// Source scan: guards the reference's two code tables (violations, warnings) against the quoted codes of the two files
// that make the format's findings, so that a code added, renamed or removed there is seen here. No list of them exists to import.
test('the reference lists each lint code of the short format once, and no other', () => {
  const made = [...new Set(['short-lesson.ts', 'short-course.ts'].flatMap((file) =>
    [...readFileSync(join(REPO_ROOT, 'bin', 'lib', file), 'utf8').matchAll(/['"`]((?:WARN_)?SHORT_\w+)['"`]/g)].map(([, code]) => code)))].sort();
  const isWarning = (code) => code.startsWith('WARN_');
  assert.ok(made.includes('SHORT_ORDER') && made.includes('WARN_SHORT_COURSE'), 'the scan found no codes');
  const listed = referenceTables('Code').map((rows) => rows.map(([code]) => code).sort());
  assert.deepEqual(listed, [made.filter((code) => !isWarning(code)), made.filter(isWarning)].map((codes) => codes.map((code) => `\`${code}\``)));
});

test('the reference gives the word limits teach lint holds a short page to', () => {
  const { open, idea, turn, close } = SHORT_WORD_LIMITS;
  assert.deepEqual(referenceTables('Step').map((rows) => rows.map(([step, , words]) => [step, words])),
    [[['`open`', `${open}`], ['`idea`, two to four of them', `${idea} each`], ['`turn`', `${turn}`], ['`close`', `${close}`], ['the page', `${SHORT_LESSON_WORDS}`]]]);
});

test('one data-step cannot supply two ideas', (t) => {
  const html = READING.replace('data-step="idea"', 'data-step="idea idea"');
  const order = lint(workspace(t, html).ws).find(({ code }) => code === 'SHORT_ORDER');
  assert.match(order?.message, /idea idea/);
});

test('a guarded mktemp line can end in horizontal whitespace', (t) => {
  for (const spaces of ['  ', '\t\t']) {
    const codes = codesAfter(t, HANDS_ON, 'cd "$dir" &amp;&amp;', `cd "$dir" &amp;&amp;${spaces}`);
    assert.ok(!codes.includes('SHORT_COMMAND_UNGUARDED'));
  }
});

test('a final newline after mktemp leaves no command to guard', (t) => {
  const codes = codesAfter(t, HANDS_ON, /dir=\$\(mktemp[^]*?<\/pre>/, 'dir=$(mktemp -d)\n</pre>');
  assert.ok(!codes.includes('SHORT_COMMAND_UNGUARDED'));
});

test('a nested section cannot hide an invalid data-step', (t) => {
  const html = READING.replace(/(<section data-step="idea"[^]*?)<\/section>/, '$1<section data-step="idea idea"></section></section>');
  assert.notEqual(html, READING);
  const order = lint(workspace(t, html).ws).find(({ code }) => code === 'SHORT_ORDER');
  assert.match(order?.message, /idea idea/);
});

test('comment text inside data-step stays in the value', (t) => {
  assert.ok(codesAfter(t, READING, 'data-step="idea"', 'data-step="ide<!--x-->a"').includes('SHORT_ORDER'));
});

test('a command after mktemp on the last line still needs a guard', (t) => {
  const codes = codesAfter(t, HANDS_ON, /dir=\$\(mktemp[^]*?<\/pre>/, 'dir=$(mktemp -d); cd "$dir"\n</pre>');
  assert.ok(codes.includes('SHORT_COMMAND_UNGUARDED'));
});

test('nonbreaking spaces after && do not guard mktemp', (t) => {
  const codes = codesAfter(t, HANDS_ON, 'cd "$dir" &amp;&amp;', 'cd "$dir" &amp;&amp;\u00a0\u00a0');
  assert.ok(codes.includes('SHORT_COMMAND_UNGUARDED'));
});

test('a nested idea does not count as a second idea step', (t) => {
  const html = READING.replace(/<section data-step="idea"[^]*?(?=<section data-step="turn")/,
    '<section data-step="idea"><h1>One idea</h1><section data-step="idea"></section></section>');
  const order = lint(workspace(t, html).ws).find(({ code }) => code === 'SHORT_ORDER');
  assert.match(order?.message, /"open idea turn close"/);
});

test('a guarded mktemp on the last line passes with or without a final newline', (t) => {
  for (const ending of ['', '\n']) {
    const codes = codesAfter(t, HANDS_ON, /dir=\$\(mktemp[^]*?<\/pre>/, `dir=$(mktemp -d) &amp;&amp; cd "$dir"${ending}</pre>`);
    assert.ok(!codes.includes('SHORT_COMMAND_UNGUARDED'));
  }
});

const routePage = (command, extra = '') => HANDS_ON.replace(/<pre class="run"[^]*?<\/section>/,
  `<pre class="run" data-silent>${command}</pre>${extra}</section>`);
const dockerPage = routePage('docker run --rm -it img sh');
function routeErrors(t, html, environment = 'Docker or kind on this machine') {
  const { ws } = workspace(t, html);
  if (environment !== null) writeFileSync(join(ws, 'MISSION.md'), `## Constraints\n- Task environment: ${environment}\n`);
  return lint(ws).filter(({ file, warning }) => file === PAGE && !warning).map(({ code }) => code);
}

test('one route requires a replayable opening command', (t) => {
  assert.deepEqual(routeErrors(t, routePage('go version')), ['SHORT_ROUTE']);
  assert.deepEqual(routeErrors(t, routePage('docker run -i -t --rm img bash')), []);
});

test('one route excludes even words inside opening details', (t) => {
  assert.deepEqual(routeErrors(t, routePage('docker run --rm -it img sh', '<details><summary>Local</summary>Use Go.</details>')), ['SHORT_OPEN_DETAILS']);
  assert.deepEqual(routeErrors(t, READING.replace('</section>', '<details>More</details></section>'), null), []);
});

test('one route allows another command in the opening', (t) => {
  assert.deepEqual(routeErrors(t, routePage('docker run --rm -it img sh', '<pre class="run" data-silent>pwd</pre>')), []);
});

test('one route needs a command after docker run for replay', (t) => {
  assert.deepEqual(routeErrors(t, dockerPage.replace(/<\/section>[^]*/, (rest) => rest.replaceAll('class="run"', 'class="sample"'))), ['SHORT_ROUTE']);
});

test('one route needs an unambiguous Docker task environment', (t) => {
  for (const value of ['kind on this machine', 'VM without Docker', 'Docker unavailable', 'repo lab, Docker or kind on this machine', 'Docker\n- Task environment: VM', '']) {
    assert.deepEqual(routeErrors(t, dockerPage, value), ['SHORT_TASK_ENVIRONMENT'], value);
  }
  for (const value of ['Docker', 'docker on this machine.', 'Docker or kind on this machine']) assert.deepEqual(routeErrors(t, dockerPage, value), [], value);
});

test('one route needs a mission for every hands-on page', (t) => {
  const { ws } = workspace(t, dockerPage);
  writeFileSync(join(ws, 'short/0002-next.html'), dockerPage);
  writeFileSync(join(ws, 'short/0003-read.html'), READING);
  const errors = lint(ws).filter(({ code }) => code === 'SHORT_TASK_ENVIRONMENT');
  assert.deepEqual(errors.map(({ file, warning }) => [file, warning]).sort(), [[PAGE, false], ['short/0002-next.html', false]]);
  assert.match(errors[0].message, /Task environment:.*Docker/);
});

test('one route checks the decoded class of the first command', (t) => {
  const html = dockerPage.replace('<pre class="run"', '<pre class="r&#117;n" data-silent>pwd</pre><pre class="run"');
  assert.deepEqual(routeErrors(t, html), ['SHORT_ROUTE']);
});

test('one route ignores a fenced Docker example under Constraints', (t) => {
  const { ws } = workspace(t, dockerPage);
  writeFileSync(join(ws, 'MISSION.md'), '## Constraints\n~~~md\n- Task environment: Docker\n~~~\n');
  assert.deepEqual(lint(ws).filter(({ file, warning }) => file === PAGE && !warning).map(({ code }) => code), ['SHORT_TASK_ENVIRONMENT']);
});

test('one route reads the continuation of a Docker answer', (t) => {
  assert.deepEqual(routeErrors(t, dockerPage, 'Docker\n  is unavailable. Use the VM.'), ['SHORT_TASK_ENVIRONMENT']);
});

test('one route ignores a commented-out Docker bullet', (t) => {
  const { ws } = workspace(t, dockerPage);
  writeFileSync(join(ws, 'MISSION.md'), '## Constraints\n<!--\n- Task environment: Docker\n-->\n');
  assert.deepEqual(lint(ws).filter(({ file, warning }) => file === PAGE && !warning).map(({ code }) => code), ['SHORT_TASK_ENVIRONMENT']);
});

test('one route counts a nested bullet in the Docker answer', (t) => {
  assert.deepEqual(routeErrors(t, dockerPage, 'Docker\n  - not available, use the VM'), ['SHORT_TASK_ENVIRONMENT']);
});

test('one route refuses an unrecognised second answer', (t) => {
  for (const answer of ['+ Task environment: VM', '1) Task environment: VM', '- **Task environment:** VM']) {
    assert.deepEqual(routeErrors(t, dockerPage, 'Docker\n' + answer), ['SHORT_TASK_ENVIRONMENT'], answer);
  }
});

test('one route keeps a Docker example fenced after a commented marker', (t) => {
  const { ws } = workspace(t, dockerPage);
  writeFileSync(join(ws, 'MISSION.md'), '## Constraints\n~~~\n~~~ <!-- example -->\n- Task environment: Docker\n~~~\n');
  assert.deepEqual(lint(ws).filter(({ file, warning }) => file === PAGE && !warning).map(({ code }) => code), ['SHORT_TASK_ENVIRONMENT']);
});

test('one route refuses Docker followed by a separate paragraph', (t) => {
  assert.deepEqual(routeErrors(t, dockerPage, 'Docker\n\nOther notes.'), ['SHORT_TASK_ENVIRONMENT']);
});

test('one route refuses Docker withdrawn in a later paragraph', (t) => {
  assert.deepEqual(routeErrors(t, dockerPage, 'Docker\n\nCorrection: Docker is not allowed here, use the VM.'), ['SHORT_TASK_ENVIRONMENT']);
});

test('short assets differing by one byte are refused once each without replacement, and each page that loads the script gets a warning', (t) => {
  const { ws } = workspace(t, READING);
  writeFileSync(join(ws, 'short/0002-page.html'), READING);
  const files = ['assets/short.css', 'assets/short.js'];
  const changed = files.map((file) => {
    const bytes = readFileSync(join(ws, file));
    bytes[0] ^= 1;
    writeFileSync(join(ws, file), bytes);
    return bytes;
  });
  const all = lint(ws);
  const findings = all.filter(({ code }) => code === 'SHORT_ASSET_COPY');
  assert.deepEqual(all.map(({ code, file, warning }) => ({ code, file, warning })), [
    ...files.map((file) => ({ code: 'SHORT_ASSET_COPY', file, warning: false })),
    ...['short/0001-page.html', 'short/0002-page.html'].map((file) => ({ code: 'WARN_LESSON_OWN_SCRIPT', file, warning: true })),
  ]);
  for (const { file, message } of findings) {
    assert.ok(message.endsWith(`rm -f '${join(ws, file)}' && cp '${join(TEACH, file)}' '${join(ws, file)}'`));
  }
  assert.deepEqual(files.map((file) => readFileSync(join(ws, file))), changed);
});

test('short assets restored from the plugin clear the refusal', (t) => {
  const { ws } = workspace(t, READING);
  const file = 'assets/short.js';
  writeFileSync(join(ws, file), 'older');
  assert.ok(lint(ws).some(({ code }) => code === 'SHORT_ASSET_COPY'));
  cpSync(join(TEACH, file), join(ws, file));
  assert.deepEqual(lint(ws), []);
});

test('short assets missing after a mismatch give only the dangling link', (t) => {
  const { ws } = workspace(t, READING);
  const file = join(ws, 'assets/short.css');
  writeFileSync(file, 'older');
  assert.ok(lint(ws).some(({ code }) => code === 'SHORT_ASSET_COPY'));
  rmSync(file);
  assert.deepEqual(lint(ws).map(({ code, file }) => ({ code, file })), [{ code: 'SHORT_LINK_DANGLING', file: PAGE }]);
});

test('short assets refuse an outside link without reading its target', (t) => {
  const { ws, root } = workspace(t, READING);
  const outside = join(root, 'outside');
  const bytes = 'AKIAIOSFODNN7EXAMPLE';
  writeFileSync(outside, bytes);
  const file = join(ws, 'assets/short.js');
  rmSync(file);
  symlinkSync(outside, file);
  utimesSync(outside, 1, 1);
  const link = readlinkSync(file);
  const accessed = statSync(outside).atimeMs;
  const findings = lint(ws);
  assert.ok(lstatSync(file).isSymbolicLink());
  assert.equal(readlinkSync(file), link);
  assert.equal(statSync(outside).atimeMs, accessed);
  assert.match(findings.find(({ code }) => code === 'SHORT_ASSET_COPY')?.message ?? '', /link/);
  assert.ok(!findings.some(({ code }) => code === 'LESSON_SECRET'));
  assert.equal(readFileSync(outside, 'utf8'), bytes);
});

test('missing output hides a token across the excerpt cut and still reports the secret', (t) => {
  const command = 'echo ' + 'a'.repeat(24) + ' AKIAIOSFODNN7EXAMPLE';
  const { ws } = workspace(t, HANDS_ON.replace('>ls</pre>', '>' + command + '</pre>').replace('<pre class="out">hello.go</pre>', ''));
  const findings = lint(ws);
  assert.ok(findings.some(({ code, file }) => code === 'LESSON_SECRET' && file === PAGE));
  const message = findings.find(({ code }) => code === 'SHORT_OUTPUT_MISSING').message;
  assert.doesNotMatch(message, /AKIA/);
  assert.ok(message.includes('[redacted]'));
});

function configuredLint(t, html, value, { missing = false, course, change } = {}) {
  const { ws } = workspace(t, html);
  mkdirSync(join(ws, 'labs'));
  const command = { script: 'labs/run', sha256: '0'.repeat(64) };
  if (!missing) writeFileSync(join(ws, command.script), '');
  const lab = { cost: 'free', timeout: 5, env: ['TOKEN'], up: command, down: command };
  writeFileSync(join(ws, 'labs/labs.json'), JSON.stringify({ version: 1, labs: { demo: lab } }));
  if (course) writeFileSync(join(ws, 'short/index.html'), course);
  change?.(ws);
  const findings = lint(ws, { TOKEN: value });
  assert.equal(findings.some(({ code }) => code === 'LAB_MANIFEST_INVALID'), missing);
  return findings;
}

const missingOutput = (token) => HANDS_ON.replace('>ls</pre>', '>echo ' + 'a'.repeat(24) + ' ' + token + '</pre>').replace('<pre class="out">hello.go</pre>', '');

test('missing output checks raw and decoded secrets before collapsing spaces', (t) => {
  for (const value of ['private  tail', 'private&#32; tail']) {
    const findings = configuredLint(t, missingOutput('private&#32; tail'), value);
    assert.doesNotMatch(findings.find(({ code }) => code === 'SHORT_OUTPUT_MISSING').message, /private/);
  }
});

test('missing output keeps a command whose spaces differ from the configured value', (t) => {
  const findings = configuredLint(t, missingOutput('ordinary  words'), 'ordinary words');
  assert.match(findings.find(({ code }) => code === 'SHORT_OUTPUT_MISSING').message, /ordinary w/);
});

test('a missing lab script preserves configured secrets for excerpts and the page scan', (t) => {
  const value = 'private-credential';
  const findings = configuredLint(t, missingOutput(value), value, { missing: true });
  assert.doesNotMatch(findings.find(({ code }) => code === 'SHORT_OUTPUT_MISSING').message, /private/);
  assert.ok(findings.some(({ code, file }) => code === 'LESSON_SECRET' && file === PAGE));
});

test('time warnings on lessons and courses hide fragments of configured secrets', (t) => {
  const value = 'In five minutes you will finish';
  const findings = configuredLint(t, READING.replace('You will follow', value), value, { course: '<body>' + value + '</body>' });
  for (const path of [PAGE, 'short/index.html']) {
    assert.doesNotMatch(findings.find(({ code, file }) => code === 'WARN_SHORT_TIME' && file === path).message, /five minutes/);
  }
});

test('reset warnings hide a filename inside a configured secret', (t) => {
  const html = HANDS_ON.replace('>ls</pre>', ">cat &gt; hello.go &lt;&lt;'EOF'\npackage main\nEOF</pre>");
  const findings = configuredLint(t, html, 'cat > hello.go <<');
  assert.doesNotMatch(findings.find(({ code }) => code === 'WARN_SHORT_RESET').message, /hello\.go/);
});

test('version warnings hide a number inside a configured secret', (t) => {
  const findings = configuredLint(t, HANDS_ON.replace('Go 1.25.14 on', 'Go 9.87.65 on'), 'Go 9.87.65 on');
  assert.doesNotMatch(findings.find(({ code }) => code === 'WARN_SHORT_VERSION').message, /9\.87/);
});

test('step order hides a secret before escaping an invalid step name', (t) => {
  const findings = configuredLint(t, READING.replace('data-step="open"', 'data-step="private\\step"'), 'private\\step');
  assert.doesNotMatch(findings.find(({ code }) => code === 'SHORT_ORDER').message, /private/);
});

test('dangling links hide entity-encoded secrets', (t) => {
  const findings = configuredLint(t, READING.replace('href="index.html"', 'href="private&#45;path"'), 'private-path');
  assert.doesNotMatch(findings.find(({ code }) => code === 'SHORT_LINK_DANGLING').message, /private/);
});

test('self-description hides a phrase inside a configured secret', (t) => {
  const findings = configuredLint(t, READING.replace('You will follow', 'In this lesson follow'), 'In this lesson follow');
  assert.doesNotMatch(findings.find(({ code }) => code === 'SHORT_SELF_DESCRIPTION').message, /this lesson/);
});

test('asset repair names a directory without offering a shell line', (t) => {
  const { ws } = workspace(t, READING);
  const file = join(ws, 'assets/short.css');
  rmSync(file);
  mkdirSync(file);
  const finding = lint(ws).find(({ code }) => code === 'SHORT_ASSET_COPY');
  assert.match(finding.message, /directory/);
  assert.doesNotMatch(finding.message, /\b(?:rm|cp) /);
  assert.ok(lstatSync(file).isDirectory());
});

test('asset repair keeps the differing filename when the path is secret', (t) => {
  const findings = configuredLint(t, READING, 'rv-short-', {
    change: (ws) => writeFileSync(join(ws, 'assets/short.css'), 'old'),
  });
  const finding = findings.find(({ code }) => code === 'SHORT_ASSET_COPY');
  assert.equal(finding.file, 'assets/short.css');
  assert.match(finding.message, /differs from the plugin copy/);
  assert.doesNotMatch(finding.message, /rv-short-|\b(?:rm|cp) /);
});

test('self-description names each matched phrase on a safe page', (t) => {
  const findings = configuredLint(t, READING.replace('You will follow', 'Before you start this lesson'), 'unrelated');
  const messages = findings.filter(({ code }) => code === 'SHORT_SELF_DESCRIPTION').map(({ message }) => message);
  assert.ok(messages.some((message) => message.includes('"this lesson"')));
  assert.ok(messages.some((message) => message.includes('"before you start"')));
});

test('reset advice names the repeated write on a safe page', (t) => {
  const html = HANDS_ON.replace('>ls</pre>', ">cat &gt; hello.go &lt;&lt;'EOF'\npackage main\nEOF</pre>");
  const findings = configuredLint(t, html, 'unrelated');
  assert.match(findings.find(({ code }) => code === 'WARN_SHORT_RESET').message, /cat > hello\.go/);
});

test('version advice quotes the unrecorded version on a safe page', (t) => {
  const findings = configuredLint(t, HANDS_ON.replace('Go 1.25.14 on', 'Go 9.87.65 on'), 'unrelated');
  assert.match(findings.find(({ code }) => code === 'WARN_SHORT_VERSION').message, /9\.87\.65/);
});

test('course time advice quotes the promise on a safe page', (t) => {
  const findings = configuredLint(t, READING, 'unrelated', { course: '<body>In five minutes you will finish</body>' });
  assert.match(findings.find(({ code }) => code === 'WARN_SHORT_TIME').message, /five minutes/);
});

// Active content a page of short/ can hold beside the format's own script, and the lines teach lint gives it.
const ACTIVE = '<p onclick="go()">x</p><img src="../assets/short.css" alt="" onerror="go()"><iframe srcdoc="<script>go()</script>"></iframe><a href="javascript:go()">y</a>';
const ACTIVE_LINES = [
  'an <iframe> with srcdoc, whose markup can hold a script; read it before you show this page',
  '2 event-handler attribute(s), the first onclick on <p>; read it before you show this page',
  '1 javascript: address(es), the first href on <a>; read it before you show this page',
];
const ownScript = (ws) => lint(ws).filter(({ code }) => code === 'WARN_LESSON_OWN_SCRIPT').map(({ file, message, warning }) => ({ file, message, warning }));

test('teach lint warns on a handler, an iframe with srcdoc and a javascript: address in a short lesson page', (t) => {
  const { ws } = workspace(t, READING.replace('</section>', ACTIVE + '</section>'));
  assert.deepEqual(ownScript(ws), ACTIVE_LINES.map((message) => ({ file: PAGE, message, warning: true })));
});

test('teach lint warns on a handler, an iframe with srcdoc and a javascript: address in a hand-written course page', (t) => {
  const { ws } = workspace(t, READING);
  writeFileSync(join(ws, 'short', 'index.html'), `<!DOCTYPE html><html><head><title>Course</title></head><body>${ACTIVE}<script type="module" src="../assets/short.js"></script></body></html>`);
  assert.deepEqual(ownScript(ws), ACTIVE_LINES.map((message) => ({ file: 'short/index.html', message, warning: true })));
});

test('teach lint gives a short page over 64 KiB one finding and does not check its shape', { timeout: 60000 }, (t) => {
  const { ws } = workspace(t, '<section '.repeat(20_000));
  const started = Date.now();
  assert.deepEqual(lint(ws).map(({ code, file, message, warning }) => ({ code, file, message, warning })), [
    { code: 'SHORT_LESSON_WORDS', file: PAGE, message: 'the page is over 64 KiB, the most a short page may have; move a picture to a file under assets/, or shorten recorded output. Its shape was not checked', warning: false },
  ]);
  assert.ok(Date.now() - started < 5000);
});

test('teach lint reports SHORT_LINK_RETIRED for a picture in reference', (t) => {
  const address = '../reference/pic.svg';
  const html = READING.replace('<figure class="pic">', `<figure class="pic"><img src="${address}" alt="Example">`);
  const { ws } = workspace(t, html);
  mkdirSync(join(ws, 'reference'));
  writeFileSync(join(ws, 'reference', 'pic.svg'), '<svg/>');
  assert.deepEqual(lint(ws).filter(({ code }) => code.startsWith('SHORT_LINK_')), [{
    code: 'SHORT_LINK_RETIRED', file: PAGE, warning: false,
    message: '../reference/pic.svg belongs to the long lesson format and is not served or exported; move what the page needs to assets/',
  }]);
});
