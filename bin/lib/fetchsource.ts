import https from 'node:https';
import net from 'node:net';
import type { RequestOptions } from 'node:https';
import type { LookupOptions } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { sha256Tagged } from './hash.ts';
import { assertSafeUrl, resolveSafe } from './ssrfguard.ts';
import { HTTP_REDIRECT_MIN, HTTP_ERROR_MIN } from './http-status.ts';
import { MIB } from './units.ts';

type LookupCallback = Parameters<LookupFunction>[2];
type PinnedLookupOptions = LookupOptions | (LookupCallback & { all?: unknown });
type PinnedLookup = (hostname: string, options: PinnedLookupOptions, cb?: LookupCallback) => void;
type RequestHandle = {
  on(event: 'error', listener: (error: unknown) => void): unknown;
  on(event: 'timeout', listener: () => void): unknown;
  destroy(error?: Error): unknown;
  end(): unknown;
};
type Response = {
  statusCode?: number | undefined;
  headers: { location?: string | undefined };
  on(event: 'error', listener: (error: unknown) => void): unknown;
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
};
type Request = (options: RequestOptions & { lookup: PinnedLookup }, respond: (res: Response) => void) => RequestHandle;
type Lookup = NonNullable<Parameters<typeof resolveSafe>[1]>['lookup'];
type CheckUrl = (url: string) => void;
type FetchOptions = {
  checkUrl?: CheckUrl | null | undefined;
  request?: Request | null | undefined;
  lookup?: Lookup;
  maxRedirects?: number | null | undefined;
  totalTimeoutMs?: number | null | undefined;
};
type HopOptions = { request: Request; lookup: Lookup; signal: AbortSignal; checkUrl: CheckUrl | null };
type FetchedBody = { status: number | undefined; hash: string; body: Buffer };
type HopResult = (FetchedBody & { redirect?: undefined }) | { redirect: string };
type FetchResult = FetchedBody & { url: string };

const MAX_BODY_MIB = 5;
const MAX_BODY = MAX_BODY_MIB * MIB;
const TIMEOUT_MS = 15000;
const TOTAL_TIMEOUT_MS = 60000;
const HTTPS_PORT_DEFAULT = 443;
const REDIRECTS_DEFAULT_MAX = 3;

export function networkAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.RESEARCH_VAULT_ALLOW_NETWORK === '1';
}

function pinnedLookup(address: string, family: number): PinnedLookup {
  return (_hostname: string, options: PinnedLookupOptions, cb?: LookupCallback) => {
    const callback = typeof options === 'function' ? options : cb;
    if (!callback) throw new Error('pinnedLookup: expected a callback');
    if (options && options.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
}

// A URL host that is already an IP literal has been vetted as public by
// assertSafeUrl; skip DNS and pin the socket to the literal. Bracketed [..]
// hosts are IPv6 whose brackets must be stripped for the socket address, and
// dns.lookup rejects the bracketed form on glibc — so resolving it would make
// every IPv6-literal URL report unreachable.
function literalAddress(hostname: string) {
  const inner = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
  const family = net.isIP(inner);
  return family ? { address: inner, family } : null;
}

function once(url: string, { request, lookup, signal, checkUrl }: HopOptions): Promise<HopResult> {
  return new Promise<HopResult>((resolve: (value: HopResult | PromiseLike<HopResult>) => void, reject: (reason?: unknown) => void) => {
    signal.throwIfAborted();
    // Redirect Locations are already resolved against the previous URL. The supplied
    // check applies the same matching rules here as it does to the declared URL.
    checkUrl?.(url);
    const safeUrl = assertSafeUrl(url);
    let req: RequestHandle | undefined;
    let settled = false;
    const done = <Settlement>(fn: (settledValue: Settlement) => void) => (settledValue: Settlement) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      fn(settledValue);
    };
    const ok = done(resolve);
    const fail = done(reject);
    const abort = () => { fail(signal.reason); req?.destroy(); };
    signal.addEventListener('abort', abort, { once: true });
    const literal = literalAddress(safeUrl.hostname);
    const resolved = literal ? Promise.resolve([literal]) : resolveSafe(safeUrl.hostname, { lookup });
    resolved.then((addrs: Awaited<ReturnType<typeof resolveSafe>>) => {
      if (settled) return; // DNS may finish after the deadline.
      const [addr] = addrs;
      if (!addr) throw new Error('once: expected a resolved address');
      const { address, family } = addr;
      const hop = req = request({
        protocol: 'https:',
        hostname: safeUrl.hostname,
        port: safeUrl.port || HTTPS_PORT_DEFAULT,
        path: safeUrl.pathname + safeUrl.search,
        method: 'GET',
        agent: false,
        servername: safeUrl.hostname,
        lookup: pinnedLookup(address, family),
        timeout: TIMEOUT_MS,
        headers: { Host: safeUrl.host, 'User-Agent': 'research-vault-refresh', Accept: '*/*' },
      }, (res: Response) => {
        res.on('error', fail);
        const status = res.statusCode;
        if (status !== undefined && status >= HTTP_REDIRECT_MIN && status < HTTP_ERROR_MIN && res.headers.location) {
          try {
            ok({ redirect: new URL(res.headers.location, url).toString() });
          } catch {
            fail(Object.assign(new Error('malformed redirect Location'), { code: 'FETCH_REDIRECT' }));
          }
          // There is no connection to reuse. Close this hop before following the redirect.
          hop.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let len = 0;
        res.on('data', (chunk: Buffer) => {
          len += chunk.length;
          if (len > MAX_BODY) { hop.destroy(Object.assign(new Error('body exceeds max size'), { code: 'FETCH_BODY_TOO_LARGE' })); return; }
          chunks.push(chunk);
        });
        // `body` is for capture's ingest (spec 31); refresh reads only status and hash.
        res.on('end', () => { const body = Buffer.concat(chunks); ok({ status, hash: sha256Tagged(body), body }); });
      });
      req.on('timeout', () => hop.destroy(Object.assign(new Error('request timeout'), { code: 'FETCH_TIMEOUT' })));
      req.on('error', fail);
      req.end();
    }).catch(fail);
  });
}

// A file view on a code host is read as the raw file (spec 52 S15): the page as addressed is the
// site's frame, not the file. One host; add a row when a run meets another.
const GITHUB_BLOB_REPO_GROUP = 2;
const GITHUB_BLOB_REF_PATH_GROUP = 3;
export function rawFileUrl<Address>(url: Address): Address | string {
  if (!url) return url;
  let parsedUrl;
  try { parsedUrl = new URL(url); } catch { return url; }
  // The parsed path has its `..` segments resolved, so the file read is in the repo the address names.
  const match = parsedUrl.protocol === 'https:' && parsedUrl.hostname === 'github.com' && !parsedUrl.port && !parsedUrl.username && /^\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(parsedUrl.pathname);
  return match ? `https://raw.githubusercontent.com/${match[1]}/${match[GITHUB_BLOB_REPO_GROUP]}/${match[GITHUB_BLOB_REF_PATH_GROUP]}` : url;
}

// The result's `url` is the address read: the last redirect's, or the raw file's for a file view.
export async function fetchSource(url: string, opts: FetchOptions): Promise<FetchResult> {
  const checkUrl = opts?.checkUrl;
  if (checkUrl !== null && typeof checkUrl !== 'function') throw new Error('fetchSource: expected checkUrl (a function or null)');
  const request = opts.request || https.request;
  const lookup = opts.lookup;
  let maxRedirects = opts.maxRedirects ?? REDIRECTS_DEFAULT_MAX;
  const controller = new AbortController();
  const totalTimeoutMs = opts.totalTimeoutMs ?? TOTAL_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(Object.assign(new Error(`fetch deadline exceeded (${totalTimeoutMs} ms)`), { code: 'FETCH_TIMEOUT' })), totalTimeoutMs);
  try {
    let current = rawFileUrl(url);
    if (current !== url) checkUrl?.(url);
    for (;;) {
      const hopResult = await once(current, { request, lookup, signal: controller.signal, checkUrl });
      if (hopResult.redirect === undefined) return { ...hopResult, url: current };
      if (maxRedirects-- <= 0) throw Object.assign(new Error('too many redirects'), { code: 'FETCH_REDIRECT' });
      const next = new URL(hopResult.redirect);
      if (next.protocol !== 'https:') throw Object.assign(new Error(`refused redirect scheme downgrade: ${next.protocol}`), { code: 'FETCH_REDIRECT' });
      assertSafeUrl(next.toString());
      current = next.toString();
    }
  } finally {
    clearTimeout(timer);
  }
}
