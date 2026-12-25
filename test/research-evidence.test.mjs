import { captureExcerpt } from '../bin/lib/excerpt-capture.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs, { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { handleDeskLine, handleDeskMessage } from '../bin/lib/desk.ts';
import { cancelRun, createRun } from '../bin/lib/research-run.ts';
import { configPath } from '../bin/lib/trust.ts';
import { noNetworkArgs, put, REPO_ROOT, testEnv, tmpVault, watchFileOpens as watchOpens, watchFs } from './helpers.mjs';

const NOW = new Date('2026-01-02T03:04:00.000Z');
const URL = 'https://docs.example.org/guide.html';
const MIRROR = 'https://mirror.example.org/guide.html';
const FAIL = 'https://127.0.0.1/failed';
const OLD = '2026-01-01-old-reference';
const QUOTE = 'A whole sentence appears inside the stored page.';
const LIVE = 'A different sentence appears only on the live page.';
const MISSING = 'This whole sentence does not occur anywhere.';
const PADDING = 'Additional detail gives the source enough substance for a stored comparison. '.repeat(4).trim();
const MARKER = 'privateEvidenceMarker';
const COUNTER = 'evidence-count.json';
const SCOTLAND = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}';
const SERVER = join(REPO_ROOT, 'mcp/desk.mjs');
const request = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
const refusal = reason => ({ content: [{ type: 'text', text: 'refused: ' + reason }], isError: true });
function wrongSecret(ticket) {
  const [key, role, secret] = ticket.split('.');
  return [key, role, (secret.startsWith('A') ? 'B' : 'A') + secret.slice(1)].join('.');
}
const EXPIRED = new Date('2026-01-02T09:04:00.000Z');
const internal = { code: -32603, message: 'internal error' };
const claim = quote => ({ claim: 'This is a claim.', quote });
const page = extra => ({
  url: URL, title: 'Reference guide', domain: 'software-engineering', topics: 'http',
  authorityTier: 'primary', authorityBasis: 'official-docs', summary: 'An example summary.', claims: [], ...extra,
});
const failed = () => page({ url: FAIL, title: 'Failed', claims: [claim(MISSING)] });
const storedBody = `# Old reference\n\n${QUOTE}\n\n${PADDING}\n`;

function run(vault, { now = NOW, slots = 1, storeText = false, liveCheck = false } = {}) {
  const started = createRun(vault, { question: 'What do the references say?', slots, storeText, liveCheck }, now);
  return { ...started, vault, now, folder: join(vault, '.research-tasks', started.runKey) };
}

function fixture(t, options) {
  const cwd = realpathSync.native(tmpVault('rv-evidence-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const vault = join(cwd, 'vault');
  mkdirSync(vault);
  return { ...run(vault, options), cwd, flag: vault, env: testEnv({ RESEARCH_VAULT_PATH: vault }) };
}

function transport(html = `<p>${QUOTE}</p><p>${PADDING}</p>`) {
  return {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    request(_options, respond) {
      const request = new EventEmitter();
      request.destroy = () => {};
      request.end = () => process.nextTick(() => {
        const response = new EventEmitter();
        response.statusCode = 200;
        response.headers = {};
        respond(response);
        response.emit('data', Buffer.from(`<html>${html}</html>`));
        response.emit('end');
      });
      return request;
    },
  };
}

async function call(fx, name, args, options) {
  const reply = await handleDeskMessage(request(name, args), { ...fx, ...options });
  return reply.result ?? reply.error;
}

async function handIn(fx, pages, slot = 0) {
  assert.deepEqual(await call(fx, 'hand_in', { ticket: fx.tickets.readers[slot], result: { pages } }),
    { content: [{ type: 'text', text: 'accepted: hand_in' }] });
}

function complete(fx, options) {
  return call(fx, 'run_step', { ticket: fx.tickets.step }, { transport: transport(), monotonicNow: () => 0, ...options });
}

async function finish(fx, pages = [page()], options) {
  await handIn(fx, pages);
  assert.equal(answer(await complete(fx, options)).status, 'complete');
}

const evidence = (fx, args, options) => call(fx, 'read_evidence', { ticket: fx.tickets.judge, ...args }, options);
const json = (fx, name) => JSON.parse(readFileSync(join(fx.folder, name), 'utf8'));
const writeJson = (fx, name, data) => writeFileSync(join(fx.folder, name), JSON.stringify(data) + '\n');

function answer(reply) {
  assert.equal(reply.isError, undefined);
  assert.equal(reply.content.length, 1);
  assert.equal(reply.content[0].type, 'text');
  return JSON.parse(reply.content[0].text);
}

function state(root, except, dir = root) {
  return readdirSync(dir).sort().flatMap(name => {
    const path = join(dir, name);
    if (path === except) return [];
    const relative = path.slice(root.length + 1);
    const entry = lstatSync(path);
    if (entry.isSymbolicLink()) return [[relative, readlinkSync(path)]];
    if (entry.isDirectory()) return [[relative, null], ...state(root, except, path)];
    return [[relative, readFileSync(path)]];
  });
}

async function reject(fx, expected, ask, { charged = false } = {}) {
  const except = charged ? join(fx.folder, COUNTER) : undefined;
  const before = state(fx.vault, except);
  const reply = await ask();
  assert.deepEqual(state(fx.vault, except), before);
  assert.deepEqual(reply, typeof expected === 'string' ? refusal(expected) : expected);
  return reply;
}

const oldSource = (fx, body = storedBody, url = URL) => put(fx.vault, 'source', OLD,
  { source_url: url, source_type: 'article' }, body);

test('the judge ticket reads its completed run without a lease or a vault write', async t => {
  const fx = fixture(t);
  await finish(fx);
  const except = join(fx.folder, COUNTER);
  const before = state(fx.vault, except);
  assert.deepEqual(answer(await evidence(fx, { view: 'list' })), {
    view: 'list', total: 1, pages: [{
      i: 0, title: 'Reference guide', url: URL, status: 'captured', fill: 'not-stored', claims: 0, quotesFound: 0, text: false,
      authorityBasis: 'official-docs',
    }],
  });
  assert.deepEqual(state(fx.vault, except), before);
});

test('the run record stores only the SHA-256 hash of the issued judge ticket', async t => {
  const fx = fixture(t);
  await finish(fx);
  const { tickets: { judge } } = fx;
  assert.match(judge, /^run-[a-z0-9]{12}\.j\.[A-Za-z0-9_-]{43}$/);
  const bytes = readFileSync(join(fx.folder, 'run.json'), 'utf8');
  assert.deepEqual(JSON.parse(bytes).judge, { ticketSha256: createHash('sha256').update(judge).digest('hex') });
  assert.ok(!bytes.includes(judge));
  assert.equal(answer(await evidence(fx, { view: 'list' })).total, 1);
});

test('evidence refuses a well-formed judge ticket with the wrong secret', async t => {
  const fx = fixture(t);
  await finish(fx);
  const ticket = wrongSecret(fx.tickets.judge);
  await reject(fx, 'bad-ticket', () => evidence(fx, { view: 'list', ticket }));
});

test('a record without judge is refused before evidence is read', async t => {
  const fx = fixture(t);
  await finish(fx);
  const { judge, ...record } = json(fx, 'run.json');
  writeJson(fx, 'run.json', record);
  await reject(fx, 'bad-ticket', () => evidence(fx, { view: 'list', ticket: fx.tickets.step }));
});

for (const [name, tool, extra, ticket, reason] of [
  ['a reader result sent with a valid judge ticket', 'hand_in', { result: { pages: [] } }, fx => fx.tickets.judge, 'bad-proposal unknown-field'],
  ['a malformed judge hand-in', 'hand_in', { result: { pages: [] } }, fx => fx.tickets.judge + MARKER, 'bad-ticket'],
  ['a judge ticket on run_step', 'run_step', {}, fx => fx.tickets.judge, 'wrong-tool'],
  ['a reader ticket on read_evidence', 'read_evidence', { view: 'list' }, fx => fx.tickets.readers[0], 'wrong-tool'],
  ['a step ticket on read_evidence', 'read_evidence', { view: 'list' }, fx => fx.tickets.step, 'wrong-tool'],
  ['an empty evidence ticket', 'read_evidence', { view: 'list' }, () => '', 'no-ticket'],
  ['a run key alone on read_evidence', 'read_evidence', { view: 'list' }, fx => fx.runKey, 'bad-ticket'],
]) {
  test(`Desk refuses ${name} with ${reason}`, async t => {
    const fx = fixture(t);
    await finish(fx);
    await reject(fx, reason, () => call(fx, tool, { ...extra, ticket: ticket(fx) }, { transport: transport() }));
  });
}

for (const [name, expected, ticket, options] of [
  ['a well-formed judge ticket with the wrong secret', 'bad-ticket', fx => wrongSecret(fx.tickets.judge)],
  ['a cancelled judge ticket', 'cancelled', async fx => { await cancelRun(fx.vault, fx.runKey); return fx.tickets.judge; }],
  ['an expired judge ticket', 'expired', fx => fx.tickets.judge, { now: EXPIRED }],
]) {
  test(`judge hand-in refuses ${name} with ${expected}`, async t => {
    const fx = fixture(t);
    const args = { ticket: await ticket(fx), result: { pages: [] } };
    await reject(fx, expected, () => call(fx, 'hand_in', args, options));
  });
}

test('evidence refuses a judge ticket whose key was changed to another existing run', async t => {
  const fx = fixture(t);
  const another = { ...fx, ...run(fx.vault) };
  await finish(fx);
  await finish(another, []);
  const ticket = another.runKey + fx.tickets.judge.slice(fx.runKey.length);
  await reject(fx, 'bad-ticket', () => evidence(fx, { view: 'list', ticket }));
});

test('evidence refuses a record with an extra judge key', async t => {
  const fx = fixture(t);
  await finish(fx);
  const record = json(fx, 'run.json');
  writeJson(fx, 'run.json', { ...record, judge: { ...record.judge, extra: MARKER } });
  await reject(fx, 'bad-ticket', () => evidence(fx, { view: 'list' }));
});

for (const [tool, args] of [
  ['read_evidence', { view: 'page', page: 0 }],
  ['hand_in', { result: { pages: [] } }],
]) {
  test(`${tool} gives a judge the same bad-ticket bytes for a missing or cut-short run record`, async t => {
    const fx = fixture(t);
    await finish(fx, [page({ claims: [claim(QUOTE)] })]);
    const record = join(fx.folder, 'run.json');
    rmSync(record);
    const input = JSON.stringify(request(tool, { ticket: fx.tickets.judge, ...args }));
    const ask = async () => {
      const before = state(fx.vault);
      let reply;
      const opens = await watchFileOpens(t, async () => { reply = await handleDeskLine(input, fx); });
      assert.ok(opens.every(([, path]) => path === record), JSON.stringify(opens));
      assert.deepEqual(state(fx.vault), before);
      return reply;
    };
    const missing = await ask();
    assert.equal(missing, JSON.stringify({ jsonrpc: '2.0', id: 1, result: refusal('bad-ticket') }));
    writeFileSync(record, '{"judge":');
    assert.equal(await ask(), missing);
  });
}

test('evidence refuses a cancelled judge ticket', async t => {
  const fx = fixture(t);
  await finish(fx);
  await cancelRun(fx.vault, fx.runKey);
  await reject(fx, 'cancelled', () => evidence(fx, { view: 'list' }));
});

test('evidence refuses an expired judge ticket', async t => {
  const fx = fixture(t);
  await finish(fx);
  await reject(fx, 'expired', () => evidence(fx, { view: 'list' }, { now: EXPIRED }));
});

test('evidence refuses another run’s valid judge ticket when a run key is expected', async t => {
  const fx = fixture(t);
  const another = { ...fx, ...run(fx.vault) };
  await finish(fx);
  await finish(another, []);
  await reject(fx, 'bad-ticket', () => evidence(fx, { view: 'list', ticket: another.tickets.judge }, { expectedRunKey: fx.runKey }));
});

for (const [view, args] of [['list', {}], ['page', { page: 0 }], ['text', { page: 0 }], ['search', { words: ['sentence'] }]]) {
  for (const stage of ['a slot is open', 'the last page has no final row']) {
    test(`${view} refuses as not-ready when ${stage}`, async t => {
      const fx = fixture(t, { slots: 2 });
      await handIn(fx, [failed(), page()]);
      if (stage === 'a slot is open') {
        assert.equal(answer(await complete(fx)).status, 'waiting');
      } else {
        await handIn(fx, [], 1);
        assert.deepEqual(await complete(fx, { event: point => {
          if (point === 'after-capture-write') throw new Error(MARKER);
        } }), internal);
        assert.ok(existsSync(join(fx.folder, 'page-0.json')));
        assert.ok(!existsSync(join(fx.folder, 'page-1.json')));
      }
      const log = join(fx.cwd, 'desk.jsonl');
      fx.env.RESEARCH_VAULT_DESK_LOG = log;
      await reject(fx, 'not-ready', () => evidence(fx, { view, ...args }));
      assert.equal(readFileSync(log, 'utf8'), '{"tool":"read_evidence","accepted":false}\n');
    });
  }
}

test('list returns the repaired addresses and final rows for captured, reused, failed and same-document pages', async t => {
  const fx = fixture(t, { storeText: true });
  const reusedURL = 'https://old.example.org/archive.html';
  oldSource(fx, storedBody, reusedURL);
  await finish(fx, [
    page({ url: URL.replace('https:', 'http:'), claims: [claim(QUOTE)] }),
    page({ url: reusedURL, title: 'Hand-in title' }),
    failed(),
    page({ url: MIRROR, title: 'Mirror', claims: [claim(QUOTE)] }),
  ]);
  assert.deepEqual(answer(await evidence(fx, { view: 'list' })), { view: 'list', total: 4, pages: [
    { i: 0, title: 'Reference guide', url: URL, status: 'captured', fill: 'filled', claims: 1, quotesFound: 1, text: true, authorityBasis: 'official-docs' },
    { i: 1, title: 'Hand-in title', url: reusedURL, status: 'reused', fill: 'kept', claims: 0, quotesFound: 0, text: true, authorityBasis: 'unknown' },
    { i: 2, title: 'Failed', url: FAIL, status: 'failed', code: 'policy-refused', claims: 1, quotesFound: 0, text: false },
    { i: 3, title: 'Mirror', url: MIRROR, status: 'same-document', sameAs: 0, claims: 1, quotesFound: 1, text: true, authorityBasis: 'official-docs' },
  ] });
});

const listed = async (fx, options) => answer(await evidence(fx, { view: 'list' }, options)).pages;

test('list gives the judge the authorityBasis of a captured source, and no value for a failed page', async t => {
  const fx = fixture(t);
  await finish(fx, [page({ authorityBasis: 'spec' }), failed()]);
  const [captured, failure] = await listed(fx);
  assert.equal(captured.authorityBasis, 'spec');
  assert.equal(failure.status, 'failed');
  assert.equal(Object.hasOwn(failure, 'authorityBasis'), false);
});

test('list gives a same-document page the authorityBasis of the source it points to', async t => {
  const fx = fixture(t, { storeText: true });
  await finish(fx, [page({ authorityBasis: 'spec', claims: [claim(QUOTE)] }),
    page({ url: MIRROR, authorityBasis: 'community-report', claims: [claim(QUOTE)] })]);
  const [, mirror] = await listed(fx);
  assert.deepEqual([mirror.status, mirror.authorityBasis], ['same-document', 'spec']);
});

test('list gives a reused source the authorityBasis of its entry, not the one the reader handed in', async t => {
  const fx = fixture(t);
  put(fx.vault, 'source', OLD, { source_url: URL, source_type: 'article', authority_basis: 'community-report' }, storedBody);
  await finish(fx, [page({ authorityBasis: 'official-docs' })]);
  const [reused] = await listed(fx);
  assert.deepEqual([reused.status, reused.authorityBasis], ['reused', 'community-report']);
});

for (const [name, value] of [['no authority_basis', undefined], ['an authority_basis outside the taxonomy', 'hearsay'], ['a list as its authority_basis', ['spec']]]) {
  test(`list gives unknown for a source entry with ${name}`, async t => {
    const fx = fixture(t);
    put(fx.vault, 'source', OLD, { source_url: URL, source_type: 'article', authority_basis: value }, storedBody);
    await finish(fx);
    assert.equal((await listed(fx))[0].authorityBasis, 'unknown');
  });
}

test('a run takes the whole source at an address, and finds its text, with an excerpt of it in the vault', async t => {
  const fx = fixture(t);
  oldSource(fx);
  const cut = captureExcerpt(fx.vault, OLD, [{ quote: QUOTE }, PADDING.trim().slice(0, 80)], { title: 'A cut of the reference', pluginRoot: REPO_ROOT });
  assert.ok('id' in cut, JSON.stringify(cut));
  await finish(fx, [page({ claims: [claim(QUOTE)] })]);
  assert.equal(json(fx, 'page-0.json').sourceId, OLD);
  assert.deepEqual(answer(await evidence(fx, { view: 'search', words: ['whole sentence'] })),
    { view: 'search', hits: [{ i: 0, n: 3, text: QUOTE }], more: false });
});

test('page returns the exact evidence for stored, live and missing quotes', async t => {
  const fx = fixture(t, { liveCheck: true });
  oldSource(fx);
  await finish(fx, [page({ claims: [claim(QUOTE), claim(LIVE), claim(MISSING)] })], { transport: transport(`<p>${LIVE}</p>`) });
  assert.deepEqual(answer(await evidence(fx, { view: 'page', page: 0 })), { view: 'page', i: 0, total: 3, claims: [
    { n: 0, ...claim(QUOTE), found: true, foundIn: 'body', lines: [3], occurrences: 1, context: '# Old reference / ' + QUOTE + ' / ' + PADDING },
    { n: 1, ...claim(LIVE), found: true, foundIn: 'page', lines: [1], occurrences: 1, context: LIVE },
    { n: 2, ...claim(MISSING), found: false, reason: 'not-found' },
  ] });
});

test('page gives exactly too-short for a quote below the quote checker’s character minimum', async t => {
  const fx = fixture(t);
  oldSource(fx);
  const short = claim('It is too short.');
  await finish(fx, [page({ claims: [short] })]);
  assert.deepEqual(answer(await evidence(fx, { view: 'page', page: 0 })).claims,
    [{ n: 0, ...short, found: false, reason: 'too-short' }]);
});

test('page maps an unknown saved quote reason to other without echoing it', async t => {
  const fx = fixture(t);
  await finish(fx, [page({ claims: [claim(MISSING)] })]);
  writeJson(fx, 'quotes-0.json', [{ n: 0, found: false, reason: 'unrecognized diagnostic ' + MARKER }]);
  const reply = await evidence(fx, { view: 'page', page: 0 });
  assert.equal(answer(reply).claims[0].reason, 'other');
  assert.ok(!reply.content[0].text.includes(MARKER));
});

test('page keeps the run-wide claim numbers on a later page', async t => {
  const fx = fixture(t);
  await finish(fx, [failed(), page({ claims: [claim(MISSING)] })]);
  assert.deepEqual(answer(await evidence(fx, { view: 'page', page: 1 })).claims,
    [{ n: 1, ...claim(MISSING), found: false, reason: 'no-stored-text' }]);
});

test('page shows only found false for a failed page’s claim with no quote file', async t => {
  const fx = fixture(t);
  await finish(fx, [failed()]);
  assert.equal(existsSync(join(fx.folder, 'quotes-0.json')), false);
  assert.deepEqual(answer(await evidence(fx, { view: 'page', page: 0 })), { view: 'page', i: 0, total: 1,
    claims: [{ n: 0, ...claim(MISSING), found: false }],
  });
});

test('text returns the exact body lines, including the title and final blank line', async t => {
  const fx = fixture(t);
  oldSource(fx);
  await finish(fx);
  assert.deepEqual(answer(await evidence(fx, { view: 'text', page: 0 })), { view: 'text', i: 0, from: 1, total: 6,
    lines: [{ n: 1, text: '# Old reference' }, { n: 2, text: '' }, { n: 3, text: QUOTE }, { n: 4, text: '' },
      { n: 5, text: PADDING }, { n: 6, text: '' }],
  });
});

test('text selects a range and gives the next line and total', async t => {
  const fx = fixture(t);
  oldSource(fx);
  await finish(fx);
  assert.deepEqual(answer(await evidence(fx, { view: 'text', page: 0, from: 2, lines: 2 })),
    { view: 'text', i: 0, from: 2, total: 6, next: 4, lines: [{ n: 2, text: '' }, { n: 3, text: QUOTE }] });
});

// A request with no line count uses the default 100 lines.
test('text defaults to 100 lines and gives next as 101', async t => {
  const fx = fixture(t);
  oldSource(fx, Array.from({ length: 150 }, (_, i) => 'Line ' + (i + 1)).join('\n'));
  await finish(fx);
  const result = answer(await evidence(fx, { view: 'text', page: 0 }));
  assert.deepEqual(result.lines, Array.from({ length: 100 }, (_, i) => ({ n: i + 1, text: 'Line ' + (i + 1) })));
  assert.equal(result.next, 101);
});

test('text pages long multibyte lines within 48000 bytes and reaches the end in line order', async t => {
  const fx = fixture(t);
  const text = '𐐀'.repeat(2000);
  oldSource(fx, '# Old reference\n' + Array(14).fill(text + 'tail\n').join(''));
  await finish(fx);
  const all = [];
  let from = 1;
  for (let calls = 0; calls < 15; calls++) {
    const reply = await evidence(fx, { view: 'text', page: 0, from });
    const result = answer(reply);
    assert.ok(Buffer.byteLength(reply.content[0].text) <= 48000);
    for (const line of result.lines) {
      assert.ok(line.text.isWellFormed());
      all.push(line);
    }
    if (result.next === undefined) {
      assert.ok(calls > 0);
      assert.deepEqual(all, [{ n: 1, text: '# Old reference' },
        ...Array.from({ length: 14 }, (_, i) => ({ n: i + 2, text })), { n: 16, text: '' }]);
      return;
    }
    assert.equal(result.next, from + result.lines.length);
    assert.ok(result.next > from);
    from = result.next;
  }
  assert.fail('next did not reach the end');
});

test('text line numbers locate the quote found by the sources step', async t => {
  const fx = fixture(t);
  oldSource(fx);
  await finish(fx, [page({ claims: [claim(QUOTE)] })]);
  const [n] = json(fx, 'quotes-0.json')[0].lines;
  const found = answer(await evidence(fx, { view: 'text', page: 0, from: n, lines: 1 }));
  assert.equal(found.lines[0].n, n);
  assert.match(found.lines[0].text, /^A whole sentence/);
});

test('text refuses a source that holds only its title line', async t => {
  const fx = fixture(t);
  await finish(fx);
  await reject(fx, 'no-text', () => evidence(fx, { view: 'text', page: 0 }), { charged: true });
});

test('text refuses a failed page with no source', async t => {
  const fx = fixture(t);
  await finish(fx, [failed()]);
  await reject(fx, 'no-source', () => evidence(fx, { view: 'text', page: 0 }), { charged: true });
});

test('search requires all words in the same line', async t => {
  const fx = fixture(t);
  oldSource(fx, `# Old reference\n${PADDING}\nsentence\nsentence stored\nstored\n`);
  await finish(fx);
  assert.deepEqual(answer(await evidence(fx, { view: 'search', words: ['sentence', 'stored'] })),
    { view: 'search', hits: [{ i: 0, n: 4, text: 'sentence stored' }], more: false });
});

test('search ignores letter case and matches literal punctuation', async t => {
  const fx = fixture(t);
  oldSource(fx, `# Old reference\n${PADDING}\nSome UPPER.case\nSome UPPER-case\n`);
  await finish(fx);
  assert.deepEqual(answer(await evidence(fx, { view: 'search', words: ['upper.CASE'] })),
    { view: 'search', hits: [{ i: 0, n: 3, text: 'Some UPPER.case' }], more: false });
});

test('search can be restricted to one page', async t => {
  const fx = fixture(t, { storeText: true });
  await finish(fx, [page(), page({ url: 'https://docs.example.org/another', title: 'Another reference' })]);
  const found = answer(await evidence(fx, { view: 'search', page: 1, words: ['whole sentence'] }));
  assert.deepEqual(found.hits.map(({ i, text }) => [i, text]), [[1, QUOTE]]);
  assert.equal(found.more, false);
});

for (const [matches, more] of [[50, false], [51, true]]) {
  const name = more ? 'search returns the first 50 hits with more true' : 'search returns exactly 50 hits with more false';
  test(name, async t => {
    const fx = fixture(t);
    oldSource(fx, '# Old reference\n' + ('A hit is on this line.\n').repeat(matches));
    await finish(fx);
    assert.deepEqual(answer(await evidence(fx, { view: 'search', words: ['hit'] })), { view: 'search', more,
      hits: Array.from({ length: 50 }, (_, i) => ({ i: 0, n: i + 2, text: 'A hit is on this line.' })),
    });
  });
}

test('search finds no hit for a term in a title when the source holds no stored text', async t => {
  const fx = fixture(t);
  await finish(fx, [page({ title: MARKER })]);
  assert.deepEqual(answer(await evidence(fx, { view: 'search', words: [MARKER] })),
    { view: 'search', hits: [], more: false });
});

test('search returns each line once under the first page of a shared source', async t => {
  const fx = fixture(t);
  oldSource(fx);
  await finish(fx, [page(), page({ url: MIRROR, claims: [claim(QUOTE)] })]);
  assert.equal(json(fx, 'page-1.json').status, 'same-document');
  assert.deepEqual(answer(await evidence(fx, { view: 'search', words: ['whole sentence'] })),
    { view: 'search', hits: [{ i: 0, n: 3, text: QUOTE }], more: false });
});

async function collect(fx, args, field, key) {
  const all = [];
  let from = 0;
  let providedNext = false;
  for (let calls = 0; calls < 80; calls++) {
    const reply = await evidence(fx, { ...args, from });
    assert.ok(Buffer.byteLength(reply.content[0].text) <= 48000);
    const result = answer(reply);
    all.push(...result[field].map(item => item[key]));
    if (result.next === undefined) {
      assert.equal(providedNext, true);
      assert.equal(all.length, result.total);
      return all;
    }
    assert.equal(result.next, from + result[field].length);
    assert.ok(result.next > from);
    from = result.next;
    providedNext = true;
  }
  assert.fail('next did not reach the end');
}

test('list stays within 48000 UTF-8 bytes and next visits every page once', async t => {
  const fx = fixture(t, { slots: 4 });
  for (let slot = 0; slot < 4; slot++) {
    await handIn(fx, Array.from({ length: 8 }, (_, i) => page({
      title: '𐐀'.repeat(300), url: FAIL + '/' + slot + '/' + i + '/' + 'a'.repeat(900),
    })), slot);
  }
  assert.equal(answer(await complete(fx)).status, 'complete');
  assert.deepEqual(await collect(fx, { view: 'list' }, 'pages', 'i'), Array.from({ length: 32 }, (_, i) => i));
});

test('page stays within 48000 UTF-8 bytes and next visits every claim once', async t => {
  const fx = fixture(t);
  await finish(fx, [page({ url: FAIL, claims: Array.from({ length: 8 }, () => ({
    claim: '𐐀'.repeat(600), quote: '𐐀'.repeat(1200),
  })) })]);
  assert.deepEqual(await collect(fx, { view: 'page', page: 0 }, 'claims', 'n'), [0, 1, 2, 3, 4, 5, 6, 7]);
});

test('a single oversized claim cuts its longest text field and marks cut true', async t => {
  const fx = fixture(t);
  oldSource(fx);
  await finish(fx, [page({ claims: [claim(QUOTE)] })]);
  const [quote] = json(fx, 'quotes-0.json');
  const context = '𐐀'.repeat(13000);
  writeJson(fx, 'quotes-0.json', [{ ...quote, context }]);
  const reply = await evidence(fx, { view: 'page', page: 0 });
  assert.ok(Buffer.byteLength(reply.content[0].text) <= 48000);
  const result = answer(reply);
  assert.equal(result.next, undefined);
  const [{ context: excerpt, ...item }] = result.claims;
  assert.deepEqual(item, { n: 0, ...claim(QUOTE), found: true, foundIn: 'body', lines: [3], occurrences: 1, cut: true });
  assert.ok(excerpt.length > 0 && excerpt.length < context.length && context.startsWith(excerpt));
});

test('page removes orphan tags when the 48000 UTF-8 bytes cut splits a saved context flag', async t => {
  const fx = fixture(t);
  oldSource(fx);
  await finish(fx, [page({ claims: [claim(QUOTE)] })]);
  const want = { view: 'page', i: 0, claims: [{
    n: 0, claim: 'This is a claim.', quote: QUOTE, found: true, foundIn: 'body',
    lines: [3], occurrences: 1, context: '', cut: true,
  }], total: 1 };
  // Leave eight bytes for the black flag and its first tag, with the other tags beyond the cut.
  const prefix = 'x'.repeat(48000 - Buffer.byteLength(JSON.stringify(want)) - 8);
  const [quote] = json(fx, 'quotes-0.json');
  writeJson(fx, 'quotes-0.json', [{ ...quote, context: prefix + SCOTLAND }]);
  want.claims[0].context = prefix + '🏴';
  const reply = await evidence(fx, { view: 'page', page: 0 });
  assert.ok(Buffer.byteLength(reply.content[0].text) <= 48000);
  assert.deepEqual(answer(reply), want);
});

// The reply keeps the first 50 matching line numbers.
test('page keeps only the first 50 of 10000 saved quote line numbers without marking cut', async t => {
  const fx = fixture(t);
  oldSource(fx);
  await finish(fx, [page({ claims: [claim(QUOTE)] })]);
  const [quote] = json(fx, 'quotes-0.json');
  writeJson(fx, 'quotes-0.json', [{ ...quote, occurrences: 10000, lines: Array.from({ length: 10000 }, (_, i) => i + 2) }]);
  const [item] = answer(await evidence(fx, { view: 'page', page: 0 })).claims;
  assert.equal(item.occurrences, 10000);
  assert.deepEqual(item.lines, Array.from({ length: 50 }, (_, i) => i + 2));
  assert.equal(Object.hasOwn(item, 'cut'), false);
});

// Text keeps 2000 code points per line.
test('text cuts each line at 2000 code points', async t => {
  const fx = fixture(t);
  oldSource(fx, '# Old reference\n' + '𐐀'.repeat(2001) + '\n');
  await finish(fx);
  assert.deepEqual(answer(await evidence(fx, { view: 'text', page: 0, from: 2, lines: 1 })).lines,
    [{ n: 2, text: '𐐀'.repeat(2000) }]);
});

// Search keeps 500 code points per line.
test('search cuts the hit at 500 code points after matching the full line', async t => {
  const fx = fixture(t);
  oldSource(fx, '# Old reference\n' + '𐐀'.repeat(501) + ' tail\n');
  await finish(fx);
  assert.deepEqual(answer(await evidence(fx, { view: 'search', words: ['tail'] })),
    { view: 'search', hits: [{ i: 0, n: 2, text: '𐐀'.repeat(500) }], more: false });
});

test('search removes orphan tags after cutting inside the Scotland flag at 500 code points', async t => {
  const fx = fixture(t);
  const prefix = 'hit' + 'x'.repeat(494);
  oldSource(fx, `# Old reference\n${prefix}${SCOTLAND} tail\n`);
  await finish(fx);
  const [hit] = answer(await evidence(fx, { view: 'search', words: ['hit'] })).hits;
  assert.equal(hit.text, prefix + '\u{1F3F4}');
  assert.doesNotMatch(hit.text, /[\u{E0000}-\u{E007F}]/u);
});

test('search stays within 48000 bytes even before the 50-hit limit', async t => {
  const fx = fixture(t);
  const longHit = 'hit' + '𐐀'.repeat(497);
  oldSource(fx, '# Old reference\n' + (longHit + '\n').repeat(30));
  await finish(fx);
  const reply = await evidence(fx, { view: 'search', words: ['hit'] });
  assert.ok(Buffer.byteLength(reply.content[0].text) <= 48000);
  assert.deepEqual(answer(reply), { view: 'search', more: true,
    hits: Array.from({ length: 23 }, (_, i) => ({ i: 0, n: i + 2, text: longHit })),
  });
});

// Exercise the limits of 1 to 200 lines, 1 to 8 single-line strings, and 1 to 64 code points.
for (const [name, args] of [
  ['lines 0', { view: 'text', page: 0, lines: 0 }],
  ['lines 201', { view: 'text', page: 0, lines: 201 }],
  ['text from 0', { view: 'text', page: 0, from: 0 }],
  ['no words', { view: 'search', words: [] }],
  ['nine words', { view: 'search', words: Array(9).fill('word') }],
  ['a word of 65 code points', { view: 'search', words: ['𐐀'.repeat(65)] }],
  ['an empty word', { view: 'search', words: [''] }],
  ['a word with a line feed', { view: 'search', words: ['two\nlines'] }],
  ['a word with a control character', { view: 'search', words: ['two\u0007words'] }],
  ['an unknown view', { view: 'invented' }],
  ['an unknown argument', { view: 'list', path: MARKER }],
  ['page on list', { view: 'list', page: 0 }],
  ['no page on page', { view: 'page' }],
  ['no page on text', { view: 'text' }],
  ['from on search', { view: 'search', words: ['word'], from: 1 }],
]) {
  test(`evidence refuses ${name} before checking the ticket`, async t => {
    const fx = fixture(t);
    await finish(fx);
    await reject(fx, 'bad-arguments', () => evidence(fx, { ticket: MARKER, ...args }));
  });
}

test('evidence with a valid judge ticket rejects bad arguments before opening run.json', async t => {
  const fx = fixture(t);
  await finish(fx);
  await reject(fx, 'bad-arguments', async () => {
    let reply;
    const opens = await watchFileOpens(t, async () => { reply = await evidence(fx, { view: 'text', page: 0, lines: 0 }); });
    assert.deepEqual(opens, []);
    return reply;
  });
});

test('evidence refuses a page number outside the run', async t => {
  const fx = fixture(t);
  await finish(fx);
  await reject(fx, 'bad-arguments', () => evidence(fx, { view: 'page', page: 1 }));
});

test('the last allowed call publishes the evidence count and the following call leaves it alone', async t => {
  const fx = fixture(t);
  await finish(fx);
  const options = { evidenceCallLimit: 2 };
  const args = { view: 'list' };
  assert.equal(answer(await evidence(fx, args, options)).total, 1);
  assert.equal(json(fx, COUNTER), 1);
  assert.equal(answer(await evidence(fx, args, options)).total, 1);
  assert.equal(json(fx, COUNTER), 2);
  await reject(fx, 'call-limit', () => evidence(fx, args, options));
  assert.equal(json(fx, COUNTER), 2);
});

// The run allows 300 evidence calls.
test('the default counter admits call 300 and refuses call 301', async t => {
  const fx = fixture(t);
  await finish(fx);
  writeJson(fx, COUNTER, 299);
  assert.equal(answer(await evidence(fx, { view: 'list' })).total, 1);
  assert.equal(json(fx, COUNTER), 300);
  await reject(fx, 'call-limit', () => evidence(fx, { view: 'list' }));
});

test('at the call limit evidence reads no slot, page or quotes file', async t => {
  const fx = fixture(t, { storeText: true });
  await finish(fx, [page({ claims: [claim(QUOTE)] })]);
  writeJson(fx, COUNTER, 2);
  await reject(fx, 'call-limit', async () => {
    let reply;
    const opens = await watchFileOpens(t, async () => {
      reply = await evidence(fx, { view: 'page', page: 0 }, { evidenceCallLimit: 2 });
    });
    assert.deepEqual(new Set(opens.map(([, path]) => path)), new Set([join(fx.folder, 'run.json'), join(fx.folder, COUNTER)]));
    return reply;
  });
});

test('a damaged evidence counter returns the fixed internal error and preserves its bytes', async t => {
  const fx = fixture(t);
  await finish(fx);
  writeFileSync(join(fx.folder, COUNTER), '1x');
  await reject(fx, internal, () => evidence(fx, { view: 'list' }));
  assert.equal(readFileSync(join(fx.folder, COUNTER), 'utf8'), '1x');
});

test('evidence publishes a complete counter by rename over the previous complete value', async t => {
  const fx = fixture(t);
  await finish(fx);
  writeJson(fx, COUNTER, 9);
  const target = join(fx.folder, COUNTER);
  const publications = [];
  const rename = fs.renameSync;
  const watching = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to !== target) return rename(from, to);
    const before = readFileSync(target, 'utf8');
    const prepared = readFileSync(from, 'utf8');
    rename(from, to);
    publications.push([before, prepared, readFileSync(target, 'utf8')]);
  });
  syncBuiltinESMExports();
  let writes;
  try {
    writes = await watchFs(t, ['openSync', 'writeFileSync', 'truncateSync'], async () => {
      assert.equal(answer(await evidence(fx, { view: 'list' })).total, 1);
    });
  } finally {
    watching.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(writes.filter(([, path]) => path === target), []);
  assert.deepEqual(publications, [['9\n', '10\n', '10\n']]);
});

test('a ready call charges the counter before building an answer that fails', async t => {
  const fx = fixture(t);
  oldSource(fx);
  await finish(fx, [page({ claims: [claim(QUOTE)] })]);
  writeFileSync(join(fx.folder, 'quotes-0.json'), MARKER);
  await reject(fx, internal, () => evidence(fx, { view: 'page', page: 0 }), { charged: true });
  assert.equal(json(fx, COUNTER), 1);
});

test('page refuses a quotes file linked outside the run without opening it', async t => {
  const fx = fixture(t);
  await finish(fx, [page({ claims: [claim(QUOTE)] })]);
  const link = join(fx.folder, 'quotes-0.json');
  const outside = join(fx.cwd, 'saved-quotes.json');
  renameSync(link, outside);
  symlinkSync(outside, link, 'file');
  const before = readFileSync(outside);
  await reject(fx, internal, async () => {
    let reply;
    const opens = await watchFileOpens(t, async () => { reply = await evidence(fx, { view: 'page', page: 0 }); });
    assert.ok(opens.every(([, path]) => dirname(path) === fx.folder && path !== link), JSON.stringify(opens));
    return reply;
  }, { charged: true });
  assert.deepEqual(readFileSync(outside), before);
});

test('a thrown quote read still writes an accepted false Desk log line', async t => {
  const fx = fixture(t);
  await finish(fx, [page({ claims: [claim(QUOTE)] })]);
  writeFileSync(join(fx.folder, 'quotes-0.json'), MARKER);
  const log = join(fx.cwd, 'desk.jsonl');
  fx.env.RESEARCH_VAULT_DESK_LOG = log;
  await reject(fx, internal, () => evidence(fx, { view: 'page', page: 0 }), { charged: true });
  assert.equal(readFileSync(log, 'utf8'), '{"tool":"read_evidence","accepted":false}\n');
});

test('the evidence count survives two separate Desk server processes', { timeout: 45000 }, async t => {
  const fx = fixture(t, { now: new Date() });
  await finish(fx);
  const log = join(fx.cwd, 'network.log');
  const input = JSON.stringify(request('read_evidence', { ticket: fx.tickets.judge, view: 'list' })) + '\n';
  for (const expected of [1, 2]) {
    const child = spawnSync(process.execPath, [...noNetworkArgs, SERVER], {
      cwd: fx.cwd, env: testEnv({ RESEARCH_VAULT_PATH: fx.vault, RV_TEST_NET_LOG: log }),
      input, encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL',
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(answer(JSON.parse(child.stdout).result).total, 1);
    assert.equal(json(fx, COUNTER), expected);
  }
  assert.equal(readFileSync(log, 'utf8'), 'loaded\nloaded\n');
});

const VIEWS = [{ view: 'list' }, { view: 'page', page: 0 }, { view: 'text', page: 0 }, { view: 'search', words: [MARKER] }];

async function onlyRunEvidence(fx) {
  for (const args of VIEWS) {
    const reply = await evidence(fx, args);
    const result = answer(reply);
    assert.equal(result.view, args.view);
    assert.ok(!reply.content[0].text.includes(MARKER));
    if (args.view === 'search') assert.deepEqual(result, { view: 'search', hits: [], more: false });
  }
}

async function allowlistFixture(t) {
  const fx = fixture(t, { storeText: true });
  oldSource(fx, `# Other source\n${MARKER} ${PADDING}\n`, 'https://unrelated.example.org/private');
  await finish(fx, [page({ claims: [claim(QUOTE)] }), page({ url: MIRROR, claims: [claim(QUOTE)] })]);
  return fx;
}

const SCHEMAS = ['schema/taxonomy.json', 'schema/frontmatter.schema.json'].map(name => join(REPO_ROOT, name));

async function assertEvidenceOpens(t, fx, dispatch, selection = []) {
  // Read the fixture's page-<i>.json rows to name the sources allowed alongside quotes-<i>.json.
  const ids = [json(fx, 'page-0.json').sourceId, json(fx, 'page-1.json').sourceId];
  const paths = [
    ...['run.json', 'slot-1.json', 'page-0.json', 'page-1.json', 'quotes-0.json', 'quotes-1.json', COUNTER].map(name => join(fx.folder, name)),
    ...ids.map(id => join(fx.vault, 'sources', id + '.md')),
    // The list view checks authorityBasis against the plugin's own taxonomy.
    ...SCHEMAS,
    ...selection,
  ];
  for (const args of VIEWS) {
    const access = await watchFileOpens(t, async () => {
      const reply = await dispatch(args);
      const result = answer(reply);
      assert.equal(result.view, args.view);
      assert.ok(!reply.content[0].text.includes(MARKER));
      if (args.view === 'search') assert.deepEqual(result, { view: 'search', hits: [], more: false });
    });
    for (const [method, path, flags] of access) {
      if (method === 'openSync' && flags === 'wx' && dirname(path) === fx.folder && /^\.rv-atomic-[a-f0-9-]+\.tmp$/.test(basename(path))) continue;
      assert.ok(paths.includes(path), `${args.view} ${method} opened ${path}`);
    }
    for (const path of [join(fx.folder, 'run.json'), ...selection]) {
      assert.ok(access.some(([, opened]) => opened === path), `${args.view} did not open ${path}`);
    }
  }
}

test('Desk with a vault flag opens only the run files, the bundled schemas and sources named by page rows', async t => {
  const fx = await allowlistFixture(t);
  await assertEvidenceOpens(t, fx, args => evidence(fx, args));
});

test('Desk without a vault flag opens only evidence and named vault-selection files', async t => {
  const fx = await allowlistFixture(t);
  const project = join(fx.cwd, 'project');
  const cwd = join(project, 'work');
  mkdirSync(cwd, { recursive: true });
  const env = testEnv({
    RESEARCH_VAULT_PATH: join(fx.cwd, 'other-vault'), HOME: join(fx.cwd, 'home'),
    XDG_CONFIG_HOME: join(fx.cwd, 'config'), APPDATA: join(fx.cwd, 'appdata'),
  });
  // An outside vault that matches no configured choice also reads the trust record.
  const binding = join(project, '.research-vault.json');
  const configFolder = dirname(configPath({ env, home: env.HOME, platform: process.platform }));
  const config = join(configFolder, 'config.json');
  const trust = join(configFolder, 'trusted-bindings.json');
  mkdirSync(configFolder, { recursive: true });
  const bytes = JSON.stringify({ vault: '../vault', marker: MARKER });
  writeFileSync(binding, bytes);
  writeFileSync(config, JSON.stringify({ vaultPath: join(fx.cwd, MARKER) }));
  writeFileSync(trust, JSON.stringify({ version: 1, bindings: [{
    path: binding, sha256: createHash('sha256').update(bytes).digest('hex'), date: NOW.toISOString(),
  }], marker: MARKER }));
  writeFileSync(join(cwd, 'unrelated.txt'), MARKER);
  await assertEvidenceOpens(t, fx, async args => {
    const message = request('read_evidence', { ticket: fx.tickets.judge, ...args });
    const reply = await handleDeskLine(JSON.stringify(message), { cwd, env, home: env.HOME, now: fx.now });
    assert.ok(!reply.includes(MARKER));
    return JSON.parse(reply).result;
  }, [...SCHEMAS, binding, config, trust]);
});

test('every evidence view answers without accessing a held writer lock or another call’s lease', async t => {
  const fx = fixture(t, { storeText: true });
  await finish(fx, [page({ claims: [claim(QUOTE)] })]);
  const operations = join(fx.vault, '.capture-operations');
  const lock = join(operations, 'writer.lock');
  const lease = join(fx.folder, 'step-lease-1.json');
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({ operationId: 'other-writer' }));
  writeFileSync(lease, JSON.stringify(NOW.getTime() + 60000));
  const before = state(fx.vault, join(fx.folder, COUNTER));
  const access = await watchFs(t, ['existsSync', 'lstatSync', 'statSync', 'readdirSync', 'mkdirSync',
    'openSync', 'readFileSync', 'writeFileSync', 'renameSync', 'unlinkSync', 'utimesSync',
    'rmdirSync', 'rmSync', 'linkSync'], () => onlyRunEvidence(fx));
  const lockPaths = access.flatMap(([, ...args]) => args).filter(path => typeof path === 'string'
    && (path.startsWith(operations) || /[/\\]step-(?:lease|release)-\d+\.json$/.test(path)));
  assert.deepEqual(lockPaths, []);
  assert.deepEqual(state(fx.vault, join(fx.folder, COUNTER)), before);
});

test('every view excludes evidence from another run in the same vault', async t => {
  const fx = fixture(t, { storeText: true });
  const other = { ...fx, ...run(fx.vault, { storeText: true }) };
  await finish(fx, [page({ claims: [claim(QUOTE)] })]);
  await finish(other, [page({ url: 'https://other.example.org/private', title: MARKER,
    claims: [{ claim: MARKER, quote: QUOTE }],
  })], { transport: transport(`<p>${MARKER} ${PADDING}</p>`) });
  await onlyRunEvidence(fx);
});

async function watchFileOpens(t, ask) {
  // Load the tool before observing its data-file opens through ordinary Desk dispatch.
  await import('../bin/lib/research-evidence.ts');
  return watchOpens(t, ask);
}

async function trackReads(t, ask) {
  const access = await watchFs(t, ['readFileSync'], ask);
  return access.map(([, path]) => path).filter(path => typeof path === 'string');
}

for (const [name, sourceId, expected] of [
  ['a note entry id', '2026-01-01-private-note', 'no-text'],
  ['a parent traversal in sourceId', '../notes/2026-01-01-private-note', internal],
]) {
  test(`text refuses a page row with ${name} without reading the note`, async t => {
    const fx = fixture(t);
    await finish(fx);
    const noteId = put(fx.vault, 'note', '2026-01-01-private-note', { sources: [], confidence: 'medium' },
      `# Private\n${MARKER} ${PADDING}\n`);
    const note = join(fx.vault, 'notes', noteId + '.md');
    const before = state(fx.vault);
    writeJson(fx, 'page-0.json', { ...json(fx, 'page-0.json'), sourceId });
    await reject(fx, expected, async () => {
      let reply;
      const opens = await watchFileOpens(t, async () => { reply = await evidence(fx, { view: 'text', page: 0 }); });
      for (const [method, path] of opens) assert.notEqual(resolve(path), note, method + ' opened the note');
      return reply;
    }, { charged: true });
    assert.deepEqual(state(fx.vault).find(([name]) => name === join('notes', noteId + '.md')),
      before.find(([name]) => name === join('notes', noteId + '.md')));
  });
}

async function finishWithMalformedSource(t) {
  const fx = fixture(t);
  oldSource(fx);
  await finish(fx);
  assert.equal(json(fx, 'page-0.json').sourceId, OLD);
  const target = join(fx.vault, 'sources', OLD + '.md');
  const original = readFileSync(target, 'utf8');
  assert.match(original, /^source_url: .+$/m);
  writeFileSync(target, original.replace(/^source_url: .+$/m, 'source_url:\n  - ' + JSON.stringify(URL)));
  return fx;
}

test('list marks a named source with a list in a string field as holding no text', async t => {
  const fx = await finishWithMalformedSource(t);
  assert.equal(answer(await evidence(fx, { view: 'list' })).pages[0].text, false);
});

test('text refuses a named source with a list in a string field', async t => {
  const fx = await finishWithMalformedSource(t);
  await reject(fx, 'no-text', () => evidence(fx, { view: 'text', page: 0 }), { charged: true });
});

test('search skips a named source with a list in a string field', async t => {
  const fx = await finishWithMalformedSource(t);
  assert.deepEqual(answer(await evidence(fx, { view: 'search', words: ['sentence'] })),
    { view: 'search', hits: [], more: false });
});

for (const [name, code, expected] of [
  ['text refuses a source whose file cannot be read', 'EACCES', 'no-text'],
  ['text returns a fixed internal error for a source read that fails with EIO', 'EIO', internal],
]) {
  test(name, async t => {
    const fx = fixture(t);
    oldSource(fx);
    await finish(fx);
    const target = join(fx.vault, 'sources', OLD + '.md');
    await reject(fx, expected, async () => {
      const read = fs.readFileSync;
      const mock = t.mock.method(fs, 'readFileSync', (path, ...rest) => {
        if (path === target) throw Object.assign(new Error(MARKER), { code });
        return read(path, ...rest);
      });
      syncBuiltinESMExports();
      try { return await evidence(fx, { view: 'text', page: 0 }); }
      finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
    }, { charged: true });
  });
}

test('text refuses a note stored at a source path', async t => {
  const fx = fixture(t);
  oldSource(fx);
  await finish(fx);
  const id = put(fx.vault, 'note', '2026-01-01-private-note', { sources: [], confidence: 'medium' },
    `# Private\n${MARKER} ${PADDING}\n`);
  copyFileSync(join(fx.vault, 'notes', id + '.md'), join(fx.vault, 'sources', OLD + '.md'));
  await reject(fx, 'no-text', () => evidence(fx, { view: 'text', page: 0 }), { charged: true });
});

test('text refuses a source path linked outside the vault without reading the target', async t => {
  const fx = fixture(t);
  oldSource(fx);
  await finish(fx);
  const path = join(fx.vault, 'sources', OLD + '.md');
  const outside = join(fx.cwd, 'outside.md');
  renameSync(path, outside);
  symlinkSync(outside, path, 'file');
  const before = readFileSync(outside);
  const reads = await trackReads(t, () => reject(fx, 'no-text', () => evidence(fx, { view: 'text', page: 0 }), { charged: true }));
  assert.ok(!reads.includes(path) && !reads.includes(outside));
  assert.deepEqual(readFileSync(outside), before);
});

test('text refuses a source link to another source inside the vault without opening either path', async t => {
  const fx = fixture(t);
  oldSource(fx);
  await finish(fx);
  const path = join(fx.vault, 'sources', OLD + '.md');
  const id = put(fx.vault, 'source', '2026-01-01-private-source',
    { source_url: 'https://unrelated.example.org/private', source_type: 'article' }, `# Private\n${MARKER} ${PADDING}\n`);
  const target = join(fx.vault, 'sources', id + '.md');
  const before = readFileSync(target);
  rmSync(path);
  symlinkSync(target, path, 'file');
  await reject(fx, 'no-text', async () => {
    let reply;
    const reads = await trackReads(t, async () => { reply = await evidence(fx, { view: 'text', page: 0 }); });
    assert.ok(!reads.includes(path) && !reads.includes(target));
    return reply;
  }, { charged: true });
  assert.deepEqual(readFileSync(target), before);
});

test('text refuses a sources folder linked outside the vault without reading its entries', async t => {
  const fx = fixture(t);
  oldSource(fx);
  await finish(fx);
  const folder = join(fx.vault, 'sources');
  const outside = join(fx.cwd, 'outside-sources');
  renameSync(folder, outside);
  symlinkSync(outside, folder, 'junction');
  const before = state(outside);
  const reads = await trackReads(t, () => reject(fx, 'no-text', () => evidence(fx, { view: 'text', page: 0 }), { charged: true }));
  assert.ok(!reads.includes(join(folder, OLD + '.md')) && !reads.includes(join(outside, OLD + '.md')));
  assert.deepEqual(state(outside), before);
});

async function finishLegacySlot(fx, pages) {
  const result = { pages };
  const resultSha256 = createHash('sha256').update(JSON.stringify(result)).digest('hex');
  writeJson(fx, 'slot-1.json', { kind: 'hand-in', resultSha256, result });
  assert.equal(answer(await complete(fx)).status, 'complete');
}

test('page removes hidden bidi and tag characters from a claim', async t => {
  const fx = fixture(t);
  await finishLegacySlot(fx, [page({ url: FAIL, claims: [{ claim: 'before\u202E\u{E0049}after', quote: QUOTE }] })]);
  assert.equal(answer(await evidence(fx, { view: 'page', page: 0 })).claims[0].claim, 'beforeafter');
});

test('list removes U+202E from a saved legacy reader title', async t => {
  const fx = fixture(t);
  await finishLegacySlot(fx, [page({ title: 'before\u202Eafter' })]);
  assert.equal(answer(await evidence(fx, { view: 'list' })).pages[0].title, 'beforeafter');
});

test('list removes U+200E from an address handed in by a reader', async t => {
  const fx = fixture(t);
  await finish(fx, [page({ url: 'https://docs.example.org/guide\u200E.html' })]);
  assert.equal(answer(await evidence(fx, { view: 'list' })).pages[0].url, URL);
});

test('search removes hidden bidi and tag characters from a hit line', async t => {
  const fx = fixture(t);
  oldSource(fx, `# Old reference\nbefore\u202E\u{E0049}after\n${PADDING}\n`);
  await finish(fx);
  assert.deepEqual(answer(await evidence(fx, { view: 'search', words: ['before'] })).hits,
    [{ i: 0, n: 2, text: 'beforeafter' }]);
});

test('page removes hidden bidi and tag characters from a quote', async t => {
  const fx = fixture(t);
  await finishLegacySlot(fx, [page({ url: FAIL, claims: [claim('before\u202E\u{E0049}after')] })]);
  assert.equal(answer(await evidence(fx, { view: 'page', page: 0 })).claims[0].quote, 'beforeafter');
});

test('page removes hidden bidi and tag characters from saved quote context', async t => {
  const fx = fixture(t);
  oldSource(fx);
  await finish(fx, [page({ claims: [claim(QUOTE)] })]);
  const [quote] = json(fx, 'quotes-0.json');
  writeJson(fx, 'quotes-0.json', [{ ...quote, context: 'before\u202E\u{E0049}after' }]);
  assert.equal(answer(await evidence(fx, { view: 'page', page: 0 })).claims[0].context, 'beforeafter');
});

test('text removes hidden bidi and tag characters from a stored line', async t => {
  const fx = fixture(t);
  oldSource(fx, `# Old reference\nbefore\u202E\u{E0049}after\n${PADDING}\n`);
  await finish(fx);
  assert.equal(json(fx, 'page-0.json').status, 'reused');
  assert.match(readFileSync(join(fx.vault, 'sources', OLD + '.md'), 'utf8'), /\u202E\u{E0049}/u);
  assert.deepEqual(answer(await evidence(fx, { view: 'text', page: 0, from: 2, lines: 1 })).lines,
    [{ n: 2, text: 'beforeafter' }]);
});

test('evidence refusal text does not echo the ticket, search word or page title', async t => {
  const fx = fixture(t);
  await finish(fx, [page({ title: MARKER })]);
  const reply = await reject(fx, 'bad-ticket', () => evidence(fx, { view: 'search', words: [MARKER], ticket: MARKER }));
  assert.ok(!JSON.stringify(reply).includes(MARKER));
});

test('evidence internal error text does not echo the ticket, search word or page title', async t => {
  const fx = fixture(t);
  await finish(fx, [page({ title: MARKER })]);
  writeFileSync(join(fx.folder, 'page-0.json'), MARKER);
  const reply = await reject(fx, internal, () => evidence(fx, { view: 'search', words: [MARKER] }));
  assert.ok(!JSON.stringify(reply).includes(MARKER) && !JSON.stringify(reply).includes(fx.tickets.judge));
});

test('each evidence call writes one Desk log line with its acceptance', async t => {
  const fx = fixture(t);
  await finish(fx);
  const log = join(fx.cwd, 'desk.jsonl');
  fx.env.RESEARCH_VAULT_DESK_LOG = log;
  assert.equal(answer(await evidence(fx, { view: 'list' })).total, 1);
  await reject(fx, 'bad-arguments', () => evidence(fx, { view: MARKER }));
  assert.equal(readFileSync(log, 'utf8'),
    '{"tool":"read_evidence","accepted":true}\n{"tool":"read_evidence","accepted":false}\n');
});
