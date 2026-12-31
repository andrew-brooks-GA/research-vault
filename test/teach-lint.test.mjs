// Workspace lint and path advice for short lessons and learning records.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, chmodSync, readdirSync, renameSync, symlinkSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { put, REPO_ROOT, watchFileOpens } from './helpers.mjs';
import { loadTeachSchema } from '../bin/lib/schema.ts';
import { readPath } from '../bin/lib/lesson-format.ts';
import { observeGit, runGit } from '../bin/lib/git.ts';
import { lintStore, lintWorkspace, missionFloor, pathFringe, lintPath, lintPathTerms, pathCandidates, topicSlug } from '../bin/lib/teach-lint.ts';

const FIX = join(REPO_ROOT, 'test', 'fixtures', 'teach');
const TEACH = join(REPO_ROOT, 'skills', 'research-teach');
const PAGE = 'short/0001-good.html';
const teachSchema = loadTeachSchema(REPO_ROOT);
const ctxFor = (_workspace, extra = {}) => ({ entries: [], teachSchema, ...extra });

function shortWorkspace(t) {
  const ws = mkdtempSync(join(tmpdir(), 'rv-teach-lint-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  mkdirSync(join(ws, 'short'));
  mkdirSync(join(ws, 'evidence'));
  cpSync(join(TEACH, 'assets'), join(ws, 'assets'), { recursive: true });
  cpSync(join(TEACH, 'short-examples/reading.html'), join(ws, PAGE));
  return ws;
}

// Spec 17 D1 and D2, over inline paths; the probe workspaces of 2026-11-01-probe-teach-next-teach-lint-at.
test('pathFringe offers every ready line and the built non-review lines nothing depends on; lintPath names forward, missing, own and cyclic after:', (t) => {
  const ws = mkdtempSync(join(tmpdir(), 'rv-fringe-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  mkdirSync(join(ws, 'short'));
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n');
  for (const id of ['0001-good', '0002-b', '0003-c']) cpSync(join(TEACH, 'short-examples/reading.html'), join(ws, 'short', id + '.html'));
  const L = (n, after, lesson = null) => ({ n, title: `L${n}`, terms: [], tool: null, after, lesson });
  const ns = (ls) => ls.map((l) => l.n);
  // The probe's branching path: 2 and 3 are ready, 4 waits; 1 is the inner fringe.
  rmSync(join(ws, 'short/0002-b.html'));
  rmSync(join(ws, 'short/0003-c.html'));
  const a = [L(1, ['floor'], '0001-good'), L(2, ['1']), L(3, ['1']), L(4, ['2', '3'])];
  assert.deepEqual(ns(pathFringe(ws, a).fringe), [2, 3]);
  assert.deepEqual(ns(pathFringe(ws, a).inner), [1]);
  assert.deepEqual(lintPath(a), []);
  // PATH_PROJECT_AFTER: a Project: line whose after: names fewer than two lines (floor is not a line).
  assert.deepEqual(lintPath([L(1, ['floor']), { ...L(2, ['1', 'floor']), title: 'Project: one' }, { ...L(3, ['1', '2']), title: 'project: two' }])
    .map((f) => `${f.code} ${f.message}`), ['PATH_PROJECT_AFTER line 2 is a Project: line whose after: names 1 line(s); a project integrates at least two']);
  // No after: is ready; a value naming no line never is.
  assert.deepEqual(ns(pathFringe(ws, [L(2, []), L(3, ['9'])]).fringe), [2]);
  cpSync(join(TEACH, 'short-examples/reading.html'), join(ws, 'short/0002-b.html'));
  assert.deepEqual(ns(pathFringe(ws, [L(1, ['floor'], '0001-a'), L(2, ['1'], '0002-b'), L(3, ['2'])]).fringe), [3]);
  cpSync(join(TEACH, 'short-examples/reading.html'), join(ws, 'short/0003-c.html'));
  const done = pathFringe(ws, [L(1, ['floor'], '0001-a'), L(2, ['floor'], '0002-b'), L(3, ['floor'], '0003-c')]);
  assert.deepEqual(done.fringe, []);
  assert.deepEqual(ns(done.inner), [3, 2, 1]);
  rmSync(join(ws, 'short/0003-c.html'));
  cpSync(join(TEACH, 'short-examples/reading.html'), join(ws, 'short/0003-review-c.html'));
  const review = pathFringe(ws, [L(1, ['floor']), L(2, ['1']), L(3, ['2'])]);
  assert.deepEqual(ns(review.inner), [2]);
  // The probe's workspace B.
  rmSync(join(ws, 'short/0002-b.html'));
  rmSync(join(ws, 'short/0003-review-c.html'));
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
  const dir = shortWorkspace(t);
  writeFileSync(join(dir, 'PATH.md'), readFileSync(join(FIX, 'PATH.md'), 'utf8').replace('terms: sextuple | after: 1', 'terms: sextuple | after: 6'));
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

test('lintPathTerms warns for a New to me term on no line and is quiet on the fixture (spec 20 D5)', (t) => {
  assert.deepEqual(lintPathTerms(readPath(FIX), missionFloor(FIX).newTerms), []);
  const f = lintPathTerms(readPath(FIX), new Set(['fx', 'octuple']));
  assert.deepEqual(f.map((x) => [x.code, x.file, x.warning]), [['WARN_PATH_TERM_UNPLANNED', 'PATH.md', true]]);
  assert.match(f[0].message, /^New to me term "octuple" is on no line's terms:/);
  const dir = shortWorkspace(t);
  cpSync(join(FIX, 'PATH.md'), join(dir, 'PATH.md'));
  writeFileSync(join(dir, 'MISSION.md'), readFileSync(join(FIX, 'MISSION.md'), 'utf8').replace('- sextuple\n', '- sextuple\n- octuple\n'));
  assert.ok(lintWorkspace(dir, ctxFor(dir)).some((x) => x.code === 'WARN_PATH_TERM_UNPLANNED' && x.file === 'PATH.md'));
});

const EXAMPLE_KEY = 'AKIAIOSFODNN7EXAMPLE'; // AWS's documented example key
const TOKEN_LESSON = PAGE;
const TOKEN_EVIDENCE = 'evidence/secret-test.txt';
const secretFinding = (file, line, kind = 'aws-access-key') =>
  ({ code: 'LESSON_SECRET', file, message: 'line ' + line + ': ' + kind, warning: false });
function secretWorkspace(t, html = '') {
  const ws = shortWorkspace(t);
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

test('teach lint names the line of a token shape in a lesson', (t) => {
  const ws = secretWorkspace(t, '<pre>\nkey ' + EXAMPLE_KEY + '\n</pre>');
  assert.deepEqual(lintSecrets(ws).filter((finding) => finding.code === 'LESSON_SECRET'), [secretFinding(TOKEN_LESSON, 2)]);
});

test('teach lint names the line of a token shape in evidence', (t) => {
  const ws = secretWorkspace(t);
  writeFileSync(join(ws, TOKEN_EVIDENCE), 'Output:\n' + EXAMPLE_KEY);
  assert.deepEqual(lintSecrets(ws).filter((finding) => finding.code === 'LESSON_SECRET'), [secretFinding(TOKEN_EVIDENCE, 2)]);
});

test('the course secret scan skips dot names', async (t) => {
  const ws = secretWorkspace(t);
  const file = join(ws, 'evidence/.hidden');
  writeFileSync(file, EXAMPLE_KEY);
  let findings;
  const opened = await watchFileOpens(t, () => { findings = lintSecrets(ws); });
  assert.ok(!opened.some(([, path]) => path === file), 'the dot file was not read');
  assert.ok(!findings.some(({ code }) => code === 'LESSON_SECRET'));
});

test('the course secret scan skips folders outside the named places', async (t) => {
  const ws = secretWorkspace(t);
  mkdirSync(join(ws, 'src'));
  const file = join(ws, 'src/config.txt');
  writeFileSync(file, EXAMPLE_KEY);
  let findings;
  const opened = await watchFileOpens(t, () => { findings = lintSecrets(ws); });
  assert.ok(!opened.some(([, path]) => path === file), 'the file outside the named places was not read');
  assert.ok(!findings.some(({ code }) => code === 'LESSON_SECRET'));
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
  assert.ok(!findings.some(({ code }) => code === 'LESSON_SECRET'));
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
  assert.deepEqual(findings.filter(({ code }) => code.startsWith('WARN_SECRET_')), [{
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
  assert.deepEqual(lintSecrets(ws).filter(({ code }) => code.startsWith('WARN_SECRET_')), [{
    code: 'WARN_SECRET_FILE_UNREADABLE', file: TOKEN_EVIDENCE, message: 'cannot be read by the secret check', warning: true,
  }]);
});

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

test('WARN_LAB_BYPASSED: an own environment: line in the lesson PLAN.md silences scripts for that numbered lesson', () => {
  const dir = labWs({
    'evidence/0003/run.sh': BYPASS, 'evidence/0003/PLAN.md': '# Plan\n\n## Revisions\nown environment: the lab has no Windows node\n',
    'evidence/0004/run.sh': BYPASS, 'evidence/0004/PLAN.md': 'own environment: needs a bare Docker daemon\n',
  });
  assert.deepEqual(labFindings(dir), []);
  // No reason, or a different NNNN: still warns.
  writeFileSync(join(dir, 'evidence/0004/PLAN.md'), 'own environment:\nnext line\n');
  assert.equal(labFindings(dir).length, 1);
  writeFileSync(join(dir, 'evidence/0004/PLAN.md'), 'own environment: x\n');
  rmSync(join(dir, 'evidence/0004/PLAN.md'));
  mkdirSync(join(dir, 'evidence/0005'), { recursive: true });
  writeFileSync(join(dir, 'evidence/0005/PLAN.md'), 'own environment: x\n');
  assert.equal(labFindings(dir).length, 1);
});

test('WARN_LAB_BYPASSED: an own environment note leaves another lesson subject to the binding', (t) => {
  const dir = labWs({
    'evidence/0003/run.sh': BYPASS, 'evidence/0003/PLAN.md': 'own environment: reason\n',
    'evidence/0004/run.sh': BYPASS,
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(labFindings(dir).map(({ file }) => file), ['evidence/0004/run.sh']);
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

test('WARN_LAB_BYPASSED: only .sh files under evidence/ are read', () => {
  const dir = labWs({ 'evidence/0003/run.txt': BYPASS, 'notes/run.sh': BYPASS });
  assert.deepEqual(labFindings(dir), []);
});

test('WARN_LAB_BYPASSED: a directory named x.sh is skipped, not read', () => {
  const dir = labWs({ 'evidence/0003/x.sh/run.sh': BYPASS });
  assert.deepEqual(labFindings(dir).map((f) => f.file), ['evidence/0003/x.sh/run.sh']);
});

test('missionFloor strips backticks from a known term', (t) => {
  const dir = labWs({ 'MISSION.md': '## Known terms\n- `Function`\n' });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(missionFloor(dir).knownTerms, new Set(['function']));
});

test('missionFloor ignores terms inside HTML comments', (t) => {
  const dir = labWs({ 'MISSION.md': '## New to me\n- Visible\n<!--\n- Hidden\n-->\n' });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(missionFloor(dir).newTerms, new Set(['visible']));
});

test('missionFloor distinguishes absent headings from headings with no bullets', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-mission-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mission = join(dir, 'MISSION.md');
  writeFileSync(mission, '## Known terms\nNo bullets here.\n');
  assert.deepEqual(missionFloor(dir), { knownTerms: new Set(), newTerms: null });
  writeFileSync(mission, '## New to me\nNo bullets here.\n');
  assert.deepEqual(missionFloor(dir), { knownTerms: null, newTerms: new Set() });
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

// Lint names a short page's scripts before the page is handed to the learner.
const ownScript = (dir) => lintWorkspace(dir, ctxFor(dir)).filter((finding) => finding.code === 'WARN_LESSON_OWN_SCRIPT').map((finding) => finding.message);
const OWN_SCRIPT_TAIL = '; read it before you show this page';
const addToPage = (dir, markup, rel = PAGE) => {
  const page = readFileSync(join(dir, rel), 'utf8');
  assert.ok(page.includes('</body>'));
  writeFileSync(join(dir, rel), page.replace('</body>', `${markup}\n</body>`));
};

test('teach lint warns on a short.js in the workspace that is not the plugin\'s shipped copy, and not on the shipped copy', (t) => {
  const dir = shortWorkspace(t);
  assert.deepEqual(ownScript(dir), [], 'data blocks and a script file the workspace does not hold are not flagged');
  mkdirSync(join(dir, 'assets'), { recursive: true });
  const shipped = readFileSync(join(REPO_ROOT, 'skills', 'research-teach', 'assets', 'short.js'));
  writeFileSync(join(dir, 'assets', 'short.js'), shipped);
  assert.deepEqual(ownScript(dir), []);
  writeFileSync(join(dir, 'assets', 'short.js'), shipped + '\n// changed\n');
  assert.deepEqual(ownScript(dir), [`script ../assets/short.js is not the plugin's shipped copy${OWN_SCRIPT_TAIL}`]);
});

test('teach lint warns on an inline script and on a script loaded from another address', (t) => {
  const dir = shortWorkspace(t);
  addToPage(dir, '<script>fetch("/lab/run")</script>\n<script type="module" src="https://x.example/a.js"></script>');
  assert.deepEqual(ownScript(dir), [
    `an inline script${OWN_SCRIPT_TAIL}`,
    `script https://x.example/a.js is loaded from another address${OWN_SCRIPT_TAIL}`,
  ]);
});

test('teach lint warns on event-handler attributes in a lesson page', (t) => {
  const dir = shortWorkspace(t);
  addToPage(dir, '<p onclick="go()" title="an onload= in a value is not one">x</p>\n<img src="x.png" alt="" onerror="go()">');
  assert.deepEqual(ownScript(dir), [`2 event-handler attribute(s), the first onclick on <p>${OWN_SCRIPT_TAIL}`]);
});

for (const [what, markup, expected] of [
  ['an older JavaScript type value', '<script type="text/x-javascript">go()</script>', ['an inline script']],
  ['a base element', '<base href="https://x.example/">', ['a <base> element, which changes where the page loads its scripts from']],
  ['a javascript: address', '<a href=" javascript:go()">x</a>', ['1 javascript: address(es), the first href on <a>']],
  ['an iframe with srcdoc', '<iframe srcdoc="&lt;script&gt;go()&lt;/script&gt;"></iframe>', ['an <iframe> with srcdoc, whose markup can hold a script']],
]) {
  test(`teach lint warns on ${what} in a lesson page`, (t) => {
    const dir = shortWorkspace(t);
    addToPage(dir, markup);
    assert.deepEqual(ownScript(dir), expected.map((message) => message + OWN_SCRIPT_TAIL));
  });
}

test('teach lint names a script path that leaves the workspace whether or not a file is there, and names a repeated script once', (t) => {
  const dir = shortWorkspace(t);
  const outside = mkdtempSync(join(tmpdir(), 'rv-lesson-outside-'));
  const there = '../assets/%2e%2e/%2e%2e/' + outside.split('/').pop() + '/there.js';
  const absent = '../assets/%2e%2e/%2e%2e/' + outside.split('/').pop() + '/absent.js';
  writeFileSync(join(outside, 'there.js'), 'x');
  addToPage(dir, `<script src="${there}"></script>\n<script src="${absent}"></script>\n<script src="${there}"></script>`);
  assert.deepEqual(ownScript(dir), [there, absent].map((src) => `script ${src} is not the plugin's shipped copy${OWN_SCRIPT_TAIL}`));
});

test('teach lint names a workspace script that is a link to a place outside, whether or not a file is there', (t) => {
  const dir = shortWorkspace(t);
  const outside = mkdtempSync(join(tmpdir(), 'rv-lesson-outside-'));
  writeFileSync(join(outside, 'there.js'), 'x');
  mkdirSync(join(dir, 'assets'), { recursive: true });
  symlinkSync(join(outside, 'there.js'), join(dir, 'assets', 'l1.js'));
  symlinkSync(join(outside, 'absent.js'), join(dir, 'assets', 'l2.js'));
  addToPage(dir, '<script src="../assets/l1.js"></script>\n<script src="../assets/l2.js"></script>');
  assert.deepEqual(ownScript(dir), ['../assets/l1.js', '../assets/l2.js'].map((src) => `script ${src} is not the plugin's shipped copy${OWN_SCRIPT_TAIL}`));
});

test('teach lint names one script once when a page repeats it with different query strings or spellings of its path', (t) => {
  const dir = shortWorkspace(t);
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'assets', 'own.js'), 'x');
  addToPage(dir, ['../assets/own.js?1', '../assets/own.js?2', '../assets/./own.js', '../assets/x/../own.js'].map((src) => `<script src="${src}"></script>`).join('\n'));
  assert.deepEqual(ownScript(dir), [`script ../assets/own.js is not the plugin's shipped copy${OWN_SCRIPT_TAIL}`]);
});

test('teach lint warns on a javascript: address written with character references, a tab or an object element', (t) => {
  const dir = shortWorkspace(t);
  addToPage(dir, '<a href="&#106;avascript:go()">a</a>\n<a href="java&#x09;script:go()">b</a>\n<a href="java\tscript:go()">c</a>\n<object data="javascript:go()"></object>');
  assert.deepEqual(ownScript(dir), [`4 javascript: address(es), the first href on <a>${OWN_SCRIPT_TAIL}`]);
});


test('the course secret scan names a token shape in README.md', (t) => {
  const ws = secretWorkspace(t);
  writeFileSync(join(ws, 'README.md'), '# Workspace\n\n' + EXAMPLE_KEY + '\n');
  assert.deepEqual(lintSecrets(ws).filter(({ code }) => code === 'LESSON_SECRET'), [secretFinding('README.md', 3)]);
});

test('a record may name a lesson moved to parked/ under its original name', (t) => {
  const ws = labWs({
    'parked/0001-old.html': '<title>Old</title>',
    'learning-records/0001-record.md': '---\ntype: learning-record\ntitle: Record\nstatus: active\nkind: understanding\ndate: 2026-01-01\nlesson: 0001-old\n---\n',
  });
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  assert.deepEqual(lintStore(ws, ctxFor(ws)), []);
});

test('a record whose lesson remains only in lessons/ has a dangling reference', (t) => {
  const ws = labWs({
    'lessons/0001-old.html': '<title>Old</title>',
    'learning-records/0001-record.md': '---\ntype: learning-record\ntitle: Record\nstatus: active\nkind: understanding\ndate: 2026-01-01\nlesson: 0001-old\n---\n',
  });
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  assert.deepEqual(lintStore(ws, ctxFor(ws)), [
    { code: 'DANGLING_REF', file: 'learning-records/0001-record.md', message: 'lesson -> missing id 0001-old', warning: false },
  ]);
});

const UNKNOWN_COMMIT = 'a'.repeat(40);
const CODE_PATH = 'program.txt';
const BASE_CODE = 'keep this\nand this\n';

function codeFixture(t) {
  const root = shortWorkspace(t);
  const ws = join(root, 'workspace');
  mkdirSync(ws);
  for (const dir of ['short', 'assets']) renameSync(join(root, dir), join(ws, dir));
  const git = (...args) => runGit(args, { cwd: root, repositoryFromPath: true, timeout: 10000 }).trim();
  git('init', '--quiet', '--object-format=sha1');
  const file = join(root, CODE_PATH);
  const commit = (text, parent) => {
    if (text === null) rmSync(file);
    else writeFileSync(file, text);
    git('add', '--all', '--', CODE_PATH);
    const tree = git('write-tree');
    const id = git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org',
      'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'Fixture');
    git('update-ref', 'HEAD', id);
    return id;
  };
  const cite = (text) => addToPage(ws, `<p><code>${text}</code></p>`);
  const inspect = (context = {}) => lintWorkspace(ws, ctxFor(ws, context));
  const warnings = (context) => inspect(context).filter(({ code }) => code.startsWith('WARN_LESSON_CODE_'));
  return { root, ws, cite, commit, inspect, warnings };
}

const changedCode = (message) => ({ code: 'WARN_LESSON_CODE_CHANGED', file: PAGE, message, warning: true });
const uncheckedCode = (count, first) => ({ code: 'WARN_LESSON_CODE_UNCHECKED', file: PAGE, warning: true,
  message: `${count} code citation(s) could not be compared in the repository of this workspace, the first ${first}` });

test('teach lint keeps an unmoved code citation quiet even with an uncommitted change', (t) => {
  const { root, cite, commit, warnings } = codeFixture(t);
  const base = commit(BASE_CODE);
  commit(BASE_CODE + 'a committed addition\n', base);
  writeFileSync(join(root, CODE_PATH), 'uncommitted text\n');
  cite(`program.txt:1-2@${base}`);
  assert.deepEqual(warnings(), []);
});

test('teach lint recognizes repository-relative code citations with full lowercase commits', (t) => {
  const { cite, warnings } = codeFixture(t);
  cite(`program.txt:1@${UNKNOWN_COMMIT}`);
  cite(`/absolute/program.txt:1@${UNKNOWN_COMMIT}`);
  cite(`prefix:program.txt:1@${UNKNOWN_COMMIT}`);
  cite(`program.txt:2@${UNKNOWN_COMMIT.toUpperCase()}`);
  cite('program.txt:3@aaaaaaaaaaaa');
  assert.deepEqual(warnings(), [uncheckedCode(1, 'program.txt:1-1@aaaaaaaaaaaa')]);
});

test('teach lint reports the new range of a moved code citation', (t) => {
  const { cite, commit, warnings } = codeFixture(t);
  const base = commit(BASE_CODE);
  commit('one new line\n' + BASE_CODE, base);
  cite(`program.txt:1-2@${base}`);
  assert.deepEqual(warnings(), [changedCode(`program.txt:1-2@${base.slice(0, 12)}: the lines now stand at 2-3`)]);
});

test('teach lint warns when the lines of a code citation changed', (t) => {
  const { cite, commit, warnings } = codeFixture(t);
  const base = commit(BASE_CODE);
  commit('different text\n', base);
  cite(`program.txt:1@${base}`);
  assert.deepEqual(warnings(), [changedCode(`program.txt:1-1@${base.slice(0, 12)}: the lines have changed since that commit`)]);
});

test('teach lint reports a code citation whose file is absent at HEAD', (t) => {
  const { cite, commit, warnings } = codeFixture(t);
  const base = commit(BASE_CODE);
  commit(null, base);
  cite(`program.txt:1@${base}`);
  assert.deepEqual(warnings(), [changedCode(`program.txt:1-1@${base.slice(0, 12)}: the last commit has no such file`)]);
});

test('teach lint aggregates unavailable code ranges for a page', (t) => {
  const { cite, commit, warnings } = codeFixture(t);
  const base = commit(BASE_CODE);
  cite(`program.txt:1-9@${base}`);
  cite(`program.txt:8@${base}`);
  assert.deepEqual(warnings(), [uncheckedCode(2, `program.txt:1-9@${base.slice(0, 12)}`)]);
});

test('teach lint reports a code citation with an unknown commit as unchecked', (t) => {
  const { cite, commit, warnings } = codeFixture(t);
  commit(BASE_CODE);
  cite(`program.txt:1@${UNKNOWN_COMMIT}`);
  assert.deepEqual(warnings(), [uncheckedCode(1, 'program.txt:1-1@aaaaaaaaaaaa')]);
});

test('teach lint reports an unchecked code citation in a repository without a commit', (t) => {
  const { cite, warnings } = codeFixture(t);
  cite(`program.txt:1@${UNKNOWN_COMMIT}`);
  assert.deepEqual(warnings(), [uncheckedCode(1, 'program.txt:1-1@aaaaaaaaaaaa')]);
});

test('teach lint leaves a code citation unchecked when the Git tree lookup fails', (t) => {
  const { cite, commit, warnings } = codeFixture(t);
  const base = commit(BASE_CODE);
  commit(null, base);
  cite(`program.txt:1@${base}`);
  let calls = 0;
  observeGit((work) => {
    if (++calls === 3) throw new Error('simulated ls-tree failure');
    return work();
  });
  try {
    assert.deepEqual(warnings(), [uncheckedCode(1, `program.txt:1-1@${base.slice(0, 12)}`)]);
    assert.equal(calls, 3);
  } finally { observeGit(undefined); }
});

test('teach lint gives one warning for a code citation repeated on a page', (t) => {
  const { cite, commit, warnings } = codeFixture(t);
  const base = commit(BASE_CODE);
  commit('different text\n', base);
  for (let repeat = 0; repeat < 2; repeat++) cite(`program.txt:1@${base}`);
  assert.deepEqual(warnings(), [changedCode(`program.txt:1-1@${base.slice(0, 12)}: the lines have changed since that commit`)]);
});

test('teach lint names the entry that gave a step its code citation', (t) => {
  const { root, commit, warnings } = codeFixture(t);
  const base = commit(BASE_CODE);
  commit('different text\n', base);
  const vaultPath = join(root, 'vault');
  const id = put(vaultPath, 'note', '2026-01-01-example-source', {}, `# Evidence\n\nprogram.txt:1@${base}\n`);
  assert.deepEqual(warnings({ vaultPath, entries: [{ id, type: 'note' }] }), [
    changedCode(`program.txt:1-1@${base.slice(0, 12)} (in 2026-01-01-example-source): the lines have changed since that commit`),
  ]);
});

test('teach lint starts no code comparison for an oversized short page', (t) => {
  const { ws, cite, inspect } = codeFixture(t);
  cite(`program.txt:1@${UNKNOWN_COMMIT}`);
  truncateSync(join(ws, PAGE), 64 * 1024 + 1);
  let calls = 0;
  observeGit((work) => { calls++; return work(); });
  try {
    const findings = inspect();
    assert.equal(calls, 0);
    assert.ok(findings.some(({ code }) => code === 'SHORT_LESSON_WORDS'));
  } finally { observeGit(undefined); }
});
