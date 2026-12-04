import { test } from 'node:test';
import assert from 'node:assert/strict';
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
