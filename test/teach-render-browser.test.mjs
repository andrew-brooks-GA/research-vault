import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, cpSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../bin/commands/teach.ts';
import { parseArgs } from '../bin/lib/args.ts';
let available = false;
try { if (process.env.RESEARCH_VAULT_PLAYWRIGHT) { createRequire(join(process.env.RESEARCH_VAULT_PLAYWRIGHT, 'package.json')).resolve('playwright'); available = true; } } catch {}
test('real teach render records Chromium observations without changing the lesson or learner state', { timeout: 120000, skip: available ? false : 'RESEARCH_VAULT_PLAYWRIGHT must name a folder holding Playwright; no browser result claimed' }, async t => {
  const ws = mkdtempSync(join(tmpdir(), 'teach-render-browser-'));
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  mkdirSync(join(ws, 'drafts')); mkdirSync(join(ws, 'evidence/0001'), { recursive: true });
  cpSync(new URL('../skills/research-teach/assets/teach-2/', import.meta.url), join(ws, 'assets/teach-2'), { recursive: true });
  const base = new URL('./fixtures/teach/design/V01/', import.meta.url);
  const html = readFileSync(new URL('met.html', base), 'utf8').replaceAll('../../../../../skills/research-teach/assets/', '../assets/')
    .replace('<div data-block="sources">', '<details data-solution><summary>Solution</summary><pre><code data-command id="solution-command" aria-describedby="solution-result">./odin run teach-0001</code></pre><pre data-expect="solution-command" id="solution-result">42</pre></details><div data-block="sources">');
  writeFileSync(join(ws, 'drafts/0001-factor.html'), html);
  writeFileSync(join(ws, 'MISSION.md'), '# Mission\n\nLearn to multiply and save a result.\n');
  writeFileSync(join(ws, 'PATH.md'), readFileSync(new URL('PATH.md', base)));
  writeFileSync(join(ws, 'evidence/0001/PLAN.md'), readFileSync(new URL('PLAN.md', base)));
  mkdirSync(join(ws, '.teach-state')); writeFileSync(join(ws, '.teach-state/sentinel'), 'unchanged');
  assert.equal(await run(parseArgs(['teach', 'render', ws, '1'])), 0);
  const record = JSON.parse(readFileSync(join(ws, 'evidence/0001/rendering.json')));
  assert.equal(record.engine, 'playwright-chromium');
  assert.equal(record.observations.find(row => row.id === 'copy').passed, true);
  assert.equal(record.observations.find(row => row.id === 'reload').passed, true);
  const print = record.observations.find(row => row.id === 'print');
  assert.equal(JSON.parse(print.seen).taskAnswersCopied, true);
  assert.equal(print.passed, true);
  assert.ok(record.observations.every(row => row.status !== 'unrun'));
  assert.equal(readFileSync(join(ws, 'drafts/0001-factor.html'), 'utf8'), html);
  assert.equal(readFileSync(join(ws, '.teach-state/sentinel'), 'utf8'), 'unchanged');
});
