import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGit } from '../bin/lib/git.ts';

const root = fileURLToPath(new URL('../', import.meta.url));

// Source-scan guard: sorting with localeCompare can depend on the machine's locale.
test('no shipped source sorts with localeCompare', () => {
  const sources = runGit(['ls-files', '-z', '--', 'bin/', 'hooks/', 'mcp/', 'scripts/'], { processCwd: root })
    .split('\0').filter(file => /\.(ts|mjs)$/.test(file));
  assert.ok(sources.length > 0, 'No tracked sources found');

  const findings = sources.flatMap(file => readFileSync(join(root, file), 'utf8').split('\n')
    .flatMap((line, index) => /\blocaleCompare\b/.test(line) ? [`${file}:${index + 1}: ${line.trim()}`] : []));
  assert.deepEqual(findings, []);
});
