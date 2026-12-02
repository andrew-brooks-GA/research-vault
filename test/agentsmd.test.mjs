import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from './helpers.mjs';
import { loadSchema } from '../bin/lib/schema.ts';
import { generateAgentsMd } from '../bin/lib/agentsmd.ts';

test('generated AGENTS.md names the program that runs its commands', () => {
  const md = generateAgentsMd(loadSchema(REPO_ROOT));
  assert.ok(md.includes('`node <plugin folder>/bin/research-vault.mjs <subcommand>`'),
    'AGENTS.md should show how to run its CLI subcommands');
});

test('generates AGENTS.md containing schema-derived content, no BOM, single offline rule', () => {
  const md = generateAgentsMd(loadSchema(REPO_ROOT));
  assert.equal(md.charCodeAt(0), 0x23); // '#'
  assert.match(md, /software-engineering/);
  assert.match(md, /refresh window/i);
  // offline rule must allow inferred-stable AND human-spot-check (no contradiction)
  assert.match(md, /inferred-stable.*human-spot-check|human-spot-check.*inferred-stable/s);
  assert.ok(!/﻿/.test(md));
});

test('AGENTS.md introduces every artifact type and the distillation lifecycle', () => {
  const md = generateAgentsMd(loadSchema(REPO_ROOT));
  assert.match(md, /Artifact types/);
  for (const folder of ['sources/', 'notes/', 'synthesis/', 'snippets/', 'experiments/', 'questions/']) {
    assert.ok(md.includes('`' + folder + '`'), `AGENTS.md should describe ${folder}`);
  }
  assert.match(md, /distill/i);
});

test('AGENTS.md documents tool-probe as offline-valid and version-gated', () => {
  const md = generateAgentsMd(loadSchema(REPO_ROOT));
  assert.match(md, /tool-probe/);
  assert.match(md, /probe-manifests/);
});

test('generator output matches the committed golden snapshot', () => {
  // De-circularizes the drift gate: a schema/generator edit that forgets to regenerate
  // schema/AGENTS.golden.md fails here (and in scripts/check-agentsmd-drift.mjs).
  const golden = readFileSync(join(REPO_ROOT, 'schema', 'AGENTS.golden.md'), 'utf8');
  assert.equal(generateAgentsMd(loadSchema(REPO_ROOT)), golden);
});
