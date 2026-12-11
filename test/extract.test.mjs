import assert from 'node:assert/strict';
import { test } from 'node:test';
import { htmlToText } from '../bin/lib/extract.ts';
import { inTestWorker } from './helpers.mjs';

const path = new URL('../bin/lib/extract.ts', import.meta.url).href;
test('HTML extraction preserves the literal &plus; reference', () => {
  assert.equal(htmlToText('<p>One &plus; two.</p>'), 'One &plus; two.\n');
});

test('HTML extraction scans a tail with many pre openers and no valid closer once', { timeout: 4000 }, async t => {
  // A false closing prefix used to make the splitter retry a multi-megabyte tail at every opener.
  const output = await inTestWorker(t, async url => {
    const { htmlToText } = await import(url);
    return htmlToText('<pre>'.repeat(800_000) + 'Words</prefix><p>End.</p>');
  }, path);
  assert.equal(output, 'Words\nEnd.\n');
});

test('HTML extraction trims pre line ends without rescanning a run of spaces before text', { timeout: 4000 }, async t => {
  // The previous trailing-space regex retried from each space in this four-megabyte indentation.
  const output = await inTestWorker(t, async url => {
    const { htmlToText } = await import(url);
    const space = ' '.repeat(4_000_000);
    const text = htmlToText('<pre>Start\n' + space + 'End \t</pre>');
    return [text.length, text.slice(0, 6), text.slice(-5), /^Start\n +End\n$/.test(text)];
  }, path);
  assert.deepEqual(output, [4_000_010, 'Start\n', ' End\n', true]);
});

for (const [name, html, expected] of [
  ['folded prose and indented pre', '<p>A\n  <code>line</code> &amp; more.</p><pre>one \t\n  two\t\n</pre><p>After.</p>',
    'A line & more.\n\none\n  two\n\nAfter.\n'],
  ['mixed case and line endings', '<P>Before</P><!-- ignored --><PRE class="x"> first \r\n second \u2028  third\t</PRE><script>gone</script><p>After</p>',
    'Before\n\n first\r\n second\u2028  third\n\nAfter\n'],
  ['an unclosed pre', '<p>Unclosed <pre> one\n two</p><prefix>end</prefix>    suffix', 'Unclosed\none two\nendsuffix\n'],
  ['adjacent pre elements and table cells', '<table><tr><td>Apple</td><td>Pear</td></tr></table><pre>first</pre><pre><code>  second &lt;</code></pre>',
    'Apple Pear\n\nfirst\n\n  second <\n'],
]) {
  // Literal outputs captured with the previous extractor.
  test(`HTML extraction preserves ordinary output for ${name}`, () => assert.equal(htmlToText(html), expected));
}
