import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter } from '../bin/lib/frontmatter.ts';
import { spawnSync } from 'node:child_process';
import { tmpVault, testEnv } from './helpers.mjs';
import { VERDICTS } from '../bin/lib/gate-contract.ts';
import { renderEvidence } from '../bin/lib/gate-render.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(ROOT, 'test', 'fixtures', 'gate');
const agent = () => parseFrontmatter(readFileSync(join(ROOT, 'agents', 'claims-reviewer.md'), 'utf8'));

test('claims-reviewer frontmatter pins model and effort, omits CLAUDE.md, and only read-only tools', () => {
  const { data } = agent();
  const tools = String(data.tools).split(',').map((t) => t.trim());
  assert.ok(tools.length > 0);
  for (const t of tools) assert.ok(['Read', 'Grep', 'Glob'].includes(t), `tool ${t} is not read-only`);
  assert.equal(data.model, 'opus');
  assert.equal(data.effort, 'high');
  assert.equal(data.omitClaudeMd, true);
});

test('claims-reviewer body carries the no-body, omitted-entry and GATE-LOG rules', () => {
  const { body } = agent();
  assert.match(body, /no-body/);
  assert.match(body, /not on evidence list/);
  assert.ok(body.includes('Never read `NOTES.md`, `MISSION.md`, `GATE-LOG.md`, `learning-records/` or any other draft.'), 'agent body lacks the unconditional exclusions');
});

test('claims-reviewer keys on the changed-units line the gate prints (spec 14 D6)', (t) => {
  const vault = tmpVault('rv-agent-');
  t.after(() => rmSync(vault, { recursive: true, force: true }));
  const draft = join(vault, 'draft.md');
  writeFileSync(draft, '# Claim\nA claim.\n');
  const result = spawnSync(process.execPath, [join(ROOT, 'bin/research-vault.mjs'), 'gate', 'evidence', draft, '--changed', '--vault', vault], { env: testEnv(), encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^changed units: sec:claim$/m);
  const printed = 'changed units:';
  assert.ok(agent().body.includes(`\`${printed}\``), `agent body lacks \`${printed}\``);
});

test('gate fixtures carry a gold verdict per draft', () => {
  const gold = JSON.parse(readFileSync(join(FIXTURES, 'gold.json'), 'utf8'));
  const drafts = readdirSync(FIXTURES).filter((f) => f.endsWith('.html'));
  assert.ok(drafts.length >= 2, `found ${drafts.length} drafts`);
  for (const d of drafts) assert.ok(VERDICTS.includes(gold[d]), `${d}: gold ${gold[d]}`);
});

test('claims-reviewer may open the image files the evidence lists, and only those (issue 58)', () => {
  assert.equal(renderEvidence({ entries: [], uncovered: [], images: [{ path: 'assets/chart.png', sha256: 'fixture-hash' }] }), 'image: assets/chart.png sha256:fixture-hash\n');
  const printed = 'image:';
  const { body } = agent();
  assert.ok(body.includes(`\`${printed} <path> sha256:<hash>\``), 'agent body lacks the image line format');
  assert.ok(body.includes('\nRead only the draft, the listed vault entries (files under `<vault>/{sources,notes,snippets,experiments,synthesis,questions}/<id>.md`), any omitted entry found by the search below, and the image files named on `image: <path> sha256:<hash>` lines.'), 'agent body lacks the exact file allowlist');
  assert.ok(body.includes('Open those images with Read.'));
  assert.match(body, /alt text, caption and nearest citing paragraph/);
});

test('claims-reviewer description names the image files and the body defines the img: unit (issue 58)', () => {
  const { data, body } = agent();
  assert.match(data.description, /Reads only the draft, listed vault entries and images, and entries found by the permitted vault search for contradictions/);
  assert.match(body, /An `img:<src>` unit is one `<img>`/);
  assert.match(body, /those claims are `unsupported`/);
  assert.match(body, /Match the unit's `<src>`.*a trailing `#` on the unit name marks a repeated `src`/);
});
