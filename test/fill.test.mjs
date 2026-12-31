import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, statSync, readdirSync, readFileSync, writeFileSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { basename, join } from 'node:path';
import { EventEmitter } from 'node:events';
import { REPO_ROOT, testEnv, tmpVault, put, captureCommandOutput, vaultSnapshot } from './helpers.mjs';
import { run as captureRun } from '../bin/commands/capture.ts';
import { fillSource } from '../bin/lib/fill.ts';
import { htmlToText, mdToText, extractText } from '../bin/lib/extract.ts';
import { fetchSource, rawFileUrl } from '../bin/lib/fetchsource.ts';
import { readEntry } from '../bin/lib/fsutil.ts';
import { buildManifest } from '../bin/lib/manifest.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';
import { sha256Tagged } from '../bin/lib/hash.ts';
import { lintVault } from '../bin/lib/lintrules.ts';

const NOW = { now: '2026-06-12', ackDataEgress: true };
const SENT = 'The fixture page says the flag reads <code>one</code> file &mdash; and it&rsquo;s stable. ';
const PAGE = Buffer.from(`<html><head><title>T</title><script>var x = "<p>no</p>";</script></head><body><p>${SENT.repeat(4)}</p><pre>a\n  b</pre></body></html>`);
const page = (body = PAGE) => async () => ({ status: 200, hash: sha256Tagged(body), body });
const src = (dir, id, extra = {}, body) => put(dir, 'source', id, { source_type: 'article', source_url: 'https://example.org/p', ...extra }, body);
const entry = (dir, id) => readEntry(join(dir, 'sources', `${id}.md`));
const raw = (dir, id) => readFileSync(join(dir, 'sources', `${id}.md`), 'utf8');

test('capture --fill refuses to fetch an unlabelled MCP source and preserves the vault', async t => {
  const vault = tmpVault();
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const id = src(vault, '2026-01-01-item', { captured_via: 'mcp:messages' });
  mkdirSync(join(vault, '.capture-operations'));
  const before = vaultSnapshot(vault);
  const output = captureCommandOutput(t);
  const fetch = t.mock.fn(page());
  assert.equal(await captureRun({ vault, fill: id, json: true, 'ack-data-egress': true, fetch }), 1);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(JSON.parse(output.stdout), { id, result: 'refused', reason: 'read through the MCP server messages; read it there and run verify' });
  assert.deepEqual(vaultSnapshot(vault), before);
});

test('extract: a sentence over a code element is one line, pre is kept, entities are decoded, script is dropped, gzip and charset are read', () => {
  const text = extractText(PAGE);
  assert.ok(text.split('\n').some(l => l.includes('the flag reads one file — and it’s stable.')), text);
  assert.ok(text.includes('a\n  b'), 'pre keeps its lines');
  assert.ok(!text.includes('no'), 'script is dropped');
  assert.equal(extractText(gzipSync(PAGE)), text);
  assert.equal(extractText(Buffer.from([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e, 0x3c, 0x6d, 0x65, 0x74, 0x61, 0x20, 0x63, 0x68, 0x61, 0x72, 0x73, 0x65, 0x74, 0x3d, 0x22, 0x6c, 0x61, 0x74, 0x69, 0x6e, 0x31, 0x22, 0x3e, 0x3c, 0x70, 0x3e, 0x63, 0x61, 0x66, 0xe9])).trim(), 'café');
  assert.equal(extractText(Buffer.from([1, 0, 2])), null, 'binary gives no text');
  assert.equal(htmlToText('<p>a &#x41; &#0; &bogus;</p>'), 'a A &#0; &bogus;\n');
});

test('extract: the constructor entity is left as text', () => {
  assert.equal(htmlToText('&constructor;'), '&constructor;\n');
});

test('extract: amp decodes in lower, upper and mixed case', () => {
  assert.equal(htmlToText('&amp; &AMP; &Amp;'), '& & &\n');
});

test('extract: a decimal character reference decodes', () => {
  assert.equal(htmlToText('&#38;'), '&\n');
});

test('extract: a hexadecimal character reference with uppercase X decodes', () => {
  assert.equal(htmlToText('&#X26;'), '&\n');
});

test('extract: an out-of-range character reference is left as text', () => {
  assert.equal(htmlToText('&#x110000;'), '&#x110000;\n');
});

test('extract: Markdown is stored as a reader sees it, and only for a .md path', () => {
  const line = '* \\[[`f69ed4bc3f`](https://github.com/n/n/commit/f69)] - **crypto**: rename _one_ `content_hash` (A B) [#61875](https://github.com/n/n/pull/61875)';
  assert.equal(mdToText(line), '* [f69ed4bc3f] - crypto: rename one content_hash (A B) #61875');
  assert.equal(mdToText('a * b and 2 \\* 3'), 'a * b and 2 * 3');
  assert.equal(extractText(Buffer.from(line), '/x/README.md'), mdToText(line));
  assert.equal(extractText(Buffer.from(line), '/x/notes.txt'), line);
});

test('mdToText: preserves an out-of-range placeholder when there are no escapes', () => {
  assert.equal(mdToText('\u00009\u0000'), '\u00009\u0000');
});

test('mdToText: preserves a leading-zero placeholder alongside a restored escape', () => {
  assert.equal(mdToText('\\* \u000000\u0000'), '* \u000000\u0000');
});

test('mdToText: restores eleven escapes in order', () => {
  assert.equal(mdToText('\\! \\? \\. \\, \\: \\; \\( \\) \\[ \\] \\*'), '! ? . , : ; ( ) [ ] *');
});

test('mdToText: restores an input placeholder that matches an escape index', () => {
  assert.equal(mdToText('\\* \u00000\u0000'), '* *');
});

test('fetchSource: a file view on a code host is read as the raw file, and the result names the address read', async () => {
  assert.equal(rawFileUrl('https://github.com/o/r/blob/feature/x/doc/A.md?plain=1#L3'), 'https://raw.githubusercontent.com/o/r/feature/x/doc/A.md');
  assert.equal(rawFileUrl('https://github.com/o/r/tree/main/doc'), 'https://github.com/o/r/tree/main/doc');
  let asked;
  const request = (opts, cb) => {
    asked = opts;
    const req = new EventEmitter(); req.end = () => {}; req.destroy = () => {};
    const res = new EventEmitter(); res.statusCode = 200; res.headers = {}; res.resume = () => {};
    process.nextTick(() => { cb(res); res.emit('data', Buffer.from('x')); res.emit('end'); });
    return req;
  };
  const r = await fetchSource('https://github.com/o/r/blob/main/A.md', { checkUrl: null, request, lookup: async () => [{ address: '93.184.216.34', family: 4 }] });
  assert.equal(asked.hostname, 'raw.githubusercontent.com');
  assert.equal(asked.path, '/o/r/main/A.md');
  assert.equal(r.url, 'https://raw.githubusercontent.com/o/r/main/A.md');
});

test('fill: filled stores the text, the bytes\' hash and one row that does not reset freshness; the address is unchanged', async () => {
  const dir = tmpVault();
  const id = src(dir, '2026-01-01-a', { content_hash: 'sha256:old' });
  const before = buildManifest(dir).entries.find(e => e.id === id).last_verified;
  const r = await fillSource(dir, id, { ...NOW, fetch: async () => ({ status: 200, hash: sha256Tagged(PAGE), body: PAGE, url: 'https://raw.example.org/p' }) });
  assert.equal(r.result, 'filled');
  assert.equal(r.fetchedFrom, 'https://raw.example.org/p');
  const e = entry(dir, id);
  assert.ok(e.body.startsWith('# 2026\\-01\\-01\\-a\n```\n') && e.body.includes('it’s stable.'));
  assert.equal(e.data.content_hash, sha256Tagged(PAGE));
  assert.equal(e.data.source_url, 'https://example.org/p');
  assert.equal(e.data.updated, '2026-06-12');
  const row = e.data.verifications.at(-1);
  assert.deepEqual([row.method, row.result], ['refetched-source', 'inconclusive']);
  assert.match(row.notes, /^filled: 2026-06-12, \d+ bytes of text, content_hash was sha256:old, read from https:\/\/raw\.example\.org\/p$/);
  assert.equal(buildManifest(dir).entries.find(x => x.id === id).last_verified, before);
  assert.equal(teachGate.evidenceFor(join(dir, 'sources', `${id}.md`), dir, { extra: [id] }).entries.find(x => x.id === id).noBody, false);
  assert.equal(lintVault(dir, REPO_ROOT).violations.length, 0);
});

for (const [version, address, encodedAddress] of [
  ['IPv4', '192.0.2.15', '192&#46;0.2.15'],
  ['IPv6', '2001:db8::15', '2001&#58;db8::15'],
]) {
  test(`fill: drops only the lone ${version} address in footer prose`, async context => {
    const dir = tmpVault();
    context.after(() => rmSync(dir, { recursive: true, force: true }));
    const id = src(dir, '2026-01-01-journal', { title: 'Journal' });
    const paragraph = 'The journal publishes articles on network configuration. Its archive covers address planning, routing, and how operators document a deployment. The editors provide examples for readers to try in a local environment.';
    const body = Buffer.from(`<!doctype html>
<html><head><title>Journal</title></head><body>
<article><p>${paragraph}</p><p>${address}</p></article>
<footer class="site-footer">
  <p>Journal information</p>
  <pre>Example address\n  ${address}</pre>
  <div><span>&nbsp; ${encodedAddress} &nbsp;</span></div>
  <p>Example address ${address}</p>
</footer>
<div class="footer">${address}</div>
</body></html>`);
    assert.equal((await fillSource(dir, id, { ...NOW, fetch: page(body) })).result, 'filled');
    assert.equal(entry(dir, id).body, [
      '# Journal', '```', 'Journal', '', paragraph, '', address, '',
      'Journal information', '', 'Example address', `  ${address}`, '', `Example address ${address}`, '', address,
      '```', '',
    ].join('\n'));
  });
}

test('fill: refuses a list-valued source_url before fetching or changing the entry', async t => {
  const dir = tmpVault();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = src(dir, '2026-01-01-list-url', { source_url: ['https://example.org/p'] });
  const path = join(dir, 'sources', `${id}.md`);
  const before = readFileSync(path);
  const calls = [];
  const fetch = async url => {
    calls.push(url);
    return { status: 200, hash: sha256Tagged(PAGE), body: PAGE };
  };
  const outcome = await fillSource(dir, id, { ...NOW, fetch }).catch(error => ({ code: error.code, message: error.message }));
  assert.deepEqual({ outcome, calls, unchanged: readFileSync(path).equals(before) }, {
    outcome: { code: 'FIELD_SHAPE', message: 'sources/2026-01-01-list-url.md: source_url must be a string' },
    calls: [],
    unchanged: true,
  });
});

test('fill: kept leaves the entry byte-identical, and every refusal and failure leaves it too', async () => {
  const dir = tmpVault();
  const long = `# t\n\n${'Two hundred characters of text or more. '.repeat(6)}\n`;
  const same = async (id, opts, result) => {
    const was = raw(dir, id);
    assert.equal((await fillSource(dir, id, { ...NOW, fetch: page(), ...opts })).result, result, id);
    assert.equal(raw(dir, id), was, `${id} unchanged`);
  };
  await same(src(dir, '2026-01-01-kept', {}, long), {}, 'kept');
  await same(src(dir, '2026-01-01-notfill', {}, long), { replace: true }, 'refused');
  await same(src(dir, '2026-01-01-gone', { status: 'superseded', superseded_by: '2026-01-01-kept' }), {}, 'refused');
  await same(src(dir, '2026-01-01-http', { source_url: 'http://example.org/p' }), {}, 'refused');
  await same(src(dir, '2026-01-01-float', { source_url: 'https://example.org/docs/Latest/p', subject: { name: 'x', version: '1.2' } }), {}, 'version-floating');
  await same(src(dir, '2026-01-01-404'), { fetch: async () => ({ status: 404, hash: 'h', body: Buffer.from('') }) }, 'unreachable');
  await same(src(dir, '2026-01-01-throw'), { fetch: async () => { throw new Error('boom'); } }, 'unreachable');
  await same(src(dir, '2026-01-01-bin'), { fetch: page(Buffer.from([1, 0, 2])) }, 'no-text');
  await same(src(dir, '2026-01-01-short'), { fetch: page(Buffer.from('short')) }, 'no-text');
  await same(src(dir, '2026-01-01-big'), { fetch: page(Buffer.from('x '.repeat(160000))) }, 'too-large');
  put(dir, 'note', '2026-01-01-note', { sources: ['2026-01-01-kept'], confidence: 'medium' });
  assert.equal((await fillSource(dir, '2026-01-01-note', NOW)).result, 'refused');
  mkdirSync(join(dir, 'meta'), { recursive: true });
  writeFileSync(join(dir, 'meta', 'source-blocklist.json'), JSON.stringify([{ pattern: 'raw.githubusercontent.com', scope: 'domain', reason: 'test' }]));
  await same(src(dir, '2026-01-01-blocked', { source_url: 'https://github.com/o/r/blob/main/A.md' }), {}, 'refused');
  const noAck = src(dir, '2026-01-01-noack');
  const path = join(dir, 'sources', noAck + '.md');
  const before = readFileSync(path);
  await assert.rejects(fillSource(dir, noAck, { now: NOW.now, fetch: page() }), /ack-data-egress/);
  assert.deepEqual(readFileSync(path), before);
  const contentFile = join(tmpVault('rv-file-'), 'saved.html');
  writeFileSync(contentFile, PAGE);
  await assert.rejects(fillSource(dir, noAck, { now: NOW.now, contentFile }), /ack-data-egress/);
  assert.deepEqual(readFileSync(path), before);
  await assert.rejects(fillSource(dir, '2026-01-01-noack', NOW), /RESEARCH_VAULT_ALLOW_NETWORK/);
});

test('capture --fill refuses an empty source_url with a url blocklist row and leaves the entry unchanged', async () => {
  const dir = tmpVault();
  const id = src(dir, '2026-01-01-no-url', { source_url: '' });
  mkdirSync(join(dir, 'meta'));
  writeFileSync(join(dir, 'meta', 'source-blocklist.json'), JSON.stringify([{ pattern: 'https://example.org/p', scope: 'url', reason: 'test' }]));
  const path = join(dir, 'sources', `${id}.md`);
  const before = readFileSync(path);
  assert.deepEqual(await fillSource(dir, id, NOW), { id, result: 'refused', reason: 'no fetchable source_url' });
  assert.deepEqual(readFileSync(path), before);
});

test('fill: --replace refills what a fill wrote and keeps the first hash; --discard restores it, writes its row and refuses twice', async () => {
  const dir = tmpVault();
  const id = src(dir, '2026-01-01-a', { content_hash: 'sha256:old' });
  await fillSource(dir, id, { ...NOW, fetch: page() });
  const second = Buffer.from(`<html><body><p>${'Another page of text altogether, long enough. '.repeat(6)}</p></body></html>`);
  assert.equal((await fillSource(dir, id, { ...NOW, fetch: page(second) })).result, 'kept');
  assert.equal((await fillSource(dir, id, { ...NOW, fetch: page(second), replace: true })).result, 'filled');
  let e = entry(dir, id);
  assert.ok(e.body.includes('Another page'));
  assert.equal(e.data.content_hash, sha256Tagged(second));
  assert.match(e.data.verifications.at(-1).notes, /content_hash was sha256:old/);
  assert.equal((await fillSource(dir, id, { now: NOW.now, discard: true })).result, 'discarded');
  e = entry(dir, id);
  assert.equal(e.body, '# 2026\\-01\\-01\\-a\n');
  assert.equal(e.data.content_hash, 'sha256:old');
  const row = e.data.verifications.at(-1);
  assert.deepEqual([row.method, row.result], ['human-spot-check', 'inconclusive']);
  assert.match(row.notes, /^discarded: /);
  assert.equal((await fillSource(dir, id, { now: NOW.now, discard: true })).result, 'refused');
  const bare = src(dir, '2026-01-01-b');
  await fillSource(dir, bare, { ...NOW, fetch: page() });
  await fillSource(dir, bare, { now: NOW.now, discard: true });
  assert.equal(entry(dir, bare).data.content_hash, undefined, 'a hash the fill set is removed');
  assert.equal(lintVault(dir, REPO_ROOT).violations.length, 0);
});

const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const timeout = 30000;

function snapshot(dir, skip = []) {
  return readdirSync(dir, { recursive: true }).sort().filter(name => !skip.includes(name)).map(name => {
    const path = join(dir, name);
    return [name, statSync(path).isDirectory() ? null : readFileSync(path)];
  });
}

function savedFill(t) {
  const root = tmpVault();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'vault');
  cpSync(join(REPO_ROOT, 'test', 'fixtures', 'vault'), dir, { recursive: true });
  const file = join(root, 'saved, page.html');
  writeFileSync(file, PAGE);
  const capture = (status, ...args) => {
    const result = spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'capture', '--vault', dir, ...args],
      { env: testEnv(), encoding: 'utf8', timeout: 10000 });
    const diagnostic = `status=${result.status}, signal=${result.signal}, stderr=${result.stderr}, error=${result.error}`;
    assert.equal(result.status, status, diagnostic);
    assert.equal(result.error, undefined, diagnostic);
    return result.stdout;
  };
  const source = ['--type', 'source', '--title', 'Saved page', '--url', 'https://example.org/saved', '--subject-name', 'Page', '--subject-version', '1'];
  const id = basename(capture(0, ...source).trim(), '.md');
  const other = () => snapshot(dir, [join('sources', id + '.md'), '.vault-manifest.json', join('_index', 'manifest-stamp.json')]);
  const before = other();
  const fill = (...args) => {
    const result = JSON.parse(capture(0, '--fill', id, '--json', ...args));
    assert.deepEqual(other(), before);
    return result.result;
  };
  const store = ['--content-file', file, '--ack-data-egress'];
  assert.equal(fill(...store), 'filled');
  return {
    data: () => entry(dir, id).data,
    discard: () => assert.equal(fill('--discard'), 'discarded'),
    replace(bytes) {
      writeFileSync(file, bytes);
      assert.equal(fill(...store, '--replace'), 'filled');
    },
    compare(bytes, answer) {
      writeFileSync(file, bytes);
      const tree = snapshot(dir);
      const { result, id: found } = JSON.parse(capture(1, ...source, ...store, '--store-body', '--json'));
      assert.deepEqual(snapshot(dir), tree);
      assert.deepEqual([result, found], [answer, id]);
    },
  };
}

test('saved fill hashes the original HTML bytes', { timeout }, t => {
  assert.equal(savedFill(t).data().content_hash, digest(PAGE));
});

test('saved fill notes the missing pointer hash', { timeout }, t => {
  const row = savedFill(t).data().verifications.at(-1);
  assert.match(row.notes, /, content_hash absent$/);
});

test('saved fill discard restores a pointer without a hash', { timeout }, t => {
  const fx = savedFill(t);
  assert.equal(fx.data().content_hash, digest(PAGE));
  fx.discard();
  assert.equal(fx.data().content_hash, undefined);
  fx.compare(PAGE, 'unhashed');
});

test('saved fill replacement makes the second file duplicate and the first ambiguous', { timeout }, t => {
  const fx = savedFill(t);
  const changed = Buffer.from(PAGE.toString().replaceAll('stable', 'different'));
  fx.replace(changed);
  fx.compare(changed, 'duplicate');
  fx.compare(PAGE, 'ambiguous');
});

test('three saved replacements update the file hash and discard restores absence', { timeout }, t => {
  const fx = savedFill(t);
  for (const word of ['second', 'third', 'fourth']) {
    const bytes = Buffer.from(PAGE.toString().replaceAll('stable', word));
    fx.replace(bytes);
    assert.equal(fx.data().content_hash, digest(bytes));
    assert.ok(fx.data().verifications.at(-1).notes.includes(digest(bytes)));
    assert.match(fx.data().verifications.at(-1).notes, /bytes of text, content_hash absent$/);
  }
  fx.discard();
  assert.equal(fx.data().content_hash, undefined);
});

test('saved fill makes identical bytes a duplicate', { timeout }, t => {
  savedFill(t).compare(PAGE, 'duplicate');
});

test('saved fill makes changed text ambiguous', { timeout }, t => {
  savedFill(t).compare(Buffer.from(PAGE.toString().replaceAll('stable', 'different')), 'ambiguous');
});

test('fill: --content-file stores extracted text, keeps the old hash through replacement', async () => {
  const dir = tmpVault();
  const id = src(dir, '2026-01-01-a', { content_hash: 'sha256:old' });
  const file = join(tmpVault('rv-file-'), 'saved.html');
  writeFileSync(file, PAGE);
  writeFileSync(file.replace('.html', '.env'), SENT.repeat(4));
  const before = snapshot(dir);
  assert.equal((await fillSource(dir, id, { ...NOW, contentFile: file.replace('.html', '.env') })).result, 'refused');
  assert.deepEqual(snapshot(dir), before);
  assert.equal((await fillSource(dir, id, { ...NOW, contentFile: file })).result, 'filled');
  let e = entry(dir, id);
  assert.ok(e.body.includes('it’s stable.'));
  assert.equal(e.data.content_hash, 'sha256:old');
  const row = e.data.verifications.at(-1);
  assert.equal(row.method, 'human-spot-check');
  assert.equal(row.notes, `filled-from-file: saved.html, ${digest(PAGE)}, 285 bytes of text, kept content_hash, content_hash was sha256:old`);
  writeFileSync(file, PAGE.toString().replaceAll('stable', 'different'));
  assert.equal((await fillSource(dir, id, { ...NOW, contentFile: file, replace: true })).result, 'filled');
  assert.equal(entry(dir, id).data.content_hash, 'sha256:old');
  assert.equal((await fillSource(dir, id, { now: NOW.now, discard: true })).result, 'discarded');
  assert.equal(entry(dir, id).data.content_hash, 'sha256:old');
});

test('saved replacement keeps the fetched hash and discard recovers the baseline across legacy file rows', async () => {
  const dir = tmpVault();
  const legacy = { date: NOW.now, notes: 'filled-from-file: old.html, sha256:file, 285 bytes of text' };
  const id = src(dir, '2026-01-01-legacy', {
    content_hash: 'sha256:fetched',
    verifications: [
      { date: NOW.now, notes: 'filled: 2026-06-12, 285 bytes of text, content_hash was sha256:original, read from https://example.org/final' },
      legacy, legacy,
    ],
  }, '# Page\n' + SENT.repeat(4));
  const contentFile = join(tmpVault('rv-file-'), 'saved.html');
  writeFileSync(contentFile, PAGE);
  assert.equal((await fillSource(dir, id, { ...NOW, contentFile, replace: true })).result, 'filled');
  assert.equal(entry(dir, id).data.content_hash, 'sha256:fetched');
  assert.equal((await fillSource(dir, id, { ...NOW, discard: true })).result, 'discarded');
  assert.equal(entry(dir, id).data.content_hash, 'sha256:original');
});

test('discard of a legacy saved fill stops at the preceding discard', async () => {
  const dir = tmpVault();
  const id = src(dir, '2026-01-01-legacy', {
    content_hash: 'sha256:current',
    verifications: [
      { date: NOW.now, notes: 'filled: 2026-06-12, 285 bytes of text, content_hash was sha256:old' },
      { date: NOW.now, notes: 'discarded: 2026-06-13, the text of the fill of 2026-06-12' },
      { date: NOW.now, notes: 'filled-from-file: old.html, sha256:file, 285 bytes of text' },
    ],
  }, '# Page\n' + SENT.repeat(4));
  assert.equal((await fillSource(dir, id, { ...NOW, discard: true })).result, 'discarded');
  assert.equal(entry(dir, id).data.content_hash, 'sha256:current');
});

test('fill discard restores a literal none hash', async () => {
  const dir = tmpVault();
  const id = src(dir, '2026-01-01-literal', { content_hash: 'none' });
  assert.equal((await fillSource(dir, id, { ...NOW, fetch: page() })).result, 'filled');
  assert.equal(entry(dir, id).data.content_hash, digest(PAGE));
  assert.equal((await fillSource(dir, id, { ...NOW, discard: true })).result, 'discarded');
  assert.equal(entry(dir, id).data.content_hash, 'none');
});

test('fill: a fill that names the address it read is undone exactly, through --replace and --discard', async () => {
  const dir = tmpVault();
  const id = src(dir, '2026-01-01-a', { content_hash: 'sha256:old', source_url: 'https://github.com/o/r/blob/main/a content_hash was sha256:evil' });
  const read = async (url) => ({ status: 200, hash: sha256Tagged(PAGE), body: PAGE, url: 'https://raw.example.org/a%20content_hash%20was%20sha256:evil' });
  await fillSource(dir, id, { ...NOW, fetch: read });
  await fillSource(dir, id, { ...NOW, fetch: read, replace: true });
  assert.match(entry(dir, id).data.verifications.at(-1).notes, /content_hash was sha256:old, read from/);
  await fillSource(dir, id, { now: NOW.now, discard: true });
  assert.equal(entry(dir, id).data.content_hash, 'sha256:old');
  const none = src(dir, '2026-01-01-b');
  await fillSource(dir, none, { ...NOW, fetch: read });
  await fillSource(dir, none, { now: NOW.now, discard: true });
  assert.equal(entry(dir, none).data.content_hash, undefined);
});

test('fill: an id that is not an entry id, a non-source and an untouched entry are refused; a blocklisted redirect or saved copy stores nothing', async () => {
  const dir = tmpVault();
  put(dir, 'note', '2026-01-01-n', { sources: [], confidence: 'medium' });
  const file = join(tmpVault('rv-file-'), 'saved.html');
  writeFileSync(file, PAGE);
  const note = readFileSync(join(dir, 'notes', '2026-01-01-n.md'), 'utf8');
  for (const id of ['../notes/2026-01-01-n', '..', 'a/b', ''])
    assert.equal((await fillSource(dir, id, { ...NOW, contentFile: file })).result, 'refused', id);
  assert.equal(readFileSync(join(dir, 'notes', '2026-01-01-n.md'), 'utf8'), note);
  assert.equal((await fillSource(dir, src(dir, '2026-01-01-a'), { now: NOW.now, discard: true })).result, 'refused');
  mkdirSync(join(dir, 'meta'), { recursive: true });
  writeFileSync(join(dir, 'meta', 'source-blocklist.json'), JSON.stringify([{ pattern: 'bad.example.org', scope: 'domain', reason: 'test' }]));
  assert.equal((await fillSource(dir, '2026-01-01-a', { ...NOW, fetch: async () => ({ status: 200, hash: 'h', body: PAGE, url: 'https://bad.example.org/x' }) })).result, 'refused');
  const bad = src(dir, '2026-01-01-bad', { source_url: 'https://bad.example.org/p' });
  const path = join(dir, 'sources', bad + '.md');
  const before = readFileSync(path);
  assert.equal((await fillSource(dir, bad, { ...NOW, contentFile: file })).result, 'refused');
  assert.deepEqual(readFileSync(path), before);
  assert.equal(entry(dir, '2026-01-01-a').body, '# 2026-01-01-a\n');
});

test('extract: a file view outside its repo is not rewritten, a gzip bomb gives no text, and hostile input stays fast', () => {
  assert.equal(rawFileUrl('https://github.com/o/r/blob/main/../../../evil/repo/main/x'), 'https://github.com/o/r/blob/main/../../../evil/repo/main/x');
  assert.equal(rawFileUrl('https://github.com/o/r/blob/main/a/%2e%2e/b.md'), 'https://raw.githubusercontent.com/o/r/main/b.md');
  assert.equal(rawFileUrl('https://user@github.com/o/r/blob/main/a.md'), 'https://user@github.com/o/r/blob/main/a.md');
  assert.equal(extractText(gzipSync(Buffer.alloc(40 * 1024 * 1024, 32))), null);
  assert.equal(htmlToText('<p>kept</p><script>var x = 1;'), 'kept\n', 'an unclosed script is not text');
  const n = 400000, t0 = performance.now();
  for (const s of ['<', '<!--', '<script ', '<pre ', '<p ', '&a']) htmlToText(`<html><p>x</p>${s.repeat(n)}`);
  mdToText('['.repeat(n));
  assert.ok(performance.now() - t0 < 10000, `hostile input took ${Math.round(performance.now() - t0)} ms`);
});

test('fillSource reads the clock once and uses that day for the row, entry and manifest', async t => {
  const dir = realpathSync(tmpVault());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = src(dir, '2026-01-01-clock');
  const RealDate = globalThis.Date;
  const start = RealDate.parse('2026-04-01T00:00:00.000Z');
  let reads = 0;
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [start + 86400000 * reads++]));
    }
  };
  try {
    await fillSource(dir, id, { ackDataEgress: true, fetch: page() });
  } finally {
    globalThis.Date = RealDate;
  }
  const { verifications, updated } = entry(dir, id).data;
  const { generated } = JSON.parse(readFileSync(join(dir, '.vault-manifest.json'), 'utf8'));
  assert.deepEqual({ reads, row: verifications.at(-1).date, updated, generated }, {
    reads: 1, row: '2026-04-01', updated: '2026-04-01', generated: '2026-04-01',
  });
});

test('fillSource uses opts.now for the verification row day', async t => {
  const dir = realpathSync(tmpVault());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = src(dir, '2026-01-01-clock');
  await fillSource(dir, id, { now: '2001-02-03', ackDataEgress: true, fetch: page() });
  assert.equal(entry(dir, id).data.verifications.at(-1).date, '2001-02-03');
});

test('fillSource refuses a missing source_url without fetching or writing', async t => {
  const dir = realpathSync(tmpVault());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = src(dir, '2026-01-01-missing-url', { source_url: undefined });
  const before = raw(dir, id);
  let calls = 0;
  const fetch = async () => { calls++; return { status: 200, body: PAGE, hash: 'sha256:fixture' }; };
  const outcome = await fillSource(dir, id, { ...NOW, fetch });
  assert.deepEqual({ outcome, calls, sameEntry: raw(dir, id) === before, files: readdirSync(dir, { recursive: true }).sort() }, {
    outcome: { id, result: 'refused', reason: 'no fetchable source_url' }, calls: 0, sameEntry: true,
    files: ['sources', join('sources', '2026-01-01-missing-url.md')],
  });
});

test('fillSource restores the previous hash when discarding a fill with list-valued notes', async t => {
  const dir = realpathSync(tmpVault());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = src(dir, '2026-01-01-list-notes', {
    content_hash: 'sha256:current',
    verifications: [{ date: '2026-01-01', notes: ['filled: 2026-01-01', ' 3 bytes of text', ' content_hash was sha256:old'] }],
  });
  await fillSource(dir, id, { discard: true, now: NOW.now });
  assert.equal(entry(dir, id).data.content_hash, 'sha256:old');
});

test('fillSource extracts the fetched body when the HTTP status is absent', async t => {
  const dir = realpathSync(tmpVault());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = src(dir, '2026-01-01-no-status');
  const result = await fillSource(dir, id, { ...NOW, fetch: async () => ({ status: undefined, body: PAGE, hash: 'sha256:fixture' }) });
  assert.equal(result.result, 'filled');
});

test('fillSource returns a plain fetch error record’s message unchanged', async t => {
  const dir = realpathSync(tmpVault());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = src(dir, '2026-01-01-error-record');
  const result = await fillSource(dir, id, { ...NOW, fetch: async () => { throw { message: 42 }; } });
  assert.deepEqual(result, { id, result: 'unreachable', reason: 42 });
});

const DISCARD_ENTRY = `---
title: Numeric notes
type: source
status: active
content_hash: "sha256:current"
verifications:
`;
const NUMERIC_ROW = `  - date: 2026-01-01
    notes: 42
`;

test('fillSource --discard finds the fill row with numeric notes elsewhere in the history', async t => {
  const dir = realpathSync(tmpVault());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = '2026-01-01-numeric-notes';
  const path = join(dir, 'sources', `${id}.md`);
  mkdirSync(join(dir, 'sources'));
  const fillRow = `  - date: 2026-01-02
    by_type: human
    by_id: ""
    method: refetched-source
    result: inconclusive
    notes: "filled: 2026-01-02, 26 bytes of text, content_hash was sha256:old"
`;
  for (const rows of [NUMERIC_ROW + fillRow, fillRow + NUMERIC_ROW]) {
    writeFileSync(path, `${DISCARD_ENTRY}${rows}---\n# Numeric notes\n\nText from the filled page.\n`);
    assert.deepEqual(await fillSource(dir, id, { now: NOW.now, discard: true }), {
      id: '2026-01-01-numeric-notes', result: 'discarded',
    });
    assert.deepEqual(readFileSync(path), Buffer.from(`---
title: Numeric notes
type: source
status: active
content_hash: "sha256:old"
verifications:
${rows}  - date: 2026-06-12
    by_type: human
    by_id: ""
    method: human-spot-check
    result: inconclusive
    notes: "discarded: 2026-06-12, the text of the fill of 2026-01-02"
---
# Numeric notes
`));
  }
});

test('fillSource --discard refuses numeric notes alone without changing the vault', async t => {
  const dir = realpathSync(tmpVault());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = '2026-01-01-numeric-notes';
  const path = join(dir, 'sources', `${id}.md`);
  mkdirSync(join(dir, 'sources'));
  const before = Buffer.from(`${DISCARD_ENTRY}${NUMERIC_ROW}---\n# Numeric notes\n\nText from the filled page.\n`);
  writeFileSync(path, before);
  assert.deepEqual(await fillSource(dir, id, { now: NOW.now, discard: true }), {
    id: '2026-01-01-numeric-notes', result: 'refused', reason: 'no fill wrote this body',
  });
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), ['sources', join('sources', '2026-01-01-numeric-notes.md')]);
});

function fillCommandFixture(t) {
  const dir = realpathSync(tmpVault());
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = src(dir, '2026-01-01-fill-boundary');
  mkdirSync(join(dir, '.capture-operations'));
  const written = [];
  const write = process.stdout.write;
  t.mock.method(process.stdout, 'write', (chunk, ...args) => {
    if (typeof chunk !== 'string' || !chunk.startsWith('{"id":')) return write.call(process.stdout, chunk, ...args);
    written.push(JSON.parse(chunk));
    return true;
  });
  const fill = (fetch, flags = {}) => captureRun({ _: ['capture'], vault: dir, fill: id, 'ack-data-egress': true, json: true, fetch, ...flags });
  return { dir, id, fill, written };
}

test('a fill keeps a verification added while its page was read', async t => {
  const { dir, id, fill } = fillCommandFixture(t);
  assert.equal(await fill(async () => {
    src(dir, id, { verifications: [{ date: '2026-06-10', method: 'human-spot-check', result: 'confirmed', notes: 'Concurrent review' }] });
    return page()();
  }), 0);
  assert.equal(entry(dir, id).data.verifications[0].notes, 'Concurrent review');
});

test('a fill reads its page with the lock free', async t => {
  const { dir, fill } = fillCommandFixture(t);
  const states = [];
  assert.equal(await fill(async () => {
    states.push(existsSync(join(dir, '.capture-operations', 'writer.lock')));
    return page()();
  }), 0);
  assert.deepEqual(states, [false]);
});

test('a fill does not store the page of an address the source no longer has', async t => {
  const { dir, id, fill, written } = fillCommandFixture(t);
  let afterChange;
  const exit = await fill(async () => {
    src(dir, id, { source_url: 'https://example.org/another' });
    afterChange = snapshot(dir);
    return page()();
  });
  assert.equal(exit, 1);
  assert.deepEqual(written, [{
    id, result: 'unreachable', reason: "the source's address changed while its page was read",
  }]);
  assert.deepEqual(snapshot(dir), afterChange);
});

const GIVEN_ADDRESS = 'https://example.net/page';
const FINAL_ADDRESS = 'https://example.net/final';

test('a 300001 byte fill needs --large and then stores the text', async t => {
  const { dir, id, fill, written } = fillCommandFixture(t);
  const before = snapshot(dir);
  const fetch = page(Buffer.from('x'.repeat(300001)));
  assert.equal(await fill(fetch), 1);
  assert.deepEqual(written, [{ id, result: 'too-large', textBytes: 300001 }]);
  assert.deepEqual(snapshot(dir), before);
  assert.equal(await fill(fetch, { large: true }), 0);
  assert.deepEqual(written.at(-1), { id, result: 'filled', textBytes: 300001 });
});

test('a 900000 byte fill fits the --large limit', async t => {
  const { id, fill, written } = fillCommandFixture(t);
  assert.equal(await fill(page(Buffer.from('x'.repeat(900000))), { large: true }), 0);
  assert.deepEqual(written, [{ id, result: 'filled', textBytes: 900000 }]);
});

test('a 900001 byte fill leaves the entry unchanged even with --large', async t => {
  const { dir, id, fill, written } = fillCommandFixture(t);
  const before = snapshot(dir);
  assert.equal(await fill(page(Buffer.from('x'.repeat(900001))), { large: true }), 1);
  assert.deepEqual(written, [{ id, result: 'too-large', textBytes: 900001 }]);
  assert.deepEqual(snapshot(dir), before);
});

test('the text size refusal names the limit and --large when sufficient', async t => {
  const { dir, id, fill } = fillCommandFixture(t);
  const before = snapshot(dir);
  const stdout = [];
  t.mock.method(process.stdout, 'write', chunk => { stdout.push(chunk); return true; });
  assert.equal(await fill(page(Buffer.from('x'.repeat(300001))), { json: false }), 1);
  assert.deepEqual(stdout, [`too-large  ${id}  (300001 bytes of extracted text exceeds the 300000 byte limit; use --large)\n`]);
  assert.deepEqual(snapshot(dir), before);
});

test('above 900000 bytes the size refusal names the active limit without suggesting --large', async t => {
  const { dir, id, fill } = fillCommandFixture(t);
  const before = snapshot(dir);
  const stdout = [];
  t.mock.method(process.stdout, 'write', chunk => { stdout.push(chunk); return true; });
  for (const [large, limit] of [[false, 300000], [true, 900000]]) {
    assert.equal(await fill(page(Buffer.from('x'.repeat(900001))), { large, json: false }), 1);
    assert.deepEqual(stdout.splice(0), [`too-large  ${id}  (900001 bytes of extracted text exceeds the ${limit} byte limit)\n`]);
    assert.deepEqual(snapshot(dir), before);
  }
});

test('--read-from keeps the stored URL and records the given and final addresses', async t => {
  const { dir, id, fill, written } = fillCommandFixture(t);
  const addresses = [];
  assert.equal(await fill(async url => {
    addresses.push(url);
    return { ...await page()(), url: FINAL_ADDRESS };
  }, { 'read-from': GIVEN_ADDRESS }), 0);
  assert.deepEqual(addresses, [GIVEN_ADDRESS]);
  assert.equal(written.at(-1).fetchedFrom, FINAL_ADDRESS);
  const data = entry(dir, id).data;
  assert.equal(data.source_url, 'https://example.org/p');
  assert.ok(data.verifications.at(-1).notes.endsWith(`, read from ${FINAL_ADDRESS}, given as ${GIVEN_ADDRESS}`));
});

test('--read-from reports the requested address when there is no redirect', async t => {
  const { dir, id, fill, written } = fillCommandFixture(t);
  assert.equal(await fill(page(), { 'read-from': GIVEN_ADDRESS }), 0);
  assert.equal(written.at(-1).fetchedFrom, GIVEN_ADDRESS);
  assert.ok(entry(dir, id).data.verifications.at(-1).notes.endsWith(`, read from ${GIVEN_ADDRESS}, given as ${GIVEN_ADDRESS}`));
});

test('--read-from uses the canonical address for the request and note', async t => {
  const { dir, id, fill, written } = fillCommandFixture(t);
  const supplied = 'https://EXAMPLE.net/first\nline\u0000\u202e, read from https://example.org/';
  const expected = 'https://example.net/firstline%00%E2%80%AE,%20read%20from%20https://example.org/';
  const calls = [];
  assert.equal(await fill(async url => {
    calls.push(url);
    return page()();
  }, { 'read-from': supplied }), 0);
  assert.deepEqual(calls, [expected]);
  assert.equal(written.at(-1).fetchedFrom, expected);
  assert.ok(entry(dir, id).data.verifications.at(-1).notes.endsWith(`, read from ${expected}, given as ${expected}`));
});

test('--read-from refuses an invalid URL without fetching or writing', async t => {
  const { dir, id, fill, written } = fillCommandFixture(t);
  const before = snapshot(dir);
  assert.equal(await fill(async () => assert.fail('invalid address must not fetch'), { 'read-from': 'missing scheme and host' }), 1);
  assert.deepEqual(written, [{ id, result: 'refused', reason: 'no fetchable --read-from' }]);
  assert.deepEqual(snapshot(dir), before);
});

test('--read-from refuses credentials without fetching, writing, or echoing them', async t => {
  const { dir, id, fill, written } = fillCommandFixture(t);
  const before = snapshot(dir);
  for (const address of ['https://fixture-user@example.net/p', 'https://:fixture-password@example.net/p']) {
    assert.equal(await fill(async () => assert.fail('credentials must not fetch'), { 'read-from': address }), 1);
    assert.deepEqual(written.splice(0), [{ id, result: 'refused', reason: '--read-from must hold no user name or password' }]);
    assert.deepEqual(snapshot(dir), before);
  }
});

test('replacement uses the stored address again unless given --read-from', async t => {
  const { dir, id, fill } = fillCommandFixture(t);
  const calls = [];
  const fetch = async address => { calls.push(address); return page()(); };
  assert.equal(await fill(fetch, { 'read-from': GIVEN_ADDRESS }), 0);
  assert.equal(await fill(fetch, { replace: true }), 0);
  assert.deepEqual(calls, [GIVEN_ADDRESS, 'https://example.org/p']);
  assert.doesNotMatch(entry(dir, id).data.verifications.at(-1).notes, /given as/);
});

test('discard restores the pre-fill hash and removes text stored through --read-from', async t => {
  const { dir, id, fill } = fillCommandFixture(t);
  src(dir, id, { content_hash: 'none' });
  assert.equal(await fill(page(), { 'read-from': GIVEN_ADDRESS }), 0);
  assert.equal(await fill(async () => assert.fail('discard must not fetch'), { discard: true }), 0);
  const discarded = entry(dir, id);
  assert.equal(discarded.data.content_hash, 'none');
  assert.equal(discarded.data.source_url, 'https://example.org/p');
  assert.doesNotMatch(discarded.body, /the flag reads/);
});

for (const [name, storedAddress, givenAddress, blockHost, result] of [
  ['a blocked stored address', 'https://example.org/p', GIVEN_ADDRESS, 'example.org', 'refused'],
  ['a blocked given address', 'https://example.org/p', GIVEN_ADDRESS, 'example.net', 'refused'],
  ['a blocked raw host for the given address', 'https://example.org/p', 'https://github.com/o/r/blob/abc/p.md', 'raw.githubusercontent.com', 'refused'],
  ['a non-HTTPS stored address', 'http://example.org/p', GIVEN_ADDRESS, null, 'refused'],
  ['a non-HTTPS given address', 'https://example.org/p', 'http://example.net/page', null, 'refused'],
  ['a non-public stored address', 'https://127.0.0.1/p', GIVEN_ADDRESS, null, 'refused'],
  ['a non-public given address', 'https://example.org/p', 'https://127.0.0.1/page', null, 'refused'],
  ['a floating stored address', 'https://example.org/latest/p', GIVEN_ADDRESS, null, 'version-floating'],
  ['a floating given address', 'https://example.org/p', 'https://example.net/latest/p', null, 'version-floating'],
]) {
  test(`--read-from refuses ${name} before any fetch`, async t => {
    const { dir, id, fill, written } = fillCommandFixture(t);
    src(dir, id, { source_url: storedAddress, subject: { name: 'guide', version: '1.2' } });
    if (blockHost) {
      mkdirSync(join(dir, 'meta'));
      writeFileSync(join(dir, 'meta', 'source-blocklist.json'), JSON.stringify([{ pattern: blockHost, scope: 'domain', reason: 'fixture' }]));
    }
    const before = snapshot(dir);
    const calls = [];
    assert.equal(await fill(async address => { calls.push(address); return page()(); }, { 'read-from': givenAddress }), 1);
    assert.equal(written.at(-1).result, result);
    assert.deepEqual(calls, []);
    assert.deepEqual(snapshot(dir), before);
  });
}

test('--read-from blocks a redirect before its transport is called', async t => {
  const { dir, fill, written } = fillCommandFixture(t);
  mkdirSync(join(dir, 'meta'));
  writeFileSync(join(dir, 'meta', 'source-blocklist.json'), JSON.stringify([{ pattern: 'blocked.example.net', scope: 'domain', reason: 'fixture' }]));
  const before = snapshot(dir);
  const hops = [];
  assert.equal(await fill(async (url, { checkUrl }) => {
    for (const hop of [url, 'https://blocked.example.net/p']) {
      checkUrl(hop);
      hops.push(hop);
    }
    return page()();
  }, { 'read-from': GIVEN_ADDRESS }), 1);
  assert.equal(written.at(-1).result, 'refused');
  assert.deepEqual(hops, [GIVEN_ADDRESS]);
  assert.deepEqual(snapshot(dir), before);
});

function redirectPage(location, requests, finalStatus = 200) {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const request = (options, received) => {
    requests.push(options.hostname);
    const first = requests.length === 1 && location !== undefined;
    const response = new EventEmitter();
    response.statusCode = first ? 302 : finalStatus;
    response.headers = first ? { location } : {};
    const handle = new EventEmitter();
    handle.destroy = () => {};
    handle.end = () => process.nextTick(() => {
      received(response);
      response.emit('data', PAGE);
      response.emit('end');
    });
    return handle;
  };
  return (address, { checkUrl }) => fetchSource(address, { checkUrl, lookup, request });
}

test('a redirected fill that ends in 404 prints only the reached host and path', async t => {
  const { dir, id, fill } = fillCommandFixture(t);
  const before = snapshot(dir);
  const stdout = [];
  const requests = [];
  const write = process.stdout.write;
  t.mock.method(process.stdout, 'write', (chunk, ...args) => {
    if (typeof chunk !== 'string') return write.call(process.stdout, chunk, ...args);
    stdout.push(chunk);
    return true;
  });
  const fetch = redirectPage('https://fixture-user:fixture-password@example.org/moved?key=secret#hidden', requests, 404);
  assert.equal(await fill(fetch, { json: false }), 1);
  assert.deepEqual(snapshot(dir), before);
  assert.deepEqual(requests, ['example.org', 'example.org']);
  assert.deepEqual(stdout, [`unreachable  ${id}  (http 404, at example.org/moved)\n`]);
});

test('a redirected fill that ends in 404 reports reached separately in JSON', async t => {
  const { dir, id, fill, written } = fillCommandFixture(t);
  const before = snapshot(dir);
  const requests = [];
  const fetch = redirectPage('https://fixture-user:fixture-password@other.example/p?key=secret#hidden', requests, 404);
  assert.equal(await fill(fetch), 1);
  assert.deepEqual(snapshot(dir), before);
  assert.deepEqual(requests, ['example.org', 'other.example']);
  assert.deepEqual(written, [{ id, result: 'unreachable', reason: 'http 404', reached: 'other.example/p' }]);
});

test('a direct 404 from the requested fill address has no reached field', async t => {
  const { dir, id, fill, written } = fillCommandFixture(t);
  const before = snapshot(dir);
  const requests = [];
  assert.equal(await fill(redirectPage(undefined, requests, 404), { 'read-from': GIVEN_ADDRESS }), 1);
  assert.deepEqual(snapshot(dir), before);
  assert.deepEqual(requests, ['example.net']);
  assert.deepEqual(written, [{ id, result: 'unreachable', reason: 'http 404' }]);
});

test('a fill redirect changing only the query and fragment has no reached field', async t => {
  const { dir, id, fill, written } = fillCommandFixture(t);
  const before = snapshot(dir);
  const requests = [];
  assert.equal(await fill(redirectPage('https://example.org/p?key=secret#hidden', requests, 404)), 1);
  assert.deepEqual(snapshot(dir), before);
  assert.deepEqual(requests, ['example.org', 'example.org']);
  assert.deepEqual(written, [{ id, result: 'unreachable', reason: 'http 404' }]);
});

test('--read-from refuses credentials in redirect targets before requesting them', async t => {
  const { dir, id, fill, written } = fillCommandFixture(t);
  const before = snapshot(dir);
  const requests = [];
  const fetch = redirectPage('https://fixture-user:fixture-password@other.example/p', requests);
  assert.equal(await fill(fetch, { 'read-from': GIVEN_ADDRESS }), 1);
  assert.deepEqual(requests, ['example.net']);
  assert.deepEqual(written, [{ id, result: 'refused', reason: '--read-from redirect must hold no user name or password' }]);
  assert.deepEqual(snapshot(dir), before);
});

test('--read-from refuses a credential-bearing final address before recording it', async t => {
  const { dir, id, fill, written } = fillCommandFixture(t);
  const before = snapshot(dir);
  const addresses = [];
  assert.equal(await fill(async address => {
    addresses.push(address);
    return { ...await page()(), url: 'https://fixture-user:fixture-password@other.example/p' };
  }, { 'read-from': GIVEN_ADDRESS }), 1);
  assert.deepEqual(addresses, [GIVEN_ADDRESS]);
  assert.deepEqual(written, [{ id, result: 'refused', reason: '--read-from redirect must hold no user name or password' }]);
  assert.deepEqual(snapshot(dir), before);
});

test('the source blocklist matches a dotted host before a request or redirect', async t => {
  const { dir, fill, written } = fillCommandFixture(t);
  mkdirSync(join(dir, 'meta'));
  const target = 'https://blocked.example.net./p';
  for (const [scope, pattern] of [['domain', 'blocked.example.net'], ['url', 'https://blocked.example.net/p']]) {
    writeFileSync(join(dir, 'meta', 'source-blocklist.json'), JSON.stringify([{ scope, pattern, reason: 'fixture' }]));
    const before = snapshot(dir);
    assert.equal(await fill(async () => assert.fail('blocked address must not fetch'), { 'read-from': target }), 1);
    assert.equal(written.at(-1).result, 'refused');
    assert.deepEqual(snapshot(dir), before);
    const requests = [];
    assert.equal(await fill(redirectPage(target, requests), { 'read-from': GIVEN_ADDRESS }), 1);
    assert.deepEqual(requests, ['example.net']);
    assert.equal(written.at(-1).result, 'refused');
    assert.deepEqual(snapshot(dir), before);
  }
});

test('--read-from refuses the fetched text if the stored address changed during the fetch', async t => {
  const { dir, id, fill, written } = fillCommandFixture(t);
  const calls = [];
  let afterChange;
  assert.equal(await fill(async address => {
    calls.push(address);
    src(dir, id, { source_url: 'https://example.org/another' });
    afterChange = snapshot(dir);
    return page()();
  }, { 'read-from': GIVEN_ADDRESS }), 1);
  assert.deepEqual(calls, [GIVEN_ADDRESS]);
  assert.deepEqual(written, [{ id, result: 'unreachable', reason: "the source's address changed while its page was read" }]);
  assert.deepEqual(snapshot(dir), afterChange);
});

test('--read-from rechecks the given address against the current block list after fetching', async t => {
  const { dir, fill, written } = fillCommandFixture(t);
  let afterChange;
  assert.equal(await fill(async () => {
    mkdirSync(join(dir, 'meta'));
    writeFileSync(join(dir, 'meta', 'source-blocklist.json'), JSON.stringify([{ pattern: GIVEN_ADDRESS, scope: 'url', reason: 'fixture' }]));
    afterChange = snapshot(dir);
    return { ...await page()(), url: FINAL_ADDRESS };
  }, { 'read-from': GIVEN_ADDRESS }), 1);
  assert.equal(written.at(-1).result, 'refused');
  assert.deepEqual(snapshot(dir), afterChange);
});

test('--read-from still requires consent before any fetch', async t => {
  const { dir, fill } = fillCommandFixture(t);
  const before = snapshot(dir);
  const calls = [];
  await assert.rejects(fill(async address => { calls.push(address); return page()(); }, {
    'read-from': GIVEN_ADDRESS, 'ack-data-egress': false,
  }), /requires --ack-data-egress/);
  assert.deepEqual(calls, []);
  assert.deepEqual(snapshot(dir), before);
});

test('--read-from still requires network opt-in', async t => {
  const { dir, fill } = fillCommandFixture(t);
  const network = process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  delete process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  t.after(() => { if (network !== undefined) process.env.RESEARCH_VAULT_ALLOW_NETWORK = network; });
  const before = snapshot(dir);
  await assert.rejects(fill(undefined, { 'read-from': GIVEN_ADDRESS }), /RESEARCH_VAULT_ALLOW_NETWORK=1/);
  assert.deepEqual(snapshot(dir), before);
});

for (const [name, flags] of [
  ['--large outside fill', { fill: undefined, large: true }],
  ['--large with discard', { large: true, discard: true }],
  ['--read-from outside fill', { fill: undefined, 'read-from': GIVEN_ADDRESS }],
  ['--read-from with discard', { 'read-from': GIVEN_ADDRESS, discard: true }],
  ['--read-from with a saved file', { 'read-from': GIVEN_ADDRESS, 'content-file': 'saved.html' }],
]) {
  test(`refuses ${name} as incompatible flags`, async t => {
    const { dir, fill, written } = fillCommandFixture(t);
    const before = snapshot(dir);
    const calls = [], stderr = [];
    t.mock.method(process.stderr, 'write', chunk => { stderr.push(chunk); return true; });
    assert.equal(await fill(async address => { calls.push(address); return page()(); }, flags), 2);
    assert.match(stderr[0], /^usage:/);
    assert.deepEqual(calls, []);
    assert.deepEqual(written, []);
    assert.deepEqual(snapshot(dir), before);
  });
}

test('--batch rejects --large and --read-from even with --fill', async t => {
  const { dir, fill, written } = fillCommandFixture(t);
  const batch = join(dir, 'batch.json');
  writeFileSync(batch, '[]');
  const before = snapshot(dir);
  const stderr = [];
  t.mock.method(process.stderr, 'write', chunk => { stderr.push(chunk); return true; });
  for (const flags of [{ large: true }, { 'read-from': GIVEN_ADDRESS }]) {
    assert.equal(await fill(async () => assert.fail('incompatible flags must not fetch'), { batch, ...flags }), 2);
    assert.match(stderr.shift(), /^usage:/);
    assert.deepEqual(written, []);
    assert.deepEqual(snapshot(dir), before);
  }
});
