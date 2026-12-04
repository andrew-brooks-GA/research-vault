import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { repairResearchPage, researchPages } from '../bin/lib/research-pages.ts';

const claim = name => ({ claim: name, quote: name });
const page = (url, extra = {}) => ({ url, title: 'Original title', subjectName: 'Tool', subjectVersion: '1', claims: [], ...extra });

for (const [name, address, expected] of [
  ['repairs bare http', 'HTTP://docs.example.org/guide', 'https://docs.example.org/guide'],
  ['repairs http with a user name alone', 'http://alice@docs.example.org/guide', 'https://alice@docs.example.org/guide'],
  ['leaves http with a port', 'http://docs.example.org:443/guide', 'http://docs.example.org:443/guide'],
  ['leaves http with a user and password', 'http://alice:secret@docs.example.org/guide', 'http://alice:secret@docs.example.org/guide'],
]) test(name, () => assert.equal(repairResearchPage(page(address)).url, expected));

test('a floating path segment drops the version and keeps the subject name', () => {
  const original = page('https://docs.example.org/NIGHTLY/guide?path=/v1');
  const repaired = repairResearchPage(original);
  assert.equal(repaired.subjectName, 'Tool');
  assert.equal(Object.hasOwn(repaired, 'subjectVersion'), false);
  assert.equal(original.subjectVersion, '1');
});

test('a path with U+212A in trunK keeps its version', () => {
  assert.equal(repairResearchPage(page('https://example.org/trun\u212A/guide', { subjectVersion: '1.2' })).subjectVersion, '1.2');
});

test('a floating word outside the path does not drop the version', () => {
  assert.equal(repairResearchPage(page('https://latest.example.org/docs?path=/latest')).subjectVersion, '1');
});

test('pages at one repaired address keep first fields and ordered claims', () => {
  const first = page('http://docs.example.org/guide', { summary: 'First summary.', claims: [claim('first')] });
  const second = page('https://docs.example.org/guide', { title: 'Other title', summary: 'Second summary.', claims: [claim('second')] });
  const third = page('https://docs.example.org/different', { claims: [claim('third')] });
  const pages = researchPages([{ pages: [first] }, { pages: [second, third] }]);
  assert.deepEqual(pages.map(({ title, claims }) => [title, claims.map(item => item.claim)]),
    [['Original title', ['first', 'second']], ['Original title', ['third']]]);
  assert.equal(pages[0].summary, 'First summary.');
  assert.deepEqual(first.claims, [claim('first')]);
});

test('two pages at one address keep the first subject version', () => {
  const address = 'https://docs.example.org/guide';
  const first = page(address, { subjectVersion: '1.2' });
  const second = page(address, { subjectVersion: '2.0' });
  const pages = researchPages([{ pages: [first, second] }]);
  assert.deepEqual(pages.map(({ subjectVersion }) => subjectVersion), ['1.2']);
});

test('a merged page keeps just the first sixteen claims', () => {
  const claims = Array.from({ length: 24 }, (_, i) => claim(String(i)));
  const pages = researchPages([0, 8, 16].map(i => ({ pages: [page('https://docs.example.org/guide', { claims: claims.slice(i, i + 8) })] })));
  assert.deepEqual(pages[0].claims.map(item => item.claim), '0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15'.split(' '));
});

test('page numbers start at zero and claim numbers continue across pages', () => {
  const pages = researchPages([{ pages: [
    page('https://example.org/one', { claims: [claim('first'), claim('second')] }),
    page('https://example.org/two'),
    page('https://example.org/three', { claims: [claim('third')] }),
  ] }]);
  assert.deepEqual(pages.map(item => [item.i, item.claims.map(quote => quote.n)]), [[0, [0, 1]], [1, []], [2, [2]]]);
});

test('matching stems on different hosts at one version mark the earlier page', () => {
  const pages = researchPages([{ pages: [
    page('https://docs.example.org/Guide.HTML?view=all'),
    page('https://raw.example.org/path/guide.md/#section', { claims: [claim('first')] }),
  ] }]);
  assert.equal(pages[1].maybeSameAs, 0);
});

for (const [condition, original, other, fields] of [
  ['the same host', 'https://docs.example.org/one/guide', 'https://docs.example.org/two/guide', {}],
  ['a different version', 'https://docs.example.org/guide', 'https://raw.example.org/guide', { subjectVersion: '2' }],
  ['no claims', 'https://docs.example.org/guide', 'https://raw.example.org/guide', { claims: [] }],
  ['an index stem', 'https://docs.example.org/index', 'https://raw.example.org/INDEX.md', {}],
  ['a readme stem', 'https://docs.example.org/readme', 'https://raw.example.org/README.md', {}],
  ['an empty stem', 'https://docs.example.org/', 'https://raw.example.org/', {}],
]) test(`a page with ${condition} is not marked as the same document`, () => {
  const pages = researchPages([{ pages: [page(original), page(other, { claims: [claim('first')], ...fields })] }]);
  assert.equal(Object.hasOwn(pages[1], 'maybeSameAs'), false);
});

test('the earlier page must itself be unmarked', () => {
  const pages = researchPages([{ pages: [
    page('https://one.example.org/guide'),
    page('https://two.example.org/guide', { claims: [claim('first')] }),
    page('https://one.example.org/guide.md', { claims: [claim('second')] }),
  ] }]);
  assert.equal(Object.hasOwn(pages[2], 'maybeSameAs'), false);
});

// The previous expressions are kept here as an independent comparison for these addresses.
const MERGED_CLAIMS_MAX = 16;
const FLOATING_PATH = /\/(latest|master|main|stable|current|head|nightly|dev|trunk)(\/|$)/i;
const pathOf = (url) => url.replace(/[?#].*$/, '').replace(/^[a-z]+:\/\/[^/]*/i, '');
const stem = (url) => (pathOf(url).replace(/\/+$/, '').split('/').at(-1) ?? '').replace(/\.[a-z0-9]+$/i, '').toLowerCase();
const host = (url) => url.replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0]?.toLowerCase();

function previousRepair(page) {
  const url = page.url.replace(/^http:\/\/(?=[^/?#:]*([/?#]|$))/i, 'https://');
  const { subjectVersion, ...fields } = page;
  const path = url.replace(/[?#].*$/, '').replace(/^https:\/\/[^/]*/i, '');
  const floating = FLOATING_PATH.test(path);
  return { ...fields, url, ...(subjectVersion !== undefined && !floating ? { subjectVersion } : {}) };
}

function previousPages(handIns) {
  const byUrl = new Map();
  for (const handIn of handIns) for (const original of handIn.pages) {
    const page = previousRepair(original);
    const seen = byUrl.get(page.url);
    if (seen) seen.claims.push(...page.claims.slice(0, MERGED_CLAIMS_MAX - seen.claims.length));
    else byUrl.set(page.url, { ...page, claims: page.claims.slice(0, MERGED_CLAIMS_MAX) });
  }
  const pages = [...byUrl.values()];
  let nextClaim = 0;
  return pages.map((page, i) => {
    const name = stem(page.url);
    if (page.claims.length && name && name !== 'index' && name !== 'readme') {
      const earlier = pages.findIndex((other, j) => j < i && other.maybeSameAs === undefined
        && stem(other.url) === name && host(other.url) !== host(page.url)
        && (other.subjectVersion || '') === (page.subjectVersion || ''));
      if (earlier >= 0) page.maybeSameAs = earlier;
    }
    return { ...page, i, claims: page.claims.map(claim => ({ ...claim, n: nextClaim++ })) };
  });
}

test('page repair and same-document lookup match the previous expressions across varied addresses', () => {
  const slashes = '/'.repeat(4096);
  const paths = [
    '', '/', '/.md', '/.md/', '/index', '/INDEX.html', '/readme', '/README.md/', '/Guide', '/GUIDE.md',
    '/nested/guide.HTML?query=a/b', '/nested/guide.md#fragment/a', '/guide..md', '/guide.tar.gz',
    '/guide.md?query=one#two', '/guide.md#one?two', '/GUIDE..MD/', '/Guide-MD', '/latest/Guide.MD',
    '/NIGHTLY/Guide.MD?raw=yes', '/.git/Guide.', '/archive/guide.123', '/guide..', '/file.', '/.',
    '/some' + slashes + 'Guide.MD?raw=yes', '/some/Guide.MD' + slashes + '#section',
    '/other' + slashes + 'another.md' + slashes, slashes, '/Guide.MD' + slashes,
    '/other' + slashes + 'KEEP.md/end', '/docs/Readme.MARKDOWN', '/file.md.extra', '/index.txt#head',
    '/a/guide.md/?raw=true', '/.file.tar', '/release/1.2/Guide.md', '/.Guide/', '?name=Guide',
    '#Guide', '/GUIDE.MD?path=/latest', '/trunK/Guide.md',
  ];
  const pages = paths.flatMap((path, i) => [
    page('HTTP://One.example.org' + path, { claims: i % 3 ? [claim('first')] : [] }),
    page('https://Two.example.org' + path, { claims: i % 5 ? [claim('second')] : [], subjectVersion: i % 4 ? '1' : '2' }),
    page('https://Three.example.org' + path, { claims: [claim('third')], subjectVersion: '' }),
  ]);
  assert.deepEqual(pages.map(repairResearchPage), pages.map(previousRepair));
  const handIns = [{ pages: pages.slice(0, 40) }, { pages: pages.slice(40) }, { pages: [pages[0], pages[1]] }];
  assert.deepEqual(researchPages(handIns), previousPages(handIns));
});

test('same-document lookup lowercases each page stem and host at most once', t => {
  const pages = Array.from({ length: 8 }, (_, i) => page('https://host' + i + '.example.org/Stem' + i, { claims: [claim('claim')] }));
  const lower = t.mock.method(String.prototype, 'toLowerCase');
  try {
    researchPages([{ pages }]);
  } finally {
    lower.mock.restore();
  }
  const calls = lower.mock.calls.map(call => String(call.this));
  for (let i = 0; i < pages.length; i++) {
    assert.equal(calls.filter(value => value === 'Stem' + i).length, 1);
    assert.equal(calls.filter(value => value === 'host' + i + '.example.org').length, 1);
  }
});

// The old trailing-slash regex retries from each slash on a long run followed by a non-slash.
// This source-text guard catches literal slash and slash-class spellings. It cannot see
// regexes built at runtime or establish the complexity of other expressions.
test('source-scan guard keeps the trailing-slash removal linear', () => {
  const source = readFileSync(new URL('../bin/lib/research-pages.ts', import.meta.url), 'utf8');
  assert.ok(!source.includes(String.raw`/\/+$/`));
  assert.doesNotMatch(source, /\/\[(?:\\?\/|\\x2f|\\u002f|\\u\{0*2f\})+\]\+\$\//i);
});
