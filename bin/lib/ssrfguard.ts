import net from 'node:net';
import dns from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';

type LookupResult = LookupAddress | LookupAddress[];
type ResolveOptions = {
  lookup?: ((host: string) => LookupResult | PromiseLike<LookupResult>) | undefined;
};

const IPV4_VERSION = 4;
const IPV6_VERSION = 6;

// RFC 6890 IPv4 special-purpose ranges (non-global).
const v4Special = new net.BlockList();
for (const [network, prefix] of Object.entries({
  '0.0.0.0': 8, '10.0.0.0': 8, '100.64.0.0': 10, '127.0.0.0': 8,
  '169.254.0.0': 16, '172.16.0.0': 12, '192.0.0.0': 24, '192.0.2.0': 24,
  '192.88.99.0': 24, '192.168.0.0': 16, '198.18.0.0': 15, '198.51.100.0': 24,
  '203.0.113.0': 24, '224.0.0.0': 4, '240.0.0.0': 4,
})) v4Special.addSubnet(network, prefix, 'ipv4');

// ALLOWLIST posture: a legitimate public IPv6 target is global unicast 2000::/3.
// Everything outside is rejected, which closes ALL embedded-IPv4 variants at once
// (::ffff:a.b.c.d, ::ffff:0:a.b.c.d, ::a.b.c.d are in ::/8, outside 2000::/3), plus
// ::, ::1, fc00::/7 ULA, fe80::/10 link-local, ff00::/8 multicast, 64:ff9b::/96 NAT64.
const v6Global = new net.BlockList();
for (const [network, prefix] of Object.entries({
  '2000::': 3,
})) v6Global.addSubnet(network, prefix, 'ipv6');
// Special-purpose ranges that live inside 2000::/3. Note 2001:db8::/32 (documentation)
// is OUTSIDE 2001::/23, so it needs its own subnet.
const v6Special = new net.BlockList();
for (const [network, prefix] of Object.entries({
  '2001::': 23, // IETF protocol assignments (incl. Teredo 2001::/32)
  '2001:db8::': 32, // documentation
  '2002::': 16, // 6to4
  '3fff::': 20, // documentation (RFC 9637)
})) v6Special.addSubnet(network, prefix, 'ipv6');

export function isPublicAddress(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === IPV4_VERSION) return !v4Special.check(ip);
  if (version === IPV6_VERSION) return v6Global.check(ip, 'ipv6') && !v6Special.check(ip, 'ipv6');
  return false;
}

export function assertSafeUrl(url: ConstructorParameters<typeof URL>[0]): URL {
  const parsedUrl = url instanceof URL ? url : new URL(url);
  if (parsedUrl.protocol !== 'https:') throw new Error(`refused non-https url: ${parsedUrl.protocol}//`);
  // Reject numeric/alt-encoded hostnames that are not clean canonical IP literals.
  // A bracketed [..] host is IPv6; otherwise if the host parses as a single integer,
  // is octal/hex, or "looks numeric" but net.isIP rejects it, refuse it.
  let host = parsedUrl.hostname;
  if (host.startsWith('[') && host.endsWith(']')) {
    const inner = host.slice(1, -1);
    if (net.isIPv6(inner) && !isPublicAddress(inner)) throw new Error(`refused non-public host: ${host}`);
    return parsedUrl;
  }
  const looksNumeric = /^[0-9.]+$/.test(host) || /^0x/i.test(host) || /^\d+$/.test(host);
  if (looksNumeric && net.isIPv4(host) === false) {
    throw new Error(`refused non-canonical numeric host: ${host}`);
  }
  if (net.isIPv4(host) && !isPublicAddress(host)) throw new Error(`refused non-public host: ${host}`);
  return parsedUrl;
}

export async function resolveSafe(host: string, opts: ResolveOptions = {}): Promise<LookupAddress[]> {
  const lookup = opts.lookup || ((hostname: string) => dns.lookup(hostname, { all: true }));
  const addrs = await lookup(host);
  const list = Array.isArray(addrs) ? addrs : [addrs];
  if (list.length === 0) throw new Error(`no addresses for host: ${host}`);
  for (const answer of list) {
    if (!isPublicAddress(answer.address)) throw new Error(`refused private/non-public address ${answer.address} for host: ${host}`);
  }
  return list.map((answer: LookupAddress) => ({ address: answer.address, family: answer.family }));
}
