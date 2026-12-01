import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { isPublicAddress, assertSafeUrl, resolveSafe } from '../bin/lib/ssrfguard.ts';

const GUARD_URL = new URL('../bin/lib/ssrfguard.ts', import.meta.url);
const REJECT_V4 = [
  '0.0.0.0', '0.255.255.255',
  '10.0.0.1',
  '100.64.0.1',
  '127.0.0.1',
  '169.254.169.254', '169.254.0.1',
  '172.16.0.1', '172.31.255.255',
  '192.0.0.1',
  '192.0.2.1', '198.51.100.1', '203.0.113.1',
  '192.168.1.1',
  '198.18.0.1',
  '224.0.0.1',
  '240.0.0.1', '255.255.255.255',
];
const ACCEPT_V4 = ['8.8.8.8', '1.1.1.1', '93.184.216.34'];
const REJECT_V6 = [
  '::', '::1',
  '::ffff:127.0.0.1', '::ffff:10.0.0.1',
  '2001:db8::1',
  'fc00::1', 'fd00::1',
  'fe80::1',
  'ff02::1',
  // 6to4 (2002::/16) embedding private v4 — must reject (whole-range reject)
  '2002:0a00:0001::1',   // embeds 10.0.0.1
  '2002:c0a8:0101::1',   // embeds 192.168.1.1
  // 6to4 embedding a PUBLIC v4 — still reject because we refuse the whole range
  '2002:0808:0808::1',   // embeds 8.8.8.8
  // NAT64 (64:ff9b::/96) embedding private v4 — must reject (whole-range reject)
  '64:ff9b::0a00:0001',  // embeds 10.0.0.1
  // IPv4-translated form ::ffff:0:0/96 (allowlist closes these)
  '::ffff:0:7f00:1',     // translated 127.0.0.1
  '::ffff:0:a9fe:a9fe',  // translated 169.254.169.254 metadata
  // IPv4-compatible (deprecated) ::a.b.c.d
  '::7f00:1',            // 127.0.0.1
  // Teredo (2001::/32, inside 2001::/23)
  '2001::1',
];
const ACCEPT_V6 = ['2606:4700:4700::1111', '2001:4860:4860::8888'];

test('isPublicAddress rejects every non-global IPv4 range', () => {
  for (const ip of REJECT_V4) assert.equal(isPublicAddress(ip), false, `should reject ${ip}`);
});

test('isPublicAddress accepts global unicast IPv4', () => {
  for (const ip of ACCEPT_V4) assert.equal(isPublicAddress(ip), true, `should accept ${ip}`);
});

test('isPublicAddress rejects every non-global IPv6 range (incl IPv4-mapped)', () => {
  for (const ip of REJECT_V6) assert.equal(isPublicAddress(ip), false, `should reject ${ip}`);
});

test('isPublicAddress accepts global unicast IPv6', () => {
  for (const ip of ACCEPT_V6) assert.equal(isPublicAddress(ip), true, `should accept ${ip}`);
});

for (const [subnet, ip] of [
  ['0.0.0.0/8', '1.0.0.0'],
  ['10.0.0.0/8', '11.0.0.0'],
  ['100.64.0.0/10', '100.63.255.255'],
  ['127.0.0.0/8', '126.255.255.255'],
  ['169.254.0.0/16', '169.255.0.0'],
  ['172.16.0.0/12', '172.15.255.255'],
  ['192.0.0.0/24', '192.0.1.0'],
  ['192.0.2.0/24', '192.0.3.0'],
  ['192.88.99.0/24', '192.88.98.255'],
  ['192.168.0.0/16', '192.169.0.0'],
  ['198.18.0.0/15', '198.20.0.0'],
  ['198.51.100.0/24', '198.51.101.0'],
  ['203.0.113.0/24', '203.0.112.255'],
  ['224.0.0.0/4', '223.255.255.255'],
  ['2001::/23', '2001:200::'],
  ['2001:db8::/32', '2001:db9::'],
  ['2002::/16', '2003::'],
]) {
  test(`isPublicAddress accepts ${ip} just outside ${subnet}`, () => {
    assert.equal(isPublicAddress(ip), true);
  });
}

test('isPublicAddress rejects an interior address of 192.88.99.0/24', () => {
  assert.equal(isPublicAddress('192.88.99.1'), false);
});

test('isPublicAddress accepts the first address of 2000::/3', () => {
  assert.equal(isPublicAddress('2000::'), true);
});

test('isPublicAddress rejects the address immediately below 2000::/3', () => {
  assert.equal(isPublicAddress('1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'), false);
});

test('the 240.0.0.0/4 subnet excludes the address immediately below it', async (t) => {
  // The adjacent multicast subnet also rejects this address. Omit it to isolate the 240.0.0.0/4 boundary.
  const addSubnet = net.BlockList.prototype.addSubnet;
  t.mock.method(net.BlockList.prototype, 'addSubnet', function (network, ...args) {
    if (network !== '224.0.0.0') addSubnet.call(this, network, ...args);
  });
  const guard = await import(`${GUARD_URL}?withoutMulticast`);
  assert.equal(guard.isPublicAddress('239.255.255.255'), true);
});

test('the guard registers the exact subnets and prefix lengths in order', async (t) => {
  const addSubnet = t.mock.method(net.BlockList.prototype, 'addSubnet');
  await import(`${GUARD_URL}?registrationOrder`);
  assert.deepEqual(addSubnet.mock.calls.map((call) => call.arguments), [
    ['0.0.0.0', 8, 'ipv4'], ['10.0.0.0', 8, 'ipv4'], ['100.64.0.0', 10, 'ipv4'], ['127.0.0.0', 8, 'ipv4'],
    ['169.254.0.0', 16, 'ipv4'], ['172.16.0.0', 12, 'ipv4'], ['192.0.0.0', 24, 'ipv4'], ['192.0.2.0', 24, 'ipv4'],
    ['192.88.99.0', 24, 'ipv4'], ['192.168.0.0', 16, 'ipv4'], ['198.18.0.0', 15, 'ipv4'], ['198.51.100.0', 24, 'ipv4'],
    ['203.0.113.0', 24, 'ipv4'], ['224.0.0.0', 4, 'ipv4'], ['240.0.0.0', 4, 'ipv4'],
    ['2000::', 3, 'ipv6'], ['2001::', 23, 'ipv6'], ['2001:db8::', 32, 'ipv6'],
    ['2002::', 16, 'ipv6'], ['3fff::', 20, 'ipv6'],
  ]);
});

test('isPublicAddress rejects the first address of 3fff::/20', () => {
  assert.equal(isPublicAddress('3fff::'), false);
});

test('isPublicAddress rejects an interior address of 3fff::/20', () => {
  assert.equal(isPublicAddress('3fff:0abc::1'), false);
});

test('isPublicAddress rejects the last address of 3fff::/20', () => {
  assert.equal(isPublicAddress('3fff:0fff:ffff:ffff:ffff:ffff:ffff:ffff'), false);
});

test('isPublicAddress accepts the address immediately below 3fff::/20', () => {
  assert.equal(isPublicAddress('3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff'), true);
});

test('isPublicAddress accepts the address immediately above 3fff::/20', () => {
  assert.equal(isPublicAddress('3fff:1000::'), true);
});

test('assertSafeUrl rejects non-https and accepts https', () => {
  assert.throws(() => assertSafeUrl('http://example.com/a'), /https/);
  assert.doesNotThrow(() => assertSafeUrl('https://example.com/a'));
});

test('assertSafeUrl rejects IPv4 alt-encodings that normalize to private targets', () => {
  // decimal, octal, hex encodings of 127.0.0.1 must not slip through
  assert.throws(() => assertSafeUrl('https://2130706433/'), /host/i);
  assert.throws(() => assertSafeUrl('https://0177.0.0.1/'), /host/i);
  assert.throws(() => assertSafeUrl('https://0x7f.0.0.1/'), /host/i);
});

test('assertSafeUrl accepts a canonical public IPv4 literal host', () => {
  assert.doesNotThrow(() => assertSafeUrl('https://8.8.8.8/'));
});

test('assertSafeUrl refuses non-public bracketed IPv6 literals', () => {
  assert.throws(() => assertSafeUrl('https://[::1]/'), /host/i);
  assert.throws(() => assertSafeUrl('https://[fe80::1]/'), /host/i);
  assert.throws(() => assertSafeUrl('https://[::ffff:169.254.169.254]/'), /host/i);
});

test('assertSafeUrl refuses a bracketed IPv6 literal in 3fff::/20', () => {
  assert.throws(() => assertSafeUrl('https://[3fff:0abc::1]/'), /refused non-public host: \[3fff:abc::1\]/);
});

test('assertSafeUrl accepts a global-unicast bracketed IPv6 literal', () => {
  assert.doesNotThrow(() => assertSafeUrl('https://[2606:4700:4700::1111]/'));
});

test('resolveSafe throws if any resolved address is private', async () => {
  const lookup = async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }];
  await assert.rejects(() => resolveSafe('evil.example', { lookup }), /private|public|address/i);
});

test('resolveSafe refuses a hostname when one lookup answer is in 3fff::/20', async () => {
  let resolverCalls = 0;
  const lookup = async () => {
    resolverCalls++;
    return [{ address: '8.8.8.8', family: 4 }, { address: '3fff::1', family: 6 }];
  };
  await assert.rejects(() => resolveSafe('evil.example', { lookup }), {
    message: 'refused private/non-public address 3fff::1 for host: evil.example',
  });
  assert.equal(resolverCalls, 1);
});

test('resolveSafe returns validated addresses when all are public', async () => {
  const lookup = async () => [{ address: '8.8.8.8', family: 4 }];
  const addrs = await resolveSafe('good.example', { lookup });
  assert.deepEqual(addrs, [{ address: '8.8.8.8', family: 4 }]);
});
