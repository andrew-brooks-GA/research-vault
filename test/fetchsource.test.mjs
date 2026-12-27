import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fetchSource, networkAllowed } from '../bin/lib/fetchsource.ts';
import { BLOCKLIST, sourceBlockCheck } from '../bin/lib/blocklist.ts';
import { fillSource } from '../bin/lib/fill.ts';
import { checkQuotes } from '../bin/lib/quotes.ts';
import { ingest } from '../bin/commands/capture.ts';
import { refreshVault } from '../bin/commands/refresh.ts';
import { sha256Tagged } from '../bin/lib/hash.ts';
import { put, testEnv, tmpVault } from './helpers.mjs';

test('networkAllowed allows the exact opt-in "1"', () => {
  assert.equal(networkAllowed({ RESEARCH_VAULT_ALLOW_NETWORK: '1' }), true);
});

test('networkAllowed refuses an absent opt-in', () => {
  assert.equal(networkAllowed({}), false);
});

for (const value of ['0', 'true', '', ' 1']) {
  test(`networkAllowed refuses the opt-in ${JSON.stringify(value)}`, () => {
    assert.equal(networkAllowed({ RESEARCH_VAULT_ALLOW_NETWORK: value }), false);
  });
}

test('networkAllowed reads process.env at call time by default', () => {
  const saved = process.env.RESEARCH_VAULT_ALLOW_NETWORK;
  try {
    process.env.RESEARCH_VAULT_ALLOW_NETWORK = '1';
    assert.equal(networkAllowed(), true);
    delete process.env.RESEARCH_VAULT_ALLOW_NETWORK;
    assert.equal(networkAllowed(), false);
  } finally {
    if (saved === undefined) delete process.env.RESEARCH_VAULT_ALLOW_NETWORK;
    else process.env.RESEARCH_VAULT_ALLOW_NETWORK = saved;
  }
});

// A fake `res` that plays a scripted status/headers, then optionally emits data.
function fakeRes({ status, headers = {}, data = [] }) {
  const res = new EventEmitter();
  res.statusCode = status;
  res.headers = headers;
  res.resume = () => {};
  res._play = () => {
    for (const chunk of data) res.emit('data', chunk);
    res.emit('end');
  };
  return res;
}

function scriptedFetch(redirects = {}) {
  const lookups = [], requests = [];
  const lookup = async host => {
    lookups.push(host);
    return [{ address: '93.184.216.34', family: 4 }];
  };
  const request = (opts, cb) => {
    const url = `https://${opts.hostname}${opts.path}`;
    requests.push(url);
    const req = new EventEmitter();
    req.end = () => {};
    req.destroy = () => {};
    const location = redirects[url];
    const res = location
      ? fakeRes({ status: 302, headers: { location } })
      : fakeRes({ status: 200, data: [Buffer.from('<p>The test page contains this whole sentence.</p>'.repeat(6))] });
    process.nextTick(() => { cb(res); res._play(); });
    return req;
  };
  const fetch = (url, options) => fetchSource(url, { checkUrl: null, ...options, request, lookup });
  return { request, lookup, fetch, lookups, requests };
}

const START = 'https://start.example/a';
const MIDDLE = 'https://middle.example/b';
const BLOCKED = 'https://blocked.example/x';
const ROW = { pattern: 'blocked.example', scope: 'domain', reason: 'test policy' };

async function fetchOutcome(fetch) {
  try { return await fetch(); } catch (error) { return error; }
}

test('fetchSource refuses a listed redirect target', async () => {
  const { fetch, lookups, requests } = scriptedFetch({ [START]: BLOCKED });
  const err = await fetchOutcome(() => fetch(START, { checkUrl: sourceBlockCheck([ROW]) }));
  assert.deepEqual({ lookups, requests }, { lookups: ['start.example'], requests: [START] });
  assert.equal(err.code, 'SOURCE_BLOCKED');
  assert.equal(err.message, 'blocked source: blocked.example (domain): test policy');
});

test('fetchSource refuses a listed loopback redirect with the address guard diagnostic', async () => {
  const { fetch, lookups, requests } = scriptedFetch({ [START]: 'https://127.0.0.1/x' });
  const row = { ...ROW, pattern: '127.0.0.1' };
  const err = await fetchOutcome(() => fetch(START, { checkUrl: sourceBlockCheck([row]) }));
  assert.deepEqual({ lookups, requests }, { lookups: ['start.example'], requests: [START] });
  assert.equal(err.message, 'refused non-public host: 127.0.0.1');
});

test('fetchSource refuses a listed target after two allowed hops', async () => {
  const { fetch, lookups, requests } = scriptedFetch({ [START]: MIDDLE, [MIDDLE]: BLOCKED });
  const err = await fetchOutcome(() => fetch(START, { checkUrl: sourceBlockCheck([ROW]) }));
  assert.deepEqual({ lookups, requests }, { lookups: ['start.example', 'middle.example'], requests: [START, MIDDLE] });
  assert.equal(err.code, 'SOURCE_BLOCKED');
});

test('fetchSource refuses a listed declared URL', async () => {
  const { fetch, lookups, requests } = scriptedFetch();
  const err = await fetchOutcome(() => fetch(BLOCKED, { checkUrl: sourceBlockCheck([ROW]) }));
  assert.deepEqual({ lookups, requests }, { lookups: [], requests: [] });
  assert.equal(err.code, 'SOURCE_BLOCKED');
});

test('fetchSource refuses a listed subdomain on a redirect', async () => {
  const { fetch, lookups, requests } = scriptedFetch({ [START]: 'https://news.blocked.example/story' });
  const err = await fetchOutcome(() => fetch(START, { checkUrl: sourceBlockCheck([ROW]) }));
  assert.deepEqual({ lookups, requests }, { lookups: ['start.example'], requests: [START] });
  assert.equal(err.code, 'SOURCE_BLOCKED');
});

test('fetchSource applies a URL prefix to a normalized redirect target', async () => {
  const sibling = 'https://start.example/public/article';
  const { fetch, lookups, requests } = scriptedFetch({
    [START]: '/public/article',
    [sibling]: 'https://START.example:443/old/../private/article?utm_source=fixture&edition=1&mode=preview',
  });
  const row = { pattern: 'https://start.example/private/article?edition=1', scope: 'url', reason: 'test policy' };
  const err = await fetchOutcome(() => fetch(START, { checkUrl: sourceBlockCheck([row]) }));
  assert.deepEqual({ lookups, requests }, { lookups: ['start.example', 'start.example'], requests: [START, sibling] });
  assert.equal(err.code, 'SOURCE_BLOCKED');
});

test('fetchSource requires an explicit address check', async () => {
  const { request, lookup, lookups, requests } = scriptedFetch();
  const err = await fetchOutcome(() => fetchSource(START, { request, lookup }));
  assert.deepEqual({ lookups, requests }, { lookups: [], requests: [] });
  assert.equal(err.constructor, Error);
  assert.equal(err.message, 'fetchSource: expected checkUrl (a function or null)');
});

test('fetchSource refuses a listed raw file URL', async () => {
  const { fetch, lookups, requests } = scriptedFetch();
  const row = { ...ROW, pattern: 'raw.githubusercontent.com' };
  const err = await fetchOutcome(() => fetch('https://github.com/o/r/blob/main/a.md', { checkUrl: sourceBlockCheck([row]) }));
  assert.deepEqual({ lookups, requests }, { lookups: [], requests: [] });
  assert.equal(err.code, 'SOURCE_BLOCKED');
});

test('fetchSource refuses a listed file view before using its raw URL', async () => {
  const { fetch, lookups, requests } = scriptedFetch();
  const row = { ...ROW, pattern: 'github.com' };
  const err = await fetchOutcome(() => fetch('https://github.com/o/r/blob/main/a.md', { checkUrl: sourceBlockCheck([row]) }));
  assert.deepEqual({ lookups, requests }, { lookups: [], requests: [] });
  assert.equal(err.code, 'SOURCE_BLOCKED');
});

function redirectVault() {
  const dir = tmpVault();
  const id = put(dir, 'source', '2026-01-01-article', { source_type: 'article', source_url: START });
  mkdirSync(join(dir, 'meta'));
  writeFileSync(join(dir, BLOCKLIST), JSON.stringify([ROW]));
  const snapshot = () => ({
    files: readdirSync(dir, { recursive: true }).sort(),
    bytes: readFileSync(join(dir, 'sources', `${id}.md`)),
  });
  return { dir, id, snapshot, ...scriptedFetch({ [START]: BLOCKED }) };
}

test('fill reports a refused redirect and leaves the vault unchanged', async () => {
  const { dir, id, snapshot, fetch, lookups, requests } = redirectVault();
  const before = snapshot();
  const out = await fillSource(dir, id, { ackDataEgress: true, fetch });
  assert.deepEqual({ lookups, requests }, { lookups: ['start.example'], requests: [START] });
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(out, { id, result: 'refused', reason: 'blocked source: blocked.example (domain): test policy' });
});

test('verify --quotes reports a refused redirect and leaves the vault unchanged', async () => {
  const { dir, id, snapshot, fetch, lookups, requests } = redirectVault();
  const before = snapshot();
  const out = await checkQuotes(dir, id, ['The test page contains this whole sentence.'], { fetch });
  assert.deepEqual({ lookups, requests }, { lookups: ['start.example'], requests: [START] });
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(out, [{ found: false, reason: 'blocked source: blocked.example' }]);
});

test('capture --batch reports a refused URL-list redirect and leaves the vault unchanged', async () => {
  const { dir, snapshot, fetch, lookups, requests } = redirectVault();
  const list = join(dir, 'urls.txt');
  writeFileSync(list, START + '\n');
  mkdirSync(join(dir, '.capture-operations'));
  const before = snapshot();
  const out = await ingest(dir, list, { fetch });
  assert.deepEqual({ lookups, requests }, { lookups: ['start.example'], requests: [START] });
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(out, {
    created: [], skipped: [], notWritten: [],
    errors: [{ index: 0, state: 'failed', error: 'blocked source: blocked.example (domain): test policy; --force captures anyway' }],
  });
});

test('refresh reports a refused redirect as unreachable and leaves the vault unchanged', async () => {
  const { dir, id, snapshot, fetch, lookups, requests } = redirectVault();
  const before = snapshot();
  const out = await refreshVault(dir, { id, fetch });
  assert.deepEqual({ lookups, requests }, { lookups: ['start.example'], requests: [START] });
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(out, [{ id, result: 'unreachable', detail: 'blocked source: blocked.example (domain): test policy' }]);
});

test('refresh checks the stored URL before using the manifest URL', async () => {
  const dir = tmpVault();
  const declared = 'https://start.example/document//';
  const id = put(dir, 'source', '2026-01-01-article', { source_type: 'article', source_url: declared });
  mkdirSync(join(dir, 'meta'));
  writeFileSync(join(dir, BLOCKLIST), JSON.stringify([{ pattern: declared, scope: 'url', reason: 'test policy' }]));
  const path = join(dir, 'sources', `${id}.md`);
  const bytes = readFileSync(path);
  const files = readdirSync(dir, { recursive: true }).sort();
  const { fetch, lookups, requests } = scriptedFetch();
  const out = await refreshVault(dir, { id, fetch });
  assert.deepEqual({ lookups, requests }, { lookups: [], requests: [] });
  assert.deepEqual(readFileSync(path), bytes);
  assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), files);
  assert.deepEqual(out, [{ id, result: 'unreachable', detail: 'blocked source: https://start.example/document// (url): test policy' }]);
});

test('the request is given a lookup pinned to the pre-validated address', async () => {
  let resolverCalls = 0;
  const lookup = async () => { resolverCalls++; return [{ address: '93.184.216.34', family: 4 }]; };
  let captured;
  const request = (opts, cb) => {
    captured = opts;
    const req = new EventEmitter();
    req.end = () => {};
    req.destroy = () => {};
    const res = fakeRes({ status: 200, data: [Buffer.from('x')] });
    process.nextTick(() => { cb(res); res._play(); });
    return req;
  };

  const r = await fetchSource('https://example.com/a', { checkUrl: null, request, lookup });
  assert.deepEqual(r.body, Buffer.from('x'), 'the body is returned for ingest (spec 31)');
  assert.equal(r.hash, sha256Tagged(Buffer.from('x')));

  assert.equal(typeof captured.lookup, 'function', 'request must receive a lookup function');

  // Callback shape (host, cb): pinned address regardless of the hostname argument.
  let got;
  captured.lookup('attacker.rebind', (err, address, family) => { got = { err, address, family }; });
  assert.deepEqual(got, { err: null, address: '93.184.216.34', family: 4 });

  // Callback shape (host, options, cb) with all: same pinned address.
  let gotAll;
  captured.lookup('attacker.rebind', { all: true }, (err, addresses) => { gotAll = { err, addresses }; });
  assert.deepEqual(gotAll, { err: null, addresses: [{ address: '93.184.216.34', family: 4 }] });

  assert.equal(resolverCalls, 1, 'resolver must be consulted exactly once per hop');
});

test('the resolver is consulted once per hop across a redirect', async () => {
  const seen = [];
  const lookup = async (host) => { seen.push(host); return [{ address: '93.184.216.34', family: 4 }]; };
  let call = 0;
  const request = (opts, cb) => {
    call++;
    const req = new EventEmitter();
    req.end = () => {};
    req.destroy = () => {};
    const res = call === 1
      ? fakeRes({ status: 302, headers: { location: 'https://second.example/b' } })
      : fakeRes({ status: 200 });
    process.nextTick(() => { cb(res); res._play(); });
    return req;
  };

  await fetchSource('https://first.example/a', { checkUrl: null, request, lookup });
  assert.equal(seen.length, 2, 'one resolution per hop (two hops)');
  assert.deepEqual(seen, ['first.example', 'second.example']);
});

test('exceeding the redirect cap throws', async () => {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  let n = 0;
  const request = (opts, cb) => {
    n++;
    const req = new EventEmitter();
    req.end = () => {};
    req.destroy = () => {};
    const res = fakeRes({ status: 302, headers: { location: `https://hop-${n}.example/x` } });
    process.nextTick(() => { cb(res); res._play(); });
    return req;
  };
  await assert.rejects(
    () => fetchSource('https://start.example/a', { checkUrl: null, request, lookup }),
    /too many redirects/,
  );
  assert.equal(n, 4, 'the 4th redirect (default cap 3) trips the limit');
});

test('an https->http redirect downgrade is refused', async () => {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const request = (opts, cb) => {
    const req = new EventEmitter();
    req.end = () => {};
    req.destroy = () => {};
    const res = fakeRes({ status: 302, headers: { location: 'http://plaintext.example/x' } });
    process.nextTick(() => { cb(res); res._play(); });
    return req;
  };
  await assert.rejects(
    () => fetchSource('https://start.example/a', { checkUrl: null, request, lookup }),
    /scheme downgrade/,
  );
});

test('a body exceeding MAX_BODY destroys the request', async () => {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  let destroyErr;
  const request = (opts, cb) => {
    const req = new EventEmitter();
    req.end = () => {};
    req.destroy = (e) => { destroyErr = e; req.emit('error', e); };
    const res = fakeRes({ status: 200, data: [Buffer.alloc(6 * 1024 * 1024)] });
    process.nextTick(() => { cb(res); res._play(); });
    return req;
  };
  await assert.rejects(
    () => fetchSource('https://big.example/a', { checkUrl: null, request, lookup }),
    /body exceeds max size/,
  );
  assert.ok(destroyErr && /body exceeds max size/.test(destroyErr.message));
});

test('a request timeout destroys the request', async () => {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  let destroyErr;
  const request = (opts) => {
    const req = new EventEmitter();
    // Node fires 'timeout' (not 'error') on the socket timeout; the handler must destroy.
    req.end = () => { process.nextTick(() => req.emit('timeout')); };
    req.destroy = (e) => { destroyErr = e; req.emit('error', e); };
    return req;
  };
  await assert.rejects(
    () => fetchSource('https://slow.example/a', { checkUrl: null, request, lookup }),
    /request timeout/,
  );
  assert.ok(destroyErr && /request timeout/.test(destroyErr.message));
});

test('the fetch deadline is shared across redirect hops', { timeout: 1000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // MockTimers may leave refresh() as a no-op, so check that it is never called.
  const schedule = globalThis.setTimeout;
  const refresh = t.mock.fn(function () { return this; });
  t.mock.method(globalThis, 'setTimeout', (...args) => {
    const timer = schedule(...args);
    timer.refresh = refresh;
    return timer;
  });
  const paths = ['/start', '/second', '/finish'];
  const started = [];
  const request = ({ path }, cb) => {
    const hop = started.push(path);
    const res = hop < paths.length
      ? fakeRes({ status: 302, headers: { location: paths[hop] } })
      : fakeRes({ status: 200 });
    const req = new EventEmitter();
    let timer;
    req.end = () => { timer = setTimeout(() => { cb(res); res._play(); }, 60); };
    req.destroy = () => clearTimeout(timer);
    return req;
  };
  const fetch = fetchSource('https://8.8.8.8/start', { checkUrl: null, request, totalTimeoutMs: 100 });
  // Each hop takes 60 ms, so the deadline falls during the second hop.
  await nextTurn();
  t.mock.timers.tick(60);
  await nextTurn();
  t.mock.timers.tick(40);
  await assert.rejects(
    Promise.race([fetch, nextTurn()]),
    { message: 'fetch deadline exceeded (100 ms)' },
  );
  assert.equal(refresh.mock.callCount(), 0, 'the deadline timer must not be refreshed');
  assert.deepEqual(started, ['/start', '/second']);
});

test('the fetch deadline ends a lookup that never answers without starting a request', { timeout: 1000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lookup = t.mock.fn(() => new Promise(() => {}));
  let requests = 0;
  const request = () => { requests++; throw new Error('unexpected request'); };
  const fetch = fetchSource('https://slow.example/a', { checkUrl: null, request, lookup, totalTimeoutMs: 25 });
  await nextTurn();
  assert.equal(lookup.mock.callCount(), 1);
  t.mock.timers.tick(25);
  // Give the rejection a turn to reach the caller without waiting forever for a broken deadline.
  await assert.rejects(Promise.race([fetch, nextTurn()]), { message: 'fetch deadline exceeded (25 ms)' });
  assert.equal(requests, 0);
});

test('a lookup that answers after the fetch deadline starts no request', { timeout: 1000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { promise, resolve } = Promise.withResolvers();
  const lookup = t.mock.fn(() => promise);
  let requests = 0;
  const request = () => { requests++; throw new Error('unexpected request'); };
  const fetch = fetchSource('https://slow.example/a', { checkUrl: null, request, lookup, totalTimeoutMs: 25 });
  await nextTurn();
  assert.equal(lookup.mock.callCount(), 1);
  t.mock.timers.tick(25);
  await assert.rejects(fetch, { message: 'fetch deadline exceeded (25 ms)' });
  resolve([{ address: '93.184.216.34', family: 4 }]);
  await nextTurn();
  assert.equal(requests, 0);
});

test('the default fetch deadline expires at 60 seconds', { timeout: 1000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lookup = t.mock.fn(() => new Promise(() => {}));
  const request = t.mock.fn(() => { throw new Error('unexpected request'); });
  const fetch = fetchSource('https://slow.example/a', { checkUrl: null, request, lookup });
  const pending = Symbol('pending');
  t.mock.timers.tick(59999);
  assert.equal(await Promise.race([fetch, nextTurn(pending)]), pending);
  t.mock.timers.tick(1);
  await assert.rejects(Promise.race([fetch, nextTurn()]), { message: 'fetch deadline exceeded (60000 ms)' });
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(request.mock.callCount(), 0);
});

test('a successful fetch clears the default deadline before the child exits', { timeout: 5000 }, () => {
  const source = new URL('../bin/lib/fetchsource.ts', import.meta.url);
  const script = `
    import { EventEmitter } from 'node:events';
    import { fetchSource } from ${JSON.stringify(source.href)};
    const request = (opts, respond) => {
      const req = new EventEmitter();
      req.end = () => queueMicrotask(() => {
        const res = new EventEmitter();
        res.statusCode = 200;
        respond(res);
        res.emit('end');
      });
      req.destroy = () => {};
      return req;
    };
    await fetchSource('https://8.8.8.8/a', { checkUrl: null, request });
  `;
  const limit = 2000;
  const start = performance.now();
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    env: testEnv(), stdio: 'ignore', timeout: limit, killSignal: 'SIGKILL',
  });
  const elapsed = performance.now() - start;
  assert.equal(child.status, 0, `child exit within ${limit} ms (${child.error?.code ?? child.signal ?? child.status})`);
  assert.ok(elapsed < limit, `child took ${Math.round(elapsed)} ms to exit`);
});

test('S-22: a body trickled without end is refused at the total deadline and the server sees the socket close', { timeout: 5000 }, async (t) => {
  const host = '127.0.0.1';
  let bytes = 0;
  const { promise: closed, resolve: socketClosed } = Promise.withResolvers();
  const server = http.createServer((req, res) => {
    res.writeHead(200);
    res.flushHeaders();
    const trickle = setInterval(() => { res.write('x'); bytes++; }, 10);
    req.socket.once('close', () => { clearInterval(trickle); socketClosed(); });
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, host);
  await once(server, 'listening');

  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const port = server.address().port;
  // Keep the fetcher's URL and address checks; route only the injected transport to loopback.
  const request = (opts, cb) => http.request({ ...opts, protocol: 'http:', hostname: host, port }, cb);
  const totalTimeoutMs = 500;
  const start = performance.now();
  await assert.rejects(
    fetchSource('https://slow.example/a', { checkUrl: null, request, lookup, totalTimeoutMs }),
    /fetch deadline exceeded/,
  );
  assert.ok(performance.now() - start < totalTimeoutMs + 500, 'the short deadline ends the fetch promptly');
  await closed;
  assert.ok(bytes > 1, 'the server sent body bytes while the request was open');
});

test('a malformed redirect Location rejects without an uncaught exception', { timeout: 1000 }, async (t) => {
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  t.after(() => process.removeListener('uncaughtException', onUncaught));

  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  let calls = 0;
  let destroyed = false;
  const request = (opts, cb) => {
    calls++;
    const req = new EventEmitter();
    const res = fakeRes({ status: 302, headers: { location: 'http://[::1' } });
    req.end = () => { process.nextTick(() => cb(res)); };
    req.destroy = () => { destroyed = true; };
    return req;
  };
  await assert.rejects(fetchSource('https://start.example/a', { checkUrl: null, request, lookup }), /malformed redirect Location/);
  assert.deepEqual(uncaught, []);
  assert.equal(calls, 1, 'no request is sent to the redirect target');
  assert.ok(destroyed, 'the redirect response socket is closed');
});

test('fetchSource refuses an IPv6 literal in 3fff::/20 before lookup or request', async () => {
  let resolverCalls = 0;
  let requests = 0;
  const lookup = async () => { resolverCalls++; throw new Error('unexpected lookup'); };
  const request = () => { requests++; throw new Error('unexpected request'); };
  await assert.rejects(() => fetchSource('https://[3fff:0abc::1]/', { checkUrl: null, request, lookup }), {
    message: 'refused non-public host: [3fff:abc::1]',
  });
  assert.equal(resolverCalls, 0);
  assert.equal(requests, 0);
});

test('a validated IPv6-literal URL skips DNS and pins the bracket-stripped address', async () => {
  let resolverCalls = 0;
  const lookup = async () => { resolverCalls++; return [{ address: 'should-not-be-used', family: 4 }]; };
  let captured;
  const request = (opts, cb) => {
    captured = opts;
    const req = new EventEmitter();
    req.end = () => {};
    req.destroy = () => {};
    const res = fakeRes({ status: 200 });
    process.nextTick(() => { cb(res); res._play(); });
    return req;
  };

  await fetchSource('https://[2606:4700:4700::1111]/a', { checkUrl: null, request, lookup });

  assert.equal(resolverCalls, 0, 'an IP literal must not hit DNS');
  let got;
  captured.lookup('whatever', (err, address, family) => { got = { address, family }; });
  assert.deepEqual(got, { address: '2606:4700:4700::1111', family: 6 });
});

async function captureRequestOptions(url, redirects) {
  const { lookup, lookups, request } = scriptedFetch(redirects);
  const requests = [];
  await fetchSource(url, { checkUrl: null, lookup, request: (opts, cb) => {
    requests.push(opts);
    return request(opts, cb);
  } });
  return { options: requests[0], lookups, requests };
}

for (const [name, url, host] of [
  ['includes a non-default port', 'https://example.com:8443/x', 'example.com:8443'],
  // The previous hostname-only header already omitted the explicit default port.
  ['omits an explicit default port', 'https://example.com:443/x', 'example.com'],
]) {
  test(`the Host header ${name}`, async () => {
    const { options } = await captureRequestOptions(url);
    assert.equal(options.headers.Host, host);
  });
}

test('the Host header keeps IPv6 brackets with and without a port', async () => {
  // The previous hostname-only header already kept the brackets on a portless IPv6 literal.
  const { options: withoutPort } = await captureRequestOptions('https://[2606:4700:4700::1111]/x');
  assert.equal(withoutPort.headers.Host, '[2606:4700:4700::1111]');
  const { options: withPort } = await captureRequestOptions('https://[2606:4700:4700::1111]:8443/x');
  assert.equal(withPort.headers.Host, '[2606:4700:4700::1111]:8443');
});

test('the Host header follows the hostname and port across a redirect', async () => {
  const url = 'https://example.com/x';
  const { requests } = await captureRequestOptions(url, { [url]: 'https://second.example:8443/b' });
  assert.equal(requests[0].headers.Host, 'example.com');
  assert.equal(requests[1].headers.Host, 'second.example:8443');
});

test('a non-default port leaves the DNS lookup and TLS servername on the hostname', async () => {
  const { options, lookups } = await captureRequestOptions('https://example.com:8443/x');
  assert.deepEqual(lookups, ['example.com']);
  assert.equal(options.hostname, 'example.com');
  assert.equal(options.port, '8443');
  assert.equal(options.servername, 'example.com');
  let pinned;
  options.lookup(options.hostname, (err, address, family) => { pinned = { err, address, family }; });
  assert.deepEqual(pinned, { err: null, address: '93.184.216.34', family: 4 });
});

// SECURITY.md, Network refresh, SSRF-hardened: no connection pooling, and no cookies or auth headers are ever sent.
// Each hop's request options, captured as above, carry agent: false and no cookie or authorization header, whatever
// the environment holds. The 302 sets a cookie, so a cookie jar carrying it to the next hop fails the test.
test('every hop is requested with agent: false and no cookie or authorization header', async () => {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const captured = [];
  const request = (opts, cb) => {
    captured.push(opts);
    const req = new EventEmitter();
    req.end = () => {};
    req.destroy = () => {};
    const res = captured.length === 1 ? fakeRes({ status: 302, headers: { location: 'https://second.example/b', 'set-cookie': ['sid=fixture-cookie; Path=/'] } })
      : fakeRes({ status: 200 });
    process.nextTick(() => { cb(res); res._play(); });
    return req;
  };
  const names = ['HTTP_COOKIE', 'COOKIE', 'HTTP_AUTHORIZATION', 'AUTHORIZATION'];
  const saved = names.map((n) => process.env[n]);
  for (const n of names) process.env[n] = 'fixture-secret';
  try {
    await fetchSource('https://user:fixture-password@first.example/a', { checkUrl: null, request, lookup });
  } finally {
    names.forEach((n, i) => { if (saved[i] === undefined) delete process.env[n]; else process.env[n] = saved[i]; });
  }
  assert.equal(captured.length, 2);
  for (const opts of captured) {
    assert.equal(opts.agent, false);
    const keys = Object.keys(opts.headers ?? {}).map((k) => k.toLowerCase());
    assert.deepEqual(keys.filter((k) => k === 'cookie' || k === 'authorization'), [], JSON.stringify(opts.headers));
    assert.equal(opts.auth, undefined, 'no user-info sent as auth');
    assert.ok(!JSON.stringify(opts.headers).includes('fixture-'), JSON.stringify(opts.headers));
  }
});
