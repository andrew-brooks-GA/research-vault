import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fitSubject, prepareRubric, recordFit } from '../bin/lib/fit.ts';
import { rubricPath, storeFitPrompt, storeFitReply } from '../bin/lib/fit-store.ts';
import { testEnv } from './helpers.mjs';

// Existing export tests exercise other policies. Seed current fit rows through the production
// gate with synthetic readers, in a private store that is discarded after the record is made.
export function acceptFixtureFit(root, page, quote = 'You can ask Claude follow-up questions in the terminal where this course runs.') {
  const subject = fitSubject(page);
  if (!subject) return;
  const state = mkdtempSync(join(tmpdir(), 'rv-fixture-fit-'));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    const initial = recordFit(root, subject);
    if (!initial.refusal) {
      assert.equal(initial.verdict, 'FITS', page);
      return;
    }
    const prepared = prepareRubric(root, subject);
    assert.ok(prepared.lines, prepared.refusal?.join('\n'));
    const [rubric, fit] = prepared.lines;
    if (rubric.startsWith('rubric: ')) {
      const hash = fit.slice('fit hash: '.length);
      const path = rubricPath(subject.workspace, hash);
      const ids = [...readFileSync(path, 'utf8').matchAll(/^- ([a-z0-9-]+) \[/gm)].map((match) => match[1]);
      const report = ids.map((id) => `${id}: MET - "${quote}" - Fixture reader.`).concat('VERDICT: FITS').join('\n');
      const prompt = `Rubric: ${path}\nPage: ${page}\nFit hash: ${hash}`;
      for (const id of ['fixture-one', 'fixture-two']) {
        storeFitPrompt(id, prompt);
        storeFitReply(id, report, 'SubagentStop');
      }
    }
    assert.equal(recordFit(root, subject).verdict, 'FITS', page);
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    rmSync(state, { recursive: true, force: true });
  }
}

// Use files for the command streams so this also works where the sandbox restricts Node's subprocess pipes.
export function runFitFixtureNode(args, { cwd, env, input = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rv-fit-command-'));
  const files = ['input', 'output', 'error'].map((name) => join(dir, name));
  const fds = [];
  try {
    writeFileSync(files[0], input);
    fds.push(openSync(files[0], 'r'));
    fds.push(openSync(files[1], 'w'));
    fds.push(openSync(files[2], 'w'));
    const result = spawnSync(process.execPath, args, { cwd, env: testEnv(env), timeout: 15_000, stdio: fds });
    return { ...result, stdout: readFileSync(files[1], 'utf8'), stderr: readFileSync(files[2], 'utf8') };
  } finally {
    for (const fd of fds) closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}
