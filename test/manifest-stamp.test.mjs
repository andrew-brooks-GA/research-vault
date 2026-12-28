import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { advisoryManifest, publishManifest, snapshotManifest } from '../bin/lib/manifest-stamp.ts';
import { fixVault, lintAndRebuild } from '../bin/lib/lintrules.ts';
import { tryWriterLock } from '../bin/lib/writer-lock.ts';
import { editStored, holdFacts, REPO_ROOT, testEnv, tmpVault, vaultSnapshot } from './helpers.mjs';

const ID = '2026-01-01-a';
const ENTRY = join('notes', ID + '.md');
const SECOND = join('notes', '2026-01-02-b.md');
const INDEX = '_index';
const STAMP = join(INDEX, 'manifest-stamp.json');
const MANIFEST = '.vault-manifest.json';
const OLD = 1_700_000_000_000_000_000n;
const oldFacts = () => ({ mtimeNs: OLD, ctimeNs: OLD, size: 9n, ino: 7n });
const future = () => new Date(Date.now() + 60_000);
const note = title => `---\ntitle: ${title}\ntype: note\nstatus: active\n---\n# x\n`;
const source = (title, more = '') => `---\ntitle: ${title}\ntype: source\nstatus: active\n${more}---\n# ${title}\n`;
const hash = text => 'sha256:' + createHash('sha256').update(text).digest('hex');
const json = path => JSON.parse(fs.readFileSync(path, 'utf8'));

function write(root, name, text) {
  const path = join(root, name);
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, text);
}

function fixture(t, files = { [ENTRY]: note('Real one') }) {
  const scratch = tmpVault('rv-manifest-stamp-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const vault = fs.realpathSync(scratch);
  assert.equal(vault, join(fs.realpathSync(tmpdir()), basename(scratch)));
  for (const [name, text] of Object.entries(files)) write(vault, name, text);
  return vault;
}

function publish(vault, now = new Date(), snapshot = snapshotManifest(vault, now)) {
  const lock = tryWriterLock(vault, 'stamp-test', now);
  assert.ok('held' in lock, JSON.stringify(lock));
  try { publishManifest(lock.held, snapshot); }
  finally { lock.release(); }
}

const titles = vault => advisoryManifest(vault).entries.map(entry => entry.title);
const mark = vault => editStored(vault, manifest => { manifest.entries[0].title = 'Stored'; });
function changeStamp(vault, changes) {
  const path = join(vault, STAMP);
  fs.writeFileSync(path, JSON.stringify({ ...json(path), ...changes }));
}

function patchFs(t, name, wrap) {
  const original = fs[name];
  fs[name] = wrap(original);
  syncBuiltinESMExports();
  const restore = () => {
    fs[name] = original;
    syncBuiltinESMExports();
  };
  t.after(restore);
  return restore;
}

test('F2-1 advisory lookup uses the stored manifest while the stamp holds', t => {
  const vault = fixture(t);
  publish(vault);
  mark(vault);
  assert.deepEqual(titles(vault), ['Stored']);
});

test('F2-2 advisory lookup uses the day of the read', t => {
  const vault = fixture(t);
  publish(vault);
  mark(vault);
  const manifest = advisoryManifest(vault, new Date('2031-05-06T07:08:09Z'));
  assert.equal(manifest.entries[0].title, 'Stored');
  assert.equal(manifest.generated, '2031-05-06');
});

test('F2-3 an old entry with only a changed ctimeNs is read again', t => {
  const vault = fixture(t);
  const facts = oldFacts();
  holdFacts(t, facts);
  publish(vault);
  mark(vault);
  assert.deepEqual(titles(vault), ['Stored']);
  write(vault, ENTRY, note('Real two'));
  facts.ctimeNs += 1n;
  assert.deepEqual(titles(vault), ['Real two']);
});

test('F2-4 an added entry appears in the advisory answer', t => {
  const vault = fixture(t);
  publish(vault, future());
  mark(vault);
  write(vault, SECOND, note('New'));
  assert.deepEqual(titles(vault), ['Real one', 'New']);
});

test('F2-5 a removed entry disappears from the advisory answer', t => {
  const vault = fixture(t, { [ENTRY]: note('Real one'), [SECOND]: note('Gone') });
  publish(vault, future());
  mark(vault);
  fs.unlinkSync(join(vault, SECOND));
  assert.deepEqual(titles(vault), ['Real one']);
});

test('F2-6 a recent entry with matching facts and changed text is read again', t => {
  const vault = fixture(t);
  const now = new Date();
  const timestamp = BigInt(now.getTime()) * 1_000_000n;
  holdFacts(t, { ...oldFacts(), mtimeNs: timestamp, ctimeNs: timestamp });
  publish(vault, now);
  mark(vault);
  assert.deepEqual(titles(vault), ['Stored']);
  write(vault, ENTRY, note('Real two'));
  assert.deepEqual(titles(vault), ['Real two']);
});

test('F2-7 an old entry changed during the build is read again', t => {
  const vault = fixture(t);
  const file = join(vault, ENTRY);
  const facts = oldFacts();
  holdFacts(t, facts);
  let read = false;
  const restore = patchFs(t, 'readFileSync', original => (path, ...options) => {
    const text = original(path, ...options);
    if (path === file && !read) {
      read = true;
      write(vault, ENTRY, note('Real two'));
      facts.ctimeNs += 1n;
    }
    return text;
  });
  const clock = new Date();
  const snapshot = snapshotManifest(vault, clock);
  restore();
  assert.equal(snapshot.manifest.entries[0].title, 'Real one');
  publish(vault, clock, snapshot);
  assert.deepEqual(titles(vault), ['Real two']);
});

test('F2-8 a slow file-system clock leaves the manifest without a stamp', t => {
  const vault = fixture(t);
  patchFs(t, 'statSync', original => (path, ...options) => {
    const stat = original(path, ...options);
    if (path === join(vault, MANIFEST)) {
      stat.mtimeMs -= 5000;
      stat.ctimeMs -= 5000;
    }
    return stat;
  });
  publish(vault);
  assert.equal(json(join(vault, MANIFEST)).entries[0].id, ID);
  assert.equal(fs.existsSync(join(vault, STAMP)), false);
});

test('F2-9 an old edit with unchanged facts is seen after publication or stamp removal', t => {
  const vault = fixture(t);
  holdFacts(t, oldFacts());
  publish(vault);
  write(vault, ENTRY, note('Real two'));
  assert.deepEqual(titles(vault), ['Real one']);
  publish(vault);
  assert.deepEqual(titles(vault), ['Real two']);
  write(vault, ENTRY, note('Real six'));
  assert.deepEqual(titles(vault), ['Real two']);
  fs.unlinkSync(join(vault, STAMP));
  assert.deepEqual(titles(vault), ['Real six']);
});

const canDenyRead = process.getuid?.() !== 0 && process.platform !== 'win32';
test('F2-10 an old entry unreadable to this user still raises ENTRY_READ', {
  skip: !canDenyRead && 'mode 0 does not deny reads to root or on Windows',
}, t => {
  const vault = fixture(t);
  const path = join(vault, ENTRY);
  holdFacts(t, oldFacts());
  publish(vault);
  mark(vault);
  assert.deepEqual(titles(vault), ['Stored']);
  const before = vaultSnapshot(vault);
  fs.chmodSync(path, 0);
  try { assert.throws(() => advisoryManifest(vault), { entryCode: 'ENTRY_READ', code: 'EACCES' }); }
  finally { fs.chmodSync(path, 0o600); }
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('F2-11 a transient failure of the parent reread prevents a stamp', t => {
  const parent = join('sources', '2026-01-01-p.md');
  const excerpt = join('sources', '2026-01-02-e.md');
  const vault = fixture(t, { [parent]: source('Parent'), [excerpt]: source('Excerpt', 'excerpt_of: 2026-01-01-p\n') });
  let reads = 0;
  const restore = patchFs(t, 'readFileSync', original => (path, ...options) => {
    if (path === join(vault, parent) && ++reads === 2) throw Object.assign(new Error('I/O failure'), { code: 'EIO' });
    return original(path, ...options);
  });
  const clock = new Date();
  const snapshot = snapshotManifest(vault, clock);
  restore();
  assert.equal(reads, 2);
  publish(vault, clock, snapshot);
  assert.match(json(join(vault, MANIFEST)).entries[1].excerpt_problem, /cannot be read/);
  assert.equal(fs.existsSync(join(vault, STAMP)), false);
  assert.doesNotMatch(advisoryManifest(vault).entries[1].excerpt_problem, /cannot be read/);
});

test('F2-12 an absent excerpt parent allows a stamp', t => {
  const vault = fixture(t, { 'sources/2026-01-02-e.md': source('Excerpt', 'excerpt_of: 2026-01-01-gone\n') });
  publish(vault);
  assert.equal(fs.existsSync(join(vault, STAMP)), true);
});

test('F2-13 a changed manifest is rebuilt when its hash differs', t => {
  const vault = fixture(t);
  publish(vault);
  const path = join(vault, MANIFEST);
  fs.writeFileSync(path, fs.readFileSync(path, 'utf8').replace('Real one', 'Changed!'));
  assert.deepEqual(titles(vault), ['Real one']);
});

for (const [number, name, change] of [
  ['14', 'another plugin version', { plugin: '0.0.0' }],
  ['15', 'another schema hash', { schema: hash('{}') }],
  ['16a', 'format 0', { format: 0 }],
  ['16b', 'format 1000', { format: 1000 }],
  ['16c', 'format "1"', { format: '1' }],
  ['16d', 'format 1', { format: 1, unverifiedSources: undefined, unverifiedHash: undefined }],
]) {
  test(`F2-${number} a stamp with ${name} falls back to entries`, t => {
    const vault = fixture(t);
    publish(vault);
    mark(vault);
    assert.deepEqual(titles(vault), ['Stored']);
    changeStamp(vault, change);
    const before = vaultSnapshot(vault);
    assert.deepEqual(titles(vault), ['Real one']);
    assert.deepEqual(vaultSnapshot(vault), before);
  });
}

test('a stamp whose list of unverified sources is not a list of strings is not used', t => {
  const vault = fixture(t);
  publish(vault, future());
  mark(vault);
  const unverifiedSources = [7];
  changeStamp(vault, { unverifiedSources, unverifiedHash: hash(JSON.stringify(unverifiedSources)) });
  const before = vaultSnapshot(vault);
  assert.deepEqual(titles(vault), ['Real one']);
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('a list of ids outside the manifest sources invalidates the stamp', t => {
  const vault = fixture(t);
  publish(vault, future());
  mark(vault);
  const unverifiedSources = [ID]; // In the manifest as a note.
  changeStamp(vault, { unverifiedSources, unverifiedHash: hash(JSON.stringify(unverifiedSources)) });
  const before = vaultSnapshot(vault);
  assert.deepEqual(titles(vault), ['Real one']);
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('an unverified source cannot disappear from the stored list unless the list hash holds', async t => {
  const { advisoryReading } = await import('../bin/lib/manifest-stamp.ts');
  const vault = fixture(t, { [join('sources', ID + '.md')]: source('Real one') });
  publish(vault, future());
  mark(vault);
  changeStamp(vault, { unverifiedSources: [] });
  const before = vaultSnapshot(vault);
  const result = advisoryReading(vault);
  assert.deepEqual(result.unverifiedSources, [ID]);
  assert.equal(result.manifest.entries[0].title, 'Real one');
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('an entry that this user may not read is refused although the list is stored', {
  skip: !canDenyRead && 'mode 0 does not deny reads to root or on Windows',
}, async t => {
  const { advisoryReading } = await import('../bin/lib/manifest-stamp.ts');
  const entry = join('sources', ID + '.md');
  const vault = fixture(t, { [entry]: source('Real one') });
  const path = join(vault, entry);
  holdFacts(t, oldFacts());
  publish(vault);
  assert.deepEqual(advisoryReading(vault).unverifiedSources, [ID]);
  const before = vaultSnapshot(vault);
  fs.chmodSync(path, 0);
  try { assert.throws(() => advisoryReading(vault), { entryCode: 'ENTRY_READ', code: 'EACCES' }); }
  finally { fs.chmodSync(path, 0o600); }
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('F2-17 a matching hash cannot make a malformed manifest usable', t => {
  const vault = fixture(t);
  publish(vault);
  const text = '{"entries":[{}]}';
  fs.writeFileSync(join(vault, MANIFEST), text);
  changeStamp(vault, { manifest: hash(text) });
  assert.deepEqual(titles(vault), ['Real one']);
});

test('F2-18a a stamp has the specified keys and tagged hashes', t => {
  const vault = fixture(t, { [ENTRY]: note('Old'), [SECOND]: note('New') });
  const recent = 1767398409000000000n;
  holdFacts(t, path => path.endsWith(SECOND)
    ? { mtimeNs: recent, ctimeNs: recent, size: 5n, ino: 6n }
    : { mtimeNs: 1n, ctimeNs: 2n, size: 3n, ino: 4n });
  publish(vault, new Date('2026-01-03T00:00:10Z'));
  const facts = `["notes${sep === '\\' ? '\\\\' : '/'}2026-01-01-a.md","1","2","3","4"]\n["notes${sep === '\\' ? '\\\\' : '/'}2026-01-02-b.md","1767398409000000000","1767398409000000000","5","6"]`;
  assert.deepEqual(json(join(vault, STAMP)), {
    format: 2,
    plugin: json(join(REPO_ROOT, 'package.json')).version,
    schema: hash(fs.readFileSync(join(REPO_ROOT, 'schema', 'frontmatter.schema.json'), 'utf8')),
    manifest: hash(fs.readFileSync(join(vault, MANIFEST), 'utf8')),
    since: '1767398407000000000',
    entries: hash(facts),
    recent: hash(hash('---\ntitle: New\ntype: note\nstatus: active\n---\n# x\n')),
    unverifiedSources: [],
    unverifiedHash: hash('[]'),
  });
  assert.equal(Object.hasOwn(json(join(vault, MANIFEST)), 'unverifiedSources'), false);
});

test('F2-18b a stamp for an empty vault hashes two empty strings', t => {
  const vault = fixture(t, {});
  publish(vault, new Date('2026-01-03T00:00:10Z'));
  const { entries, recent } = json(join(vault, STAMP));
  const empty = 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  assert.deepEqual([entries, recent], [empty, empty]);
});

for (const kind of ['folder', 'file']) {
  test(`F2-19 ${kind} link: publishing keeps outside names and bytes`, t => {
    const vault = fixture(t);
    const outside = fixture(t, { 'manifest-stamp.json': 'outside' });
    if (kind === 'folder') fs.symlinkSync(outside, join(vault, INDEX), 'junction');
    else {
      fs.mkdirSync(join(vault, INDEX));
      fs.symlinkSync(join(outside, 'manifest-stamp.json'), join(vault, STAMP), 'file');
    }
    const before = vaultSnapshot(outside);
    publish(vault);
    assert.equal(json(join(vault, MANIFEST)).entries[0].id, ID);
    assert.deepEqual(vaultSnapshot(outside), before);
  });
}

for (const [name, moved, directory] of [
  ['the index folder', INDEX, true],
  ['the stamp file', STAMP, false],
  ['the manifest file', MANIFEST, false],
]) {
  test(`F2-20 ${name} linked outside is skipped before reading`, t => {
    const vault = fixture(t);
    const outside = fixture(t, {});
    publish(vault);
    mark(vault);
    assert.deepEqual(titles(vault), ['Stored']);
    const from = join(vault, moved);
    const to = join(outside, 'moved');
    fs.renameSync(from, to);
    fs.symlinkSync(to, from, directory ? 'junction' : 'file');
    const before = vaultSnapshot(outside);
    const outsideReads = [];
    const restore = patchFs(t, 'readFileSync', original => (path, ...options) => {
      if (typeof path === 'string' && fs.existsSync(path)) {
        const resolved = fs.realpathSync(path);
        if (resolved.startsWith(outside + sep)) outsideReads.push(resolved);
      }
      return original(path, ...options);
    });
    const answer = titles(vault);
    restore();
    assert.deepEqual(answer, ['Real one']);
    assert.deepEqual(outsideReads, []);
    assert.deepEqual(vaultSnapshot(outside), before);
  });
}

test('F2-21 an index path that is a file does not stop manifest publication', t => {
  const vault = fixture(t);
  write(vault, INDEX, 'mine');
  publish(vault);
  assert.equal(fs.readFileSync(join(vault, INDEX), 'utf8'), 'mine');
  assert.equal(json(join(vault, MANIFEST)).entries[0].id, ID);
});

test('F2-22 advisory lookup without a stamp leaves all names and bytes alone', t => {
  const vault = fixture(t);
  const before = vaultSnapshot(vault);
  assert.deepEqual(titles(vault), ['Real one']);
  assert.deepEqual(vaultSnapshot(vault), before);
});

function runNode(vault, args) {
  // The child gets a resolved fixture path and an isolated environment.
  assert.equal(fs.realpathSync(vault), vault);
  const output = fs.mkdtempSync(join(tmpdir(), 'rv-stamp-output-'));
  try {
    const stdoutPath = join(output, 'stdout');
    const stderrPath = join(output, 'stderr');
    const stdoutFile = fs.openSync(stdoutPath, 'w');
    const stderrFile = fs.openSync(stderrPath, 'w');
    let result;
    try {
      result = spawnSync(process.execPath, args, {
        cwd: vault, env: testEnv(), timeout: 10_000, stdio: ['ignore', stdoutFile, stderrFile],
      });
    } finally {
      fs.closeSync(stdoutFile);
      fs.closeSync(stderrFile);
    }
    const stderr = fs.readFileSync(stderrPath, 'utf8');
    const diagnostic = `status=${result.status}, signal=${result.signal}, stderr=${stderr}, error=${result.error}`;
    assert.equal(result.status, 0, diagnostic);
    assert.equal(result.error, undefined, diagnostic);
    return { stdout: fs.readFileSync(stdoutPath, 'utf8'), stderr };
  } finally {
    fs.rmSync(output, { recursive: true, force: true });
  }
}

const cli = (vault, args) => runNode(vault, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), ...args, '--vault', vault]);

const questionnaire = '---\ntitle: Real one\ntype: question\ncreated: 2026-01-01\ndomain: [software-engineering]\nstage: raw\ntopics: [x]\nstatus: active\nrelated: []\nvolatility: slow\nverifications: []\nquestion: Why\nstate: open\n---\n# Real one\n';
for (const [number, name, args] of [
  ['23', 'verify --id', () => ['verify', '--id', ID, '--method', 'cross-referenced', '--result', 'confirmed']],
  ['24', 'capture --operation-id', vault => {
    write(vault, 'plan.json', JSON.stringify([{ type: 'question', title: 'Planned' }]));
    return ['capture', '--batch', join(vault, 'plan.json'), '--operation-id', 'key_one'];
  }],
  ['25', 'lint', () => ['lint']],
  ['26', 'manifest --rebuild', () => ['manifest', '--rebuild']],
]) {
  test(`F2-${number} the stamp left by ${name} holds`, { timeout: 20_000 }, t => {
    const vault = fixture(t, { [join('questions', ID + '.md')]: questionnaire });
    cli(vault, args(vault));
    mark(vault);
    assert.equal(advisoryManifest(vault).entries.find(entry => entry.id === ID)?.title, 'Stored');
  });
}

test('the stamp that lint --fix leaves holds when the fix pass was the reading', { timeout: 20_000 }, t => {
  const vault = fixture(t, { [join('questions', ID + '.md')]: questionnaire });
  const result = cli(vault, ['lint', '--fix']);
  assert.match(result.stdout, /^fixed 0 file/);
  mark(vault);
  assert.deepEqual(titles(vault), ['Stored']);
});

test('an entry that changes after lint --fix has read it is not served from the stored manifest', t => {
  const entry = join('questions', ID + '.md');
  const vault = fixture(t, { [entry]: questionnaire });
  const path = join(vault, entry);
  const now = future();
  const lock = tryWriterLock(vault, 'stamp-test', now);
  assert.ok('held' in lock, JSON.stringify(lock));
  let changed = false;
  const restore = patchFs(t, 'readFileSync', original => (file, ...args) => {
    const text = original(file, ...args);
    if (file === path && !changed) {
      changed = true;
      fs.writeFileSync(path, text.toString().replace('title: Real one', 'title: New title with a different length'));
    }
    return text;
  });
  try {
    const { fixed, reading } = fixVault(lock.held, REPO_ROOT, { now });
    assert.equal(fixed, 0);
    assert.deepEqual(lintAndRebuild(lock.held, { now, reading }).violations, []);
  } finally {
    restore();
    lock.release();
  }
  assert.equal(json(join(vault, MANIFEST)).entries[0].title, 'Real one');
  assert.deepEqual(titles(vault), ['New title with a different length']);
});

test('F2-27 a same-size in-place edit on disk is seen by advisory lookup', t => {
  const vault = fixture(t);
  publish(vault);
  mark(vault);
  assert.deepEqual(titles(vault), ['Stored']);
  const path = join(vault, ENTRY);
  const before = fs.statSync(path);
  fs.writeFileSync(path, note('Real two'));
  const after = fs.statSync(path);
  assert.equal(after.ino, before.ino);
  assert.equal(after.size, before.size);
  assert.deepEqual(titles(vault), ['Real two']);
});

test('F2-28 invalid stamps leave related output unchanged and advisory lookup quiet', { timeout: 90_000 }, t => {
  const vault = fixture(t);
  const related = () => cli(vault, ['related', ID]);
  const plain = related();
  assert.equal(plain.stderr, '');
  for (const change of [{ format: 1000 }, { plugin: 'different' }, { entries: 'different' },
    { recent: 'different' }, { manifest: 'different' }, null]) {
    publish(vault);
    mark(vault);
    if (change) changeStamp(vault, change);
    else fs.writeFileSync(join(vault, STAMP), '{');
    const moduleUrl = pathToFileURL(join(REPO_ROOT, 'bin', 'lib', 'manifest-stamp.ts')).href;
    const advisory = runNode(vault, ['--input-type=module', '--eval',
      `import { advisoryManifest } from ${JSON.stringify(moduleUrl)};
      const titles = advisoryManifest(process.argv[1]).entries.map(entry => entry.title);
      process.stdout.write(JSON.stringify(titles));`, vault]);
    assert.equal(advisory.stdout, '["Real one"]');
    assert.equal(advisory.stderr, '');
    const invalid = related();
    assert.equal(invalid.stdout, plain.stdout);
    assert.equal(invalid.stderr, '');
  }
});
