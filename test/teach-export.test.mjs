// `teach export`: what a copy of a short course leaves out or refuses. short-checks.test.mjs has the checks of its pages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { claimsFixture, fixtureVault, put, REPO_ROOT, testEnv, vaultSnapshot } from './helpers.mjs';
import { teachGate } from '../bin/lib/teach-gate.ts';

const TEACH = join(REPO_ROOT, 'skills', 'research-teach');
const PAGE = 'short/0001-page.html';
const TIME = { timeout: 30000 };

// A bound course with a hand-written course page and one reading page that passed its claims review.
function course(t, { folder = 'ws', edit = () => {} } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rv-teach-export-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'research'));
  writeFileSync(join(root, '.research-vault.json'), '{"vault":"research"}\n');
  const ws = join(root, folder);
  for (const name of ['short', 'assets', 'lessons', 'drafts', 'reference', 'brand', 'labs']) mkdirSync(join(ws, name), { recursive: true });
  writeFileSync(join(ws, 'MISSION.md'), '# Mission: x\n\n## Success looks like\n- One\n');
  writeFileSync(join(ws, 'GLOSSARY.md'), '# Glossary\n');
  for (const asset of ['short.css', 'short.js']) cpSync(join(TEACH, 'assets', asset), join(ws, 'assets', asset));
  writeFileSync(join(ws, 'short', 'index.html'), '<!DOCTYPE html><title>Course</title><a href="0001-page.html">One</a>');
  cpSync(join(TEACH, 'short-examples', 'reading.html'), join(ws, PAGE));
  edit(ws);
  claimsFixture(teachGate, root, join(ws, PAGE), 'PASS');
  return { root, ws, vault, out: join(root, 'out') };
}
const run = (args, options = {}) => spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'teach', 'export', ...args], { encoding: 'utf8', env: testEnv(), timeout: 15000, ...options });
const files = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1)).sort();
const refused = ({ status, stderr }, out) => { assert.equal(status, 1, stderr); assert.equal(existsSync(out), false); };

test('teach export refuses a selected short page citing a private dependency', TIME, t => {
  const note = '2026-01-01-cited-note';
  const { ws, vault, out } = course(t, { edit(ws) {
    const page = join(ws, PAGE);
    writeFileSync(page, readFileSync(page, 'utf8').replaceAll('2026-01-01-example-source', note));
  } });
  const source = put(vault, 'source', '2026-01-01-private-item', { private: true, source_url: 'https://example.test/item' });
  put(vault, 'note', note, { sources: [source] });
  const before = vaultSnapshot(vault);
  const result = run([ws, '--out', out, '--skip-ungated']);
  refused(result, out);
  assert.match(result.stderr, /private entries cited: 2026-01-01-cited-note/);
  assert.deepEqual(vaultSnapshot(vault), before);
  const included = run([ws, '--out', out, '--include-private']);
  assert.equal(included.status, 0, included.stdout + included.stderr);
  assert.ok(files(out).includes(PAGE));
});

const PRIVATE_ID = '2026-01-01-private-item';
const PRIVATE_URL = 'https://example.test/item';

for (const [place, markup, address] of [
  ['inline code', `<code>${PRIVATE_ID}</code>`, PRIVATE_URL],
  ['a preformatted block', `<pre>${PRIVATE_URL}</pre>`, PRIVATE_URL],
  ['an entity-encoded link', '<a href="https://EXAMPLE.test/item?one=1&amp;two=2&amp;utm_source=lesson">Item</a>', `${PRIVATE_URL}?one=1&two=2`],
  ['an MCP link', '<a href="mcp://Messages/item&#39;s">Item</a>', "mcp://messages/item's"],
]) {
  test(`teach export refuses a private citation in ${place}`, TIME, t => {
    const { ws, vault, out } = course(t, { edit(ws) {
      writeFileSync(join(ws, 'short/index.html'), `<title>Course</title>${markup}`);
    } });
    put(vault, 'source', PRIVATE_ID, { private: true, source_url: address });
    const before = vaultSnapshot(ws);
    const result = run([ws, '--out', out, '--vault', vault]);
    refused(result, out);
    assert.equal(result.stderr, `teach export: private entries cited: ${PRIVATE_ID}; nothing written\n`);
    assert.deepEqual(vaultSnapshot(ws), before);
  });
}

for (const [form, text] of [
  ['brackets after a word', `see (at ${PRIVATE_URL}) now`],
  ['a Markdown link of itself', `[${PRIVATE_URL}](${PRIVATE_URL})`],
  ['bold type', `**${PRIVATE_URL}**`],
  ['single quotes', `'${PRIVATE_URL}'.`],
  ['a table cell', `|${PRIVATE_URL}|next|`],
  ['an address with a fragment', `${PRIVATE_URL}#part`],
  ['italics', `_${PRIVATE_URL}_`],
  ['an id in italics', `_${PRIVATE_ID}_`],
]) {
  test(`teach export refuses a private citation in the glossary as ${form}`, TIME, t => {
    const { ws, vault, out } = course(t, { edit: ws => writeFileSync(join(ws, 'GLOSSARY.md'), `# Glossary\n\n${text}\n`) });
    put(vault, 'source', PRIVATE_ID, { private: true, source_url: PRIVATE_URL });
    const result = run([ws, '--out', out]);
    refused(result, out);
    assert.equal(result.stderr, `teach export: private entries cited: ${PRIVATE_ID}; nothing written\n`);
  });
}

test('teach export refuses a private citation in the glossary it copies', TIME, t => {
  const { ws, vault, out } = course(t, { edit(ws) {
    writeFileSync(join(ws, 'GLOSSARY.md'), '# Glossary\n\nSee `2026-01-01-private&#45;item`.\n');
  } });
  put(vault, 'source', PRIVATE_ID, { private: true, source_url: PRIVATE_URL });
  const before = vaultSnapshot(ws);
  const result = run([ws, '--out', out, '--vault', vault]);
  refused(result, out);
  assert.equal(result.stderr, `teach export: private entries cited: ${PRIVATE_ID}; nothing written\n`);
  assert.deepEqual(vaultSnapshot(ws), before);
});

for (const [kind, longer] of [['id', `${PRIVATE_ID}--public`], ['address', `${PRIVATE_URL}s ${PRIVATE_URL}/public ${PRIVATE_URL}?public=1`]]) {
  test(`teach export allows a longer ${kind} with a private prefix`, TIME, t => {
    const page = `<title>Course</title><p>${longer}</p>`;
    const { ws, vault, out } = course(t, { edit(ws) {
      writeFileSync(join(ws, 'short/index.html'), page);
    } });
    put(vault, 'source', PRIVATE_ID, { private: true, source_url: PRIVATE_URL });
    const result = run([ws, '--out', out, '--vault', vault]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(readFileSync(join(out, 'short/index.html'), 'utf8'), page);
  });
}

test('teach export copies the course, its assets and the glossary, and nothing of the removed long format', TIME, (t) => {
  const { ws, out } = course(t, { edit: (ws) => {
    writeFileSync(join(ws, 'lessons', '0001-old.html'), '<p>old</p>');
    writeFileSync(join(ws, 'reference', 'old.html'), '<p>old</p>');
    writeFileSync(join(ws, 'brand', 'brand.json'), '{');
    writeFileSync(join(ws, 'README.md'), '# not gated\n');
  } });
  const result = run([ws, '--out', out]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(files(out), ['GLOSSARY.md', 'assets/short.css', 'assets/short.js', 'index.html', 'short/0001-page.html', 'short/index.html']);
});

test('teach export refuses a workspace with no course page and writes nothing', TIME, (t) => {
  const { ws, out } = course(t, { edit: (ws) => rmSync(join(ws, 'short', 'index.html')) });
  const result = run([ws, '--out', out]);
  refused(result, out);
  assert.equal(result.stderr, 'teach export: the workspace has no course page; run teach course <workspace>; nothing written\n');
});

for (const [kind, name, place] of [['an asset', 'fig.svg', 'assets/fig.svg'], ['the glossary', 'GLOSSARY.md', 'GLOSSARY.md'], ['the path', 'PATH.md', 'PATH.md']]) {
  test(`teach export refuses ${kind} that links out of the workspace and writes nothing`, TIME, (t) => {
    const { ws, out } = course(t, { edit: (ws) => {
      writeFileSync(join(ws, '..', name), 'outside');
      rmSync(join(ws, place), { force: true });
      symlinkSync(join(ws, '..', name), join(ws, place));
    } });
    const source = join(ws, '..', name);
    const before = readFileSync(source);
    const result = run([ws, '--out', out]);
    refused(result, out);
    assert.deepEqual(readFileSync(source), before);
    assert.equal(result.stdout, `unservable "${place}"\n`);
  });
}

test('teach export refuses a token shape in an asset and does not print it', TIME, (t) => {
  const token = 'ghp_' + 'a'.repeat(36);
  const { ws, out } = course(t, { edit: (ws) => writeFileSync(join(ws, 'assets', 'a.txt'), token) });
  const result = run([ws, '--out', out]);
  refused(result, out);
  assert.equal(result.stdout, 'secret assets/a.txt: github-token\n');
  assert.ok(!(result.stdout + result.stderr).includes(token));
});

test('teach export refuses a glossary that names Claude Code or the terminal', TIME, (t) => {
  const { ws, out } = course(t, { edit: (ws) => writeFileSync(join(ws, 'GLOSSARY.md'), '# Glossary\n\nAsk\nin the terminal.\n') });
  const result = run([ws, '--out', out]);
  refused(result, out);
  assert.equal(result.stdout, 'mention GLOSSARY.md: Ask in the terminal.\n');
});

test('teach export refuses two paths that differ only by case', { ...TIME, skip: process.platform !== 'linux' }, (t) => {
  const { ws, out } = course(t, { edit: (ws) => { writeFileSync(join(ws, 'assets', 'A.txt'), 'a'); writeFileSync(join(ws, 'assets', 'a.txt'), 'b'); } });
  const result = run([ws, '--out', out]);
  refused(result, out);
  assert.equal(result.stdout, 'case-collision assets/A.txt: assets/a.txt\n');
});

test('teach export refuses an --out that is not empty, is a link or is inside the workspace folders', TIME, (t) => {
  const { root, ws } = course(t);
  mkdirSync(join(root, 'full')); writeFileSync(join(root, 'full', 'a'), 'a');
  symlinkSync(join(root, 'nowhere'), join(root, 'linked'));
  for (const [rel, problem] of [
    ['full', 'exists and is not an empty directory'], ['linked', 'is a symlink'],
    ['ws/short/x', "is inside the workspace's short/"], ['ws/assets/x', "is inside the workspace's assets/"],
    ['research/x', 'is inside the vault'], ['ws/reference/x', "is inside the workspace's reference/"],
  ]) {
    const target = join(root, rel);
    const before = vaultSnapshot(ws);
    const result = run([ws, '--out', target]);
    assert.deepEqual([result.status, result.stdout, result.stderr], [2, '', `teach export: --out ${target} ${problem}\n`]);
    assert.deepEqual(vaultSnapshot(ws), before);
    assert.equal(readFileSync(join(root, 'full', 'a'), 'utf8'), 'a');
    assert.equal(readlinkSync(join(root, 'linked')), join(root, 'nowhere'));
    if (rel.endsWith('/x')) assert.equal(existsSync(target), false);
  }
});

test('teach export quotes a relative output path with a line break in its summary', TIME, (t) => {
  const { root, ws } = course(t);
  const { status, stdout } = run([ws, '--out', 'a\nb'], { cwd: root });
  assert.equal(status, 0);
  assert.ok(stdout.endsWith(`"${root}/a\\nb" [path escaped]\n`));
});

test('a write that fails part way removes its files from both new and existing output folders', {
  ...TIME, skip: process.platform === 'win32',
}, (t) => {
  const limit = process.platform === 'darwin' ? 1024 : 4096;
  const { root, ws } = course(t, { edit: (ws) => {
    writeFileSync(join(ws, 'assets', 'a.txt'), 'first file\n');
    writeFileSync(join(ws, 'assets', 'z'.repeat(200) + '.txt'), 'too far\n');
  } });
  let dir = root;
  while (dir.length < limit - 120) dir = join(dir, 'd'.repeat(Math.min(200, limit - 120 - dir.length)));
  for (const existing of [false, true]) {
    const out = join(dir, existing ? 'pre' : 'new');
    if (existing) mkdirSync(out, { recursive: true });
    const result = run([ws, '--out', out]);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.equal(result.stderr, `teach export: cannot write under ${out} (ENAMETOOLONG); removed what this run wrote\n`);
    assert.equal(existsSync(out), existing);
    if (existing) assert.deepEqual(readdirSync(out), []);
  }
});

test('teach export leaves out recordings and retired assets and copies the course picture', TIME, (t) => {
  const retired = ['Quiz.js', 'asciinema-player.css', 'asciinema-player.min.js', 'lesson.css', 'reading.html', 'sample.CAST'];
  const pic = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  const { ws, out } = course(t, { edit: (ws) => {
    for (const name of retired) writeFileSync(join(ws, 'assets', name), 'retired bytes');
    writeFileSync(join(ws, 'assets', 'pic.svg'), pic);
  } });
  const result = run([ws, '--out', out]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.stdout.split('\n').filter((line) => line.startsWith('left out ')), retired.map((name) => `left out assets/${name}: long lesson format`));
  assert.deepEqual(files(out), ['GLOSSARY.md', 'assets/pic.svg', 'assets/short.css', 'assets/short.js', 'index.html', PAGE, 'short/index.html']);
  assert.equal(readFileSync(join(out, 'assets', 'pic.svg'), 'utf8'), pic);
});

const NOTICE = 'the long lesson format was removed: teach no longer checks, serves or exports these pages, and the gate no longer adds them. Move pages that a learning record names to parked/ under the same file name; you can delete the others\n';

test('teach export sends the long lesson notice once per folder to stderr in old and mixed workspaces', TIME, (t) => {
  for (const hasCourse of [false, true]) {
    const { ws, out } = course(t, { edit: (ws) => {
      writeFileSync(join(ws, 'lessons', '0002-old.html'), '<p>Old</p>');
      writeFileSync(join(ws, 'drafts', '0003-old.html'), '<p>Draft</p>');
      if (!hasCourse) rmSync(join(ws, 'short', 'index.html'));
    } });
    const result = run([ws, '--out', out]);
    assert.equal(result.stderr, NOTICE.repeat(2) + (hasCourse ? '' : 'teach export: the workspace has no course page; run teach course <workspace>; nothing written\n'));
    assert.equal(result.status, hasCourse ? 0 : 1, result.stdout + result.stderr);
    const lines = 'left out drafts/0003-old.html: long lesson format\nleft out lessons/0002-old.html: long lesson format\n';
    assert.equal(result.stdout, lines + (hasCourse ? `wrote 6 files to ${out}\n` : ''));
    assert.equal(existsSync(out), hasCourse);
  }
});

function referencePicture(ws) {
  const page = join(ws, PAGE);
  const html = readFileSync(page, 'utf8');
  writeFileSync(page, html.replace('<figure class="pic">', '<figure class="pic"><img src="../reference/pic.svg" alt="Example">'));
  writeFileSync(join(ws, 'reference', 'pic.svg'), '<svg/>');
}

const RETIRED_LINK = 'SHORT_LINK_RETIRED: ../reference/pic.svg belongs to the long lesson format and is not served or exported; move what the page needs to assets/';

test('teach export refuses an approved short page with a picture in reference and writes nothing', TIME, (t) => {
  const { ws, out } = course(t, { edit: referencePicture });
  const before = vaultSnapshot(ws);
  const result = run([ws, '--out', out]);
  refused(result, out);
  assert.ok(result.stdout.split('\n').includes(`ungated ${PAGE}: ${RETIRED_LINK}`), result.stdout);
  assert.deepEqual(vaultSnapshot(ws), before);
});

test('teach export --skip-ungated omits an approved short page with a retired picture and removes its course link', TIME, (t) => {
  const { ws, out } = course(t, { edit: referencePicture });
  const result = run([ws, '--out', out, '--skip-ungated']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(result.stdout.split('\n').includes(`skipped ${PAGE}: ${RETIRED_LINK}`), result.stdout);
  assert.equal(existsSync(join(out, PAGE)), false);
  assert.match(readFileSync(join(out, 'short', 'index.html'), 'utf8'), /<a>One<\/a>/);
});

for (const place of ['assets/pic.svg', PAGE, 'GLOSSARY.md']) {
  test(`teach export refuses an unreadable ${place} and writes nothing`, {
    ...TIME, skip: process.platform === 'win32' || process.getuid?.() === 0,
  }, (t) => {
    const { ws, out } = course(t, { edit: (ws) => writeFileSync(join(ws, 'assets', 'pic.svg'), '<svg/>') });
    const path = join(ws, place);
    const before = vaultSnapshot(ws);
    chmodSync(path, 0o000);
    let result;
    try { result = run([ws, '--out', out]); }
    finally { chmodSync(path, 0o600); }
    refused(result, out);
    assert.equal(result.stdout, `unservable "${place}"\n`);
    assert.equal(result.stderr, 'teach export: paths resolve outside their allowed locations or cannot be resolved; nothing written\n');
    assert.deepEqual(vaultSnapshot(ws), before);
  });
}

test('teach export treats an unreadable retired folder as empty for the workspace notice', {
  ...TIME, skip: process.platform === 'win32' || process.getuid?.() === 0,
}, (t) => {
  const { ws, out } = course(t, { edit: (ws) => {
    writeFileSync(join(ws, 'lessons', '0002-old.html'), '<p>Old</p>');
    writeFileSync(join(ws, 'drafts', '0003-old.html'), '<p>Draft</p>');
  } });
  const folder = join(ws, 'lessons');
  chmodSync(folder, 0o000);
  let result;
  try { result = run([ws, '--out', out]); }
  finally { chmodSync(folder, 0o700); }
  assert.equal(result.stderr, NOTICE);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^left out drafts\/0003-old\.html: long lesson format\n/);
  assert.doesNotMatch(result.stdout, /lessons\/0002-old/);
  assert.equal(readFileSync(join(folder, '0002-old.html'), 'utf8'), '<p>Old</p>');
});

test('teach export screens a multiline path for an asset page that has no gate', {
  ...TIME, skip: process.platform === 'win32',
}, (t) => {
  const { ws, out } = course(t, { edit: (ws) => {
    writeFileSync(join(ws, 'assets', 'extra\nwrote 3 files to copy.html'), '<p>Extra</p>');
  } });
  const result = run([ws, '--out', out]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.split('\n').includes('not gated "assets/extra wrote 3 files to copy.html" [name screened]'));
  assert.equal(existsSync(join(out, 'assets', 'extra\nwrote 3 files to copy.html')), false);
});

test('teach export screens multiline paths in a case collision', { ...TIME, skip: process.platform === 'win32' }, (t) => {
  const { ws, out } = course(t, { edit: (ws) => {
    for (const name of ['A\ncopy.txt', 'a\ncopy.txt']) writeFileSync(join(ws, 'assets', name), name);
  } });
  if (readdirSync(join(ws, 'assets')).filter((name) => name.endsWith('\ncopy.txt')).length !== 2) {
    return t.skip('the filesystem folds the two names together');
  }
  const before = vaultSnapshot(ws);
  const result = run([ws, '--out', out]);
  refused(result, out);
  assert.equal(result.stdout, 'case-collision "assets/A copy.txt" [name screened]: "assets/a copy.txt" [name screened]\n');
  assert.deepEqual(vaultSnapshot(ws), before);
});

test('teach export screens a multiline path with a token shape', { ...TIME, skip: process.platform === 'win32' }, (t) => {
  const token = 'ghp_' + 'a'.repeat(36);
  const { ws, out } = course(t, { edit: (ws) => writeFileSync(join(ws, 'assets', 'note\nsecret clean.svg'), `<svg><text>${token}</text></svg>`) });
  const before = vaultSnapshot(ws);
  const result = run([ws, '--out', out]);
  refused(result, out);
  assert.equal(result.stdout, 'secret "assets/note secret clean.svg" [name screened]: github-token\n');
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(token));
  assert.deepEqual(vaultSnapshot(ws), before);
});

test('teach export does not echo a token shape in a mention sentence next to HTML', TIME, (t) => {
  const token = 'AKIA' + 'A'.repeat(16);
  const { ws, out } = course(t, { edit: (ws) => {
    const page = join(ws, PAGE);
    const html = readFileSync(page, 'utf8');
    writeFileSync(page, html.replace('<figure class="pic">', `<p>Run teach serve and look for <span>${token}</span>_backup.</p><figure class="pic">`));
  } });
  mkdirSync(out);
  const before = vaultSnapshot(ws);
  const result = run([ws, '--out', out]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.stdout, `mention ${PAGE}: mentions the terminal, teach serve or Claude Code\nsecret ${PAGE}: aws-access-key\n`);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(token));
  assert.deepEqual(readdirSync(out), []);
  assert.deepEqual(vaultSnapshot(ws), before);
});

test('teach export prints a mention sentence longer than 300 characters in full', TIME, (t) => {
  const sentence = 'Run teach serve and look for ' + 'x'.repeat(310) + '.';
  const { ws, out } = course(t, { edit: (ws) => writeFileSync(join(ws, 'GLOSSARY.md'), sentence) });
  const result = run([ws, '--out', out]);
  refused(result, out);
  assert.equal(result.stdout, `mention GLOSSARY.md: ${sentence}\n`);
});
