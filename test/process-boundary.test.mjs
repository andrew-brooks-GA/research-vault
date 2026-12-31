import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT as ROOT } from './helpers.mjs';

// Balance delimiters without counting braces in comments, strings or regex literals.
// This is a boundary finder for named source guards, not a JavaScript parser.
function balanced(source, start, open, close) {
  const tokens = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`|\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\n\\])+\/[dgimsuvy]*|[\s\S]/g;
  tokens.lastIndex = start;
  let depth = 0;
  for (let m; (m = tokens.exec(source));) {
    if (m[0] === open) depth++;
    if (m[0] === close && --depth === 0) return tokens.lastIndex;
  }
  assert.fail(`unclosed ${open} at ${start}`);
}

function functionBody(source, name) {
  const declaration = new RegExp(`\\b(?:function\\s+${name}\\s*|(?:const|let)\\s+${name}\\s*=\\s*)\\(`).exec(source);
  assert.ok(declaration, `missing function ${name}`);
  const params = source.indexOf('(', declaration.index);
  const start = source.indexOf('{', balanced(source, params, '(', ')'));
  assert.ok(start >= 0, `missing body ${name}`);
  return source.slice(start, balanced(source, start, '{', '}'));
}

// Guard the serve-path process boundary and checked launch sites: exercising a finite set of
// requests cannot establish that no other branch imports or starts a process, or bypasses a check.
test('source scan: serve-path process imports, call sites and launch options stay confined', () => {
  const serve = ['bin/lib/labs.ts', 'bin/lib/task.ts', 'bin/lib/task-requirements.ts', 'bin/lib/git.ts', 'bin/lib/gate.ts', 'bin/lib/gate-files.ts', 'bin/lib/teach.ts', 'bin/lib/teach-export.ts', 'bin/lib/teach-server.ts', 'bin/lib/serve-file.ts', 'bin/lib/lesson.ts', 'bin/lib/lesson-format.ts', 'bin/lib/escape.ts', 'bin/commands/teach.ts', 'bin/lib/args.ts', 'skills/research-teach/assets/quiz.js'];
  const read = (f) => readFileSync(join(ROOT, f), 'utf8');
  const count = (src, name) => [...src.matchAll(new RegExp('\\b' + name + '\\s*\\(', 'g'))].length;
  const walk = (d) => readdirSync(join(ROOT, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.mjs') || (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) ? [join(d, e.name)] : []));
  assert.deepEqual(walk('bin').filter((f) => read(f).includes('child_process')).sort(), ['bin/lib/codex-review.ts', 'bin/lib/git.ts', 'bin/lib/host-install.ts', 'bin/lib/labs.ts', 'bin/lib/short-replay.ts', 'bin/lib/task.ts']);
  for (const file of serve) {
    const src = read(file);
    assert.doesNotMatch(src, /from\s*['"][^'"]*(?:codex-review\.ts|host-install\.ts)['"]/, file);
    assert.doesNotMatch(src, /\bshell\s*:\s*true\b|(?<![.\w])(?:exec|execSync|execFile|eval)\s*\(|\bnew\s+Function\b/, file);
    const expected = file === 'bin/lib/git.ts' ? [0, 0, 1] : /\/(?:labs\.ts|task\.ts)$/.test(file) ? [1, 0, 0] : [0, 0, 0];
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
  for (const [file, name] of [['task', 'runChecker'], ['labs', 'launch']]) {
    const body = functionBody(read('bin/lib/' + file + '.ts'), name);
    assert.equal(count(body, 'spawn'), 1, name);
    assert.match(body, /\bdetached\s*:\s*true\b/);
    assert.match(body, /\bshell\s*:\s*false\b/);
    assert.match(body, /\bcwd\s*:\s*ws\b/);
    assert.match(body, /\benv\b/);
    assert.match(body, /\bstdio\s*:\s*\[\s*['"]ignore['"]/);
    assert.match(body, /['"]pipe['"]/);
  }
  const checker = functionBody(read('bin/lib/task.ts'), 'runChecker');
  assert.match(checker, /\bspawn\s*\(\s*join\s*\(\s*ws\s*,\s*['"]evidence['"]\s*,\s*lessonNumber\s*,\s*['"]check\.sh['"]\s*,?\s*\)\s*,\s*\[\s*\]\s*,/);
  assert.match(checker, /\bstdio\s*:\s*\[\s*'ignore'\s*,\s*'pipe'\s*,\s*'pipe'\s*\]/);
  const labs = read('bin/lib/labs.ts');
  const check = functionBody(labs, 'checkPinnedScript');
  assert.match(check, /\breturn readLabScript\(ws, cmd\.script, cmd\.sha256\)/);
  assert.doesNotMatch(check, /\bawait\b/);
  const readScript = functionBody(labs, 'readLabScript');
  assert.match(readScript, /\bscriptProblem\s*\(\s*ws\s*,\s*path\s*,?\s*\)/);
  assert.match(readScript, /\bconst hash = sha256Hex\(bytes\)/);
  assert.match(readScript, /\bmatchesPin: pin === undefined \|\| hash === pin\b/);
  assert.doesNotMatch(readScript, /\bawait\b/);
  const refusal = functionBody(labs, 'scriptStartRefusal');
  assert.match(refusal, /\bconst script = checkPinnedScript\(ws, cmd\);[\s\S]*?if \(!script\?\.matchesPin\) return /);
  assert.doesNotMatch(refusal, /\bawait\b/);
  const launch = functionBody(labs, 'launch');
  assert.match(launch, /\bconst refusal = scriptStartRefusal\(ws, cmd\);[\s\S]*?if \(refusal !== null\) return [^\n]+[\s\S]*?\bspawn\s*\(/);
  assert.match(launch, /\bspawn\s*\(\s*join\s*\(\s*ws\s*,\s*cmd\s*\.\s*script\s*,?\s*\)\s*,\s*\[\s*\]\s*,/);
  assert.doesNotMatch(launch, /\bawait\b/);
});
