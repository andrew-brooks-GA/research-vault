import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { captureCommandOutput, parseArgs, put, testEnv, tmpVault } from './helpers.mjs';
import { run as gateRun } from '../bin/commands/gate.ts';
import { reviewerHash } from '../bin/lib/gate-ledger.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { planRound, prepareRound } from '../bin/lib/gate-round.ts';

const NOW = new Date('2026-02-01T00:00:00Z');
const PROCESS_TIMEOUT = 10_000;
const CITED_SOURCE = '2026-01-01-gate-source';
const UNCOVERED_ID = '2026-01-01-gate-unknown';
const EXTRA_ID = '2026-01-01-gate-extra';
const LONG_PAGE = 'learn/lessons/0001-files.html';
const REQUIREMENTS = 'learn/evidence/0001/requirements.json';
const MISSING_IMAGE = 'learn/assets/missing.svg';

function repository(t, config = {}) {
  const root = realpathSync(tmpVault('rv-gate-pins-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, 'vault');
  mkdirSync(vault);
  writeDraft(root, '.research-vault.json', JSON.stringify({ vault: 'vault', ...config }) + '\n');
  return { root, vault };
}

function writeDraft(root, name, text) {
  const file = join(root, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

function shortLesson(t) {
  const { root, vault } = repository(t);
  writeDraft(root, 'learn/MISSION.md', '# Learn file listing\n');
  const page = writeDraft(root, 'learn/short/0001-list-files.html', `<!doctype html>
<html><head><title>List files</title></head><body>
<main>
<section data-step="open">
<h1>List files</h1>
<pre class="run">ls -a</pre>
</section>
<p>Look at the names before going on.</p>
<section data-step="idea">
<h1>Hidden files</h1>
<p>A <dfn>dotfile</dfn> has a name starting with a dot.</p>
</section>
<p>Try the command again in another directory.</p>
<section data-step="close">
<h1>List files</h1>
<p>Compare the two listings.</p>
</section>
<p>Keep the listing for the next lesson.</p>
</main></body></html>
`);
  return { root, vault, page };
}

function storeSource(vault) {
  put(vault, 'source', CITED_SOURCE, { source_type: 'article', source_url: 'https://example.org/list-files' },
    '# List files\n\nA directory listing shows names. A listing with ls -a includes names beginning with a dot.\n');
}

function codeDraft(t, text) {
  const { root, vault } = repository(t, { code: { globs: ['src/*.lua'] } });
  storeSource(vault);
  const file = writeDraft(root, 'src/files.lua', text);
  return { root, vault, file, code: { lang: teachGate.codeLang(root, file).lang, versions: {} } };
}

const LINKED_CODE = `-- per ${CITED_SOURCE}
local function show()
  return "files"
end

-- per ${UNCOVERED_ID}
local function hide()
  return "dotfiles"
end
`;

test('gate evidence --changed prints the same code range for LF and CRLF', async (t) => {
  const source = `-- per ${CITED_SOURCE}\nlocal function show()\n  return "files"\nend\n`;
  const { root, vault, file } = codeDraft(t, source);
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const output = captureCommandOutput(t);
  const args = parseArgs(['gate', 'evidence', file, '--changed']);
  for (const lineEnd of ['\n', '\r\n']) {
    writeFileSync(file, source.replaceAll('\n', lineEnd));
    assert.equal(await gateRun({ ...args, cwd: root, vault }), 0, output.stderr);
    assert.deepEqual(output.stdout.split('\n').filter(line => line.startsWith('unit ')),
      ['unit sym:show src/files.lua:1-4 ok u1 evidence:whole-draft']);
    output.stdout = '';
  }
});

function markdownDraft(t) {
  const { root, vault } = repository(t);
  const file = writeDraft(root, 'files.md', `Read this before running the commands.

# List files

These commands print names.

| Command | Output |
| --- | --- |
| ls | Visible names |
| ls -a | All names |

## Compare listings

Look for dotfiles.
`);
  return { root, vault, file };
}

function longLesson(t) {
  const { root, vault } = repository(t);
  writeDraft(root, 'learn/MISSION.md', '# Learn file listing\n');
  const page = writeDraft(root, LONG_PAGE, `<!doctype html>
<html><head><title>Make a file</title></head>
<body data-shape="task">
<section data-block="fact"><p>A file has a name.</p><p>A directory holds files.</p></section>
<section data-block="quiz"><script type="application/json" data-quiz>
{"version":1,"items":[{"q":"What holds files?","options":["A directory","A name"],"correct":0},{"q":"What identifies a file?","options":["Its name","Its color"],"correct":0}]}
</script></section>
<section data-block="note"><p>Use an empty directory.</p></section>
<section data-block="task"><p>Create a file named hello.txt.</p></section>
<section data-block="note"><p>Check the result.</p></section>
<figure><img src="../assets/listing.svg" alt="Listing"><figcaption>A directory listing</figcaption></figure>
<img src="../assets/missing.svg" alt="Missing example">
<img src="../assets/file.svg" alt="File">
<script src="../assets/listing.js"></script>
<script src="../assets/file.js"></script>
</body></html>
`);
  writeDraft(root, 'learn/assets/listing.svg', '<svg xmlns="http://www.w3.org/2000/svg"><rect width="12" height="8"/></svg>\n');
  writeDraft(root, 'learn/assets/file.svg', '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="4" cy="4" r="3"/></svg>\n');
  writeDraft(root, 'learn/assets/listing.js', 'document.title = "Listing";\n');
  writeDraft(root, 'learn/assets/file.js', 'document.title = "File";\n');
  writeDraft(root, REQUIREMENTS, `{ "version": 1, "timeout": 60,
  "requirements": [{ "id": "hello-exists", "text": "The file hello.txt exists.", "records": [], "read": "0001-files.html" }]
}
`);
  return { root, vault, page };
}

function git(root, ...args) {
  execFileSync('git', ['-C', root, ...args], { env: testEnv(), timeout: PROCESS_TIMEOUT });
}

function stagedLesson(root, vault) {
  // A staged image removed from the working tree makes the missing target visible in differs.
  writeDraft(root, MISSING_IMAGE, '<svg xmlns="http://www.w3.org/2000/svg"/>\n');
  git(root, 'init', '-q');
  git(root, 'add', '--', LONG_PAGE, MISSING_IMAGE);
  rmSync(join(root, MISSING_IMAGE));
  const gateModule = new URL('../bin/lib/teach-gate.ts', import.meta.url).href;
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { teachGate } from ${JSON.stringify(gateModule)};
    const [root, vault, now] = process.argv.slice(1);
    console.log(JSON.stringify(teachGate.stagedGates(root, vault, undefined, root, new Date(now))));
  `, root, vault, NOW.toISOString()], { cwd: root, env: testEnv(), timeout: PROCESS_TIMEOUT, encoding: 'utf8' });
  return JSON.parse(result);
}

async function evidenceJson(t, root, vault, file) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  let output = '';
  t.mock.method(process.stdout, 'write', (chunk) => { output += chunk; return true; });
  const status = await gateRun({ ...parseArgs(['gate', 'evidence', file, '--json']), cwd: root, vault });
  assert.equal(status, 0);
  return JSON.parse(output);
}

// The literals were printed by running these fixtures on a58b854. To reprint in a scratch
// checkout of that revision, log the actual argument of a pin with console.dir(actual, { depth: null })
// and run npm test -- test/gate-pins.test.mjs. For dispatch, log draftState's reviewHash and
// the ids, uncovered list and entry fingerprint from unitEvidence; the reviewer hash is live.
test('short lesson keeps its ordered unit hashes and review hash', (t) => {
  const { root, page } = shortLesson(t);
  assert.deepEqual(Object.entries(teachGate.unitHashes(readFileSync(page), null, page)), [
    ['sec:list-files', '1ebbaa50905f340b3814952ac6e2d469b6fec88fe521bc07da052b9f458bd943'],
    ['sec:hidden-files', 'c007eed4fc881fe868df32c7bb8b9f05d6ec1f31b231634df387e5956b5ef031'],
    ['sec:list-files#', '2f5d149d43960b693d7d61c4cccba3ceecd52f8c720a789b063695ae61d3eea7'],
    ['rest', '32a801fae4e133f7489677e71f020775b61553a0d114cbd3d63d61917ce2be42'],
  ]);
  assert.equal(teachGate.draftState(root, page).reviewHash, '961870f1910d377b68c41fc911760170c64ec58880366eb2044146af8dfd7ec1');
});

test('short lesson evidence keeps rest ranges before, between and after the steps', (t) => {
  const { page, vault } = shortLesson(t);
  assert.deepEqual(teachGate.unitEvidence(page, vault, NOW).ranges, [
    { unit: 'rest', start: 1, end: 3 },
    { unit: 'sec:list-files', start: 4, end: 7 },
    { unit: 'rest', start: 8, end: 8 },
    { unit: 'sec:hidden-files', start: 9, end: 12 },
    { unit: 'rest', start: 13, end: 13 },
    { unit: 'sec:list-files#', start: 14, end: 17 },
    { unit: 'rest', start: 18, end: 19 },
  ]);
});

test('linked code keeps its ordered declaration hashes and review hash', (t) => {
  const { root, file, code } = codeDraft(t, LINKED_CODE);
  assert.deepEqual(Object.entries(teachGate.unitHashes(readFileSync(file), code.lang, file)), [
    ['sym:show', '8004a5f85111b3a2c48f7a584ee6585315c796baa4b6f979e8d52efec1243f24'],
    ['sym:hide', '251712a23d1fdfd3c6d9d8c1f5f5a79f9fa8f4c0b81c2d0859727b8728c592d5'],
  ]);
  assert.equal(teachGate.draftState(root, file).reviewHash, '3cfc457e2b8af6d3a435283fb15a7364448c99bfa30f00f9c430388f134dcf31');
});

test('Markdown hashes its markdown-2 preamble, headings and row tuples in document order', (t) => {
  const { file } = markdownDraft(t);
  const tuples = {
    'sec:preamble': ['markdown-2', 'section', [], '', 'Read this before running the commands.', []],
    'sec:list-files': ['markdown-2', 'section', [], '', '# List files\n\nThese commands print names.\n\n| Command | Output |\n| --- | --- |', []],
    'sec:list-files/ls': ['markdown-2', 'row', ['List files'], '| Command | Output |', '| ls | Visible names |', []],
    'sec:list-files/ls-a': ['markdown-2', 'row', ['List files'], '| Command | Output |', '| ls -a | All names |', []],
    'sec:compare-listings': ['markdown-2', 'section', ['List files'], '', '## Compare listings\n\nLook for dotfiles.', []],
  };
  assert.deepEqual(Object.entries(teachGate.unitHashes(readFileSync(file), null, file)),
    Object.entries(tuples).map(([unit, tuple]) => [unit, createHash('sha256').update(JSON.stringify(tuple)).digest('hex')]));
});

test('Markdown evidence keeps its ordered preamble, section and table row ranges', (t) => {
  const { file, vault } = markdownDraft(t);
  assert.deepEqual(teachGate.unitEvidence(file, vault, NOW).ranges, [
    { unit: 'sec:preamble', start: 1, end: 1 },
    { unit: 'sec:list-files', start: 3, end: 10 },
    { unit: 'sec:list-files/ls', start: 9, end: 9, row: true },
    { unit: 'sec:list-files/ls-a', start: 10, end: 10, row: true },
    { unit: 'sec:compare-listings', start: 12, end: 14 },
  ]);
});

test('long lesson keeps its ordered block and asset hashes and review hash', (t) => {
  const { root, page } = longLesson(t);
  assert.deepEqual(Object.entries(teachGate.unitHashes(readFileSync(page), null, page)), [
    ['fact:0', '2078e8bcb23d91159c320dc43338ebfd6f3d93cdebd6283c768538b94de94317'],
    ['fact:1', '879806359c2ffe82ae0f2320160b330354e46c817882637762e435f490b091d1'],
    ['quiz:0', '17cfa89ce6530e6c56bc2ad4e035e5bf04a7373f45e823e1b99b42cb2670345d'],
    ['quiz:1', 'fc84a59f24f55df322fc66a7e034aa3d70af426e4081117acbe7597785f88b2a'],
    ['note', 'e683e53ff7aa77199f90a31213874662c92aec2eca8f6a585c55ed16a4d38db2'],
    ['task', 'd77c084b8a39e9f67a95a7ee3f466480f359eee890c917856ed1d1566955a68c'],
    ['note#2', 'ddda5daaa34476986e047f41b36adb65be3733975c822c5c498f4f3b50843c6a'],
    ['rest', 'fbc3604696494301af03d64cb79c9c8ddbbbe0ece52195fd6b63d6a733d02876'],
    ['script:../assets/listing.js', '0dd8f3581f89a123dc4c8d7dd40f2655a3676fa5894a98e36fa39d1853820641'],
    ['script:../assets/file.js', 'c592426f97aaeb94a7dc9b4009dd96403ebe2ae65c04ee5f0519ee0ad1303792'],
    ['img:../assets/listing.svg', '79225b48449532be3c66948924cec32cf3248be737d3d67b1fac5f5f8586efce'],
    ['img:../assets/missing.svg', 'f6fe5719408810cbfddb59e537251a6d0b4e084d6622dedf63b2b47e92b3efcf'],
    ['img:../assets/file.svg', '50203d5067ad3846bf257c10c56fa495e6143ea8e947196a29f16067e47926ca'],
  ]);
  assert.equal(teachGate.draftState(root, page).reviewHash, 'ae41bfdf4b0c95ed4c06db0c43301c35d69d970bb15cbf6b45a5e29bf9c0d1f8');
});

test('referencedImages lists existing lesson images in markup order', (t) => {
  const { root, page } = longLesson(t);
  assert.deepEqual(teachGate.referencedImages(page), [join(root, 'learn/assets/listing.svg'), join(root, 'learn/assets/file.svg')]);
});

test('referencedScripts lists local lesson scripts in markup order', (t) => {
  const { root, page } = longLesson(t);
  assert.deepEqual(teachGate.referencedScripts(page), [join(root, 'learn/assets/listing.js'), join(root, 'learn/assets/file.js')]);
});

test('taskFile locates the requirements beside a numbered lesson', (t) => {
  const { root, page } = longLesson(t);
  assert.equal(teachGate.taskFile(page), join(root, REQUIREMENTS));
});

test('stagedGates reports changed lesson dependencies in page dependency order', (t) => {
  const { root, vault } = longLesson(t);
  assert.deepEqual(stagedLesson(root, vault), [{
    file: 'learn/lessons/0001-files.html',
    verdict: null,
    differs: [
      'learn/assets/listing.svg',
      'learn/assets/missing.svg',
      'learn/assets/file.svg',
      'learn/assets/listing.js',
      'learn/assets/file.js',
      'learn/evidence/0001/requirements.json',
    ],
  }]);
});

test('code evidence cites links and has an empty units array without a linked declaration', (t) => {
  const { file, vault, code } = codeDraft(t, `local help = "https://example.org/plain-string"\n\n-- per ${CITED_SOURCE}\n`);
  assert.deepEqual(Object.entries(teachGate.evidenceFor(file, vault, { code, now: NOW })), [
    ['entries', [{ id: CITED_SOURCE, type: 'source', status: 'active', stale: false, noBody: true, bytes: statSync(join(vault, 'sources', `${CITED_SOURCE}.md`)).size }]],
    ['uncovered', []],
    ['units', []],
  ]);
});

test('code evidence lists the linked declaration ranges and statuses in source order', (t) => {
  const { file, vault, code } = codeDraft(t, LINKED_CODE);
  assert.deepEqual(Object.entries(teachGate.evidenceFor(file, vault, { code, now: NOW })), [
    ['entries', [{ id: CITED_SOURCE, type: 'source', status: 'active', stale: false, noBody: true, bytes: statSync(join(vault, 'sources', `${CITED_SOURCE}.md`)).size }]],
    ['uncovered', [{ type: 'id', value: UNCOVERED_ID }]],
    ['units', [
      { unit: 'sym:show', start: 1, end: 4, status: 'ok', basis: 'whole-draft', approval: 'pending' },
      { unit: 'sym:hide', start: 6, end: 9, status: 'uncovered', basis: 'whole-draft', approval: 'pending' },
    ]],
  ]);
});

// The round hash literals below come from D6's array with TC7's draft identities
// and reviewer hash, and with an empty evidence list for each asked unit.
test('block page evidence lists only its existing images', async (t) => {
  const { root, page, vault } = longLesson(t);
  const expected = [
    ['entries', []],
    ['uncovered', []],
    ['images', [
      { path: 'assets/listing.svg', sha256: '517651d0fa3dcee925fd19e32204e4657337eb2453f9b2c6fc01bbead3792f38' },
      { path: 'assets/file.svg', sha256: '865fe15fabe86c5dd116293f508b8026dab10e70701e68541b2c08b60952114c' },
    ]],
  ];
  assert.deepEqual(Object.entries(teachGate.evidenceFor(page, vault, { now: NOW })), expected);
  const { entries, uncovered, images, units, size, reviewHash } = await evidenceJson(t, root, vault, page);
  assert.deepEqual(Object.entries({ entries, uncovered, images }), expected);
  // A controller checks the two scripts, so they are outside the reviewer's size count.
  assert.equal(units.length, 11);
  assert.ok(units.every(unit => unit.handle && !unit.unit.startsWith('script:')));
  assert.deepEqual(size, { units: 11, entries: 0, bytes: 0, behindNotes: { entries: 0, bytes: 0 }, wholeFileUnits: [], uncitedUnits: [] });
  assert.equal(reviewHash, '48cacddb4a893840ee855dc6d26aec246fa5552ab3639857e84e3d70766f817a');
});

test('block page evidence includes an empty images array when no image exists', async (t) => {
  const { root, vault } = repository(t);
  const file = writeDraft(root, 'page.html', '<section data-block="fact"><p>A file has a name.</p></section>\n');
  const expected = [
    ['entries', []],
    ['uncovered', []],
    ['images', []],
  ];
  assert.deepEqual(Object.entries(teachGate.evidenceFor(file, vault, { now: NOW })), expected);
  assert.deepEqual(Object.entries(await evidenceJson(t, root, vault, file)), [
    ...expected,
    ['units', [
      { unit: 'fact:0', handle: 'u1', basis: 'whole-draft', from: null },
      { unit: 'rest', handle: 'u2', basis: 'whole-draft', from: null },
    ]],
    ['size', { units: 2, entries: 0, bytes: 0, behindNotes: { entries: 0, bytes: 0 }, wholeFileUnits: [], uncitedUnits: [] }],
    ['reviewHash', 'f9eff62049557bda393ad85c3245341221fabcafd097ffd811c4edb5605b1404'],
  ]);
});

test('Markdown evidence omits the images field', async (t) => {
  const { root, vault } = repository(t);
  const file = writeDraft(root, 'files.md', '# Files\n\nA file has a name.\n');
  const expected = [
    ['entries', []],
    ['uncovered', []],
    ['uncitedUnits', ['sec:files']],
    ['units', [{ unit: 'sec:files', start: 1, end: 3, status: 'prose', basis: 'none' }]],
  ];
  assert.deepEqual(Object.entries(teachGate.evidenceFor(file, vault, { now: NOW })), expected);
  assert.deepEqual(Object.entries(await evidenceJson(t, root, vault, file)), [
    ...expected.slice(0, 2),
    ['units', [{ unit: 'sec:files', start: 1, end: 3, status: 'prose', basis: 'none', handle: 'u1', from: null }]],
    ['size', { units: 1, entries: 0, bytes: 0, behindNotes: { entries: 0, bytes: 0 }, wholeFileUnits: [], uncitedUnits: ['sec:files'] }],
    ['reviewHash', 'b114dad1bad1e5df62fb4ea04c1208a197a1d955377b1727c539cb4a5e87fa79'],
  ]);
});

test('Markdown round hash binds the file, worklist, extras and evidence print', (t) => {
  const { root, vault } = repository(t);
  storeSource(vault);
  const draft = writeDraft(root, 'dispatch.md', `# List files\n\n<!-- evidence: ${CITED_SOURCE} -->\n\n## Compare\n\n<!-- evidence: ${UNCOVERED_ID} -->\n`);
  const options = { changed: true, extra: [UNCOVERED_ID, EXTRA_ID, UNCOVERED_ID] };
  const hash = (file, opts = options) => planRound(prepareRound(teachGate, root, file, vault, NOW), { attempt: 1, ...opts }).reviewHash;
  const initial = hash(draft);
  assert.equal(initial, hash(draft, { changed: true, extra: [EXTRA_ID, UNCOVERED_ID] }));
  assert.notEqual(initial, hash(draft, { changed: true }));
  const copy = writeDraft(root, 'copy.md', readFileSync(draft, 'utf8'));
  assert.notEqual(initial, hash(copy));
});
