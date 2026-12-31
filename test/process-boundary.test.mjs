import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT as ROOT } from './helpers.mjs';

// Guard the serve-path process boundary and checked launch sites: exercising a finite set of
// requests cannot establish that no other branch imports or starts a process, or bypasses a check.
test('source scan: serve-path process imports, call sites and launch options stay confined', () => {
  const serve = ['bin/lib/git.ts', 'bin/lib/gate.ts', 'bin/lib/gate-files.ts', 'bin/lib/teach.ts', 'bin/lib/teach-export.ts', 'bin/lib/teach-server.ts', 'bin/lib/serve-file.ts', 'bin/lib/teach-lint.ts', 'bin/lib/lesson-format.ts', 'bin/lib/escape.ts', 'bin/commands/teach.ts', 'bin/lib/args.ts', 'skills/research-teach/assets/quiz.js'];
  const read = (f) => readFileSync(join(ROOT, f), 'utf8');
  const count = (src, name) => [...src.matchAll(new RegExp('\\b' + name + '\\s*\\(', 'g'))].length;
  const walk = (d) => readdirSync(join(ROOT, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.mjs') || (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) ? [join(d, e.name)] : []));
  assert.deepEqual(walk('bin').filter((f) => read(f).includes('child_process')).sort(), ['bin/lib/codex-review.ts', 'bin/lib/git.ts', 'bin/lib/host-install.ts', 'bin/lib/short-replay.ts']);
  for (const file of serve) {
    const src = read(file);
    assert.doesNotMatch(src, /from\s*['"][^'"]*(?:codex-review\.ts|host-install\.ts)['"]/, file);
    assert.doesNotMatch(src, /\bshell\s*:\s*true\b|(?<![.\w])(?:exec|execSync|execFile|eval)\s*\(|\bnew\s+Function\b/, file);
    const expected = file === 'bin/lib/git.ts' ? [0, 0, 1] : [0, 0, 0];
    assert.deepEqual(['spawn', 'spawnSync', 'execFileSync'].map((name) => count(src, name)), expected, file);
    if (expected.some((n) => n !== 0)) {
      const imports = [...src.matchAll(/\bimport\s*(?:([^;'"]*?)\s*from\s*)?(['"])(?:node:)?child_process\2/g)];
      assert.equal(imports.length, 1, file);
      assert.match(imports[0][1] ?? '', /^\{\s*\w+(?:\s*,\s*\w+)*\s*,?\s*\}$/, file);
      const names = imports[0][1].slice(1, -1).split(',').map((name) => name.trim()).filter(Boolean).sort();
      assert.deepEqual(names, ['spawn', 'spawnSync', 'execFileSync'].filter((_, i) => expected[i]).sort(), file);
    }
    if (expected.every((n) => n === 0)) assert.doesNotMatch(src, /child_process|\bspawn\b/, file);
  }
  const gate = read('bin/lib/gate-files.ts');
  assert.match(gate, /import\s*\{[^}]*\brunGit\b[^}]*\}\s*from\s*['"]\.\/git\.ts['"]/);
  assert.match(gate, /\brunGit\s*\(/);
  assert.match(read('bin/lib/git.ts'), /\bexecFileSync\s*\(\s*['"]git['"]\s*,/);
});
