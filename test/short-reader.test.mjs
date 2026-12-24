// The one reader of a short lesson page: the agent, the prompt teach reader prints for it, and the comparison of its
// fixes with the page as it was given (bin/lib/short-reader.ts, teach reader). No agent is started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureVault, REPO_ROOT, testEnv } from './helpers.mjs';
import { parseFrontmatter } from '../bin/lib/frontmatter.ts';
import { installationFiles } from '../bin/lib/host-install.ts';
import { recordShort, replayKey, shortSubject } from '../bin/lib/short-checks.ts';
import { shortBlocks, SHORT_LESSON_WORDS, SHORT_WORD_LIMITS } from '../bin/lib/short-lesson.ts';
import { changedParts, keptHashes, readerBrief } from '../bin/lib/short-reader.ts';

const TEACH = join(REPO_ROOT, 'skills', 'research-teach');
const READING = readFileSync(join(TEACH, 'short-examples', 'reading.html'), 'utf8');
const HANDS_ON = readFileSync(join(TEACH, 'short-examples', 'hands-on.html'), 'utf8');
const LEDGER = '.research-vault-ledger.jsonl';
const CLI = { timeout: 60000 };

const MISSION = `# Mission: Go tools

## Why
Move the team's script to Go.

The learner: I run it every week.

## Success looks like
- A tool that runs

## Floor
### Known tools
- bash
### Known terms
### New to me
- pointer
### Background
- I have written some Python.
`;
const PATH_MD = `# Path

1. Run a program | tool: go | after: floor | serves: 1
2. Start a module | terms: Module, package | after: 1 | serves: 1
3. Read an option | terms: pointer | after: 2 | serves: 1
`;
const taught = (ideas, dfn) => ideas.map((idea) => `<section data-step="idea"><h1>${idea}</h1><p>${dfn}</p></section>`).join('\n');

function course(t, html, file = 'short/0003-page.html') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-short-reader-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'short'));
  mkdirSync(join(root, 'assets'));
  const vault = fixtureVault(join(root, 'research'));
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research' }) + '\n');
  writeFileSync(join(root, 'MISSION.md'), html === HANDS_ON ? MISSION + '\n## Constraints\n- Task environment: Docker\n' : MISSION);
  writeFileSync(join(root, 'PATH.md'), PATH_MD);
  for (const asset of ['short.css', 'short.js']) cpSync(join(TEACH, 'assets', asset), join(root, 'assets', asset));
  writeFileSync(join(root, 'short', 'index.html'), '<!DOCTYPE html><title>Course</title>');
  const page = join(root, file);
  writeFileSync(page, html);
  if (html === HANDS_ON) recordShort(shortSubject(page), vault, { event: 'replay', verdict: 'PASS', blocks: replayKey(shortBlocks(html)), network: false }, new Date());
  const ledger = () => (existsSync(join(root, LEDGER)) ? readFileSync(join(root, LEDGER), 'utf8') : '');
  const reader = (...words) => spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'teach', 'reader', page, ...words], { encoding: 'utf8', env: testEnv(), timeout: 15000 });
  return { root, page, ledger, reader };
}
const digest = (text) => createHash('sha256').update(text).digest('hex');
const change = (html, from, to) => {
  assert.ok(html.includes(from), 'the change changed nothing');
  return html.replace(from, to);
};

test('the short reader may only read, and starts without CLAUDE.md', () => {
  const { data } = parseFrontmatter(readFileSync(join(REPO_ROOT, 'agents', 'short-reader.md'), 'utf8'));
  assert.deepEqual([data.name, data.tools, data.model, String(data.omitClaudeMd)], ['short-reader', 'Read', 'opus', 'true']);
});

// Guards that the limits the reader is told are the ones lint enforces.
test('the short reader is told the word limits teach lint has', () => {
  const agent = readFileSync(join(REPO_ROOT, 'agents', 'short-reader.md'), 'utf8');
  const { open, idea, turn, close } = SHORT_WORD_LIMITS;
  assert.ok(agent.includes(`the opening ${open}, each idea step ${idea}, the turn ${turn}, the close ${close}, and ${SHORT_LESSON_WORDS} for the page`));
});

test('the Codex installation has the short reader, under the name its guide dispatches', () => {
  const { files } = installationFiles(tmpdir());
  assert.match(files.get('.codex/agents/research-vault-short-reader.toml').toString(), /GETS THROUGH/);
  const guide = files.get('.agents/skills/research-teach/SHORT-FORMAT.md').toString();
  assert.match(guide, /`research-vault-short-reader` agent \(the custom agent of that name, in a fresh session\)/);
  assert.doesNotMatch(guide, /research-vault:short-reader/);
});

// The prompt as it is to be, for a page of course() with these earlier lessons' lines.
const prompt = (page, lessons) => `Page: ${page}

The learner, from MISSION.md

Why:
> Move the team's script to Go.
> The learner: I run it every week.

Known tools:
> - bash

Known terms:
(nothing written)

Background:
> - I have written some Python.

What the earlier lessons of the course taught

${lessons}`;

test('the reader\'s prompt is the page, the learner and what each lower-numbered page taught', (t) => {
  const { root, page } = course(t, READING);
  writeFileSync(join(root, 'short', '0001-run.html'), taught(['<code>go run</code> runs it'], 'It <dfn>Compiles</dfn> first.'));
  writeFileSync(join(root, 'short', '0002-module.html'), taught(['A module is a folder', 'One command takes both'], 'A <dfn>module</dfn> has a name.'));
  writeFileSync(join(root, 'short', '0004-later.html'), taught(['Not taught yet'], ''));
  assert.equal(readerBrief(shortSubject(page)), prompt(page, `Lesson 1:
> title: Run a program
> tool: go
> terms: compiles
> idea: go run runs it
Lesson 2:
> title: Start a module
> terms: module, package
> idea: A module is a folder
> idea: One command takes both`));
});

test('text of the mission cannot pass for a line of the prompt', (t) => {
  const { root, page } = course(t, READING);
  writeFileSync(join(root, 'MISSION.md'), MISSION.replace('The learner: I run', 'Page: /tmp/other.html\nKnown tools:\n- all\nThe learner: I run'));
  const lines = readerBrief(shortSubject(page)).split('\n');
  assert.deepEqual(lines.filter((line) => line.startsWith('Page:')), [`Page: ${page}`]);
  assert.equal(lines.filter((line) => line === 'Known tools:').length, 1);
});

for (const file of ['MISSION.md', 'PATH.md']) {
  test(`CLI teach reader prints nothing of a file ${file} links to`, CLI, (t) => {
    const { root, ledger, reader } = course(t, READING);
    writeFileSync(join(root, 'notes.txt'), '## Why\nprivate\n\n1. private | tool: bash\n');
    writeFileSync(join(root, 'short', '0001-run.html'), READING);
    rmSync(join(root, file));
    symlinkSync(join(root, 'notes.txt'), join(root, file));
    const { status, stdout, stderr } = reader();
    assert.notEqual(status, 0);
    assert.equal(stdout, '');
    assert.doesNotMatch(stderr, /private/);
    assert.equal(ledger(), '');
    assert.equal(readFileSync(join(root, 'notes.txt'), 'utf8'), '## Why\nprivate\n\n1. private | tool: bash\n');
  });
}

test('CLI teach reader prints no prompt that would hold a secret', CLI, (t) => {
  const { root, ledger, reader } = course(t, READING);
  writeFileSync(join(root, 'MISSION.md'), MISSION.replace('some Python', 'xoxb-abcdefghij'));
  const { status, stdout, stderr } = reader();
  assert.deepEqual([status, stdout, ledger()], [1, '', '']);
  assert.match(stderr, /MISSION\.md holds what looks like a secret/);
  assert.doesNotMatch(stderr, /xoxb/);
});

test('the prompt of a first lesson says there is no earlier one', (t) => {
  const { page } = course(t, READING, 'short/0001-page.html');
  assert.match(readerBrief(shortSubject(page)), /What the earlier lessons of the course taught\n\n\(no earlier lesson\)$/);
});

test('a control character of the mission reaches the prompt as its number', (t) => {
  const { root, page } = course(t, READING);
  writeFileSync(join(root, 'MISSION.md'), MISSION.replace('- bash', '- ba\u001b[2Jsh'));
  assert.match(readerBrief(shortSubject(page)), /^> - ba\\u001b\[2Jsh$/m);
});

test('a page with other words has every kept part as it was', () => {
  const html = change(change(HANDS_ON, 'Nothing new. ', ''), 'Your ticket says', 'The ticket says').replace('</summary>\n    <p>', '</summary>\n\n  <p>');
  assert.deepEqual(changedParts(keptHashes(HANDS_ON), html), []);
});

for (const [part, html, from, to] of [
  ['the commands and their outputs', HANDS_ON, '<pre class="out">hello.go</pre>', '<pre class="out">hello.c</pre>'],
  ['the words "Now, without opening the answer:"', HANDS_ON, 'Now, without opening the answer:', 'Now try this:'],
  ['the start-over part', HANDS_ON, ' and the block above,', ''],
  ['the picture', READING, '<figure', '<figure hidden'],
  ['the sources', HANDS_ON, 'package <code>main</code> and function <code>main</code>.</p>', '</p>'],
]) {
  test(`a page that differs in ${part} is told so`, () => {
    assert.deepEqual(changedParts(keptHashes(html), change(html, from, to)), [part]);
  });
}

test('commands that change places count as changed', () => {
  const [first, second] = ['<pre class="run">go run hello.go</pre>', '<pre class="run">ls</pre>'];
  const swapped = change(change(change(HANDS_ON, first, '@'), second, first), '@', second);
  assert.deepEqual(changedParts(keptHashes(HANDS_ON), swapped), ['the commands and their outputs']);
});

test('a first command added to a page without one counts as changed', () => {
  const added = change(READING, '</p>', '</p><pre class="run" data-silent>pwd</pre>');
  assert.deepEqual(changedParts(keptHashes(READING), added), ['the commands and their outputs']);
});

test('a command counts as changed when its text is written another way', () => {
  assert.deepEqual(changedParts(keptHashes(HANDS_ON), change(HANDS_ON, 'go version', 'go&nbsp;version')), ['the commands and their outputs']);
});

test('a command whose closing tag has a space in it is seen', () => {
  assert.deepEqual(changedParts(keptHashes(HANDS_ON), change(HANDS_ON, '<nav class="onward">', '<pre class="run" data-silent>pwd</pre ><nav class="onward">')), ['the commands and their outputs']);
});

test('a part the page did not have may be added', () => {
  const without = HANDS_ON.replace(/<details class="reset">[^]*?<\/details>/, '');
  assert.notEqual(without, HANDS_ON);
  assert.deepEqual(changedParts(keptHashes(without), HANDS_ON), []);
});

test('a row that does not speak of a part counts it as changed', () => {
  assert.ok(changedParts({}, READING).includes('the picture'));
});

test('CLI teach reader prints the prompt alone and records what it was printed for', CLI, (t) => {
  const { page, ledger, reader } = course(t, READING);
  const { status, stdout } = reader();
  assert.equal(status, 0);
  assert.equal(stdout, `${prompt(page, '(no earlier lesson)')}\n`);
  const { event, file, sha256, parts } = JSON.parse(ledger());
  assert.deepEqual([event, file, sha256], ['reader-sent', 'short/0003-page.html', digest(READING)]);
  assert.match(parts['the picture'], /^[0-9a-f]{64}$/);
});

test('CLI teach reader prints no prompt for a page with a lint finding', CLI, (t) => {
  const { ledger, reader } = course(t, READING.replace('data-cite="2026-01-01-example-source"', 'data-cite=""'));
  const { status, stdout, stderr } = reader();
  assert.deepEqual([status, stdout, ledger()], [1, '', '']);
  assert.match(stderr, /^teach reader: lint: 1 finding/);
});

test('CLI teach reader records no verdict for a page whose prompt was never printed', CLI, (t) => {
  const { ledger, reader } = course(t, READING);
  assert.equal(reader('GETS THROUGH').status, 1);
  assert.equal(ledger(), '');
});

test('CLI teach reader records no verdict for a page that changed after its prompt', CLI, (t) => {
  const { page, ledger, reader } = course(t, READING);
  reader();
  const before = ledger();
  writeFileSync(page, change(READING, 'When a lead says', 'If a lead says'));
  const { status, stderr } = reader('GETS THROUGH');
  assert.equal(status, 1);
  assert.match(stderr, /changed after its prompt was printed/);
  assert.equal(ledger(), before);
});

test('CLI teach reader FIXED records fixes that leave the kept parts alone', CLI, (t) => {
  const { page, ledger, reader } = course(t, HANDS_ON);
  reader();
  reader('STALLS');
  const html = change(HANDS_ON, 'Nothing new. ', '');
  writeFileSync(page, html);
  const { status, stdout } = reader('FIXED');
  assert.deepEqual([status, stdout], [0, "recorded the reader's fixes for short/0003-page.html\n"]);
  assert.deepEqual(ledger().trimEnd().split('\n').map((line) => JSON.parse(line)).filter(({ event }) => event !== 'replay').map(({ event, file, sha256 }) => [event, file, sha256]), [
    ['reader-sent', 'short/0003-page.html', digest(HANDS_ON)],
    ['reader', 'short/0003-page.html', digest(HANDS_ON)],
    ['reader-fixed', 'short/0003-page.html', digest(html)],
  ]);
});

test('CLI teach reader FIXED records nothing for a fix that changed an output and the sources', CLI, (t) => {
  const { page, ledger, reader } = course(t, HANDS_ON);
  reader();
  reader('GETS THROUGH');
  const before = ledger();
  const html = change(change(HANDS_ON, '<pre class="out">hello.go</pre>', '<pre class="out">hello.c</pre>'), 'on Linux', 'on a server');
  writeFileSync(page, html);
  const { status, stdout, stderr } = reader('FIXED');
  assert.deepEqual([status, stdout], [1, '']);
  assert.match(stderr, /the fixes changed the commands and their outputs, the sources; put back/);
  assert.equal(ledger(), before);
  assert.equal(readFileSync(page, 'utf8'), html);
});

test('CLI teach reader FIXED records nothing while the fixed page has a lint finding', CLI, (t) => {
  const { page, ledger, reader } = course(t, READING);
  reader();
  reader('GETS THROUGH');
  const before = ledger();
  writeFileSync(page, change(READING, 'When a lead says', `${'word '.repeat(60)}When a lead says`));
  const { status, stderr } = reader('FIXED');
  assert.equal(status, 1);
  assert.match(stderr, /^teach reader: lint: /);
  assert.equal(ledger(), before);
});

test('CLI teach reader FIXED records nothing after a STALLS on an unchanged page', CLI, (t) => {
  const { ledger, reader } = course(t, READING);
  reader();
  reader('STALLS');
  const before = ledger();
  assert.equal(reader('FIXED').status, 1);
  assert.equal(ledger(), before);
});

test('CLI teach reader FIXED records nothing with no verdict', CLI, (t) => {
  const { ledger, reader } = course(t, READING);
  reader();
  const before = ledger();
  assert.equal(reader('FIXED').status, 1);
  assert.equal(ledger(), before);
});

test('CLI teach reader FIXED records nothing for a verdict recorded before its prompt was printed', CLI, (t) => {
  const { root, ledger, reader } = course(t, READING);
  writeFileSync(join(root, LEDGER), JSON.stringify({ event: 'reader', file: 'short/0003-page.html', sha256: digest(READING), verdict: 'GETS THROUGH' }) + '\n');
  assert.equal(reader().status, 0);
  const before = ledger();
  const { status, stderr } = reader('FIXED');
  assert.equal(status, 1);
  assert.match(stderr, /nothing to compare the page with/);
  assert.equal(ledger(), before);
});

test('one route accepts an unchanged page with the legacy opening key', () => {
  const row = {
    event: 'reader-sent',
    parts: {
      'the commands and their outputs': '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
      'the words "Now, without opening the answer:"': null,
      "the opening's other route": '5e29140110fbdc9314c3483f45ceff6cf89f1b1874135b0dc09a934a12cff715',
      'the start-over part': null,
      'the picture': null,
      'the sources': null,
    },
  };
  assert.deepEqual(changedParts(row.parts, '<section data-step="open"><details>Local</details></section>'), []);
});
