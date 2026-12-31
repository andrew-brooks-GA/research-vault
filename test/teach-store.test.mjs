import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT, vaultSnapshot } from './helpers.mjs';
import { loadTeachSchema } from '../bin/lib/schema.ts';
import { parseFrontmatter } from '../bin/lib/frontmatter.ts';
import { validateEntry, nextRecordId, writeRecord, supersedeRecord, teachIndex, fixRecordFrontmatter } from '../bin/lib/teach.ts';

const FIX = join(REPO_ROOT, 'test', 'fixtures', 'teach');
const schema = loadTeachSchema(REPO_ROOT);
const ws = () => mkdtempSync(join(tmpdir(), 'rv-teach-'));
const NOW = new Date('2026-10-26T12:34:56Z');
test('validateEntry uses a list type as a property key for required fields', () => {
  const findings = validateEntry({ type: ['learning-record'], kind: 'understanding' }, schema);
  assert.deepEqual(findings, [
    { code: 'MISSING_REQUIRED', message: 'missing required field: title' },
    { code: 'MISSING_REQUIRED', message: 'missing required field: date' },
    { code: 'MISSING_REQUIRED', message: 'missing required field: status' },
    { code: 'ENUM_TYPE', message: 'unknown type: learning-record' },
  ]);
});

test('loadTeachSchema returns field lists and taxonomy', () => {
  assert.deepEqual(schema.common, ['title', 'type', 'date']);
  assert.deepEqual(schema.by_type['learning-record'], ['status', 'superseded_by', 'lesson', 'kind']);
  assert.deepEqual(schema.required_by_type['learning-record'], ['title', 'type', 'date', 'status', 'kind']);
  assert.deepEqual(schema.edge_fields, { backlink: [], reference_only: ['superseded_by', 'lesson'] });
  assert.deepEqual(schema.derived_forbidden, ['score', 'evidence', 'last_verified']);
  assert.deepEqual(schema.taxonomy.status, ['active', 'superseded']);
  assert.deepEqual(schema.taxonomy.kind, ['understanding', 'prior-knowledge', 'misconception', 'mission-shift']);
  assert.deepEqual(schema.taxonomy.type_folder, { 'learning-record': 'learning-records' });
});

test('validateEntry reports missing required, bad enum and stored derived fields', () => {
  const good = { title: 't', type: 'learning-record', date: '2026-10-01', status: 'active', kind: 'understanding' };
  assert.deepEqual(validateEntry(good, schema), []);
  const msgs = validateEntry({ type: 'learning-record', date: '2026-10-01', status: 'done', kind: 'guess', score: 3, evidence: [] }, schema).map(({ message }) => message);
  assert.ok(msgs.includes('missing required field: title'), msgs.join('|'));
  assert.ok(msgs.includes('unknown status: done'), msgs.join('|'));
  assert.ok(msgs.includes('unknown kind: guess'), msgs.join('|'));
  assert.ok(msgs.includes('stored derived field: score'), msgs.join('|'));
  assert.ok(msgs.includes('stored derived field: evidence'), msgs.join('|'));
  assert.ok(validateEntry({ type: 'note' }, schema).some(({ message }) => message === 'unknown type: note'));
});

test('validateEntry attaches MISSING_REQUIRED to the missing field message', () => {
  assert.deepEqual(validateEntry({}, schema), [{ code: 'MISSING_REQUIRED', message: 'missing required field: type' }]);
});

test('validateEntry attaches the field-specific enum codes to the unknown value messages', () => {
  assert.deepEqual(validateEntry({ type: 'note', status: 'done', kind: 'guess' }, schema), [
    { code: 'ENUM_STATUS', message: 'unknown status: done' },
    { code: 'ENUM_KIND', message: 'unknown kind: guess' },
    { code: 'ENUM_TYPE', message: 'unknown type: note' },
  ]);
});

test('validateEntry attaches STORED_DERIVED to the stored field message', () => {
  const data = { title: 'Record', type: 'learning-record', date: '2026-10-01', status: 'active', kind: 'understanding', score: 1 };
  assert.deepEqual(validateEntry(data, schema), [{ code: 'STORED_DERIVED', message: 'stored derived field: score' }]);
});

test('writeRecord numbers sequentially and writes valid frontmatter', () => {
  const dir = ws();
  assert.equal(nextRecordId(dir, 'tls-basics'), '0001-tls-basics');
  const a = writeRecord(dir, { title: 'TLS basics', kind: 'understanding', now: NOW }, schema);
  assert.equal(a.id, '0001-tls-basics');
  const b = writeRecord(dir, { title: 'SNI routing', kind: 'misconception', lesson: '0002-sni', body: 'Learner thought X.', now: NOW }, schema);
  assert.equal(b.id, '0002-sni-routing');
  writeFileSync(join(dir, 'learning-records', '0009-gap.md'), '---\ntitle: g\n---\n');
  assert.equal(nextRecordId(dir, 'next'), '0010-next');
  const text = readFileSync(b.path, 'utf8');
  assert.equal(text, '---\ntitle: SNI routing\ntype: learning-record\ndate: 2026-10-26\nstatus: active\nlesson: 0002-sni\nkind: misconception\n---\n# SNI routing\n\nLearner thought X.\n');
  assert.deepEqual(validateEntry(parseFrontmatter(text).data, schema), []);
  assert.throws(() => writeRecord(dir, { title: 'x', kind: 'guess', now: NOW }, schema), /unknown kind: guess/);
  assert.deepEqual(readdirSync(join(dir, 'learning-records')).sort(), ['0001-tls-basics.md', '0002-sni-routing.md', '0009-gap.md']);
});

test('supersedeRecord sets status and superseded_by and appends the reason; refuses an unknown id', () => {
  const dir = ws();
  const old = writeRecord(dir, { title: 'Old view', kind: 'understanding', now: NOW }, schema);
  const neu = writeRecord(dir, { title: 'New view', kind: 'understanding', now: NOW }, schema);
  const before = readFileSync(old.path, 'utf8');
  assert.throws(() => supersedeRecord(dir, old.id, '0099-missing', 'r', schema), /0099-missing/);
  assert.throws(() => supersedeRecord(dir, '0098-missing', neu.id, 'r', schema), /0098-missing/);
  assert.equal(readFileSync(old.path, 'utf8'), before);
  supersedeRecord(dir, old.id, neu.id, 'probe showed otherwise', schema);
  const { data, body } = parseFrontmatter(readFileSync(old.path, 'utf8'));
  assert.equal(data.status, 'superseded');
  assert.equal(data.superseded_by, neu.id);
  assert.ok(body.endsWith(`\nSuperseded by ${neu.id}: probe showed otherwise\n`), body);
  assert.ok(readFileSync(old.path, 'utf8').startsWith('---\ntitle: Old view\ntype: learning-record\ndate: 2026-10-26\nstatus: superseded\nsuperseded_by: 0002-new-view\nkind: understanding\n---\n'));
  const c = writeRecord(dir, { title: 'Third', kind: 'understanding', now: NOW }, schema);
  supersedeRecord(dir, neu.id, c.id, '', schema);
  assert.ok(parseFrontmatter(readFileSync(neu.path, 'utf8')).body.endsWith(`\nSuperseded by ${c.id}.\n`));
});

test('fixRecordFrontmatter migrates LR-NNNN supersession and is idempotent', () => {
  const dir = ws();
  const lr = join(dir, 'learning-records');
  mkdirSync(lr, { recursive: true });
  writeFileSync(join(lr, '0001-old-view.md'), '# Old view\n\nTLS ends at the gateway.\n\nStatus: superseded by LR-0002\n');
  writeFileSync(join(lr, '0002-new-view.md'), '# New view\n\nTLS passes through.\n');
  writeFileSync(join(lr, '0003-dangling.md'), 'No heading here.\n\nStatus: superseded by LR-0042\n');
  const mtime = new Date('2026-09-01T23:30:00Z');
  for (const f of readdirSync(lr)) utimesSync(join(lr, f), mtime, mtime);
  const valid = writeRecord(dir, { title: 'Already fine', kind: 'understanding', now: NOW }, schema);
  const validBytes = readFileSync(valid.path, 'utf8');

  const first = readdirSync(lr).sort().map((f) => fixRecordFrontmatter(dir, f, NOW));
  assert.deepEqual(first, [true, true, true, false]);
  const snap = Object.fromEntries(readdirSync(lr).map((f) => [f, readFileSync(join(lr, f), 'utf8')]));
  assert.equal(snap['0004-already-fine.md'], validBytes);

  const one = parseFrontmatter(snap['0001-old-view.md']);
  assert.deepEqual(one.data, { title: 'Old view', type: 'learning-record', date: '2026-09-01', status: 'superseded', superseded_by: '0002-new-view', kind: 'understanding' });
  assert.ok(one.body.includes('Status: superseded by LR-0002'), 'old line kept in the body');
  assert.deepEqual(parseFrontmatter(snap['0002-new-view.md']).data,
    { title: 'New view', type: 'learning-record', date: '2026-09-01', status: 'active', kind: 'understanding' });
  assert.deepEqual(parseFrontmatter(snap['0003-dangling.md']).data,
    { title: 'dangling', type: 'learning-record', date: '2026-09-01', status: 'active', kind: 'understanding' });
  for (const t of Object.values(snap)) assert.deepEqual(validateEntry(parseFrontmatter(t).data, schema), []);

  const second = readdirSync(lr).sort().map((f) => fixRecordFrontmatter(dir, f, NOW));
  const changed = readdirSync(lr).filter((f) => readFileSync(join(lr, f), 'utf8') !== snap[f]).length;
  console.log(`--fix second run: ${second.filter(Boolean).length} reported changed, ${changed} file(s) differ`);
  assert.deepEqual(second, [false, false, false, false]);
  assert.equal(changed, 0);
});

test('fixRecordFrontmatter migrates frontmatter that has only the old Status line', () => {
  const dir = ws();
  cpSync(join(FIX, 'learning-records'), join(dir, 'learning-records'), { recursive: true });
  const lr = join(dir, 'learning-records');
  // A lowercase status pointing at a record that does not exist stays active.
  writeFileSync(join(lr, '0004-dangling-fm.md'), '---\ntitle: Kept title\nstatus: superseded by LR-0099\n---\nbody\n');
  const knownBytes = readFileSync(join(lr, '0001-known.md'), 'utf8');
  const files = readdirSync(lr).sort();
  const first = files.map((f) => fixRecordFrontmatter(dir, f, NOW));
  console.log(`--fix first run: ${files.map((f, i) => `${f}=${first[i]}`).join(' ')}`);
  assert.deepEqual(first, [false, true, true, true]);
  assert.equal(readFileSync(join(lr, '0001-known.md'), 'utf8'), knownBytes);
  const fm = parseFrontmatter(readFileSync(join(lr, '0003-legacy-frontmatter.md'), 'utf8'));
  const { date, ...rest } = fm.data;
  assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(rest, { title: 'Legacy with frontmatter', type: 'learning-record', status: 'superseded', superseded_by: '0001-known', kind: 'understanding' });
  assert.equal(fm.body, '# Legacy with frontmatter\n\nbody\n');
  const dangling = parseFrontmatter(readFileSync(join(lr, '0004-dangling-fm.md'), 'utf8')).data;
  assert.equal(dangling.title, 'Kept title');
  assert.equal(dangling.status, 'active');
  assert.ok(!('superseded_by' in dangling) && !('Status' in dangling));
  for (const f of files) assert.deepEqual(validateEntry(parseFrontmatter(readFileSync(join(lr, f), 'utf8')).data, schema), [], f);

  const snap = Object.fromEntries(files.map((f) => [f, readFileSync(join(lr, f), 'utf8')]));
  const second = files.map((f) => fixRecordFrontmatter(dir, f, NOW));
  const changed = files.filter((f) => readFileSync(join(lr, f), 'utf8') !== snap[f]).length;
  console.log(`--fix second run: ${second.filter(Boolean).length} reported changed, ${changed} file(s) differ`);
  assert.deepEqual(second, [false, false, false, false]);
  assert.equal(changed, 0);
});

test('teachIndex uses the record filename when frontmatter has a different id', (t) => {
  const dir = ws();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'learning-records'));
  writeFileSync(join(dir, 'learning-records', '0001-note.md'),
    '---\ntype: learning-record\nid: bad\ntitle: Note\ndate: 2026-10-26\nstatus: active\nkind: understanding\n---\n');
  const rows = teachIndex(dir).records;
  assert.deepEqual(rows, [{
    id: '0001-note', type: 'learning-record', title: 'Note', date: '2026-10-26', status: 'active', kind: 'understanding',
  }]);
  assert.equal(Object.keys(rows[0])[0], 'id');
});

test('teachIndex leaves an old attempt out of the record index and preserves its bytes', (t) => {
  const dir = ws();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'MISSION.md'), '## Success looks like\n- Explain routing\n');
  mkdirSync(join(dir, 'attempts'));
  writeRecord(dir, { title: 'Routing', kind: 'understanding', now: NOW }, schema);
  writeFileSync(join(dir, 'attempts/a-20261026-123456-0001.md'),
    '---\ntype: attempt\ndate: 2026-10-26\nlesson: 0001-routing\ntotal: 1\nwrong: [0]\nrecords: [0001-routing]\n---\n');
  const before = vaultSnapshot(dir);
  assert.deepEqual(teachIndex(dir), {
    criteria: ['Explain routing'],
    records: [{ id: '0001-routing', title: 'Routing', type: 'learning-record', date: '2026-10-26', status: 'active', kind: 'understanding' }],
  });
  assert.deepEqual(vaultSnapshot(dir), before);
});

test('the teaching package omits the four retired assets', () => {
  const shipped = readdirSync(join(REPO_ROOT, 'skills/research-teach/assets'));
  assert.deepEqual(shipped.filter((name) => ['lesson.css', 'quiz.js', 'quiz.d.ts', 'reading.html'].includes(name)), []);
});
