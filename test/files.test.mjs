import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expandFiles } from '../bin/lib/files.ts';

function createFileTree(context, paths) {
  const root = mkdtempSync(join(tmpdir(), 'rv-files-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of paths) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
  }
  return root;
}

test('expandFiles prunes SKIP_DIRS', (context) => {
  const skipped = ['.git', 'node_modules', '.idea', '_obsidian', '_index', '_attachments'];
  const scratch = 'lesson/.teach-fit/draft.md';
  const mission = 'lesson/MISSION.md';
  const root = createFileTree(context, [scratch, mission, ...skipped.map((directory) => `${directory}/draft.md`)]);

  const patterns = ['**/*.md', '**/.teach-fit/**/*.md', ...skipped.map((directory) => `**/${directory}/**/*.md`)];
  assert.deepEqual(expandFiles(patterns, root), [
    join(root, scratch),
    join(root, mission),
  ]);
});
