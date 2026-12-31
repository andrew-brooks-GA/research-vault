import { claimsFixture, reopenClaimsFixture } from './helpers.mjs';
// The recorded checks of a short lesson page (bin/lib/short-checks.ts) and what teach status, reader, replay, publish,
// serve and export do with them. No test starts docker: a script of that name stands in for it where a replay runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import vm from 'node:vm';
import { fixtureVault, REPO_ROOT, testEnv } from './helpers.mjs';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { recordShort, replayKey, serveShort, shortState, shortSubject } from '../bin/lib/short-checks.ts';
import { shortBlocks } from '../bin/lib/short-lesson.ts';
import { runGit } from '../bin/lib/git.ts';
import { createServer } from '../bin/lib/teach-server.ts';
import { storePair } from './short-replay-fixture.mjs';

const TEACH = join(REPO_ROOT, 'skills', 'research-teach');
const READING = readFileSync(join(TEACH, 'short-examples', 'reading.html'), 'utf8');
const HANDS_ON = readFileSync(join(TEACH, 'short-examples', 'hands-on.html'), 'utf8');
const PAGE = 'short/0001-page.html';
const LEDGER = '.research-vault-ledger.jsonl';
const NOW = new Date('2026-12-21T12:00:00Z');

// A bound repo that is one workspace, with the course page and one short page.
function course(t, html, { bound = true, name = 'ws' } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-short-checks-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, name);
  mkdirSync(join(ws, 'short'), { recursive: true });
  mkdirSync(join(ws, 'assets'));
  const vault = fixtureVault(join(ws, 'research'));
  if (bound) writeFileSync(join(ws, '.research-vault.json'), JSON.stringify({ vault: 'research' }) + '\n');
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n\n## Success looks like\n\n- One\n\n## Constraints\n- Task environment: Docker\n');
  for (const asset of ['short.css', 'short.js']) cpSync(join(TEACH, 'assets', asset), join(ws, 'assets', asset));
  writeFileSync(join(ws, 'short', 'index.html'), '<!DOCTYPE html><html><head><title>Course</title></head><body><ol class="lessons"><li><a href="0001-page.html">One</a></li></ol><script type="module" src="../assets/short.js"></script></body></html>\n');
  const page = join(ws, PAGE);
  writeFileSync(page, html);
  const subject = shortSubject(page);
  const pass = {
    learner: () => {
      writeFileSync(join(ws, 'MISSION.md'), '# Mission\n## Why\nRead Go.\n## Success looks like\n- One\n## Floor\n### Background\n- I use a shell.\n## Constraints\n- Task environment: Docker\n');
      mkdirSync(join(vault, 'sources'), { recursive: true });
      writeFileSync(join(vault, 'sources', '2026-01-02-learner.md'), `---\ntitle: "T"\ntype: source\ncreated: 2026-01-02\nupdated: 2026-01-02\nstatus: active\nsource_url: "file://${ws}/MISSION.md"\n---\n# T\n\nRead Go.\nOne\nI use a shell.\n${'x'.repeat(200)}\n`);
      const result = cli(['learner', ws, '--confirm']);
      assert.equal(result.status, 0, result.stderr + result.stdout);
    },
    replay: (verdict = 'PASS') => recordShort(subject, vault, { event: 'replay', verdict, blocks: replayKey(shortBlocks(readFileSync(page, 'utf8'))), network: false }, NOW),
    sent: () => recordShort(subject, vault, { event: 'reader-sent', sha256: createHash('sha256').update(readFileSync(page)).digest('hex'), parts: {} }, NOW),
    reader: (verdict = 'GETS THROUGH') => recordShort(subject, vault, { event: 'reader', sha256: createHash('sha256').update(readFileSync(page)).digest('hex'), verdict }, NOW),
    fixed: () => recordShort(subject, vault, { event: 'reader-fixed', sha256: 'fixed' }, NOW),
    claims: () => claimsFixture(teachGate, ws, page, 'PASS'),
  };
  const ledger = () => (existsSync(join(ws, LEDGER)) ? readFileSync(join(ws, LEDGER), 'utf8') : '');
  const state = () => shortState(subject, vault, readFileSync(page));
  return { root, ws, vault, page, subject, pass, ledger, state };
}
function cli(words, env = {}) {
  return spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'teach', ...words], { encoding: 'utf8', env: testEnv(env), timeout: 15000 });
}
const CLI = { timeout: 60000 };
const edit = (page, from, to) => {
  const html = readFileSync(page, 'utf8');
  assert.ok(html.includes(from), 'the edit changed nothing');
  writeFileSync(page, html.replace(from, to));
};

test('a replay counts after a change of words and not after a change of a shown output', (t) => {
  const { page, pass, state } = course(t, HANDS_ON);
  assert.equal(state().replay, 'none');
  pass.replay();
  edit(page, 'Your ticket says', 'The ticket says');
  assert.equal(state().replay, 'PASS');
  edit(page, '<pre class="out">hello.go</pre>', '<pre class="out">hello.c</pre>');
  assert.equal(state().replay, 'none');
});

test('the latest replay of the same commands and outputs decides', (t) => {
  const { pass, state } = course(t, HANDS_ON);
  pass.replay('PASS');
  pass.replay('FAIL');
  assert.equal(state().replay, 'FAIL');
});

test('a reading page needs no replay', (t) => {
  assert.equal(course(t, READING).state().replay, 'not needed');
});

test('a reader\'s STALLS counts once the page has changed and its fixes were compared', (t) => {
  const { page, pass, state } = course(t, READING);
  pass.sent();
  pass.reader('STALLS');
  assert.equal(state().reader, 'STALLS');
  edit(page, 'When a lead says', 'If a lead says');
  assert.equal(state().reader, 'STALLS, fixes not compared');
  pass.fixed();
  assert.equal(state().reader, 'STALLS, changed since');
});

test('a verdict from before prompts were recorded holds as it did, a prompt printed since or not', (t) => {
  const { page, pass, state } = course(t, READING);
  pass.reader('STALLS');
  assert.equal(state().reader, 'STALLS');
  edit(page, 'When a lead says', 'If a lead says');
  assert.equal(state().reader, 'STALLS, changed since');
  pass.sent();
  assert.equal(state().reader, 'STALLS, changed since');
});

test('CLI teach publish refuses a page whose reader\'s fixes were not compared', CLI, (t) => {
  const { ws, pass, ledger } = course(t, READING);
  pass.learner();
  pass.sent();
  pass.reader();
  pass.claims();
  const before = ledger();
  const { status, stderr } = cli(['publish', ws, PAGE]);
  assert.equal(status, 1);
  assert.match(stderr, /teach publish: reader: GETS THROUGH, fixes not compared/);
  assert.equal(ledger(), before);
});

test('a new verdict after a comparison waits for its own', (t) => {
  const { pass, state } = course(t, READING);
  pass.sent();
  pass.reader();
  pass.fixed();
  assert.equal(state().reader, 'GETS THROUGH');
  pass.reader();
  assert.equal(state().reader, 'GETS THROUGH, fixes not compared');
});

test('CLI teach status names the first check that does not hold as the next step', CLI, (t) => {
  const setup = course(t, HANDS_ON);
  const { page, pass } = setup;
  pass.learner();
  const fresh = cli(['status', page]);
  assert.equal(fresh.status, 1);
  assert.equal(fresh.stdout.replace(/^warning .*\n/gm, ''), `${PAGE}\nok learner: mission confirmed and supported\nok lint: clean\nopen replay: none for the present commands and outputs\nopen reader: none\nopen claims: no PASS or MERIT for the present content\nnext: teach replay --store\n`);
  storePair({ ...setup, html: HANDS_ON, now: NOW });
  pass.reader();
  pass.fixed();
  assert.match(cli(['status', page]).stdout, /ok replay: PASS[^\n]*\nok reader: GETS THROUGH\nopen claims:[^\n]*\n(?:warning [^\n]*\n)*next: the research-claims-gate skill on the page\n$/);
});

test('CLI teach status repeats teach lint\'s warnings for the page and lets no check wait for them', CLI, (t) => {
  const { page, pass } = course(t, READING.replace('<p>You will follow', '<p>In five minutes you will follow'));
  pass.learner();
  pass.reader();
  pass.claims();
  const { status, stdout } = cli(['status', page]);
  assert.equal(status, 0);
  assert.match(stdout, /^ok lint: clean$[^]*^warning WARN_SHORT_TIME  short\/0001-page\.html: [^\n]*"In five minutes you will"/m);
});

test('CLI teach status puts lint first', CLI, (t) => {
  const { page, pass } = course(t, READING.replace('data-cite="2026-01-01-example-source"', 'data-cite=""'));
  pass.learner();
  pass.claims();
  const { status, stdout } = cli(['status', page]);
  assert.equal(status, 1);
  assert.match(stdout, /open lint: 1 finding\(s\) for the page\n[^]*\nnext: teach lint, and fix/);
});

test('CLI teach reader records the verdict for the bytes its prompt was printed for', CLI, (t) => {
  const { page, ledger } = course(t, READING);
  assert.equal(cli(['reader', page]).status, 0);
  const { status } = cli(['reader', page, 'GETS', 'THROUGH']);
  assert.equal(status, 0);
  const { event, file, sha256, verdict } = JSON.parse(ledger().trimEnd().split('\n').at(-1));
  assert.deepEqual({ event, file, sha256, verdict }, { event: 'reader', file: PAGE, sha256: createHash('sha256').update(READING).digest('hex'), verdict: 'GETS THROUGH' });
});

test('CLI teach reader prints no prompt for a page that still needs its replay', CLI, (t) => {
  const { page, ledger } = course(t, HANDS_ON);
  const { status, stdout, stderr } = cli(['reader', page]);
  assert.deepEqual([status, stdout, ledger()], [1, '', '']);
  assert.match(stderr, /^teach reader: replay: none/);
});

test('CLI teach reader records no verdict once the replay of the page has failed', CLI, (t) => {
  const setup = course(t, HANDS_ON);
  const { page, pass, ledger } = setup;
  storePair({ ...setup, html: HANDS_ON, now: NOW });
  assert.equal(cli(['reader', page]).status, 0);
  pass.replay('FAIL');
  const before = ledger();
  const { status, stderr } = cli(['reader', page, 'GETS THROUGH']);
  assert.equal(status, 1);
  assert.match(stderr, /^teach reader: replay: FAIL/);
  assert.equal(ledger(), before);
});

// A docker that keeps the copied script and runs it here: only for pages whose commands are echo lines.
function fakeDocker(root) {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\ncase "$1" in\n  cp) cp "$2" "${bin}/script" ;;\n  start) sh "${bin}/script" ;;\nesac\n`);
  chmodSync(join(bin, 'docker'), 0o755);
  return { PATH: `${bin}:${process.env.PATH}` };
}
const ECHO = (shown) => `<section data-step="open"><pre class="run" data-silent>docker run --rm -it img sh</pre></section><section data-step="idea"><pre class="run">echo hi</pre><pre class="out">${shown}</pre></section>`;

test('CLI teach replay records PASS for a page whose outputs are what ran', CLI, (t) => {
  const { root, page, ledger, state } = course(t, ECHO('hi'));
  const { status, stdout } = cli(['replay', page], fakeDocker(root));
  assert.equal(status, 0);
  assert.match(stdout, /ok 1: echo hi/);
  const { event, file, verdict, network } = JSON.parse(ledger());
  assert.deepEqual({ event, file, verdict, network }, { event: 'replay', file: PAGE, verdict: 'PASS', network: false });
  assert.equal(state().replay, 'PASS');
});

test('CLI teach replay records FAIL for a page that shows another output', CLI, (t) => {
  const { root, page, state } = course(t, ECHO('ho'));
  assert.equal(cli(['replay', page], fakeDocker(root)).status, 1);
  assert.equal(state().replay, 'FAIL');
});

test('CLI teach replay that ends early records nothing', CLI, (t) => {
  const { root, page, ledger } = course(t, ECHO('hi').replace('echo hi', 'echo hi; exit 0'));
  const { status, stdout } = cli(['replay', page], fakeDocker(root));
  assert.equal(status, 2);
  assert.equal(stdout, '');
  assert.equal(ledger(), '');
});

test('CLI teach replay outside a bound repo still compares, and writes no ledger', CLI, (t) => {
  const { root, page, ledger } = course(t, ECHO('hi'), { bound: false });
  const { status, stdout } = cli(['replay', page], fakeDocker(root));
  assert.equal(status, 0);
  assert.match(stdout, /replay: not recorded/);
  assert.equal(ledger(), '');
});

test('CLI teach publish refuses a short page with an open check, and records nothing', CLI, (t) => {
  const { ws, page, pass, ledger } = course(t, HANDS_ON);
  pass.learner();
  pass.reader();
  pass.claims();
  const before = ledger();
  const { status, stdout, stderr } = cli(['publish', ws, PAGE]);
  assert.equal(status, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /teach publish: replay: none/);
  assert.equal(ledger(), before);
  assert.equal(readFileSync(page, 'utf8'), HANDS_ON);
});

test('CLI teach publish refuses a page whose only open check is the reader', CLI, (t) => {
  const { ws, pass, ledger } = course(t, READING);
  pass.learner();
  pass.claims();
  const before = ledger();
  const { status, stderr } = cli(['publish', ws, PAGE]);
  assert.equal(status, 1);
  assert.match(stderr, /teach publish: reader: none/);
  assert.equal(ledger(), before);
});

test('CLI teach publish counts a lint finding for a page whose name lint redacts', CLI, (t) => {
  const { ws, page, vault, pass, ledger } = course(t, READING);
  pass.learner();
  const name = 'short/0001-xoxb-abcdefghij.html';
  rmSync(page);
  writeFileSync(join(ws, name), READING.replace('data-cite="2026-01-01-example-source"', 'data-cite=""'));
  for (const row of [{ event: 'reader', sha256: 'read', verdict: 'GETS THROUGH' }, { event: 'reader-fixed', sha256: 'read' }]) recordShort(shortSubject(join(ws, name)), vault, row, NOW);
  claimsFixture(teachGate, ws, join(ws, name), 'PASS');
  const before = ledger();
  const { status, stderr } = cli(['publish', ws, name]);
  assert.equal(status, 1);
  assert.match(stderr, /teach publish: lint: /);
  assert.equal(ledger(), before);
});

test('a row added after a last line with no newline is still read', (t) => {
  const { ws, pass, state, ledger } = course(t, HANDS_ON);
  pass.replay('PASS');
  writeFileSync(join(ws, LEDGER), ledger().trimEnd());
  pass.replay('FAIL');
  assert.equal(state().replay, 'FAIL');
});

test('CLI teach publish records a page whose checks hold, and leaves it and a course page written by hand as they are', CLI, (t) => {
  const setup = course(t, HANDS_ON);
  const { ws, page, pass, state } = setup;
  pass.learner();
  const byHand = readFileSync(join(ws, 'short', 'index.html'), 'utf8');
  storePair({ ...setup, html: HANDS_ON, now: NOW });
  pass.reader();
  pass.claims();
  const { status, stdout } = cli(['publish', ws, PAGE]);
  assert.equal(status, 0);
  assert.match(stdout, /^published short\/0001-page\.html\nshort\/index\.html is written by hand and was left as it is; add the lesson to it/);
  assert.equal(readFileSync(join(ws, 'short', 'index.html'), 'utf8'), byHand);
  assert.equal(state().published, true);
  assert.equal(readFileSync(page, 'utf8'), HANDS_ON);
  assert.equal(existsSync(join(ws, 'lessons')), false);
  edit(page, 'Your ticket says', 'The ticket says');
  assert.equal(state().published, false);
});

// GET a path of a server over the workspace, closed with the test.
async function server(t, { ws, vault }) {
  const http = createServer(ws, { vaultPath: vault });
  t.after(() => http.close());
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const { port } = http.address();
  return (path) => new Promise((ok, fail) => {
    request({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (part) => { text += part; });
      res.on('end', () => ok({ status: res.statusCode, text, ...(res.headers.location && { location: res.headers.location }) }));
    }).on('error', fail).end();
  });
}
const SERVE = { timeout: 10000 };

test('teach serve refuses a short page with no passing verdict and sends none of it', SERVE, async (t) => {
  const made = course(t, READING);
  const get = await server(t, made);
  assert.deepEqual(await get(`/${PAGE}`), { status: 403, text: `${PAGE} is not shown: needs a PASS or MERIT for its present content\n` });
});

test('teach serve refuses a hands-on short page whose commands have no passing replay', SERVE, async (t) => {
  const made = course(t, HANDS_ON);
  made.pass.claims();
  const get = await server(t, made);
  assert.deepEqual(await get(`/${PAGE}`), { status: 403, text: `${PAGE} is not shown: needs a passing teach replay of its present commands and outputs\n` });
});

test('teach serve sends a short page as it was checked, until the page changes', SERVE, async (t) => {
  const made = course(t, HANDS_ON);
  made.pass.replay();
  made.pass.claims();
  const get = await server(t, made);
  assert.deepEqual(await get(`/${PAGE}`), { status: 200, text: HANDS_ON });
  edit(made.page, 'Your ticket says', 'The ticket says');
  assert.equal((await get(`/${PAGE}`)).status, 403);
});

test('teach serve sends no other file of short/, no link and nothing by an encoded path', SERVE, async (t) => {
  const made = course(t, READING);
  made.pass.claims();
  writeFileSync(join(made.root, 'outside.html'), 'outside');
  symlinkSync(join(made.root, 'outside.html'), join(made.ws, 'short', '0002-linked.html'));
  writeFileSync(join(made.ws, 'short', 'notes.txt'), 'notes');
  const get = await server(t, made);
  for (const path of ['/short/0002-linked.html', '/short/notes.txt', '/short/', '/short/%30001-page.html', '/%73hort/0001-page.html', '/short/../MISSION.md', '/assets/../short/0001-page.html']) {
    assert.deepEqual(await get(path), { status: 404, text: 'not found\n' }, path);
  }
  assert.equal(readFileSync(join(made.root, 'outside.html'), 'utf8'), 'outside');
});

test('teach serve sends no page of another workspace, though that page may be shown there', SERVE, async (t) => {
  const made = course(t, READING);
  const other = join(made.ws, 'other');
  mkdirSync(join(other, 'short'), { recursive: true });
  writeFileSync(join(other, 'MISSION.md'), '# Mission\n');
  writeFileSync(join(other, PAGE), READING);
  claimsFixture(teachGate, made.ws, join(other, PAGE), 'PASS');
  const get = await server(t, made);
  assert.deepEqual(await get(`/short/../other/${PAGE}`), { status: 404, text: 'not found\n' });
});

test('teach serve sends nothing from a short/ folder that is a link', SERVE, async (t) => {
  const made = course(t, READING);
  made.pass.claims();
  renameSync(join(made.ws, 'short'), join(made.root, 'elsewhere'));
  symlinkSync(join(made.root, 'elsewhere'), join(made.ws, 'short'));
  const get = await server(t, made);
  for (const path of [`/${PAGE}`, '/short/index.html']) assert.deepEqual(await get(path), { status: 404, text: 'not found\n' }, path);
  assert.equal(readFileSync(join(made.root, 'elsewhere', '0001-page.html'), 'utf8'), READING);
});

test('teach serve sends / to the course page in a course of short lessons only', SERVE, async (t) => {
  const get = await server(t, course(t, READING));
  assert.deepEqual(await get('/'), { status: 303, text: '', location: '/short/index.html' });
});

test('CLI teach export writes nothing while a short page has a check that does not hold', CLI, (t) => {
  const { root, ws, pass } = course(t, HANDS_ON);
  pass.claims();
  const { status, stdout } = cli(['export', ws, '--out', join(root, 'out')]);
  assert.equal(status, 1);
  assert.match(stdout, /^ungated short\/0001-page\.html: needs a passing teach replay/m);
  assert.equal(existsSync(join(root, 'out')), false);
});

test('CLI teach export --skip-ungated leaves the page out and the course page without a link to it', CLI, (t) => {
  const { root, ws } = course(t, READING);
  edit(join(ws, 'short', 'index.html'), 'href="0001-page.html"', 'title="a > b" href="./0001-page.html#2"');
  const { status, stdout } = cli(['export', ws, '--out', join(root, 'out'), '--skip-ungated']);
  assert.equal(status, 0);
  assert.match(stdout, /^skipped short\/0001-page\.html: needs a PASS or MERIT/m);
  assert.equal(existsSync(join(root, 'out', PAGE)), false);
  assert.match(readFileSync(join(root, 'out', 'short', 'index.html'), 'utf8'), /<li><a>One<\/a><\/li>/);
});

test('CLI teach export copies a short page that may be shown, with a script a file:// page can load', CLI, (t) => {
  const { root, ws, pass } = course(t, READING);
  pass.claims();
  const { status } = cli(['export', ws, '--out', join(root, 'out')]);
  assert.equal(status, 0);
  const read = (file) => readFileSync(join(root, 'out', file), 'utf8');
  assert.equal(read(PAGE), READING.replace('<script type="module" src="../assets/short.js">', '<script defer src="../assets/short.js">'));
  assert.doesNotThrow(() => new vm.Script(read('assets/short.js')));
  assert.match(read('assets/short.js'), /lessonPage\(saved\)/);
});

// The files of a copy, by path.
const copied = (root) => readdirSync(join(root, 'out'), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => relative(join(root, 'out'), join(entry.parentPath, entry.name)).replaceAll('\\', '/')).sort();

test('CLI teach export of a course of short lessons only opens at the course page', CLI, (t) => {
  const { root, ws, pass } = course(t, READING);
  pass.claims();
  assert.equal(cli(['export', ws, '--out', join(root, 'out')]).status, 0);
  const first = readFileSync(join(root, 'out', 'index.html'), 'utf8');
  assert.match(first, /<meta http-equiv="refresh" content="0; url=short\/index\.html">/);
  assert.match(first, /<body><p><a href="short\/index\.html">Open the course<\/a><\/p><\/body>/);
});

test('CLI teach export of a course of short lessons only holds no file of the long format', CLI, (t) => {
  const { root, ws, pass } = course(t, READING);
  pass.claims();
  assert.equal(cli(['export', ws, '--out', join(root, 'out')]).status, 0);
  assert.deepEqual(copied(root), ['assets/short.css', 'assets/short.js', 'index.html', 'short/0001-page.html', 'short/index.html']);
});

test('CLI teach export of a course of short lessons only opens at the course page beside a README.md too', CLI, (t) => {
  const { root, ws, pass } = course(t, READING);
  pass.claims();
  writeFileSync(join(ws, 'README.md'), '# About\n');
  assert.equal(cli(['export', ws, '--out', join(root, 'out')]).status, 0);
  assert.match(readFileSync(join(root, 'out', 'index.html'), 'utf8'), /url=short\/index\.html/);
});

test('CLI teach export finds the script tag past a > in an attribute and without quotes', CLI, (t) => {
  const { root, ws, pass } = course(t, READING.replace('<script type="module"', '<script title="a > b" type=module'));
  pass.claims();
  assert.equal(cli(['export', ws, '--out', join(root, 'out')]).status, 0);
  assert.match(readFileSync(join(root, 'out', PAGE), 'utf8'), /<\/main>\s*<script defer src="\.\.\/assets\/short\.js"><\/script>/);
});

test('CLI teach export takes "in your terminal" in a short page and refuses "teach serve"', CLI, (t) => {
  const { root, ws, page, pass } = course(t, READING.replace('When a lead says', 'In your terminal it runs. When a lead says'));
  pass.claims();
  assert.equal(cli(['export', ws, '--out', join(root, 'one')]).status, 0);
  edit(page, 'In your terminal it runs.', 'Run teach serve.');
  pass.claims();
  const { status, stdout } = cli(['export', ws, '--out', join(root, 'two')]);
  assert.equal(status, 1);
  assert.match(stdout, /^mention short\/0001-page\.html: Run teach serve\.$/m);
  assert.equal(existsSync(join(root, 'two')), false);
});

test('CLI teach export leaves out a page of a workspace nested under short/', CLI, (t) => {
  const { root, ws, pass } = course(t, READING);
  pass.claims();
  const nested = join(ws, 'short', 'old');
  mkdirSync(join(nested, 'short'), { recursive: true });
  writeFileSync(join(nested, 'MISSION.md'), '# Mission\n');
  writeFileSync(join(nested, PAGE), READING);
  claimsFixture(teachGate, ws, join(nested, PAGE), 'PASS');
  const { status, stdout } = cli(['export', ws, '--out', join(root, 'out')]);
  assert.equal(status, 0);
  assert.match(stdout, /^not gated short\/old\/short\/0001-page\.html$/m);
  assert.equal(existsSync(join(root, 'out', 'short', 'old')), false);
});

test('CLI teach export refuses an --out inside short/', CLI, (t) => {
  const { ws, pass } = course(t, READING);
  pass.claims();
  const { status } = cli(['export', ws, '--out', join(ws, 'short', 'out')]);
  assert.equal(status, 2);
  assert.equal(existsSync(join(ws, 'short', 'out')), false);
});

test('one route keeps replay open for an unsupported opening', CLI, (t) => {
  const { page } = course(t, HANDS_ON.replace('docker run --rm -it golang:1.25 bash', 'go version'));
  assert.match(cli(['status', page]).stdout, /^open replay: none/m);
});

test('one route blocks export of a previously passed second route', CLI, (t) => {
  const { root, ws, pass, ledger } = course(t, HANDS_ON.replace('</section>', '<details>Local Go</details></section>'));
  pass.claims();
  pass.replay();
  const before = ledger();
  const out = join(root, 'out');
  const result = cli(['export', ws, '--out', out]);
  assert.equal(existsSync(out), false);
  assert.equal(ledger(), before);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /SHORT_OPEN_DETAILS/);
});

test('one route status requires replay for a character reference in run', CLI, (t) => {
  const { page } = course(t, READING.replace('</section>', '<pre class="r&#117;n">go version</pre></section>'));
  assert.match(cli(['status', page]).stdout, /^open replay: none/m);
});

const passedPage = '<section data-step="open"><pre class="run" data-silent>docker run --rm -it img sh</pre></section>' +
  '<section data-step="idea"><pre class="run">echo hi</pre><pre class="out">hi</pre></section>';
// SHA-256 of [["docker run --rm -it img sh",null,true,false],["echo hi","hi",false,false]]
function passedCourse(t, html) {
  const fixture = course(t, html);
  fixture.pass.claims();
  recordShort(fixture.subject, fixture.vault, { event: 'replay', verdict: 'PASS', network: false,
    blocks: 'aad8ab679cb64b8f39ba365e7b3df3d7806e928a619d7fcecec6dbda36038b01' }, NOW);
  return fixture;
}

test('one route blocks export of a command outside the steps', CLI, (t) => {
  const html = passedPage.replace('</section>', '</section><details><pre class="run">pwd</pre></details>');
  const { root, ws, ledger } = passedCourse(t, html);
  const before = ledger();
  const out = join(root, 'out');
  const result = cli(['export', ws, '--out', out]);
  assert.equal(existsSync(out), false);
  assert.equal(ledger(), before);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /SHORT_OUTSIDE_STEPS/);
});

test('one route stops serving after the mission changes to a VM', (t) => {
  const { ws, vault, ledger } = passedCourse(t, passedPage);
  const before = ledger();
  const serve = () => serveShort(ws, '0001-page.html', vault);
  assert.equal(serve().status, 200);
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n## Constraints\n- Task environment: VM\n');
  const { status, body } = serve();
  assert.equal(status, 403);
  assert.equal(body, 'short/0001-page.html is not shown: SHORT_TASK_ENVIRONMENT: check the Task environment: bullet under Constraints in MISSION.md. Hands-on short pages are built only for a Docker task environment for now\n');
  assert.equal(ledger(), before);
  assert.equal(readFileSync(join(ws, PAGE), 'utf8'), passedPage);
});

test('one route blocks export of a reading example with a quoted > before run', CLI, (t) => {
  const { root, ws, pass, state } = course(t, READING.replace('</section>', '<pre title="a>b" class="run">go version</pre></section>'));
  pass.claims();
  const out = join(root, 'out');
  const result = cli(['export', ws, '--out', out]);
  assert.equal(existsSync(out), false);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /SHORT_ROUTE/);
  assert.equal(state().replay, 'none');
});

test('one route blocks export of a quoted > hiding a command before Docker', CLI, (t) => {
  const { root, ws, page, pass } = course(t, HANDS_ON);
  pass.replay();
  edit(page, '<pre class="run"', '<pre title="a>b" class="run">brew install go</pre><pre class="run"');
  pass.claims();
  const out = join(root, 'out');
  const result = cli(['export', ws, '--out', out]);
  assert.equal(existsSync(out), false);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /SHORT_ROUTE/);
});

function pendingCourse(ws) {
  const index = join(ws, 'short/index.html');
  rmSync(index);
  writeFileSync(join(ws, 'PATH.md'), '1. Run Go | tool: go | after: floor | serves: 1\n');
  const page = join(ws, PAGE);
  renameSync(page, page + '.pending');
  assert.equal(cli(['course', ws]).status, 0);
  renameSync(page + '.pending', page);
  const generated = readFileSync(index);
  assert.ok(!generated.includes('0001-page.html'));
  return { index, generated };
}

test('CLI teach publish refuses changed short assets without recording publication', CLI, (t) => {
  const setup = course(t, HANDS_ON);
  const { ws, pass, ledger } = setup;
  pass.learner();
  storePair({ ...setup, html: HANDS_ON, now: NOW });
  pass.reader();
  pass.claims();
  edit(join(ws, 'MISSION.md'), '# Mission', '# Mission: Go');
  const { index, generated } = pendingCourse(ws);
  writeFileSync(join(ws, 'assets/short.css'), 'older');
  const before = ledger();
  const { status, stderr } = cli(['publish', ws, PAGE]);
  assert.equal(status, 1);
  assert.match(stderr, /teach publish: lint: /);
  assert.equal(ledger(), before);
  assert.deepEqual(readFileSync(index), generated);
});

test('CLI teach lint omits a repair that would name a sibling after screening', CLI, (t) => {
  const { root, ws } = course(t, READING);
  const actual = join(root, 'cli  two');
  renameSync(ws, actual);
  const sibling = join(root, 'cli two/assets');
  mkdirSync(sibling, { recursive: true });
  for (const name of ['short.css', 'short.js']) {
    writeFileSync(join(actual, 'assets', name), 'old');
    writeFileSync(join(sibling, name), 'sibling');
  }
  const snapshot = () => readdirSync(sibling).sort().map((name) => [name, readFileSync(join(sibling, name))]);
  const before = snapshot();
  const { status, stdout, stderr } = cli(['lint', actual]);
  assert.deepEqual(snapshot(), before);
  assert.equal(status, 1, stderr);
  assert.doesNotMatch(stdout + stderr, /\b(?:rm|cp) /);
  for (const name of ['short.css', 'short.js']) {
    const line = stdout.split('\n').find((row) => row.startsWith('SHORT_ASSET_COPY') && row.includes('assets/' + name));
    assert.match(line, /path cannot be printed safely/);
    assert.ok(line.includes("put the plugin's copy of short.css or short.js in place by hand"));
    assert.equal(readFileSync(join(actual, 'assets', name), 'utf8'), 'old');
  }
});

function runRepair(line, cwd) {
  return spawnSync('/bin/sh', ['-c', line], { cwd, timeout: 5000, encoding: 'utf8', env: testEnv() });
}

test('CLI teach lint guards a linked assets folder against repair', CLI, (t) => {
  const { root, ws } = course(t, READING);
  const outside = join(root, 'outside');
  renameSync(join(ws, 'assets'), outside);
  symlinkSync(outside, join(ws, 'assets'), 'dir');
  const bytes = () => ['short.css', 'short.js'].map((name) => readFileSync(join(outside, name)));
  writeFileSync(join(outside, 'short.css'), 'outside');
  const before = bytes();
  const { status, stdout } = cli(['lint', ws]);
  assert.equal(status, 1);
  const findings = stdout.split('\n').filter((row) => row.startsWith('SHORT_ASSET_COPY'));
  const results = [];
  for (const name of ['short.css', 'short.js']) {
    const row = findings.find((line) => line.includes('assets/' + name));
    assert.match(row, /assets is a link/);
    const command = row.split('Run ')[1];
    if (command) results.push(runRepair(command, root));
  }
  assert.deepEqual(bytes(), before);
  for (const result of results) assert.equal(result.status, 1, result.stderr);
});

test('CLI teach lint repairs an asset in a workspace with a single quote', CLI, (t) => {
  const { root, ws } = course(t, READING);
  const actual = join(root, "learner's workspace");
  renameSync(ws, actual);
  writeFileSync(join(actual, 'assets/short.css'), 'old');
  const { stdout } = cli(['lint', actual]);
  const command = stdout.match(/^SHORT_ASSET_COPY .* Run (.+)$/m)?.[1];
  assert.ok(command, stdout);
  const result = runRepair(command, root);
  assert.equal(result.status, 0, result.stderr);
  const clean = cli(['lint', actual]);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.match(clean.stdout, /lint: clean/);
});

function storedCourse(t, options) {
  const setup = course(t, HANDS_ON, options);
  const { pass, ws, ledger } = setup;
  pass.learner();
  edit(join(ws, 'MISSION.md'), '# Mission', '# Mission: Go');
  const { index } = pendingCourse(ws);
  const snapshot = () => [ledger(), readFileSync(index)];
  pass.reader();
  pass.claims();
  const paths = storePair({ ...setup, html: HANDS_ON, now: NOW });
  pass.replay();
  return { ...setup, ...paths, snapshot };
}

for (const verb of ['reader', 'publish']) {
  test(`CLI teach ${verb} refuses a passing replay with no stored run before publication`, CLI, (t) => {
    const { ws, page, pass, ledger } = course(t, HANDS_ON);
    pass.learner();
    edit(join(ws, 'MISSION.md'), '# Mission', '# Mission: Go');
    const { index } = pendingCourse(ws);
    pass.replay();
    pass.reader();
    pass.claims();
    const snapshot = () => [ledger(), readFileSync(page), readFileSync(index)];
    const before = snapshot();
    const args = verb === 'reader' ? [verb, page] : [verb, ws, PAGE];
    const { status, stdout, stderr } = cli(args);
    assert.deepEqual(snapshot(), before);
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /^teach (reader|publish): replay: PASS for the present commands and outputs; no run of them is stored/);
  });
}

test('CLI teach status, reader and publish accept an unchanged published page with a passing unstored replay', CLI, (t) => {
  const { ws, vault, page, subject, pass } = course(t, HANDS_ON);
  pass.learner();
  pass.replay();
  pass.reader();
  pass.claims();
  recordShort(subject, vault, { event: 'publish', sha256: createHash('sha256').update(HANDS_ON).digest('hex') }, NOW);
  const status = cli(['status', page]);
  assert.equal(status.status, 0, status.stdout + status.stderr);
  assert.match(status.stdout, /^ok replay: PASS .*no run of them is stored/m);
  assert.equal(cli(['publish', ws, PAGE]).status, 0);
  assert.equal(cli(['reader', page]).status, 0);
});

for (const [reason, damage] of [
  ['snippet is missing', ({ snippet }) => rmSync(snippet)],
  ['storage did not finish', ({ ws }) => edit(join(ws, LEDGER), '"run":', '"pending":true,"run":')],
]) {
  test(`CLI teach status, reader and publish refuse a published replay when ${reason}`, CLI, (t) => {
    const setup = storedCourse(t);
    const { ws, page, snapshot } = setup;
    assert.equal(cli(['publish', ws, PAGE]).status, 0);
    damage(setup);
    const before = [snapshot(), readFileSync(page)];
    const status = cli(['status', page]);
    assert.equal(status.status, 1);
    assert.ok(status.stdout.includes(`open replay: ${reason}`), status.stdout);
    for (const args of [['reader', page], ['publish', ws, PAGE]]) {
      const result = cli(args);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.ok(result.stderr.includes(`replay: ${reason}`), result.stderr);
    }
    assert.deepEqual([snapshot(), readFileSync(page)], before);
  });
}

for (const [reason, damage] of [
  ['storage did not finish', ({ ws }) => edit(join(ws, LEDGER), '"run":', '"pending":true,"run":')],
  ['snippet is missing', ({ snippet }) => rmSync(snippet)],
  ['experiment is missing', ({ experiment }) => rmSync(experiment)],
  ['snippet is not active', ({ snippet }) => edit(snippet, 'status: active', 'status: superseded')],
  ['experiment has the wrong type', ({ experiment }) => edit(experiment, 'type: experiment', 'type: note')],
  ['stored run or entry bodies changed', ({ experiment }) => edit(experiment, '# Output', '# Edited')],
  ['cannot read snippet', ({ snippet }) => writeFileSync(snippet, '---\ninvalid\n')],
  ['cannot read vault', ({ vault }) => renameSync(vault, vault + '-away')],
]) {
  test(`stored replay blocks publication when ${reason}`, CLI, (t) => {
    const setup = storedCourse(t);
    const { ws, page, snapshot } = setup;
    damage(setup);
    const before = snapshot();
    const status = cli(['status', page]);
    const publish = cli(['publish', ws, PAGE]);
    assert.deepEqual(snapshot(), before);
    assert.ok(status.stdout.includes('open replay: ' + reason), status.stdout + status.stderr);
    assert.match(status.stdout, /teach replay <page> --store/);
    assert.equal(status.status, 1);
    assert.equal(publish.status, 1);
  });
}

test('stored replay accepts an active pair after a plain replay', CLI, (t) => {
  const { page, ws } = storedCourse(t);
  const status = cli(['status', page]);
  assert.match(status.stdout, /^ok replay: PASS for the present commands and outputs$/m);
  assert.equal(cli(['publish', ws, PAGE]).status, 0);
});

test('stored replay with a missing snippet prevents serving lesson bytes', CLI, (t) => {
  const { ws, vault, snippet, snapshot } = storedCourse(t);
  rmSync(snippet);
  const before = snapshot();
  const result = serveShort(ws, '0001-page.html', vault);
  assert.equal(result.status, 403);
  assert.deepEqual(snapshot(), before);
  assert.equal(result.body, PAGE + ' is not shown: snippet is missing\n');
});

test('stored replay with a missing experiment prevents writing the export', CLI, (t) => {
  const { root, ws, experiment, snapshot } = storedCourse(t);
  const published = cli(['publish', ws, PAGE]);
  assert.equal(published.status, 0, published.stderr);
  assert.ok(readFileSync(join(ws, 'short/index.html'), 'utf8').includes('0001-page.html'));
  rmSync(experiment);
  const before = snapshot();
  const out = join(root, 'copy');
  const result = cli(['export', ws, '--out', out]);
  assert.equal(existsSync(out), false);
  assert.equal(result.status, 1);
  assert.deepEqual(snapshot(), before);
  assert.match(result.stdout + result.stderr, /experiment is missing/);
});

test('stored replay takes the image id from setup despite a matching workspace name in a legacy title', (t) => {
  const html = '<section data-step="open"><pre class="run" data-silent>docker run --rm -it golang:1.25 bash</pre></section><section data-step="idea"><pre class="run">echo hi</pre><pre class="out">hi</pre></section>';
  const { vault, subject, state } = course(t, html, { name: '(image id `other`)' });
  // Frozen writer bodies and seal, before the pending marker.
  const setup = "`teach replay` ran the commands of `short/0001-page.html` on 2026-12-21 in one new container of the image `golang:1.25` (image id `sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`), with no network. They ran in page order in one `bash` script with a terminal attached and no one typing. The page's opening command, `docker run --rm -it golang:1.25 bash`, was not run itself.";
  const command = 'Command 1\n\n```bash\necho hi\n```';
  const snippet = '2026-12-21-replay-commands-abcdef01-lesson-0001-page';
  const experiment = '2026-12-21-replay-output-abcdef01-lesson-0001-page';
  for (const [type, id, title, body] of [
    ['snippet', snippet, 'Replay commands abcdef01 of lesson 0001-page ((image id `other`), golang:1.25)', setup + '\n\n## ' + command],
    ['experiment', experiment, 'Replay output abcdef01 of lesson 0001-page ((image id `other`), golang:1.25)',
      '## Setup\n\n' + setup + '\n\nStandard output and standard error are one stream, as a terminal shows them, without colour codes, carriage returns, white space at line ends and blank lines around the text. This run does not show the prompt of an interactive shell, a block pasted a second time, or what is left after leaving the shell.\n\n## Result\n\n### ' + command + '\n\nThe block ended with exit status 0. It printed:\n\n```\nhi\n```\n\nThe page shows the same.'],
  ]) {
    mkdirSync(join(vault, type + 's'), { recursive: true });
    writeFileSync(join(vault, type + 's', id + '.md'), `---\ntitle: "${title}"\ntype: ${type}\nstatus: active\n---\n# ${title}\n\n${body}\n`);
  }
  recordShort(subject, vault, { event: 'replay', verdict: 'PASS', blocks: replayKey(shortBlocks(html)), network: false,
    run: '3791b3503df8043941833856a0523ce3455d9dfd39f650d6007388dcab4631be', snippet, experiment }, NOW);
  assert.equal(state().stored, true);
});

test('stored replay accepts a snippet linked to a regular file inside the vault', CLI, (t) => {
  const { vault, snippet, state } = storedCourse(t);
  const target = join(vault, 'original');
  renameSync(snippet, target);
  symlinkSync(target, snippet);
  assert.equal(state().stored, true);
});

test('stored replay refuses an experiment link without reading the outside file', CLI, (t) => {
  const { root, experiment, state, snapshot } = storedCourse(t);
  const target = join(root, 'outside');
  renameSync(experiment, target);
  symlinkSync(target, experiment);
  const bytes = readFileSync(target);
  utimesSync(target, 1, 2);
  const before = snapshot();
  const result = state();
  assert.equal(statSync(target).atimeMs, 1000);
  assert.deepEqual(readFileSync(target), bytes);
  assert.deepEqual(snapshot(), before);
  assert.equal(result.stored, false);
  assert.equal(result.storageProblem, 'cannot read experiment');
});

test('stored replay reports a failed comparison alongside a missing experiment', CLI, (t) => {
  const { page, experiment, pass } = storedCourse(t);
  pass.replay('FAIL');
  rmSync(experiment);
  const result = cli(['status', page]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^open replay: FAIL for the present commands and outputs.*experiment is missing$/m);
});

function denyRead(t, file) {
  chmodSync(file, 0);
  try {
    readFileSync(file);
  } catch (error) {
    if (error.code === 'EACCES' || error.code === 'EPERM') return true;
    throw error;
  }
  t.skip('the process can read a file with mode 000');
  return false;
}

test('stored replay status names an unreadable MISSION.md and exits 2', CLI, (t) => {
  const { ws, page, snippet, experiment, snapshot } = storedCourse(t);
  const pair = () => [readFileSync(snippet), readFileSync(experiment), snapshot()];
  const before = pair();
  if (!denyRead(t, join(ws, 'MISSION.md'))) return;
  const result = cli(['status', page]);
  assert.deepEqual(pair(), before);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /(?:EACCES|EPERM).*MISSION\.md/);
  assert.doesNotMatch(result.stdout, /cannot read vault/);
});

test('stored replay status names an unreadable unrelated vault entry', CLI, (t) => {
  const { vault, page, snippet, snapshot } = storedCourse(t);
  const other = join(vault, 'snippets', '2026-12-21-other.md');
  cpSync(snippet, other);
  const before = snapshot();
  if (!denyRead(t, other)) return;
  const result = cli(['status', page]);
  assert.deepEqual(snapshot(), before);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /open replay: cannot read vault.*2026-12-21-other\.md/);
});

test('stored replay opens status when the vault binding cannot be resolved without printing a screened path', CLI, (t) => {
  const { ws, page, snapshot } = storedCourse(t, { name: 'two  spaces' });
  writeFileSync(join(ws, '.research-vault.json'), JSON.stringify({ vault: '../outside  vault' }));
  const before = snapshot();
  const result = cli(['status', page]);
  assert.deepEqual(snapshot(), before);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /^short\/0001-page.html\nopen replay: cannot resolve vault\nnext: run research-vault trust or pass --vault\n$/);
  assert.doesNotMatch(result.stdout + result.stderr, /two +spaces|outside|\.research-vault\.json/);
});

test('serveShort refuses a page over 64 KiB before it parses it, also one with a claims verdict', { timeout: 60000 }, (t) => {
  const { ws, vault, pass, ledger } = course(t, '<section '.repeat(20_000));
  pass.claims();
  const before = ledger();
  const started = Date.now();
  assert.deepEqual(serveShort(ws, '0001-page.html', vault), { status: 403, body: 'short/0001-page.html is not shown: the page is over 64 KiB, the most a short page may have\n' });
  assert.ok(Date.now() - started < 1000);
  assert.equal(ledger(), before);
});

test('serveShort still serves a passed page of exactly 64 KiB', { timeout: 60000 }, (t) => {
  const { ws, vault, pass } = course(t, READING + ' '.repeat(65536 - Buffer.byteLength(READING)));
  pass.claims();
  const { status, body } = serveShort(ws, '0001-page.html', vault);
  assert.deepEqual([status, body.length], [200, 65536]);
});

test('CLI teach export names a page over 64 KiB without parsing it and writes nothing', { timeout: 120000 }, (t) => {
  const { root, ws } = course(t, '<pre '.repeat(70_000));
  const started = Date.now();
  const { status, stdout } = cli(['export', ws, '--out', join(root, 'out')]);
  assert.ok(Date.now() - started < 10_000);
  assert.deepEqual([status, stdout], [1, 'ungated short/0001-page.html: the page is over 64 KiB, the most a short page may have\n']);
  assert.equal(existsSync(join(root, 'out')), false);
});

test('teach serve refuses a short page with a reopened unit and sends none of it', SERVE, async t => {
  const fixture = course(t, READING);
  fixture.pass.claims();
  reopenClaimsFixture(teachGate, fixture.ws, fixture.page, 'rest');
  const get = await server(t, fixture);
  assert.deepEqual(await get(`/${PAGE}`), {
    status: 403, text: `${PAGE} is not shown: needs a PASS or MERIT for its present content\n`,
  });
});

test('CLI teach status prints code warnings without changing its open checks', CLI, (t) => {
  const { ws, page, vault } = course(t, READING);
  const git = (...args) => runGit(args, { cwd: ws, repositoryFromPath: true, timeout: 10000 }).trim();
  git('init', '--quiet', '--object-format=sha1');
  const commit = (body) => {
    writeFileSync(join(ws, 'program.txt'), body);
    git('add', '--', 'program.txt');
    const tree = git('write-tree');
    const id = git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit-tree', tree, '-m', 'Fixture');
    git('update-ref', 'HEAD', id);
    return id;
  };
  const base = commit('before\n');
  commit('after\n');

  const before = cli(['status', page, '--vault', vault]);
  assert.equal(before.stderr, '');
  assert.match(before.stdout, /^ok lint:/m);
  edit(page, 'On a first call,', `At <code>program.txt:1@${base}</code> or <code>program.txt:2@${base}</code>,`);
  const after = cli(['status', page, '--vault', vault]);
  assert.equal(after.stderr, '');
  assert.equal(after.status, before.status);
  const checks = (result) => result.stdout.split('\n').filter(line => /^(ok|open) /.test(line));
  assert.deepEqual(checks(after), checks(before));
  const warnings = after.stdout.split('\n').filter(line => line.startsWith('warning WARN_LESSON_CODE_'));
  assert.deepEqual(warnings, [
    `warning WARN_LESSON_CODE_CHANGED  ${PAGE}: program.txt:1-1@${base.slice(0, 12)}: the lines have changed since that commit`,
    `warning WARN_LESSON_CODE_UNCHECKED  ${PAGE}: 1 code citation(s) could not be compared in the repository of this workspace, the first program.txt:2-2@${base.slice(0, 12)}`,
  ]);
});
