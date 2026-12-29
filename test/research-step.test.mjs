import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { handleDeskMessage } from '../bin/lib/desk.ts';
import { readEntry } from '../bin/lib/fsutil.ts';
import { fillSource } from '../bin/lib/fill.ts';
import { fetchSource } from '../bin/lib/fetchsource.ts';
import { cancelRun, createRun } from '../bin/lib/research-run.ts';
import { capturedAt, researchReport, runResearchStep } from '../bin/lib/research-step.ts';
import { noNetworkArgs, put, REPO_ROOT, testEnv, tmpVault, watchFs } from './helpers.mjs';

// A sources-only step reports no plan.
const NO_REVIEW = { status: 'none', findings: [] };
const NO_PLAN = { status: 'none', proposal: 0, created: 0, reused: 0, items: [], lint: [] };
const NOW = new Date('2026-01-02T03:04:00.000Z');
const ADDRESS = 'https://docs.example.org/guide.html';
const QUOTE = 'A whole sentence appears inside the stored page.';
const LIVE = 'A different sentence appears only on the live page.';
const MISSING = 'This whole sentence does not occur anywhere.';
const PADDING = 'Additional detail gives the source enough substance for a stored comparison. '.repeat(4);
const HTML = Buffer.from(`<html><p>${QUOTE}</p><p>${PADDING}</p></html>`);
const SCOTLAND = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}';
const HIDDEN_HTML = Buffer.from(`<html><p>before\u0007&#x202E;\u{E0049}\u{E0047}${SCOTLAND}\u200Bafter</p><p>${PADDING}</p></html>`);
const CAPTURED_ID = '2026-01-02-reference-guide';
const OLD_ID = '2026-01-01-old-reference';
const MANIFEST = '.vault-manifest.json';
const MARKER = 'secretnonoutputmarker';
const PRIVATE_QUOTE = `This sentence includes ${MARKER} in its text.`;
const REQUEST = { jsonrpc: '2.0', method: 'tools/call', id: 1 };
const CLI = join(REPO_ROOT, 'bin/research-vault.mjs');
const sha256 = input => createHash('sha256').update(input).digest('hex');
const claim = quote => ({ claim: 'This is a claim.', quote });

function page(extra = {}) {
  return { url: ADDRESS, title: 'Reference guide', domain: 'software-engineering, security',
    topics: 'http, tls', authorityTier: 'primary', authorityBasis: 'official-docs', summary: 'An example summary.',
    subjectName: 'Example tool', subjectVersion: '1.2', claims: [], ...extra };
}

function transport(reply = () => ({ body: HTML }), observe) {
  const asked = [];
  return {
    asked,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    request(opts, respond) {
      const address = `https://${opts.hostname}${opts.port === 443 ? '' : ':' + opts.port}${opts.path}`;
      asked.push(address);
      observe?.(address);
      const { location, body, wait = 0, status = location ? 302 : 200 } = reply(address);
      const request = new EventEmitter();
      request.end = () => {};
      request.destroy = () => {};
      const send = () => {
        const response = new EventEmitter();
        response.statusCode = status;
        response.headers = location ? { location } : {};
        respond(response);
        if (body) response.emit('data', body);
        response.emit('end');
      };
      if (wait instanceof Promise) void wait.then(send);
      else if (wait) setTimeout(send, wait);
      else process.nextTick(send);
      return request;
    },
  };
}

function fixture(t, { storeText = false, liveCheck = false, slots = 1, root, now = NOW, key = 'abcdef123456' } = {}) {
  // The code under test resolves the vault's path. The fixture does the same, so a test that compares a path it built
  // with one the code used also holds where the temporary folder is reached through a link (macOS).
  const cwd = root?.cwd ?? realpathSync.native(tmpVault('rv-research-step-'));
  if (!root) t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const vault = join(cwd, 'vault');
  mkdirSync(vault, { recursive: true });
  const env = testEnv({ RESEARCH_VAULT_PATH: vault });
  const run = createRun(vault, { question: 'What do the references say?', slots, storeText, liveCheck }, now, Buffer.from(key, 'hex'), { version: 1 });
  const folder = join(vault, '.research-tasks', run.runKey);
  const lock = join(vault, '.capture-operations', 'writer.lock');
  return { cwd, vault, env, now, folder, lock, ...run };
}

async function call(fx, name, args, options) {
  const reply = await handleDeskMessage({ ...REQUEST, params: { name, arguments: args } }, { ...fx, ...options });
  return reply.result ?? reply.error;
}
const refusal = reason => ({ isError: true, content: [{ type: 'text', text: 'refused: ' + reason }] });
const callStep = (fx, args = {}, options) => call(fx, 'run_step', { ticket: fx.tickets.step, ...args }, options);
const step = (fx, fake, options) => runResearchStep(fx.tickets.step, [], { ...fx, transport: fake, ...options });

async function handIn(fx, pages, slot = 1) {
  const reply = await call(fx, 'hand_in', { ticket: fx.tickets.readers[slot - 1], result: { pages } });
  assert.deepEqual(reply, { content: [{ type: 'text', text: 'accepted: hand_in' }] });
}
const readJson = (fx, name) => JSON.parse(readFileSync(join(fx.folder, name), 'utf8'));
const entryPath = (fx, id = CAPTURED_ID) => join(fx.vault, 'sources', id + '.md');
const entries = fx => existsSync(join(fx.vault, 'sources')) ? readdirSync(join(fx.vault, 'sources')).sort() : [];
const statusRow = (status, i = 0, extra = {}) => ({ i, status, quotesChecked: 0, quotesFound: 0, ...extra });
const counts = (pages, extra = {}) => ({
  pages, captured: 0, reused: 0, sameDocument: 0, failed: 0, filled: 0, quotesChecked: 0, quotesFound: 0, ...extra,
});
function snapshot(root, withTimes = false) {
  return readdirSync(root, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name)).map(dirent => {
    const path = join(root, dirent.name);
    const stamp = withTimes ? [statSync(path, { bigint: true }).mtimeNs] : [];
    return [dirent.name, ...stamp, dirent.isDirectory() ? snapshot(path, withTimes) : readFileSync(path)];
  });
}

function noRequestOrEntry(fx, fake) {
  assert.deepEqual(entries(fx), []);
  assert.deepEqual(fake.asked, []);
  assert.equal(existsSync(fx.lock), false);
  assert.equal(existsSync(join(fx.vault, '.vault-manifest.json')), false);
}

function oldEntry(fx, url, body = '# Old reference\n', withVersion = true) {
  return put(fx.vault, 'source', OLD_ID, {
    source_url: url, source_type: 'article', ...(withVersion ? { subject: { name: 'Example tool', version: '1.2' } } : {}),
  }, body);
}

test('a run captures the hand-in fields and reports its source without a fetch', async t => {
  const fx = fixture(t);
  await handIn(fx, [page()]);
  const fake = transport();
  assert.deepEqual(await step(fx, fake), {
    status: 'complete', pages: [statusRow('captured', 0, { fill: 'not-stored' })], counts: counts(1, { captured: 1 }), plan: NO_PLAN, review: NO_REVIEW,
  });
  assert.deepEqual(fake.asked, []);
  const { data, body } = readEntry(entryPath(fx));
  assert.deepEqual([data.title, data.source_url, data.domain, data.topics, data.authority_tier, data.authority_basis,
    data.summary, data.subject, data.verifications[0].by_id], [
    'Reference guide', ADDRESS, ['software-engineering', 'security'], ['http', 'tls'], 'primary', 'official-docs',
    'An example summary.', { name: 'Example tool', version: '1.2' }, 'research-orchestrate',
  ]);
  assert.equal(body, '# Reference guide\n');
  assert.equal(readJson(fx, 'page-0.json').sourceId, CAPTURED_ID);
});

test('the step refuses a saved two-line title before making an entry', async t => {
  const fx = fixture(t);
  const result = { pages: [{
    url: ADDRESS, title: 'First line\n' + QUOTE, domain: 'software-engineering', topics: 'http',
    authorityTier: 'primary', authorityBasis: 'official-docs', summary: 'An example summary.', claims: [claim(QUOTE)],
  }] };
  writeFileSync(join(fx.folder, 'slot-1.json'), JSON.stringify({ kind: 'hand-in', result, resultSha256: sha256(JSON.stringify(result)) }));
  const before = snapshot(fx.vault, true);
  const fake = transport();
  await assert.rejects(step(fx, fake), { message: 'invalid research slot file' });
  assert.deepEqual(snapshot(fx.vault, true), before);
  noRequestOrEntry(fx, fake);
});

test('a matching source without claims is reused without changing its bytes', async t => {
  const fx = fixture(t);
  oldEntry(fx, ADDRESS);
  const path = entryPath(fx, OLD_ID);
  const before = readFileSync(path);
  await handIn(fx, [page()]);
  const fake = transport();
  const answer = await step(fx, fake);
  assert.deepEqual(answer.pages, [statusRow('reused', 0, { fill: 'not-stored' })]);
  assert.deepEqual(entries(fx), [OLD_ID + '.md']);
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(fake.asked, []);
});

test('the step keeps using the run record’s real vault path if the alias disappears', async t => {
  const fx = fixture(t, { storeText: true });
  const alias = join(fx.cwd, 'alias');
  symlinkSync(fx.vault, alias, 'junction');
  await handIn(fx, [page()]);
  const fake = transport();
  const answer = await step(fx, fake, { flag: alias, event: point => {
    if (point === 'after-capture-write') unlinkSync(alias);
  } });
  assert.deepEqual(answer.pages, [statusRow('captured', 0, { fill: 'filled' })]);
  assert.equal(existsSync(alias), false);
  assert.equal(existsSync(fx.lock), false);
  assert.deepEqual(fake.asked, [ADDRESS]);
});

test('a reused legacy entry id survives fill and quote refusals and a repeated step', async t => {
  const fx = fixture(t, { storeText: true, liveCheck: true });
  const id = 'guide_legacy';
  put(fx.vault, 'source', id, { created: '2026-01-01', source_url: ADDRESS, source_type: 'article',
    subject: { name: 'Example tool', version: '1.2' } }, `# Old reference\n\n${QUOTE}\n\n${PADDING}\n`);
  const before = readFileSync(entryPath(fx, id));
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  const fake = transport();
  const expected = { status: 'complete', pages: [statusRow('reused', 0, { fill: 'refused', quotesChecked: 1 })],
    counts: counts(1, { reused: 1, quotesChecked: 1 }), plan: NO_PLAN, review: NO_REVIEW };
  assert.deepEqual(await step(fx, fake), expected);
  assert.equal(readJson(fx, 'page-0.json').sourceId, id);
  assert.deepEqual(await step(fx, fake), expected);
  assert.deepEqual(readFileSync(entryPath(fx, id)), before);
  assert.deepEqual(fake.asked, []);
});

test('a majority of matching quotes puts the marked page on the earlier source', async t => {
  const fx = fixture(t);
  oldEntry(fx, ADDRESS, `# Old reference\n\n${QUOTE}\n\n${LIVE}\n\n${PADDING}\n`);
  await handIn(fx, [page(), page({ url: 'https://raw.example.org/guide.md', title: 'Raw guide',
    claims: [claim(QUOTE), claim(LIVE), claim(MISSING)] })]);
  const fake = transport();
  const answer = await step(fx, fake);
  assert.deepEqual(answer.pages[1], statusRow('same-document', 1, { sameAs: 0, quotesChecked: 3, quotesFound: 2 }));
  assert.equal(answer.counts.sameDocument, 1);
  assert.deepEqual(entries(fx), [OLD_ID + '.md']);
  assert.equal(readJson(fx, 'page-1.json').sourceId, OLD_ID);
  assert.equal(readJson(fx, 'quotes-1.json')[0].foundIn, 'body');
  assert.match(readEntry(entryPath(fx, OLD_ID)).data.verifications.at(-1).notes, /run-abcdef123456/);
  assert.deepEqual(fake.asked, []);
});

test('exactly half the marked page quotes found still captures a separate source', async t => {
  const fx = fixture(t);
  oldEntry(fx, ADDRESS, `# Old reference\n\n${QUOTE}\n\n${PADDING}\n`);
  await handIn(fx, [page(), page({ url: 'https://raw.example.org/guide.md', title: 'Raw guide', claims: [claim(QUOTE), claim(MISSING)] })]);
  const answer = await step(fx, transport());
  assert.deepEqual(answer.pages[1], statusRow('captured', 1, { fill: 'not-stored', quotesChecked: 2 }));
  assert.deepEqual(entries(fx), ['2026-01-02-raw-guide.md', OLD_ID + '.md'].sort());
});

test('a page compared with an earlier one first reuses a source that another writer captured meanwhile', async t => {
  const fx = fixture(t);
  oldEntry(fx, ADDRESS, `# Old reference\n\n${QUOTE}\n\n${PADDING}\n`);
  const url = 'https://raw.example.org/guide.md';
  const added = '2026-01-01-concurrent-source';
  await handIn(fx, [page(), page({ url, title: 'Raw guide', claims: [claim(QUOTE), claim(MISSING)] })]);
  let compared = false;
  const fake = transport();
  const answer = await step(fx, fake, { event: point => {
    if (point === 'after-quotes-write') compared = true;
    if (point === 'before-write-lock' && compared && !existsSync(entryPath(fx, added))) {
      // The comparison lock has been released and the capture lock has yet to be taken.
      assert.equal(existsSync(fx.lock), false);
      assert.equal(readJson(fx, 'progress-1.json').compared, true);
      put(fx.vault, 'source', added, {
        source_url: url, source_type: 'article', subject: { name: 'Example tool', version: '1.2' },
      });
    }
  } });
  assert.deepEqual(answer.pages[1], statusRow('reused', 1, { fill: 'not-stored', quotesChecked: 2 }));
  assert.equal(readJson(fx, 'page-1.json').sourceId, added);
  assert.deepEqual(entries(fx), [added + '.md', OLD_ID + '.md'].sort());
  assert.deepEqual(fake.asked, []);
});

for (const [name, code] of [
  ['a malformed entry elsewhere fails the page, not the step', 'error'],
  ['a blocked address stays blocked beside a malformed entry', 'blocked'],
]) {
  test(name, async t => {
    const fx = fixture(t, { storeText: true, liveCheck: true });
    const bad = oldEntry(fx, 'https://other.example.org/guide');
    writeFileSync(entryPath(fx, bad), '---\nnot a key-value line\n---\n');
    if (code === 'blocked') {
      mkdirSync(join(fx.vault, 'meta'));
      writeFileSync(join(fx.vault, 'meta/source-blocklist.json'), JSON.stringify([
        { scope: 'domain', pattern: 'docs.example.org', reason: 'fixture block' },
      ]));
    }
    await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
    const vaultFiles = () => snapshot(fx.vault).filter(([file]) => file !== '.research-tasks');
    const before = vaultFiles();
    const runBefore = snapshot(fx.folder);
    const fake = transport();
    const answer = await step(fx, fake);
    assert.equal(answer.status, 'complete');
    assert.deepEqual(answer.pages, [statusRow('failed', 0, { code })]);
    assert.deepEqual(readJson(fx, 'page-0.json'), answer.pages[0]);
    assert.deepEqual(vaultFiles(), before);
    const allowed = ['page-0.json', 'step-lease-0.json', 'step-release-0.json'];
    assert.deepEqual(snapshot(fx.folder).filter(([file]) => !allowed.includes(file)), runBefore);
    assert.deepEqual(fake.asked, []);
  });
}

test('a malformed entry leaves an earlier-page comparison open for retry', async t => {
  const fx = fixture(t, { storeText: true });
  await handIn(fx, [page(), page({ url: 'https://raw.example.org/guide.md', title: 'Raw guide', claims: [claim(QUOTE)] })]);
  const bad = entryPath(fx, '2026-01-01-malformed');
  const fake = transport();
  let before;
  const vaultFiles = () => snapshot(fx.vault).filter(([file]) => file !== '.research-tasks');
  await assert.rejects(step(fx, fake, { event: point => {
    if (point !== 'before-write-lock' || !existsSync(join(fx.folder, 'page-0.json')) || before) return;
    writeFileSync(bad, '---\nnot a key-value line\n---\n');
    before = vaultFiles();
  } }), { code: 'ENTRY_PARSE', message: /2026-01-01-malformed\.md: .*not a key-value line/ });
  assert.equal(existsSync(join(fx.folder, 'page-1.json')), false);
  assert.equal(existsSync(join(fx.folder, 'quotes-1.json')), false);
  assert.deepEqual(vaultFiles(), before);
  assert.deepEqual(fake.asked, [ADDRESS]);
  put(fx.vault, 'source', '2026-01-01-malformed', { source_url: 'https://other.example.org/guide' });
  const answer = await step(fx, fake);
  assert.equal(answer.status, 'complete');
  assert.deepEqual(answer.pages[1], statusRow('same-document', 1, { sameAs: 0, quotesChecked: 1, quotesFound: 1 }));
  assert.deepEqual(fake.asked, [ADDRESS]);
});

test('a lost page publication rescans before classifying the collision and trying another title', async t => {
  const fx = fixture(t);
  await handIn(fx, [page()]);
  const marker = entryPath(fx, oldEntry(fx, 'https://unused.example.org/guide'));
  const destination = entryPath(fx);
  const link = fs.linkSync;
  let raced;
  const race = t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === destination && !raced) {
      put(fx.vault, 'source', CAPTURED_ID, { source_url: 'https://other.example.org/guide' });
      raced = readFileSync(destination);
    }
    link(from, to);
  });
  const fake = transport();
  const access = await watchFs(t, ['readFileSync'], async () => {
    try {
      const answer = await step(fx, fake);
      assert.deepEqual(answer.pages, [statusRow('captured', 0, { fill: 'not-stored' })]);
    } finally {
      race.mock.restore();
    }
  });
  assert.ok(raced);
  assert.equal(readJson(fx, 'page-0.json').sourceId, '2026-01-02-docs-example-org-reference-guide');
  assert.deepEqual(readFileSync(destination), raced);
  assert.deepEqual(fake.asked, []);
  // Read the unnamed source during initial preparation, reclassification, title retry and publication.
  assert.equal(access.filter(([, path]) => path === marker).length, 4);
});

async function countPageWork(t, fx, fake, methods) {
  const unnamed = entryPath(fx, '2026-01-01-unnamed-source');
  put(fx.vault, 'source', '2026-01-01-unnamed-source', { source_url: 'https://unused.example.org/other.html' });
  const access = await watchFs(t, methods, async () => {
    const answer = await step(fx, fake);
    assert.equal(answer.status, 'complete');
    assert.ok(answer.pages.every(row => row.status === 'captured' && row.fill === 'filled' && row.quotesFound === 1));
  });
  return {
    scans: access.filter(([op, path]) => op === 'readFileSync' && path === unnamed).length,
    writes: access.filter(([op, , dest]) => op === 'renameSync' && dest === join(fx.vault, MANIFEST)).length,
  };
}

for (const liveCheck of [false, true]) {
  test(`a captured, filled, quoted page scans the vault twice (${liveCheck ? 'live check with a missing quote' : 'stored check'})`, async t => {
    const fx = fixture(t, { storeText: true, liveCheck });
    const claims = liveCheck ? [claim(QUOTE), claim(MISSING)] : [claim(QUOTE)];
    await handIn(fx, [page({ claims })]);
    const fake = transport();
    assert.equal((await countPageWork(t, fx, fake, ['readFileSync'])).scans, 2);
    assert.deepEqual(fake.asked, liveCheck ? [ADDRESS, ADDRESS] : [ADDRESS]);
  });
}

test('a captured, filled, quoted page publishes one manifest', async t => {
  const fx = fixture(t, { storeText: true });
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  assert.equal((await countPageWork(t, fx, transport(), ['renameSync'])).writes, 1);
});

test('a page that was compared first scans the vault three times', async t => {
  const fx = fixture(t, { storeText: true });
  const url = 'https://raw.example.org/guide.md';
  // Stop before the second page so the counter covers only its comparison, capture and publication.
  await handIn(fx, [page(), page({ url, title: 'Raw guide', claims: [claim(QUOTE), claim(MISSING)] })]);
  const first = transport();
  const stop = new Error('first page saved');
  await assert.rejects(step(fx, first, { event: point => {
    if (point === 'before-write-lock' && existsSync(join(fx.folder, 'page-0.json'))) throw stop;
  } }), error => error === stop);
  assert.deepEqual(first.asked, [ADDRESS]);
  assert.equal(existsSync(join(fx.folder, 'progress-1.json')), false);
  const id = put(fx.vault, 'source', '2026-01-01-unnamed-source', { source_url: 'https://unused.example.org/other.html' });
  const fake = transport(() => ({ body: Buffer.from(`${QUOTE}\n\n${PADDING}`) }));
  const access = await watchFs(t, ['readFileSync'], async () => {
    const answer = await step(fx, fake);
    assert.deepEqual(answer.pages[1], statusRow('captured', 1, { fill: 'filled', quotesChecked: 2, quotesFound: 1 }));
  });
  assert.deepEqual(fake.asked, [url]);
  assert.equal(access.filter(([op, path]) => op === 'readFileSync' && path === entryPath(fx, id)).length, 3);
});

test('a marked page is captured separately when the earlier page failed', async t => {
  const fx = fixture(t);
  await handIn(fx, [
    page({ authorityTier: 'invalid-tier' }),
    page({ url: 'https://raw.example.org/guide.md', title: 'Raw guide', claims: [claim(QUOTE)] }),
  ]);
  const fake = transport();
  const answer = await step(fx, fake);
  assert.deepEqual(answer.pages, [statusRow('failed', 0, { code: 'invalid-value' }),
    statusRow('captured', 1, { fill: 'not-stored', quotesChecked: 1 })]);
  assert.deepEqual(entries(fx), ['2026-01-02-raw-guide.md']);
  assert.deepEqual(fake.asked, []);
});

const REFUSED_ADDRESSES = [
  ['a user name', `https://${MARKER}@docs.example.org/guide`, 'policy-refused'],
  ['a repaired http user name', `http://${MARKER}@docs.example.org/guide`, 'policy-refused'],
  ['a password', `https://:${MARKER}@docs.example.org/guide`, 'policy-refused'],
  ['port 8443', `https://docs.example.org:8443/${MARKER}`, 'policy-refused'],
  ['http with a colon', `http://docs.example.org:443/${MARKER}`, 'policy-refused'],
  ['a private IPv4 literal', `https://10.0.0.1/${MARKER}`, 'policy-refused'],
  ['a loopback IPv6 literal', `https://[::1]/${MARKER}`, 'policy-refused'],
  ['a trailing-dot host', `https://docs.example.org./${MARKER}`, 'policy-refused'],
  ['a malformed address', `not an address ${MARKER}`, 'invalid-address'],
];

for (const [name, url, code] of REFUSED_ADDRESSES) {
  test(`the step refuses ${name} before capturing or requesting it`, async t => {
    const fx = fixture(t, { storeText: true, liveCheck: true });
    await handIn(fx, [page({ url, title: MARKER })]);
    const fake = transport();
    const reply = await callStep(fx, {}, { transport: fake });
    const detail = await step(fx, fake);
    assert.doesNotMatch(JSON.stringify([detail, reply]), new RegExp(MARKER));
    assert.deepEqual(detail.pages, [statusRow('failed', 0, { code })]);
    noRequestOrEntry(fx, fake);
  });
}

for (const [name, location, fill] of [
  ['a user name', `https://${MARKER}@redirect.example.org/guide`, 'policy-refused'],
  ['a password', `https://:${MARKER}@redirect.example.org/guide`, 'policy-refused'],
  ['port 8443', `https://redirect.example.org:8443/${MARKER}`, 'policy-refused'],
  ['http', `http://redirect.example.org/${MARKER}`, 'unreachable'],
  ['a private host', `https://127.0.0.1/${MARKER}`, 'unreachable'],
  ['a trailing-dot host', `https://redirect.example.org./${MARKER}`, 'policy-refused'],
  ['an overlong address', 'https://redirect.example.org/'.padEnd(2049, 'a'), 'policy-refused'],
]) {
  test(`a redirect to ${name} makes no request to the target and stores no text`, async t => {
    const fx = fixture(t, { storeText: true });
    await handIn(fx, [page()]);
    const fake = transport(address => address === ADDRESS ? { location } : { body: HTML });
    const reply = await callStep(fx, {}, { transport: fake });
    const detail = await step(fx, fake);
    assert.doesNotMatch(JSON.stringify([detail, reply]), new RegExp(MARKER));
    assert.equal(detail.pages[0].fill, fill);
    assert.deepEqual(fake.asked, [ADDRESS]);
    assert.equal(readEntry(entryPath(fx)).body, '# Reference guide\n');
  });
}

test('a live quote check with storage off makes no request to a redirect with a user name', async t => {
  const fx = fixture(t, { liveCheck: true });
  const location = `https://${MARKER}@redirect.example.org/guide`;
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  const fake = transport(address => address === ADDRESS ? { location } : { body: HTML });
  const answer = await step(fx, fake);
  assert.deepEqual(fake.asked, [ADDRESS]);
  assert.deepEqual(answer.pages, [statusRow('captured', 0, { fill: 'not-stored', quotesChecked: 1, cause: 'other' })]);
  assert.equal(readEntry(entryPath(fx)).body, '# Reference guide\n');
});

test('a redirect to a blocklisted host is never requested and stores no text', async t => {
  const fx = fixture(t, { storeText: true });
  const location = 'https://blocked.example.net/guide';
  mkdirSync(join(fx.vault, 'meta'));
  writeFileSync(join(fx.vault, 'meta/source-blocklist.json'), JSON.stringify([
    { scope: 'domain', reason: MARKER, pattern: 'blocked.example.net' },
  ]));
  await handIn(fx, [page()]);
  const fake = transport(address => address === ADDRESS ? { location } : { body: HTML });
  assert.equal((await step(fx, fake)).pages[0].fill, 'refused');
  assert.deepEqual(fake.asked, [ADDRESS]);
  const { data, body } = readEntry(entryPath(fx));
  assert.equal(body, '# Reference guide\n');
  assert.equal(data.content_hash, undefined);
});

test('a GitHub raw-file rewrite is checked against the source blocklist before the request', async t => {
  const fx = fixture(t, { storeText: true, liveCheck: true });
  mkdirSync(join(fx.vault, 'meta'));
  writeFileSync(join(fx.vault, 'meta/source-blocklist.json'), JSON.stringify([
    { scope: 'domain', reason: MARKER, pattern: 'raw.githubusercontent.com' },
  ]));
  await handIn(fx, [page({ url: 'https://github.com/o/r/blob/v1/guide.md', claims: [claim(QUOTE)] })]);
  const fake = transport();
  const answer = await step(fx, fake);
  assert.equal(answer.pages[0].fill, 'refused');
  assert.equal(answer.pages[0].quotesFound, 0);
  assert.deepEqual(fake.asked, []);
});

test('reuse at another address checks stored text only and never requests the old address', async t => {
  const fx = fixture(t, { storeText: true, liveCheck: true });
  const url = 'https://docs.example.org/guide?token=SECRETMARK';
  oldEntry(fx, url);
  const path = entryPath(fx, OLD_ID);
  const before = readFileSync(path);
  await handIn(fx, [page({ url: url + '&utm_source=x', claims: [claim(QUOTE)] })]);
  const fake = transport();
  const answer = await step(fx, fake);
  assert.deepEqual(answer.pages, [statusRow('reused', 0, { fill: 'other-address', quotesChecked: 1 })]);
  assert.deepEqual(fake.asked, []);
  assert.deepEqual(readFileSync(path), before);
});

test('reuse at another stored address counts a stored match without a request', async t => {
  const fx = fixture(t, { storeText: true, liveCheck: true });
  oldEntry(fx, ADDRESS, `# Old reference\n\n${QUOTE}\n\n${PADDING}\n`);
  await handIn(fx, [page({ url: ADDRESS + '?utm_source=x', claims: [claim(QUOTE)] })]);
  const fake = transport();
  const answer = await step(fx, fake);
  assert.deepEqual(answer.pages, [statusRow('reused', 0, { fill: 'other-address', quotesChecked: 1, quotesFound: 1 })]);
  assert.equal(readJson(fx, 'quotes-0.json')[0].foundIn, 'body');
  assert.deepEqual(fake.asked, []);
});

test('same-document comparison counts a stored match at another address without a request', async t => {
  const fx = fixture(t, { storeText: true, liveCheck: true });
  oldEntry(fx, ADDRESS, `# Old reference\n\n${QUOTE}\n\n${PADDING}\n`);
  await handIn(fx, [
    page({ url: ADDRESS + '?utm_source=x' }),
    page({ url: 'https://raw.example.org/guide.md', title: 'Raw guide', claims: [claim(QUOTE)] }),
  ]);
  const fake = transport();
  const answer = await step(fx, fake);
  assert.deepEqual(answer.pages, [statusRow('reused', 0, { fill: 'other-address' }),
    statusRow('same-document', 1, { sameAs: 0, quotesChecked: 1, quotesFound: 1 })]);
  assert.equal(readJson(fx, 'quotes-1.json')[0].foundIn, 'body');
  assert.deepEqual(entries(fx), [OLD_ID + '.md']);
  assert.deepEqual(fake.asked, []);
});

test('same-document comparison with one stored match and one miss never fetches the older address', async t => {
  const fx = fixture(t, { liveCheck: true });
  const raw = 'https://raw.example.org/guide.md';
  oldEntry(fx, ADDRESS, `# Old reference\n\n${QUOTE}\n\n${PADDING}\n`);
  const rawId = '2026-01-01-old-raw-guide';
  put(fx.vault, 'source', rawId, { source_url: raw, source_type: 'article',
    subject: { name: 'Example tool', version: '1.2' } });
  await handIn(fx, [
    page({ url: ADDRESS + '?utm_source=x' }),
    page({ url: raw + '?utm_source=x', title: 'Raw guide', claims: [claim(QUOTE), claim(MISSING)] }),
  ]);
  const fake = transport();
  const answer = await step(fx, fake);
  assert.deepEqual(fake.asked, []);
  assert.deepEqual(answer.pages, [statusRow('reused', 0, { fill: 'other-address' }),
    statusRow('reused', 1, { fill: 'other-address', quotesChecked: 2 })]);
  assert.match(readEntry(entryPath(fx, OLD_ID)).data.verifications.at(-1).notes, /run-abcdef123456/);
  assert.deepEqual(entries(fx), [rawId + '.md', OLD_ID + '.md'].sort());
});

test('the network environment switch grants neither fill nor live-quote consent', async t => {
  const fx = fixture(t);
  fx.env.RESEARCH_VAULT_ALLOW_NETWORK = '1';
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  const fake = transport();
  assert.deepEqual((await step(fx, fake)).pages, [statusRow('captured', 0, { fill: 'not-stored', quotesChecked: 1 })]);
  assert.deepEqual(fake.asked, []);
  assert.equal(readEntry(entryPath(fx)).body, '# Reference guide\n');
});

test('live-check consent alone leaves the captured body at its title line', async t => {
  const fx = fixture(t, { liveCheck: true });
  await handIn(fx, [page()]);
  const fake = transport();
  assert.equal((await step(fx, fake)).pages[0].fill, 'not-stored');
  assert.deepEqual(fake.asked, []);
  assert.equal(readEntry(entryPath(fx)).body, '# Reference guide\n');
});

const hiddenLiveQuote = 'A whole sentence‮󠁉 appears inside the stored page.';

test('a live-only reader quote containing a bidi override and a tag leaves the run unchanged', async t => {
  const fx = fixture(t, { liveCheck: true });
  const before = snapshot(fx.folder);
  const rejected = await call(fx, 'hand_in', { ticket: fx.tickets.readers[0],
    result: { pages: [page({ claims: [claim(hiddenLiveQuote)] })] } });
  assert.deepEqual(snapshot(fx.folder), before);
  assert.deepEqual(rejected, refusal('bad-result bad-text'));
});

test('a live-only quote row matches cleaned page text and stores clean context', async t => {
  const fx = fixture(t, { liveCheck: true });
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  const fake = transport(() => ({ body: Buffer.from(`<html><p>${hiddenLiveQuote}</p></html>`) }));
  await step(fx, fake);
  const [quote] = readJson(fx, 'quotes-0.json');
  assert.deepEqual(quote, { n: 0, ...claim(QUOTE), found: true, foundIn: 'page', lines: [1], occurrences: 1, context: QUOTE });
});

test('a live-only match writes a clean verification row to the source entry', async t => {
  const fx = fixture(t, { liveCheck: true });
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  await step(fx, transport(() => ({ body: Buffer.from(`<html><p>${hiddenLiveQuote}</p></html>`) })));
  const data = readEntry(entryPath(fx)).data;
  assert.deepEqual(data.verifications.at(-1), {
    date: '2026-01-02', by_type: 'agent', by_id: 'research-orchestrate', method: 'quote-matched', result: 'confirmed',
    notes: sha256(QUOTE).slice(0, 8) + ': ' + QUOTE,
  });
  assert.doesNotMatch(readFileSync(entryPath(fx), 'utf8'), /[‮󠁉]/u);
});

test('with live checking off, a missing quote causes no request and is counted as not found', async t => {
  const fx = fixture(t);
  oldEntry(fx, ADDRESS, `# Old reference\n\n${PADDING}\n`);
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  const fake = transport();
  assert.deepEqual((await step(fx, fake)).pages[0], statusRow('reused', 0, { fill: 'not-stored', quotesChecked: 1 }));
  assert.deepEqual(fake.asked, []);
  assert.equal(readJson(fx, 'quotes-0.json')[0].found, false);
});

test('storage consent allows one fill without a live request for a missing quote', async t => {
  const fx = fixture(t, { storeText: true, liveCheck: false });
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  const fake = transport(() => ({ body: fake.asked.length === 1 ? Buffer.from(`<p>${PADDING}</p>`) : HTML }));
  const answer = await step(fx, fake);
  assert.deepEqual(fake.asked, [ADDRESS]);
  assert.deepEqual(answer.pages, [statusRow('captured', 0, { fill: 'filled', quotesChecked: 1 })]);
  assert.equal(readJson(fx, 'quotes-0.json')[0].found, false);
});

test('a page whose first fetch is reset is fetched once more and stored', async t => {
  const fx = fixture(t, { storeText: true });
  await handIn(fx, [page()]);
  const fake = transport(() => {
    if (fake.asked.length === 1) throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
    return { body: HTML };
  });
  let elapsed = 0;
  const answer = await step(fx, fake, { monotonicNow: () => elapsed, sleep: async ms => {
    assert.equal(ms, 1000);
    assert.equal(readJson(fx, 'fetch-count.json'), 2);
    assert.equal(existsSync(fx.lock), false);
    elapsed += ms;
  } });
  assert.deepEqual(fake.asked, [ADDRESS, ADDRESS]);
  assert.equal(readJson(fx, 'fetch-count.json'), 2);
  assert.equal(elapsed, 1000);
  assert.deepEqual(answer.pages[0], statusRow('captured', 0, { fill: 'filled' }));
  assert.ok(readEntry(entryPath(fx)).body.includes(QUOTE));
});

test('a page that fails twice keeps the cause of the second failure in its row and in the report', async t => {
  const fx = fixture(t, { storeText: true });
  await handIn(fx, [page()]);
  const fake = transport(() => ({ status: fake.asked.length === 1 ? 503 : 410 }));
  const answer = await step(fx, fake, { sleep: async () => {} });
  const expected = statusRow('captured', 0, { fill: 'unreachable', cause: 'not-found' });
  assert.deepEqual(fake.asked, [ADDRESS, ADDRESS]);
  assert.deepEqual(answer.pages[0], expected);
  assert.deepEqual(readJson(fx, 'page-0.json'), { ...expected, sourceId: CAPTURED_ID });
  assert.deepEqual(researchReport(fx.runKey, fx).pages[0], expected);
});

test('a page that answers 404 is asked for once', async t => {
  const fx = fixture(t, { storeText: true });
  await handIn(fx, [page()]);
  const fake = transport(() => ({ status: 404 }));
  await step(fx, fake, { sleep: async () => {} });
  assert.deepEqual(fake.asked, [ADDRESS]);
  assert.equal(readJson(fx, 'fetch-count.json'), 1);
});

test('a retry is not made when the run has no fetch left', async t => {
  const fx = fixture(t, { storeText: true });
  await handIn(fx, [page()]);
  const fake = transport(() => ({ status: 503 }));
  await step(fx, fake, { fetchLimit: 1, sleep: async () => {} });
  assert.deepEqual(fake.asked, [ADDRESS]);
  assert.equal(readJson(fx, 'fetch-count.json'), 1);
});

test('a stop between the fill and the quote check keeps the cause', async t => {
  const fx = fixture(t, { storeText: true });
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  const fake = transport(() => ({ status: 404 }));
  const stop = new Error('test interruption');
  await assert.rejects(step(fx, fake, { event: point => {
    if (point === 'before-write-lock' && existsSync(join(fx.folder, 'progress-0.json')) &&
        readJson(fx, 'progress-0.json').fill === 'unreachable') throw stop;
  } }), error => error === stop);
  assert.equal(existsSync(join(fx.folder, 'quotes-0.json')), false);
  assert.equal(existsSync(join(fx.folder, 'page-0.json')), false);
  assert.equal(readJson(fx, 'progress-0.json').cause, 'not-found');
  assert.equal((await step(fx, fake)).pages[0].cause, 'not-found');
  assert.deepEqual(fake.asked, [ADDRESS]);
});

test("with page storage off, a live check that fails leaves no text of the error in any run file, in the report or in the judge's view", async t => {
  const fx = fixture(t, { liveCheck: true });
  const address = `https://docs.example.org/${MARKER}.html`;
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  const fake = transport(() => {
    throw Object.assign(new Error(`lookup failed for ${address}`), { code: 'ENOTFOUND' });
  });
  const answer = await step(fx, fake);
  assert.deepEqual(fake.asked, [ADDRESS]);
  assert.doesNotMatch(JSON.stringify(snapshot(fx.folder), (_key, value) =>
    value?.type === 'Buffer' ? Buffer.from(value.data).toString('utf8') : value), new RegExp(MARKER));
  assert.doesNotMatch(JSON.stringify(researchReport(fx.runKey, fx)), new RegExp(MARKER));
  const reply = await call(fx, 'read_evidence', { ticket: fx.tickets.judge, view: 'page', page: 0 });
  const text = reply.content[0].text;
  assert.doesNotMatch(text, new RegExp(MARKER));
  assert.equal(JSON.parse(text).claims[0].reason, 'page-unreachable');
  assert.equal(answer.pages[0].cause, 'no-such-host');
  assert.equal(readJson(fx, 'page-0.json').cause, 'no-such-host');
  assert.equal(readJson(fx, 'quotes-0.json')[0].reason, 'page unreachable: no-such-host');
});

test('a fill stores cleaned extracted text and keeps the hash of the original bytes', async t => {
  const fx = fixture(t, { storeText: true });
  const fake = transport(() => ({ body: HIDDEN_HTML }));
  await handIn(fx, [page()]);
  assert.equal((await step(fx, fake)).pages[0].fill, 'filled');
  const { data, body } = readEntry(entryPath(fx));
  assert.equal(data.content_hash, 'sha256:' + sha256(HIDDEN_HTML));
  assert.match(body, new RegExp('before' + SCOTLAND + '\u200Bafter'));
  assert.doesNotMatch(body, /[\u0007\u202E\u{E0049}\u{E0047}]/u);
});

test('a fill whose cleaned text is below the minimum reports no-text', async t => {
  const fx = fixture(t, { storeText: true });
  await handIn(fx, [page()]);
  const fake = transport(() => ({ body: Buffer.from('<p>before' + '\u202E'.repeat(200) + 'after</p>') }));
  assert.equal((await step(fx, fake)).pages[0].fill, 'no-text');
  assert.deepEqual(fake.asked, [ADDRESS]);
  assert.equal(readEntry(entryPath(fx)).body, '# Reference guide\n');
});

test('a protected run keeps the 300000 byte extracted text limit', async t => {
  const fx = fixture(t, { storeText: true });
  oldEntry(fx, ADDRESS);
  const path = entryPath(fx, OLD_ID);
  const before = readFileSync(path);
  const fake = transport(() => ({ body: Buffer.from('<p>' + 'x'.repeat(300001) + '</p>') }));
  await handIn(fx, [page()]);
  assert.equal((await step(fx, fake)).pages[0].fill, 'too-large');
  assert.deepEqual(fake.asked, [ADDRESS]);
  assert.deepEqual(readFileSync(path), before);
});

test('a 200-character stored body is kept without a fetch or a rewrite', async t => {
  const fx = fixture(t, { storeText: true });
  oldEntry(fx, ADDRESS, '# Old reference\n\n' + 'x'.repeat(200) + '\n');
  const path = entryPath(fx, OLD_ID);
  const before = readFileSync(path);
  const fake = transport();
  await handIn(fx, [page()]);
  assert.equal((await step(fx, fake)).pages[0].fill, 'kept');
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(fake.asked, []);
});

test('fillSource without a cleaner preserves the extracted bidi character', async t => {
  const fx = fixture(t);
  oldEntry(fx, ADDRESS);
  const fake = transport(() => ({ body: HIDDEN_HTML }));
  await fillSource(fx.vault, OLD_ID, { ackDataEgress: true, fetch: (url, { checkUrl }) => fetchSource(url, { ...fake, checkUrl }) });
  assert.match(readEntry(entryPath(fx, OLD_ID)).body, /\u202E/);
});

test('fillSource without a cleaner preserves an extracted tag character', async t => {
  const fx = fixture(t);
  oldEntry(fx, ADDRESS);
  const fake = transport(() => ({ body: HIDDEN_HTML }));
  await fillSource(fx.vault, OLD_ID, { ackDataEgress: true, fetch: (url, { checkUrl }) => fetchSource(url, { ...fake, checkUrl }) });
  assert.match(readEntry(entryPath(fx, OLD_ID)).body, /\u{E0049}/u);
});

test('quote evidence distinguishes a stored match, a live match and no match', async t => {
  const fx = fixture(t, { liveCheck: true });
  oldEntry(fx, ADDRESS, `# Old reference\n\n${QUOTE}\n\n${PADDING}\n`);
  const fake = transport(() => ({ body: Buffer.from(`<html><p>${LIVE}</p></html>`) }));
  await handIn(fx, [page({ claims: [claim(QUOTE), claim(LIVE), claim(MISSING)] })]);
  const answer = await step(fx, fake);
  assert.deepEqual(answer.pages[0], statusRow('reused', 0, { fill: 'not-stored', quotesChecked: 3, quotesFound: 2 }));
  assert.equal(answer.counts.quotesFound, 2);
  assert.deepEqual(fake.asked, [ADDRESS]);
  const { data, body } = readEntry(entryPath(fx, OLD_ID));
  const verifications = data.verifications.filter(row => row.method === 'quote-matched');
  assert.deepEqual(verifications.map(row => [row.result, row.notes]), [
    ['inconclusive', `${sha256(QUOTE).slice(0, 8)} L3@${sha256(body).slice(0, 8)} run-abcdef123456: ${QUOTE}`],
    ['confirmed', `${sha256(LIVE).slice(0, 8)}: ${LIVE}`],
  ]);
  const quotes = readJson(fx, 'quotes-0.json');
  assert.deepEqual(quotes, [
    { n: 0, ...claim(QUOTE), found: true, foundIn: 'body', lines: [3], occurrences: 1, context: '# Old reference / ' + QUOTE + ' / ' + PADDING.trim() },
    { n: 1, ...claim(LIVE), found: true, foundIn: 'page', lines: [1], occurrences: 1, context: LIVE },
    { n: 2, ...claim(MISSING), found: false, reason: 'not on one line or over adjacent lines of the stored text or of the fetched page' },
  ]);
});

// The stored evidence keeps the first 50 matching line numbers.
test('the sources step saves the first 50 quote lines and counts all 60 occurrences', async t => {
  const fx = fixture(t);
  oldEntry(fx, ADDRESS, '# Old reference\n' + (QUOTE + '\n').repeat(60));
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  assert.equal((await step(fx, transport(), { monotonicNow: () => 0 })).status, 'complete');
  const [quote] = readJson(fx, 'quotes-0.json');
  assert.equal(quote.occurrences, 60);
  assert.deepEqual(quote.lines, Array.from({ length: 50 }, (_, i) => i + 2));
});

test('judge evidence gives blocked for a live quote check that redirects to a blocklisted address', async t => {
  const fx = fixture(t, { liveCheck: true });
  oldEntry(fx, ADDRESS, `# Old reference\n${PADDING}\n`);
  const pattern = 'https://docs.example.org/private-pattern-marker';
  const reason = 'private-blocklist-reason-marker';
  mkdirSync(join(fx.vault, 'meta'), { recursive: true });
  writeFileSync(join(fx.vault, 'meta/source-blocklist.json'), JSON.stringify([{ scope: 'url', pattern, reason }]));
  const fake = transport(() => ({ location: pattern }));
  await handIn(fx, [page({ claims: [claim(MISSING)] })]);
  assert.equal((await step(fx, fake, { monotonicNow: () => 0 })).status, 'complete');
  assert.deepEqual(fake.asked, [ADDRESS]);
  assert.equal(readJson(fx, 'quotes-0.json')[0].reason,
    'not on one line or over adjacent lines of the stored text; blocked source: ' + pattern);
  const reply = await call(fx, 'read_evidence', { ticket: fx.tickets.judge, view: 'page', page: 0 });
  const text = reply.content[0].text;
  assert.ok(!text.includes(pattern) && !text.includes(reason));
  assert.equal(JSON.parse(text).claims[0].reason, 'blocked');
});

test('judge evidence gives page-unreachable for a live quote check refused by the address guard', async t => {
  const fx = fixture(t, { liveCheck: true });
  oldEntry(fx, ADDRESS, `# Old reference\n${PADDING}\n`);
  const address = '10.73.149.62';
  const fake = { ...transport(), lookup: async () => [{ address, family: 4 }] };
  await handIn(fx, [page({ claims: [claim(MISSING)] })]);
  assert.equal((await step(fx, fake, { monotonicNow: () => 0 })).status, 'complete');
  assert.deepEqual(fake.asked, []);
  assert.equal(readJson(fx, 'quotes-0.json')[0].reason,
    'not on one line or over adjacent lines of the stored text; page unreachable: other');
  const reply = await call(fx, 'read_evidence', { ticket: fx.tickets.judge, view: 'page', page: 0 });
  const text = reply.content[0].text;
  assert.ok(!text.includes(address));
  assert.equal(JSON.parse(text).claims[0].reason, 'page-unreachable');
});

for (const point of ['after-capture-write', 'after-fill-write', 'after-quotes-write']) {
  test(`resuming a stop at ${point} gives the same entries, evidence and page rows`, async t => {
    const fx = fixture(t, { storeText: true });
    const baseline = fixture(t, { storeText: true });
    const pages = [page({ claims: [claim(QUOTE)] })];
    await handIn(fx, pages);
    await handIn(baseline, pages);
    const fake = transport();
    const stop = new Error('test interruption');
    await assert.rejects(step(fx, fake, { event: name => { if (name === point) throw stop; } }), error => error === stop);
    assert.equal(existsSync(join(fx.folder, 'page-0.json')), false);
    assert.equal(existsSync(fx.lock), false);
    const resumed = await step(fx, fake);
    const uninterrupted = await step(baseline, transport());
    assert.deepEqual(resumed, uninterrupted);
    assert.equal(resumed.status, 'complete');
    assert.deepEqual(entries(fx), entries(baseline));
    assert.deepEqual(readFileSync(entryPath(fx)), readFileSync(entryPath(baseline)));
    for (const name of ['page-0.json', 'quotes-0.json']) assert.deepEqual(readJson(fx, name), readJson(baseline, name));
    assert.deepEqual(fake.asked, [ADDRESS]);
  });
}

for (const [operation, storeText] of [['capture', false], ['fill', true]]) {
  test(`a page resumed after its ${operation} publishes ${storeText ? 'the text hash' : 'the entry'} the stopped step wrote`, async t => {
    const fx = fixture(t, { storeText });
    await handIn(fx, [page()]);
    const fake = transport();
    const stop = new Error('test interruption');
    await assert.rejects(step(fx, fake, { event: point => {
      if (point === `after-${operation}-write`) throw stop;
    } }), error => error === stop);
    const manifest = join(fx.vault, MANIFEST);
    assert.equal(existsSync(manifest), false);
    assert.equal(existsSync(join(fx.folder, 'page-0.json')), false);
    const source = readFileSync(entryPath(fx));
    assert.deepEqual((await step(fx, fake)).pages, [statusRow('captured', 0, { fill: storeText ? 'filled' : 'not-stored' })]);
    assert.deepEqual(readFileSync(entryPath(fx)), source);
    const stored = JSON.parse(readFileSync(manifest, 'utf8')).entries.find(row => row.id === CAPTURED_ID);
    assert.equal(stored?.content_hash, storeText ? 'sha256:' + sha256(HTML) : null);
    assert.deepEqual(fake.asked, storeText ? [ADDRESS] : []);
  });
}

test('a captured page resumed beside a malformed entry finishes with its quotes after repair', async t => {
  const fx = fixture(t, { storeText: true });
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  const bad = entryPath(fx, oldEntry(fx, 'https://other.example.org/guide'));
  const original = readFileSync(bad);
  const fake = transport();
  const stop = new Error('test interruption');
  await assert.rejects(step(fx, fake, { event: point => {
    if (point === 'after-capture-write') throw stop;
  } }), error => error === stop);
  writeFileSync(bad, '---\nnot a key-value line\n---\n');
  const source = readFileSync(entryPath(fx));
  const vaultFiles = () => snapshot(fx.vault).filter(([file]) => file !== '.research-tasks');
  const before = vaultFiles();
  await assert.rejects(step(fx, fake), { code: 'ENTRY_PARSE', message: /2026-01-01-old-reference\.md: .*not a key-value line/ });
  assert.equal(existsSync(join(fx.folder, 'page-0.json')), false);
  assert.equal(existsSync(join(fx.folder, 'quotes-0.json')), false);
  assert.deepEqual(vaultFiles(), before);
  assert.deepEqual(fake.asked, []);
  writeFileSync(bad, original);
  const answer = await step(fx, fake);
  assert.equal(answer.status, 'complete');
  assert.deepEqual(answer.pages, [statusRow('captured', 0, { fill: 'filled', quotesChecked: 1, quotesFound: 1 })]);
  assert.equal(readJson(fx, 'page-0.json').sourceId, CAPTURED_ID);
  assert.equal(readJson(fx, 'quotes-0.json')[0].foundIn, 'body');
  assert.deepEqual(fake.asked, [ADDRESS]);
  assert.notDeepEqual(readFileSync(entryPath(fx)), source);
});

test('a malformed entry at manifest publication leaves the page open with its own error', async t => {
  const fx = fixture(t);
  await handIn(fx, [page()]);
  const bad = entryPath(fx, oldEntry(fx, 'https://other.example.org/guide'));
  const fake = transport();
  await assert.rejects(step(fx, fake, { event: point => {
    if (point === 'after-capture-write') writeFileSync(bad, '---\nnot a key-value line\n---\n');
  } }), {
    code: 'ENTRY_PARSE',
    message: `${join('sources', '2026-01-01-old-reference.md')}: unparseable frontmatter line: not a key-value line`,
  });
  assert.equal(existsSync(join(fx.folder, 'page-0.json')), false);
  assert.equal(existsSync(join(fx.folder, MANIFEST)), false);
  assert.deepEqual(fake.asked, []);
});

test('a finished page whose manifest cannot be written has no row until a later step writes it', async t => {
  const fx = fixture(t, { storeText: true });
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  const manifest = join(fx.vault, MANIFEST);
  mkdirSync(manifest);
  const fake = transport();
  await assert.rejects(step(fx, fake), { code: 'MANIFEST_NOT_WRITTEN', message: /Run research-vault manifest --rebuild/ });
  assert.equal(existsSync(join(fx.folder, 'page-0.json')), false);
  assert.equal(existsSync(join(fx.folder, 'quotes-0.json')), false);
  assert.equal(readJson(fx, 'progress-0.json').fill, 'filled');
  assert.deepEqual(readdirSync(manifest), []);
  const source = readFileSync(entryPath(fx));
  assert.equal(readEntry(entryPath(fx)).data.verifications.at(-1).method, 'quote-matched');
  rmdirSync(manifest);
  const access = await watchFs(t, ['renameSync'], async () => {
    const answer = await step(fx, fake);
    assert.deepEqual(answer.pages, [statusRow('captured', 0, { fill: 'filled', quotesChecked: 1, quotesFound: 1 })]);
  });
  assert.deepEqual(readJson(fx, 'page-0.json'), {
    ...statusRow('captured', 0, { fill: 'filled', quotesChecked: 1, quotesFound: 1 }), sourceId: CAPTURED_ID,
  });
  assert.equal(access.filter(([op, , dest]) => op === 'renameSync' && dest === manifest).length, 1);
  assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).entries[0].id, CAPTURED_ID);
  assert.deepEqual(readFileSync(entryPath(fx)), source);
  assert.deepEqual(fake.asked, [ADDRESS]);
});

test('resuming capture with a subject version and no subject name adopts the single source', async t => {
  const fx = fixture(t);
  const { subjectName, ...withoutName } = page();
  await handIn(fx, [withoutName]);
  const stop = new Error('test interruption');
  const fake = transport();
  const clock = { monotonicNow: () => 0 };
  await assert.rejects(step(fx, fake, { ...clock, event: point => {
    if (point === 'after-capture-write') throw stop;
  } }), error => error === stop);
  const resumed = await step(fx, fake, clock);
  assert.deepEqual(resumed.pages, [statusRow('captured', 0, { fill: 'not-stored' })]);
  assert.deepEqual(entries(fx), [CAPTURED_ID + '.md']);
});

test('a first step after UTC midnight uses the run creation day for the entry id and seed row', async t => {
  const fx = fixture(t, { now: new Date('2026-01-02T23:59:00Z') });
  await handIn(fx, [page()]);
  const answer = await step(fx, transport(), { now: new Date('2026-01-03T00:01:00Z') });
  assert.equal(answer.status, 'complete');
  assert.deepEqual(entries(fx), ['2026-01-02-reference-guide.md']);
  const { data } = readEntry(entryPath(fx));
  assert.equal(data.verifications[0].date, '2026-01-02');
  assert.equal(JSON.parse(readFileSync(join(fx.vault, MANIFEST), 'utf8')).generated, '2026-01-02');
});

test('resuming after UTC midnight keeps the entry id and verification dates of the run day', async t => {
  const created = new Date('2026-01-02T23:59:00Z');
  const fx = fixture(t, { now: created, storeText: true });
  const baseline = fixture(t, { now: created, storeText: true });
  const pages = [page({ claims: [claim(QUOTE)] })];
  await handIn(fx, pages);
  await handIn(baseline, pages);
  const stop = new Error('test interruption');
  await assert.rejects(step(fx, transport(), { event: point => {
    if (point === 'after-capture-write') throw stop;
  } }), error => error === stop);
  const resumed = await step(fx, transport(), { now: new Date('2026-01-03T00:01:00Z') });
  assert.deepEqual(entries(fx), [CAPTURED_ID + '.md']);
  const { data } = readEntry(entryPath(fx));
  assert.deepEqual(data.verifications.map(({ date }) => date), ['2026-01-02', '2026-01-02', '2026-01-02']);
  assert.deepEqual(resumed, await step(baseline, transport()));
  assert.deepEqual(readFileSync(entryPath(fx)), readFileSync(entryPath(baseline)));
});

test('asking again after completion performs no writes or requests', async t => {
  const fx = fixture(t, { liveCheck: true });
  const fake = transport();
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  const completed = await step(fx, fake);
  assert.equal(readJson(fx, 'quotes-0.json')[0].foundIn, 'page');
  assert.deepEqual(fake.asked, [ADDRESS]);
  const before = snapshot(fx.vault, true);
  const repeated = transport();
  assert.deepEqual(await step(fx, repeated), completed);
  assert.deepEqual(repeated.asked, []);
  assert.deepEqual(snapshot(fx.vault, true), before);
});

test('a finished run with an abandoned lease and a held writer lock replays without writes', async t => {
  const fx = fixture(t);
  await handIn(fx, [page()]);
  const completed = await step(fx, transport());
  assert.equal(completed.status, 'complete');
  writeFileSync(join(fx.folder, 'step-lease-1.json'), JSON.stringify(NOW.getTime() + 10 * 60_000));
  mkdirSync(fx.lock);
  writeFileSync(join(fx.lock, 'owner.json'), MARKER);
  const before = snapshot(fx.vault, true);
  const fake = transport();
  const reads = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.deepEqual(await step(fx, fake, { lockWaitMs: 0 }), completed);
  assert.deepEqual(reads.mock.calls.map(({ arguments: [path] }) => path)
    .filter(path => typeof path === 'string' && path.startsWith(join(fx.folder, 'step-'))), []);
  assert.deepEqual(snapshot(fx.vault, true), before);
  assert.deepEqual(fake.asked, []);
});

test('a completed step publishes its release marker while holding the writer lock', async t => {
  const fx = fixture(t);
  await handIn(fx, [page()]);
  const marker = join(fx.folder, 'step-release-0.json');
  const owner = join(fx.lock, 'owner.json');
  let ownerAtPublication;
  const answer = await step(fx, transport(), { monotonicNow: () => {
    // The release write is synchronous. This runs after the write and before the
    // awaiting writer lock helper resumes and removes the owner.
    if (existsSync(join(fx.folder, 'page-0.json'))) queueMicrotask(() => {
      if (ownerAtPublication === undefined && existsSync(marker)) {
        ownerAtPublication = existsSync(owner) ? JSON.parse(readFileSync(owner, 'utf8')).operationId : null;
      }
    });
    return 0;
  } });
  assert.equal(answer.status, 'complete');
  assert.equal(ownerAtPublication, fx.runKey + '-sources');
});

test('a held writer lock through the release wait prevents a release marker and preserves the answer', async t => {
  const fx = fixture(t);
  await handIn(fx, [page()]);
  let elapsed = 0;
  let contending = false;
  let atWait;
  const answer = await step(fx, transport(), {
    lockWaitMs: 20, lockPollMs: 1,
    monotonicNow: () => {
      if (!contending && existsSync(join(fx.folder, 'page-0.json')) && !existsSync(fx.lock)) {
        mkdirSync(fx.lock);
        writeFileSync(join(fx.lock, 'owner.json'), MARKER);
        contending = true;
      }
      return elapsed;
    },
    event: point => {
      if (point === 'waiting-for-writer-lock') {
        atWait = snapshot(fx.vault, true);
        elapsed = 20;
      }
    },
  });
  assert.deepEqual(answer, {
    status: 'complete', pages: [statusRow('captured', 0, { fill: 'not-stored' })], counts: counts(1, { captured: 1 }), plan: NO_PLAN, review: NO_REVIEW,
  });
  assert.equal(existsSync(join(fx.folder, 'step-release-0.json')), false);
  assert.equal(readFileSync(join(fx.lock, 'owner.json'), 'utf8'), MARKER);
  assert.deepEqual(snapshot(fx.vault, true), atWait);
});

test('a claim that expires during the release wait publishes neither owner metadata nor a release marker', async t => {
  const now = new Date(NOW);
  const fx = fixture(t, { now });
  await handIn(fx, [page()]);
  let contending = false;
  let expired = false;
  const atRefusal = [];
  const answer = await step(fx, transport(), {
    lockPollMs: 1,
    monotonicNow: () => {
      if (!contending && existsSync(join(fx.folder, 'page-0.json')) && !existsSync(fx.lock)) {
        mkdirSync(fx.lock);
        contending = true;
      }
      if (expired && existsSync(fx.lock)) atRefusal.push(readdirSync(fx.lock));
      return 0;
    },
    event: point => {
      if (point === 'waiting-for-writer-lock') {
        rmdirSync(fx.lock);
        now.setTime(now.getTime() + 10 * 60_000);
        expired = true;
      }
    },
  });
  assert.equal(answer.status, 'complete');
  assert.deepEqual(atRefusal, [[]]);
  assert.equal(existsSync(fx.lock), false);
  assert.equal(existsSync(join(fx.folder, 'step-release-0.json')), false);
});

test('two interleaved runs share one source and preserve both sets of quote rows', { timeout: 5000 }, async t => {
  const first = fixture(t, { liveCheck: true });
  const second = fixture(t, { root: first, liveCheck: true, key: '123456abcdef' });
  await handIn(first, [page({ claims: [claim(QUOTE)] })]);
  await handIn(second, [page({ claims: [claim(LIVE)] })]);
  const firstOpened = Promise.withResolvers();
  const secondOpened = Promise.withResolvers();
  const wait = Promise.all([firstOpened.promise, secondOpened.promise]);
  const reply = () => ({ body: Buffer.from(`<html><p>${QUOTE}</p><p>${LIVE}</p></html>`), wait });
  const one = step(first, transport(reply, firstOpened.resolve), { lockPollMs: 1 });
  const two = step(second, transport(reply, secondOpened.resolve), { lockPollMs: 1 });
  assert.deepEqual((await Promise.all([one, two])).map(answer => answer.counts.quotesFound), [1, 1]);
  assert.deepEqual(entries(first), [CAPTURED_ID + '.md']);
  for (const fx of [first, second]) assert.equal(readJson(fx, 'page-0.json').sourceId, CAPTURED_ID);
  const rows = readEntry(entryPath(first)).data.verifications.filter(row => row.method === 'quote-matched');
  assert.deepEqual(rows.map(row => row.notes).sort(), [QUOTE, LIVE].map(quote => sha256(quote).slice(0, 8) + ': ' + quote).sort());
  assert.equal(existsSync(first.lock), false);
});

test('overlapping steps for one run request the page once and keep the ordinary final rows', { timeout: 5000 }, async t => {
  const fx = fixture(t, { storeText: true, liveCheck: true });
  const baseline = fixture(t, { storeText: true, liveCheck: true });
  const pages = [page({ claims: [claim(QUOTE)] })];
  await handIn(fx, pages);
  await handIn(baseline, pages);
  const opened = Promise.withResolvers();
  const fake = transport(() => ({ body: HTML, wait: 80 }), opened.resolve);
  const first = step(fx, fake);
  await opened.promise;
  const before = snapshot(fx.vault, true);
  const log = join(fx.cwd, 'desk.jsonl');
  const second = await callStep(fx, {}, { transport: fake, leaseWaitMs: 0, env: testEnv({ ...fx.env, RESEARCH_VAULT_DESK_LOG: log }) });
  assert.deepEqual(JSON.parse(second.content[0].text), {
    status: 'lock-busy', next: 'step', stage: 'sources', handIns: 0, items: [], slots: ['handed-in'],
  });
  assert.equal(readFileSync(log, 'utf8'), '{"tool":"run_step","accepted":true}\n');
  assert.deepEqual(snapshot(fx.vault, true), before);
  const expected = await step(baseline, transport());
  assert.equal(expected.status, 'complete');
  assert.deepEqual(await first, expected);
  assert.deepEqual(fake.asked, [ADDRESS]);
  assert.equal(readJson(fx, 'step-release-0.json'), true);
  for (const name of ['page-0.json', 'quotes-0.json']) assert.deepEqual(readJson(fx, name), readJson(baseline, name));
});

test('of two takers that read the same free lease, the loser creates no run file, even temporarily', { timeout: 5000 }, async t => {
  const fx = fixture(t, { storeText: true });
  await handIn(fx, [page()]);
  const opened = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const winningTransport = transport(() => ({ body: HTML, wait: resume.promise }), opened.resolve);
  const losingTransport = transport();
  let winner;
  const reads = [];
  const loser = step(fx, losingTransport, { lockPollMs: 1, leaseWaitMs: 0, event: point => {
    if (point === 'after-claim-read') {
      reads.push(readdirSync(fx.folder).sort());
      winner = step(fx, winningTransport, { event: name => {
        if (name === 'after-claim-read') reads.push(readdirSync(fx.folder).sort());
      } });
    }
  } });
  try {
    await opened.promise;
    assert.deepEqual(reads, [['run.json', 'slot-1.json'], ['run.json', 'slot-1.json']]);
    const before = ['fetch-count.json', 'progress-0.json', 'run.json', 'slot-1.json', 'step-lease-0.json'];
    // Even a temporary file that is immediately unlinked changes the directory's modification time.
    utimesSync(fx.folder, NOW, NOW);
    const stamp = statSync(fx.folder, { bigint: true }).mtimeNs;
    assert.deepEqual(await loser, { status: 'lock-busy', pages: [statusRow('pending')], counts: counts(1), plan: NO_PLAN, review: NO_REVIEW });
    assert.deepEqual(readdirSync(fx.folder).sort(), before);
    assert.equal(statSync(fx.folder, { bigint: true }).mtimeNs, stamp);
    assert.deepEqual(losingTransport.asked, []);
  } finally { resume.resolve(); }
  assert.equal((await winner).status, 'complete');
  assert.deepEqual(winningTransport.asked, [ADDRESS]);
});

test('a claim that expires during a write lock wait publishes no owner metadata', async t => {
  const now = new Date(NOW);
  const fx = fixture(t, { now });
  await handIn(fx, [page({ url: 'https://docs.example.org./guide' })]);
  let before;
  let whileLocked;
  let expired = false;
  const atRefusal = [];
  const fake = transport();
  const answer = await step(fx, fake, {
    lockPollMs: 1,
    monotonicNow: () => {
      if (expired && existsSync(fx.lock)) atRefusal.push(snapshot(fx.vault));
      return 0;
    },
    event: point => {
      if (point === 'before-write-lock') {
        before = snapshot(fx.vault);
        mkdirSync(fx.lock);
        whileLocked = snapshot(fx.vault);
      }
      if (point === 'waiting-for-writer-lock') {
        rmdirSync(fx.lock);
        now.setTime(now.getTime() + 10 * 60_000);
        expired = true;
      }
    },
  });
  assert.deepEqual(answer, { status: 'more', pages: [statusRow('pending')], counts: counts(1), plan: NO_PLAN, review: NO_REVIEW });
  assert.deepEqual(atRefusal, [whileLocked]);
  assert.equal(existsSync(join(fx.lock, 'owner.json')), false);
  assert.equal(existsSync(fx.lock), false);
  assert.deepEqual(snapshot(fx.vault), before);
  assert.deepEqual(fake.asked, []);
});

test('a claim that expires after owner publication is checked again before the write', async t => {
  const now = new Date(NOW);
  const fx = fixture(t, { now });
  await handIn(fx, [page({ url: 'https://docs.example.org./guide' })]);
  const rename = fs.renameSync;
  let before;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (before && to === join(fx.lock, 'owner.json')) now.setTime(now.getTime() + 10 * 60_000);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const fake = transport();
  const answer = await step(fx, fake, { monotonicNow: () => 0, event: point => {
    if (point === 'before-write-lock') before = snapshot(fx.vault);
  } });
  assert.deepEqual(answer, { status: 'more', pages: [statusRow('pending')], counts: counts(1), plan: NO_PLAN, review: NO_REVIEW });
  assert.deepEqual(snapshot(fx.vault), before);
  assert.deepEqual(fake.asked, []);
});

for (const [name, contents] of [
  ['a malformed lease', () => JSON.stringify({ expires: NOW.getTime() })],
  ['a lease ending beyond the run expiry plus ten minutes', fx => JSON.stringify(Date.parse(fx.expires) + 10 * 60_000 + 1)],
]) {
  test(`the desk step refuses ${name} without writing or fetching`, async t => {
    const fx = fixture(t);
    await handIn(fx, [page()]);
    writeFileSync(join(fx.folder, 'step-lease-0.json'), contents(fx));
    const before = snapshot(fx.vault, true);
    const fake = transport();
    assert.deepEqual(await callStep(fx, {}, { transport: fake }), { code: -32603, message: 'internal error' });
    assert.deepEqual(snapshot(fx.vault, true), before);
    assert.deepEqual(fake.asked, []);
  });
}

test('an abandoned run claim blocks another step until its expiry', async t => {
  const fx = fixture(t);
  await handIn(fx, [page()]);
  const expires = NOW.getTime() + 10 * 60_000;
  writeFileSync(join(fx.folder, 'step-lease-0.json'), JSON.stringify(expires));
  const fake = transport();
  const clock = { monotonicNow: () => 0, leaseWaitMs: 0 };
  const before = snapshot(fx.vault, true);
  assert.deepEqual(await step(fx, fake, clock), { status: 'lock-busy', pages: [statusRow('pending')], counts: counts(1), plan: NO_PLAN, review: NO_REVIEW });
  assert.deepEqual(snapshot(fx.vault, true), before);
  assert.deepEqual(fake.asked, []);
  assert.equal((await step(fx, fake, { ...clock, now: new Date(expires) })).status, 'complete');
  assert.equal(readJson(fx, 'step-lease-0.json'), expires);
  assert.equal(readJson(fx, 'step-lease-1.json'), expires + 10 * 60_000);
});

async function heldClaim(t) {
  const fx = fixture(t);
  await handIn(fx, [page()]);
  writeFileSync(join(fx.folder, 'step-lease-0.json'), JSON.stringify(NOW.getTime() + 10 * 60_000));
  return fx;
}

test('a step that meets a live lease goes on when the lease is released during its wait', async t => {
  const fx = await heldClaim(t);
  const before = snapshot(fx.vault, true);
  const events = [];
  let elapsed = 0;
  const answer = await step(fx, transport(), {
    leaseWaitMs: 30, leasePollMs: 10, monotonicNow: () => elapsed,
    event: point => events.push(point),
    sleep: async ms => {
      assert.equal(ms, 10);
      assert.deepEqual(snapshot(fx.vault, true), before);
      elapsed += ms;
      writeFileSync(join(fx.folder, 'step-release-0.json'), 'true');
    },
  });
  assert.equal(answer.status, 'complete');
  assert.equal(events[0], 'waiting-for-claim');
  assert.equal(elapsed, 10);
  assert.equal(readJson(fx, 'page-0.json').sourceId, CAPTURED_ID);
});

test('a step that meets a live lease past its wait answers lock-busy and changes no file', async t => {
  const fx = await heldClaim(t);
  const before = snapshot(fx.vault, true);
  const fake = transport();
  let elapsed = 0;
  let sleeps = 0;
  const answer = await step(fx, fake, {
    monotonicNow: () => elapsed,
    sleep: async ms => {
      assert.equal(ms, 1000);
      elapsed += ms;
      sleeps++;
      assert.ok(elapsed <= 120_000);
    },
  });
  assert.deepEqual(answer, { status: 'lock-busy', pages: [statusRow('pending')], counts: counts(1), plan: NO_PLAN, review: NO_REVIEW });
  assert.deepEqual(snapshot(fx.vault, true), before);
  assert.deepEqual(fake.asked, []);
  assert.equal(sleeps, 120);
});

test('a step whose run is cancelled while it waits is refused with cancelled and takes no lease', async t => {
  const fx = await heldClaim(t);
  const beforeCancel = snapshot(fx.vault, true);
  const fake = transport();
  let elapsed = 0;
  let afterCancel;
  const answer = await step(fx, fake, {
    leaseWaitMs: 30, leasePollMs: 10, monotonicNow: () => elapsed,
    sleep: async ms => {
      assert.deepEqual(snapshot(fx.vault, true), beforeCancel);
      elapsed += ms;
      await cancelRun(fx.vault, fx.runKey, { now: NOW, waitMs: 0 });
      afterCancel = snapshot(fx.vault, true);
    },
  });
  assert.deepEqual(answer, { refusal: 'cancelled' });
  assert.equal(existsSync(join(fx.folder, 'cancelled')), true);
  assert.deepEqual(snapshot(fx.vault, true), afterCancel);
  assert.deepEqual(fake.asked, []);
});

test('a step whose run expires while it waits is refused with expired and takes no lease', async t => {
  const fx = await heldClaim(t);
  const now = new Date(Date.parse(fx.expires) - 10);
  writeFileSync(join(fx.folder, 'step-lease-0.json'), JSON.stringify(Date.parse(fx.expires)));
  const before = snapshot(fx.vault, true);
  const fake = transport();
  let elapsed = 0;
  const answer = await step(fx, fake, {
    now, timeLimitMs: 10, monotonicNow: () => elapsed,
    sleep: async ms => {
      assert.equal(ms, 10);
      elapsed += ms;
    },
  });
  assert.deepEqual(answer, { refusal: 'expired' });
  assert.deepEqual(snapshot(fx.vault, true), before);
  assert.deepEqual(fake.asked, []);
});

test('a step that loses its run claim during a fetch returns more before writing the response', async t => {
  const now = new Date(NOW);
  const fx = fixture(t, { storeText: true, now });
  await handIn(fx, [page()]);
  const clock = { monotonicNow: () => 0 };
  let before;
  const fake = transport(undefined, () => {
    now.setTime(now.getTime() + 10 * 60_000);
    before = snapshot(fx.vault, true);
  });
  assert.deepEqual(await step(fx, fake, clock), { status: 'more', pages: [statusRow('pending')], counts: counts(1), plan: NO_PLAN, review: NO_REVIEW });
  assert.deepEqual(snapshot(fx.vault, true), before);
  assert.equal(readEntry(entryPath(fx)).body, '# Reference guide\n');
  assert.equal((await step(fx, transport(), clock)).status, 'complete');
});

test('a superseded step discards its response even if its clock still shows time on its claim', { timeout: 5000 }, async t => {
  const fx = fixture(t, { storeText: true });
  await handIn(fx, [page()]);
  const opened = Promise.withResolvers();
  const fake = transport(() => ({ body: HTML, wait: 80 }), opened.resolve);
  const first = step(fx, fake);
  await opened.promise;
  const expires = readJson(fx, 'step-lease-0.json');
  const successor = transport(() => ({ body: Buffer.from(`<p>${PADDING}</p>`) }));
  const completed = await step(fx, successor, { now: new Date(expires) });
  assert.equal(completed.status, 'complete');
  const settled = snapshot(fx.vault, true);
  assert.deepEqual(await first, { ...completed, status: 'more' });
  assert.deepEqual(snapshot(fx.vault, true), settled);
  assert.deepEqual(fake.asked, [ADDRESS]);
  assert.deepEqual(successor.asked, [ADDRESS]);
});

test('the step leaves a contended lock untouched and completes after its owner releases it', async t => {
  const fx = fixture(t);
  const fake = transport();
  await handIn(fx, [page()]);
  mkdirSync(fx.lock, { recursive: true });
  writeFileSync(join(fx.lock, 'owner.json'), MARKER);
  const before = snapshot(fx.vault, true);
  const warnings = [];
  assert.deepEqual(await step(fx, fake, { lockWarning: line => warnings.push(line), lockWaitMs: 4, lockPollMs: 1 }), {
    status: 'lock-busy', pages: [statusRow('pending')], counts: counts(1), plan: NO_PLAN, review: NO_REVIEW,
  });
  assert.deepEqual(snapshot(fx.vault, true), before);
  assert.deepEqual(fake.asked, []);
  assert.match(warnings[0], /inspect owner\.json/);
  rmSync(fx.lock, { recursive: true });
  assert.equal((await step(fx, fake)).status, 'complete');
});

test('the step waits for a writer lock released during its retry window', { timeout: 5000 }, async t => {
  const fx = fixture(t);
  await handIn(fx, [page()]);
  mkdirSync(fx.lock, { recursive: true });
  const answer = await step(fx, transport(), { lockWaitMs: 20, lockPollMs: 1, monotonicNow: () => 0, event: point => {
    if (point === 'waiting-for-writer-lock') rmdirSync(fx.lock);
  } });
  assert.equal(answer.status, 'complete');
  assert.deepEqual(answer.pages, [statusRow('captured', 0, { fill: 'not-stored' })]);
});

test('a writer lock released after the deadline is not taken on retry', async t => {
  const fx = fixture(t);
  await handIn(fx, [page()]);
  mkdirSync(fx.lock, { recursive: true });
  const before = snapshot(fx.folder, true);
  let elapsed = 0;
  const fake = transport();
  const answer = await step(fx, fake, { lockWaitMs: 20, lockPollMs: 1, monotonicNow: () => elapsed, event: point => {
    if (point === 'waiting-for-writer-lock') {
      elapsed = 21;
      rmdirSync(fx.lock);
    }
  } });
  assert.deepEqual(answer, { status: 'lock-busy', pages: [statusRow('pending')], counts: counts(1), plan: NO_PLAN, review: NO_REVIEW });
  assert.deepEqual(snapshot(fx.folder, true), before);
  noRequestOrEntry(fx, fake);
});

test('the transport sees no writer lock while a fill and a live check request are open', async t => {
  const fx = fixture(t, { storeText: true, liveCheck: true });
  await handIn(fx, [page({ claims: [claim(MISSING)] })]);
  const seenLocks = [];
  const fake = transport(() => ({ body: HTML, wait: 10 }), () => seenLocks.push(existsSync(fx.lock)));
  assert.equal((await step(fx, fake)).status, 'complete');
  assert.deepEqual(fake.asked, [ADDRESS, ADDRESS]);
  assert.deepEqual(seenLocks, [false, false]);
});

for (const liveCheck of [false, true]) {
  const stage = liveCheck ? 'live quote' : 'fill';
  test(`the step extracts a ${stage} reply outside the writer lock`, async t => {
    const fx = fixture(t, { storeText: !liveCheck, liveCheck });
    await handIn(fx, [page({ claims: liveCheck ? [claim(QUOTE)] : [] })]);
    const raw = Buffer.from(QUOTE + '\n' + PADDING);
    const observed = [];
    const toString = Buffer.prototype.toString;
    t.mock.method(Buffer.prototype, 'toString', function (...args) {
      if (args[0] === 'utf8' && this.equals(raw)) observed.push(existsSync(fx.lock));
      return Reflect.apply(toString, this, args);
    });
    await step(fx, transport(() => ({ body: raw })));
    assert.ok(observed.length > 0 && observed.every(held => !held));
  });
}

test('the step matches a live quote outside the writer lock', async t => {
  const fx = fixture(t, { liveCheck: true });
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  const raw = QUOTE + '\n' + PADDING.trim();
  const observed = [];
  const indexOf = String.prototype.indexOf;
  t.mock.method(String.prototype, 'indexOf', function (...args) {
    if (args[0] === QUOTE && String(this) === raw.replace('\n', ' ')) observed.push(existsSync(fx.lock));
    return Reflect.apply(indexOf, this, args);
  });
  await step(fx, transport(() => ({ body: Buffer.from(raw) })));
  assert.ok(observed.length > 0 && observed.every(held => !held));
});

test('the run fetch limit spans pages and makes a second fill report budget', async t => {
  const fx = fixture(t, { storeText: true });
  await handIn(fx, [page(), page({ url: 'https://docs.example.org/second', title: 'Second guide' })]);
  const fake = transport();
  const answer = await step(fx, fake, { fetchLimit: 1 });
  assert.deepEqual(answer.pages.map(row => row.fill), ['filled', 'budget']);
  assert.deepEqual(fake.asked, [ADDRESS]);
  assert.equal(readJson(fx, 'fetch-count.json'), 1);
});

test('an exhausted fetch budget makes an unmatched quote count as not found', async t => {
  const fx = fixture(t, { storeText: true, liveCheck: true });
  await handIn(fx, [page({ claims: [claim(LIVE)] })]);
  const fake = transport(() => ({ body: fake.asked.length === 1 ? HTML : Buffer.from(LIVE) }));
  const answer = await step(fx, fake, { fetchLimit: 1 });
  assert.equal(answer.pages[0].quotesFound, 0);
  assert.deepEqual(fake.asked, [ADDRESS]);
  assert.equal(readJson(fx, 'quotes-0.json')[0].found, false);
});

test('a zero time budget leaves the first page pending and a later call completes', async t => {
  const fx = fixture(t);
  await handIn(fx, [page()]);
  const fake = transport();
  const before = snapshot(fx.vault);
  assert.deepEqual(await step(fx, fake, { timeLimitMs: 0 }), {
    status: 'more', pages: [statusRow('pending')], counts: counts(1), plan: NO_PLAN, review: NO_REVIEW,
  });
  assert.deepEqual(snapshot(fx.vault), before);
  assert.equal((await step(fx, fake)).status, 'complete');
});

test('the charged fetch count persists across calls and limits the third fill', { timeout: 5000 }, async t => {
  const fx = fixture(t, { storeText: true });
  const second = 'https://docs.example.org/second';
  await handIn(fx, [page(), page({ url: second, title: 'Second guide' }),
    page({ url: 'https://docs.example.org/third', title: 'Third guide' })]);
  let elapsed = 0;
  const fake = transport(undefined, () => { elapsed = 2; });
  const first = await step(fx, fake, { fetchLimit: 2, timeLimitMs: 1, monotonicNow: () => elapsed });
  assert.equal(first.status, 'more');
  assert.equal(readJson(fx, 'fetch-count.json'), 1);
  const answer = await step(fx, fake, { fetchLimit: 2 });
  assert.equal(answer.status, 'complete');
  assert.deepEqual(answer.pages.map(row => row.fill), ['filled', 'filled', 'budget']);
  assert.deepEqual(fake.asked, [ADDRESS, second]);
  assert.equal(readJson(fx, 'fetch-count.json'), 2);
});

test('a positive time budget that expires on the first page leaves the next pending', { timeout: 5000 }, async t => {
  const fx = fixture(t, { storeText: true });
  await handIn(fx, [page(), page({ url: 'https://docs.example.org/second', title: 'Second guide' })]);
  let elapsed = 0;
  const fake = transport(undefined, () => { elapsed = 2; });
  assert.deepEqual(await step(fx, fake, { timeLimitMs: 1, monotonicNow: () => elapsed }), { status: 'more',
    pages: [statusRow('captured', 0, { fill: 'filled' }), statusRow('pending', 1)], counts: counts(2, { captured: 1, filled: 1 }), plan: NO_PLAN, review: NO_REVIEW,
  });
  assert.deepEqual(fake.asked, [ADDRESS]);
  assert.equal(existsSync(join(fx.folder, 'page-1.json')), false);
  assert.equal(readJson(fx, 'step-release-0.json'), true);
});

const markerPage = extra => page({ url: `https://docs.example.org/${MARKER}`, title: MARKER, topics: MARKER,
  summary: MARKER, subjectName: MARKER, claims: [{ claim: MARKER, quote: MARKER }], ...extra });

test('the complete desk answer exposes neither reader fields nor the redirect target', async t => {
  const fx = fixture(t, { storeText: true });
  const marked = markerPage();
  await handIn(fx, [marked]);
  const target = `https://cdn.example.org/${MARKER}`;
  const fake = transport(url => url === marked.url ? { location: target } : { body: HTML });
  const reply = await callStep(fx, {}, { transport: fake });
  const detail = await step(fx, fake);
  assert.doesNotMatch(JSON.stringify([detail, reply]), new RegExp(MARKER));
  assert.equal(detail.pages[0].fill, 'filled');
  assert.deepEqual(fake.asked, [marked.url, target]);
});

for (const live of [false, true]) {
  test(`a quote found in ${live ? 'the live page' : 'stored text'} stays out of the Desk answer`, async t => {
    const fx = fixture(t, { liveCheck: live });
    oldEntry(fx, ADDRESS, `# Old reference\n\n${live ? '' : PRIVATE_QUOTE + '\n\n'}${PADDING}\n`);
    await handIn(fx, [page({ claims: [claim(PRIVATE_QUOTE)] })]);
    const fake = transport(() => ({ body: Buffer.from(`<p>${PRIVATE_QUOTE}</p>`) }));
    const reply = await callStep(fx, {}, { transport: fake });
    const detail = await step(fx, fake);
    assert.doesNotMatch(JSON.stringify([detail, reply]), new RegExp(MARKER));
    assert.deepEqual(detail.pages,
      [statusRow('reused', 0, { fill: 'not-stored', quotesChecked: 1, quotesFound: 1 })]);
    assert.deepEqual(fake.asked, live ? [ADDRESS] : []);
    assert.equal(readJson(fx, 'quotes-0.json')[0].foundIn, live ? 'page' : 'body');
  });
}

for (const [code, setup, extra] of [
  ['blocked', fx => {
    mkdirSync(join(fx.vault, 'meta'));
    writeFileSync(join(fx.vault, 'meta/source-blocklist.json'), JSON.stringify([{ scope: 'domain', reason: MARKER, pattern: 'docs.example.org' }]));
  }, {}],
  ['invalid-value', () => {}, { authorityTier: MARKER }],
  ['error', fx => {
    mkdirSync(join(fx.vault, 'meta'));
    writeFileSync(join(fx.vault, 'meta/source-blocklist.json'), MARKER);
  }, {}],
]) {
  test(`the desk answer for ${code} carries a fixed code and no rejected text`, async t => {
    const fx = fixture(t, { storeText: true, liveCheck: true });
    setup(fx);
    await handIn(fx, [markerPage(extra)]);
    const fake = transport();
    const reply = await callStep(fx, {}, { transport: fake });
    const detail = await step(fx, fake);
    assert.doesNotMatch(JSON.stringify([detail, reply]), new RegExp(MARKER));
    assert.deepEqual(detail.pages, [statusRow('failed', 0, { code })]);
    noRequestOrEntry(fx, fake);
  });
}

test('run_step returns the fixed internal error for a cut-short run.json without changing the vault', async t => {
  const fx = fixture(t);
  writeFileSync(join(fx.folder, 'run.json'), '{');
  const before = snapshot(fx.vault, true);
  const fake = transport();
  assert.deepEqual(await callStep(fx, {}, { transport: fake }), { code: -32603, message: 'internal error' });
  assert.deepEqual(snapshot(fx.vault, true), before);
  assert.deepEqual(fake.asked, []);
});

test('an internal desk failure uses the fixed JSON-RPC error and hides the thrown text', async t => {
  const fx = fixture(t);
  await handIn(fx, [markerPage()]);
  const log = join(fx.cwd, 'desk.jsonl');
  fx.env.RESEARCH_VAULT_DESK_LOG = log;
  const fake = transport();
  assert.deepEqual(await callStep(fx, {}, { transport: fake, event: point => { if (point === 'after-capture-write') throw new Error(MARKER); } }),
    { code: -32603, message: 'internal error' });
  assert.deepEqual(fake.asked, []);
  assert.equal(existsSync(fx.lock), false);
  assert.equal(readFileSync(log, 'utf8'), '{"tool":"run_step","accepted":false}\n');
  assert.equal(readJson(fx, 'step-release-0.json'), true);
});

test('a missing slot makes the desk step wait without changing the vault or fetching', async t => {
  const fx = fixture(t, { slots: 2 });
  await handIn(fx, [page()]);
  fx.env.RESEARCH_VAULT_DESK_LOG = join(fx.cwd, 'desk.jsonl');
  const before = snapshot(fx.vault, true);
  const fake = transport();
  const result = await callStep(fx, {}, { transport: fake });
  assert.deepEqual(JSON.parse(result.content[0].text), {
    status: 'waiting', next: 'read', stage: 'sources', handIns: 0, items: [], slots: ['handed-in', 'open'],
  });
  assert.deepEqual(snapshot(fx.vault, true), before);
  assert.equal(readFileSync(fx.env.RESEARCH_VAULT_DESK_LOG, 'utf8'), '{"tool":"run_step","accepted":true}\n');
  noRequestOrEntry(fx, fake);
});

test('giving up an empty slot publishes its marker and closes it to later hand-ins', async t => {
  const fx = fixture(t);
  const fake = transport();
  const result = await callStep(fx, { giveUp: [1] }, { transport: fake });
  assert.equal(JSON.parse(result.content[0].text).status, 'complete');
  assert.deepEqual(readJson(fx, 'slot-1.json'), { kind: 'given-up' });
  const before = snapshot(fx.vault);
  assert.deepEqual(await call(fx, 'hand_in', { ticket: fx.tickets.readers[0], result: { pages: [page()] } }), refusal('slot-closed'));
  assert.deepEqual(snapshot(fx.vault), before);
  noRequestOrEntry(fx, fake);
});

test('giving up one slot writes its marker while the step waits for another slot', async t => {
  const fx = fixture(t, { slots: 2 });
  const fake = transport();
  const result = await callStep(fx, { giveUp: [1] }, { transport: fake });
  assert.deepEqual(JSON.parse(result.content[0].text), {
    status: 'waiting', next: 'read', stage: 'sources', handIns: 0, items: [], slots: ['given-up', 'open'],
  });
  assert.deepEqual(readJson(fx, 'slot-1.json'), { kind: 'given-up' });
  assert.equal(existsSync(join(fx.folder, 'slot-2.json')), false);
  assert.equal(readJson(fx, 'step-release-0.json'), true);
  noRequestOrEntry(fx, fake);
});

test('giving up a slot already handed in preserves that hand-in by bytes and still captures it', async t => {
  const fx = fixture(t);
  await handIn(fx, [page()]);
  const slot = join(fx.folder, 'slot-1.json');
  const before = readFileSync(slot);
  const result = await callStep(fx, { giveUp: [1] }, { transport: transport() });
  assert.equal(JSON.parse(result.content[0].text).next, 'judge');
  assert.equal((await step(fx, transport())).pages[0].status, 'captured');
  assert.deepEqual(readFileSync(slot), before);
});

for (const [name, giveUp] of [
  ['a non-array', 1], ['a string slot', ['1']], ['a fractional slot', [1.5]], ['a repeated slot', [1, 1]],
  ['an out-of-run slot', [1, 3]], ['slot zero', [0]],
]) {
  test(`the desk step refuses giveUp with ${name} without side effects`, async t => {
    const fx = fixture(t, { slots: 2 });
    await handIn(fx, [page()], 2);
    fx.env.RESEARCH_VAULT_DESK_LOG = join(fx.cwd, 'desk.jsonl');
    const before = snapshot(fx.vault, true);
    const runBefore = snapshot(fx.folder, true);
    const fake = transport();
    assert.deepEqual(await callStep(fx, { giveUp }, { transport: fake }), refusal('bad-arguments'));
    assert.deepEqual(snapshot(fx.vault, true), before);
    assert.deepEqual(snapshot(fx.folder, true), runBefore);
    assert.equal(readFileSync(fx.env.RESEARCH_VAULT_DESK_LOG, 'utf8'), '{"tool":"run_step","accepted":false}\n');
    noRequestOrEntry(fx, fake);
  });
}

for (const [name, ticket, options, reason] of [
  ['an empty ticket', () => '', () => ({}), 'no-ticket'],
  ['an invalid ticket', () => MARKER, () => ({}), 'bad-ticket'],
  ['the reader ticket', fx => fx.tickets.readers[0], () => ({}), 'wrong-tool'],
  ['an expired ticket', fx => fx.tickets.step, () => ({ now: new Date('2026-01-02T09:04:00.000Z') }), 'expired'],
  ['a cancelled ticket', fx => fx.tickets.step, async fx => { await cancelRun(fx.vault, fx.runKey); return {}; }, 'cancelled'],
]) {
  test(`the desk step refuses ${name} with a rejected log row and unchanged vault and run files`, async t => {
    const fx = fixture(t);
    await handIn(fx, [page()]);
    fx.env.RESEARCH_VAULT_DESK_LOG = join(fx.cwd, 'desk.jsonl');
    const overrides = await options(fx);
    const before = snapshot(fx.vault, true);
    const runBefore = snapshot(fx.folder, true);
    const fake = transport();
    assert.deepEqual(await callStep(fx, { ticket: ticket(fx) }, { transport: fake, ...overrides }), refusal(reason));
    assert.deepEqual(snapshot(fx.vault, true), before);
    assert.deepEqual(snapshot(fx.folder, true), runBefore);
    assert.equal(readFileSync(fx.env.RESEARCH_VAULT_DESK_LOG, 'utf8'), '{"tool":"run_step","accepted":false}\n');
    noRequestOrEntry(fx, fake);
  });
}

test('an occupied source id causes one host-prefixed retry', async t => {
  const fx = fixture(t);
  put(fx.vault, 'note', CAPTURED_ID);
  await handIn(fx, [page()]);
  const answer = await step(fx, transport());
  assert.equal(answer.pages[0].status, 'captured');
  assert.deepEqual(entries(fx), ['2026-01-02-docs-example-org-reference-guide.md']);
  assert.equal(readEntry(entryPath(fx, '2026-01-02-docs-example-org-reference-guide')).data.title, 'docs.example.org: Reference guide');
});

test('a different version published during capture causes a host-prefixed retry', async t => {
  const fx = fixture(t);
  await handIn(fx, [page()]);
  const path = entryPath(fx);
  const intentPath = join(fx.folder, 'progress-0.json');
  const rename = fs.renameSync;
  let otherBytes;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === intentPath && !otherBytes) {
      put(fx.vault, 'source', CAPTURED_ID, {
        source_url: ADDRESS, source_type: 'article', subject: { name: 'Example tool', version: '2.0' },
      });
      otherBytes = readFileSync(path);
    }
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const fake = transport();
  const detail = await step(fx, fake);
  assert.deepEqual(detail.pages, [statusRow('captured', 0, { fill: 'not-stored' })]);
  const retriedId = '2026-01-02-docs-example-org-reference-guide';
  assert.equal(readJson(fx, 'page-0.json').sourceId, retriedId);
  const { title, subject } = readEntry(entryPath(fx, retriedId)).data;
  assert.equal(title, 'docs.example.org: Reference guide');
  assert.deepEqual(subject, { name: 'Example tool', version: '1.2' });
  assert.deepEqual(readFileSync(path), otherBytes);
  assert.deepEqual(fake.asked, []);
});

test('capturedAt matches the same address and version key', () => {
  const sources = new Map([[CAPTURED_ID, { source_url: ADDRESS, subject: { version: 1.2 } }]]);
  assert.equal(capturedAt(id => sources.get(id), CAPTURED_ID, page()), true);
});

test('capturedAt rejects a different address', () => {
  const sources = new Map([[CAPTURED_ID, { source_url: ADDRESS, subject: { version: '1.2' } }]]);
  assert.equal(capturedAt(id => sources.get(id), CAPTURED_ID, page({ url: 'https://docs.example.org/other.html' })), false);
});

test('capturedAt rejects a different version key', () => {
  const sources = new Map([[CAPTURED_ID, { source_url: ADDRESS, subject: { version: '2.0' } }]]);
  assert.equal(capturedAt(id => sources.get(id), CAPTURED_ID, page()), false);
});

test('capturedAt distinguishes versioned and unversioned sources', () => {
  const sources = new Map([
    [CAPTURED_ID, { source_url: ADDRESS, subject: { version: '1.2' } }],
    [OLD_ID, { source_url: ADDRESS }],
  ]);
  const lookup = id => sources.get(id);
  assert.equal(capturedAt(lookup, CAPTURED_ID, page({ subjectName: '' })), false);
  assert.equal(capturedAt(lookup, OLD_ID, page()), false);
  assert.equal(capturedAt(lookup, OLD_ID, page({ subjectName: '' })), true);
});

test('capturedAt rejects an absent entry', () => {
  const sources = new Map();
  assert.equal(capturedAt(id => sources.get(id), CAPTURED_ID, page()), false);
});

test('capturedAt propagates a lookup read error', () => {
  const readError = new Error('cannot read stored source');
  const reads = new Map([[CAPTURED_ID, () => { throw readError; }]]);
  assert.throws(() => capturedAt(id => reads.get(id)?.(), CAPTURED_ID, page()), error => error === readError);
});

test('a saved capture intent does not adopt a source at a different version', async t => {
  const fx = fixture(t);
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  put(fx.vault, 'source', CAPTURED_ID, {
    source_url: ADDRESS, source_type: 'article', subject: { name: 'Example tool', version: '2.0' },
  }, `# Other version\n\n${QUOTE}\n\n${PADDING}\n`);
  const path = entryPath(fx);
  const before = readFileSync(path);
  writeFileSync(join(fx.folder, 'progress-0.json'), JSON.stringify({ captureIntent: CAPTURED_ID }));

  const fake = transport();
  const answer = await step(fx, fake);
  assert.equal(readJson(fx, 'page-0.json').sourceId, '2026-01-02-docs-example-org-reference-guide');
  assert.deepEqual(answer.pages, [statusRow('captured', 0, { fill: 'not-stored', quotesChecked: 1 })]);
  assert.deepEqual(readFileSync(path), before);
  assert.deepEqual(fake.asked, []);
});

test('a second occupied source id returns id-taken without leaking the title or writing a source', async t => {
  const fx = fixture(t);
  put(fx.vault, 'note', '2026-01-02-' + MARKER);
  put(fx.vault, 'note', '2026-01-02-docs-example-org-' + MARKER);
  await handIn(fx, [markerPage()]);
  const fake = transport();
  const before = snapshot(join(fx.vault, 'notes'));
  const reply = await callStep(fx, {}, { transport: fake });
  const detail = await step(fx, fake);
  assert.doesNotMatch(JSON.stringify([detail, reply]), new RegExp(MARKER));
  assert.deepEqual(detail.pages, [statusRow('failed', 0, { code: 'id-taken' })]);
  assert.deepEqual(snapshot(join(fx.vault, 'notes')), before);
  noRequestOrEntry(fx, fake);
});

test('an overlong entry name fails without an intent and the next page completes', async t => {
  const fx = fixture(t);
  await handIn(fx, [page({ title: 'z'.repeat(300), url: 'https://docs.example.org/long' }), page()]);
  const fake = transport();
  const answer = { status: 'complete', pages: [statusRow('failed', 0, { code: 'error' }),
    statusRow('captured', 1, { fill: 'not-stored' })], counts: counts(2, { captured: 1, failed: 1 }), plan: NO_PLAN, review: NO_REVIEW };
  assert.deepEqual(await step(fx, fake), answer);
  assert.equal(existsSync(join(fx.folder, 'progress-0.json')), false);
  assert.deepEqual(entries(fx), [CAPTURED_ID + '.md']);
  assert.deepEqual(await step(fx, fake), answer);
  assert.deepEqual(fake.asked, []);
});

test('an existing intent with an unprobeable entry name is treated as absent', async t => {
  const fx = fixture(t);
  await handIn(fx, [page()]);
  mkdirSync(join(fx.vault, 'sources'));
  writeFileSync(join(fx.folder, 'progress-0.json'), JSON.stringify({ captureIntent: 'a'.repeat(300) }));
  const fake = transport();
  assert.deepEqual((await step(fx, fake)).pages, [statusRow('captured', 0, { fill: 'not-stored' })]);
  assert.deepEqual(entries(fx), [CAPTURED_ID + '.md']);
  assert.deepEqual(fake.asked, []);
});

test('a linked quote file causes a fixed internal error and preserves the outside file', async t => {
  const fx = fixture(t);
  await handIn(fx, [page()]);
  const target = join(fx.cwd, MARKER);
  writeFileSync(target, 'outside bytes');
  const linked = join(fx.folder, 'quotes-0.json');
  symlinkSync(target, linked);
  const fake = transport();
  assert.deepEqual(await callStep(fx, {}, { transport: fake }), { code: -32603, message: 'internal error' });
  assert.equal(readFileSync(target, 'utf8'), 'outside bytes');
  assert.equal(existsSync(join(fx.folder, 'page-0.json')), false);
  assert.equal(existsSync(fx.lock), false);
  assert.deepEqual(fake.asked, []);
});

for (const [name, contents, setup] of [
  ['page-0.json', statusRow('failed', 0, { code: 'error' }), () => {}],
  ['progress-0.json', { source: { status: 'reused', sourceId: OLD_ID }, fill: 'kept' }, fx => oldEntry(fx, ADDRESS)],
  ['fetch-count.json', 64, () => {}],
  ['step-lease-0.json', NOW.getTime() - 1, () => {}],
  ['step-release-0.json', true, fx => {
    writeFileSync(join(fx.folder, 'step-lease-0.json'), JSON.stringify(NOW.getTime() - 1));
  }],
]) {
  test(`a linked ${name} is refused and leaves the outside target unchanged`, async t => {
    const fx = fixture(t, { storeText: true });
    await handIn(fx, [page()]);
    setup(fx);
    const outside = join(fx.cwd, 'outside');
    mkdirSync(outside);
    const target = join(outside, 'target.json');
    writeFileSync(target, JSON.stringify(contents));
    const linked = join(fx.folder, name);
    symlinkSync(target, linked);
    const before = snapshot(outside, true);
    const fake = transport();
    assert.deepEqual(await callStep(fx, {}, { transport: fake }), { code: -32603, message: 'internal error' });
    assert.deepEqual(snapshot(outside, true), before);
    assert.equal(readlinkSync(linked), target);
    assert.deepEqual(fake.asked, []);
  });
}

function runCli(fx, input, args = [], key = fx.runKey, nodeArgs = []) {
  const net = join(fx.cwd, 'network.log');
  const result = spawnSync(process.execPath, [...noNetworkArgs, ...nodeArgs, CLI, 'research', 'step', key, '--vault', fx.vault, ...args],
    { cwd: fx.cwd, env: testEnv({ ...fx.env, RV_TEST_NET_LOG: net }), input, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' });
  assert.ifError(result.error);
  assert.match(readFileSync(net, 'utf8'), /^(loaded\n)+$/);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

for (const [name, input, reason] of [
  ['empty stdin', () => '', 'no-ticket'],
  ['a reader ticket', fx => fx.tickets.readers[0] + '\n', 'wrong-tool'],
  ['a ticket for a different run', fx => fx.other.tickets.step + '\n', 'bad-ticket'],
]) {
  test(`research step refuses ${name} and leaves the vault unchanged`, { timeout: 10000 }, async t => {
    const now = new Date();
    const fx = fixture(t, { now });
    if (name === 'a ticket for a different run') fx.other = fixture(t, { root: fx, now, key: '123456abcdef' });
    await handIn(fx, [page()]);
    const before = snapshot(fx.vault, true);
    assert.deepEqual(runCli(fx, input(fx)), { status: 2, stdout: 'refused: ' + reason + '\n', stderr: '' });
    assert.deepEqual(snapshot(fx.vault, true), before);
    assert.equal(existsSync(fx.lock), false);
  });
}

test('research step uses the first stdin line and prints a marker-free complete answer', { timeout: 10000 }, async t => {
  const fx = fixture(t, { now: new Date() });
  await handIn(fx, [markerPage()]);
  const result = runCli(fx, fx.tickets.step + '\n' + MARKER);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, new RegExp(MARKER));
  assert.deepEqual(JSON.parse(result.stdout), { status: 'complete',
    pages: [statusRow('captured', 0, { fill: 'not-stored', quotesChecked: 1 })], counts: counts(1, { captured: 1, quotesChecked: 1 }), plan: NO_PLAN, review: NO_REVIEW,
  });
});

test('research step accepts a ticket line terminated by CRLF', { timeout: 10000 }, async t => {
  const fx = fixture(t, { now: new Date() });
  await handIn(fx, [page()]);
  const result = runCli(fx, fx.tickets.step + '\r\n');
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout).pages, [statusRow('captured', 0, { fill: 'not-stored' })]);
});

test('research step gets no network consent from RESEARCH_VAULT_ALLOW_NETWORK', { timeout: 10000 }, async t => {
  const fx = fixture(t, { now: new Date(), storeText: false, liveCheck: false });
  fx.env.RESEARCH_VAULT_ALLOW_NETWORK = '1';
  await handIn(fx, [page({ claims: [claim(QUOTE)] })]);
  const result = runCli(fx, fx.tickets.step + '\n');
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), {
    status: 'complete', pages: [statusRow('captured', 0, { fill: 'not-stored', quotesChecked: 1 })],
    counts: counts(1, { captured: 1, quotesChecked: 1 }), plan: NO_PLAN, review: NO_REVIEW,
  });
  const date = fx.now.toISOString().slice(0, 10);
  assert.equal(readEntry(entryPath(fx, date + '-reference-guide')).body, '# Reference guide\n');
});

test('research step follows a redirect without printing the target or matched quote', { timeout: 10000 }, async t => {
  const fx = fixture(t, { now: new Date(), storeText: true });
  await handIn(fx, [page({ claims: [claim(PRIVATE_QUOTE)] })]);
  const target = 'https://cdn.example.org/redirect-output-marker.html';
  const requests = join(fx.cwd, 'requests.log');
  const preload = `
    import https from 'node:https';
    import dns from 'node:dns/promises';
    import { EventEmitter } from 'node:events';
    import { appendFileSync } from 'node:fs';
    const makeTransport = ${transport.toString()};
    const fake = makeTransport(address => address === ${JSON.stringify(ADDRESS)}
      ? { location: ${JSON.stringify(target)} }
      : { body: Buffer.from(${JSON.stringify(`<p>${PRIVATE_QUOTE}</p><p>${PADDING}</p>`)}) },
      address => appendFileSync(${JSON.stringify(requests)}, address + '\\n'));
    https.request = fake.request;
    dns.lookup = fake.lookup;
  `;
  const result = runCli(fx, fx.tickets.step, [], fx.runKey, ['--import', 'data:text/javascript,' + encodeURIComponent(preload)]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.doesNotMatch(result.stdout, new RegExp(MARKER));
  assert.doesNotMatch(result.stdout, /redirect-output-marker/);
  assert.deepEqual(JSON.parse(result.stdout).pages, [statusRow('captured', 0, { fill: 'filled', quotesChecked: 1, quotesFound: 1 })]);
  assert.equal(readFileSync(requests, 'utf8'), ADDRESS + '\n' + target + '\n');
});

test('research step rejects an overlong first ticket line without treating a suffix as another ticket', { timeout: 10000 }, async t => {
  const fx = fixture(t, { now: new Date() });
  await handIn(fx, [page()]);
  const before = snapshot(fx.vault, true);
  assert.deepEqual(runCli(fx, 'x'.repeat(257) + '\n' + fx.tickets.step),
    { status: 2, stdout: 'refused: bad-ticket\n', stderr: '' });
  assert.deepEqual(snapshot(fx.vault, true), before);
});

test('research step refuses 256 bytes without a line feed while stdin stays open', { timeout: 10000 }, async t => {
  const fx = fixture(t, { now: new Date() });
  await handIn(fx, [page()]);
  const before = snapshot(fx.vault, true);
  const net = join(fx.cwd, 'network.log');
  const child = spawn(process.execPath, [...noNetworkArgs, CLI, 'research', 'step', fx.runKey, '--vault', fx.vault], {
    cwd: fx.cwd, env: testEnv({ ...fx.env, RV_TEST_NET_LOG: net }),
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text; });
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  child.stdin.on('error', () => { /* The child may exit before consuming stdin. */ });
  const closed = once(child, 'close');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    child.stdin.write('x'.repeat(256));
    const [status, signal] = await closed;
    assert.equal(signal, null);
    assert.deepEqual({ status, stdout, stderr }, { status: 2, stdout: 'refused: bad-ticket\n', stderr: '' });
  } finally { clearTimeout(timeout); }
  assert.match(readFileSync(net, 'utf8'), /^(loaded\n)+$/);
  assert.deepEqual(snapshot(fx.vault, true), before);
});

test('research step parses comma-separated give-ups and closes each named slot', { timeout: 10000 }, t => {
  const fx = fixture(t, { now: new Date(), slots: 2 });
  const result = runCli(fx, fx.tickets.step + '\n', ['--give-up', '1,2']);
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), { status: 'complete', pages: [], counts: counts(0), plan: NO_PLAN, review: NO_REVIEW });
  assert.deepEqual(readJson(fx, 'slot-1.json'), { kind: 'given-up' });
  assert.deepEqual(readJson(fx, 'slot-2.json'), { kind: 'given-up' });
});

test('research step waiting exits one with the waiting answer and performs no writes', { timeout: 10000 }, t => {
  const fx = fixture(t, { now: new Date() });
  const before = snapshot(fx.vault, true);
  const result = runCli(fx, fx.tickets.step);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), { status: 'waiting', pages: [], counts: counts(0), plan: NO_PLAN, review: NO_REVIEW });
  assert.deepEqual(snapshot(fx.vault, true), before);
});

test('research step invalid flags print a fixed refusal without echoing argv', { timeout: 10000 }, t => {
  const fx = fixture(t, { now: new Date() });
  const before = snapshot(fx.vault, true);
  assert.deepEqual(runCli(fx, fx.tickets.step, ['--' + MARKER]), { status: 2, stdout: 'refused: bad-arguments\n', stderr: '' });
  assert.deepEqual(snapshot(fx.vault, true), before);
});

test('research step prints the fixed internal error for a cut-short run.json without changing the vault', { timeout: 10000 }, t => {
  const fx = fixture(t, { now: new Date() });
  writeFileSync(join(fx.folder, 'run.json'), '{');
  const before = snapshot(fx.vault, true);
  assert.deepEqual(runCli(fx, fx.tickets.step + '\n'), { status: 2, stdout: '', stderr: 'internal error\n' });
  assert.deepEqual(snapshot(fx.vault, true), before);
});

test('research step prints a fixed internal error when a run file cannot be read', { timeout: 10000 }, t => {
  const fx = fixture(t, { now: new Date() });
  writeFileSync(join(fx.folder, 'slot-1.json'), MARKER);
  const before = snapshot(fx.vault, true);
  assert.deepEqual(runCli(fx, fx.tickets.step), { status: 2, stdout: '', stderr: 'internal error\n' });
  assert.deepEqual(snapshot(fx.vault, true), before);
});

for (const [code, setup, extra] of [
  ['policy-refused', () => {}, { url: `https://${MARKER}@docs.example.org/guide` }],
  ['invalid-address', () => {}, { url: `not an address ${MARKER}` }],
  ['blocked', fx => {
    mkdirSync(join(fx.vault, 'meta'));
    writeFileSync(join(fx.vault, 'meta/source-blocklist.json'), JSON.stringify([{ scope: 'domain', reason: MARKER, pattern: 'docs.example.org' }]));
  }, {}],
  ['invalid-value', () => {}, { authorityTier: MARKER }],
  ['id-taken', fx => {
    const date = fx.now.toISOString().slice(0, 10);
    put(fx.vault, 'note', date + '-' + MARKER);
    put(fx.vault, 'note', date + '-docs-example-org-' + MARKER);
  }, {}],
  ['error', fx => {
    mkdirSync(join(fx.vault, 'meta'));
    writeFileSync(join(fx.vault, 'meta/source-blocklist.json'), MARKER);
  }, {}],
]) {
  test(`research step prints only the fixed ${code} failure code for a rejected page`, { timeout: 10000 }, async t => {
    const fx = fixture(t, { now: new Date() });
    setup(fx);
    await handIn(fx, [markerPage(extra)]);
    const result = runCli(fx, fx.tickets.step + '\n');
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.doesNotMatch(result.stdout, new RegExp(MARKER));
    assert.deepEqual(JSON.parse(result.stdout).pages, [statusRow('failed', 0, { code })]);
    assert.deepEqual(entries(fx), []);
    assert.equal(existsSync(fx.lock), false);
  });
}

// Spec 58 part one, plan step 3: the work is decided on again after the lease is chosen.
function treeBytes(root) {
  const files = new Map();
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) files.set(join(entry.parentPath, entry.name), readFileSync(join(entry.parentPath, entry.name)));
  }
  return files;
}
function restoreTree(root, files) {
  for (const path of treeBytes(root).keys()) if (!files.has(path)) rmSync(path);
  for (const [path, bytes] of files) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
}
const hexTree = root => [...treeBytes(root)].map(([path, bytes]) => [path, bytes.toString('hex')]).sort();

test('a step that chose its lease before another step finished the work takes no claim of its own', async t => {
  const fx = fixture(t);
  await handIn(fx, [page()]);
  const clock = { monotonicNow: () => 0 };
  const untouched = treeBytes(fx.vault);
  // What a whole step by another caller leaves: its answer, and every file of the vault and the run folder.
  const finishedAnswer = await step(fx, transport(), clock);
  assert.equal(finishedAnswer.status, 'complete');
  const finished = treeBytes(fx.vault);
  assert.ok([...finished.keys()].some(path => path.endsWith('step-release-0.json')), 'the other step took and released lease 0');
  restoreTree(fx.vault, untouched);

  const fake = transport();
  let choices = 0;
  const late = await step(fx, fake, { ...clock, event: point => {
    // The late step has seen work and chosen lease 0. The other step now runs from start to end.
    if (point === 'after-claim-choice' && ++choices === 1) restoreTree(fx.vault, finished);
  } });
  assert.equal(choices, 1);
  assert.deepEqual(late, finishedAnswer);
  assert.deepEqual(hexTree(fx.vault), [...finished].map(([path, bytes]) => [path, bytes.toString('hex')]).sort());
  assert.deepEqual(fake.asked, []);
});
