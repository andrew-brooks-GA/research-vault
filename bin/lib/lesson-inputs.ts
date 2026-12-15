import { checkCitations, extractCitations } from './citations.ts';
import { loadSchema } from './schema.ts';
import { fileURLToPath } from 'node:url';
import { readEntry, walkEntries } from './fsutil.ts';
// Read-only snapshots shared by the lesson gates. Learner state is never an input.
import { readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { designFile, designSnapshot, framed } from './design-inputs.ts';
import type { Input } from './design-inputs.ts';
import { depthPrompt, deferrals, parseInventory } from './inventory.ts';
import { buildManifest } from './manifest.ts';
import { attrOf, openingTags, readPath, lessonNumberOf } from './lesson-format.ts';
import { missionBullets, missionLearner } from './teach.ts';
import { screenText } from './screen.ts';

const LESSON_PROMPT_VALUE_MAX = 4096;

export type LessonReaderKind = 'lesson' | 'depth';
export function lessonReaderSnapshot(workspace: string, selector: string, kind: LessonReaderKind, vault: string) {
  const base = designSnapshot(workspace, selector);
  const inputs = new Map<string, Input>([['repair', { bytes: Buffer.from(base.repairHash), read: false, rendering: false }],
    ['format', { bytes: Buffer.from('2'), read: false, rendering: false }]]);
  let prompt = base.page;
  let deferred: string[] = [];
  if (kind === 'lesson') {
    const knownTerms = Array.from(missionBullets(workspace, /^#{1,6}\s+known terms\b/i), ({ text }) => text).join(', ');
    prompt = [screenText(base.page, LESSON_PROMPT_VALUE_MAX),
      `Known terms: ${screenText(knownTerms || '(none)', LESSON_PROMPT_VALUE_MAX)}`,
      `Learner: ${screenText(missionLearner(workspace) || '(none)', LESSON_PROMPT_VALUE_MAX)}`].join('\n');
  }
  if (kind === 'depth') {
    inputs.set('workspace/RESEARCH.md', { bytes: designFile(workspace, 'RESEARCH.md', true), read: false, rendering: false });
    const depth = depthPrompt(workspace, basename(base.page, '.html'), buildManifest(vault).entries, vault, base.page);
    deferred = (parseInventory(readFileSync(depth.plan, 'utf8'))?.items ?? []).filter(item => item.line !== null).map(item => item.id);
    const add = (name: string, bytes: Buffer | null) => inputs.set(name, { bytes, read: true, rendering: false });
    for (const entry of depth.entries) {
      const name = /^\S+ \[[^\]]+\] (.+)$/.exec(entry)?.[1];
      if (!name) throw new Error('depth input: a source entry cannot be resolved');
      add(`vault/${name}`, designFile(vault, name));
    }
    const destinations: string[] = [];
    const path = readPath(workspace) ?? [];
    for (const deferred of deferrals(workspace).filter(row => row.from === lessonNumberOf(basename(base.page, '.html')))) {
      const destination = deferred.page?.id ?? path.find(line => line.n === deferred.line)?.lesson;
      if (!destination) continue;
      const plan = `evidence/${lessonNumberOf(destination)}/PLAN.md`;
      add(`workspace/${plan}`, designFile(workspace, plan, true));
      destinations.push(plan);
      if (deferred.page) {
        const name = deferred.page.file;
        add(`workspace/${name}`, designFile(workspace, name));
        destinations.push(name);
      }
    }
    add('plugin/bin/lib/inventory.ts', readFileSync(new URL('./inventory.ts', import.meta.url)));
    prompt = [`Page: ${base.page}`, `Plan: ${relative(workspace, depth.plan)}`, `Vault: ${relative(workspace, vault) || '.'}`,
      'Entries (read ONLY these vault entries):', ...(depth.entries.length ? depth.entries : ['(none)']),
      'Destinations:', ...destinations, 'Out of scope:', ...depth.outOfScope.map(bullet => `- ${bullet}`)].join('\n');
  }
  return { page: base.page, sha256: base.sha256, repairHash: base.repairHash, inputHash: framed(inputs), prompt, deferred };
}

export function lessonLintSnapshot(workspace: string, selector: string, vault: string) {
  const base = designSnapshot(workspace, selector);
  const inputs = new Map([...base.inputs].filter(([name, input]) => !input.rendering && !name.startsWith('plugin/agents/') && !name.endsWith('DESIGN-CHECKLIST.md')));
  inputs.set('workspace/RESEARCH.md', { bytes: designFile(workspace, 'RESEARCH.md', true), read: false, rendering: false });
  for (const name of ['lesson.ts', 'lesson-format.ts', 'inventory.ts']) inputs.set(`plugin/bin/lib/${name}`, { bytes: readFileSync(new URL(name, import.meta.url)), read: false, rendering: false });
  for (const name of ['teach.schema.json', 'teach-taxonomy.json']) inputs.set(`plugin/schema/${name}`, { bytes: readFileSync(new URL(`../../schema/${name}`, import.meta.url)), read: false, rendering: false });
  addSources(inputs, vault, selectedSourceIds(workspace, base.page, vault));
  for (const tag of openingTags(readFileSync(join(workspace, base.page), 'utf8'))) {
    const href = attrOf(tag.attrs, 'href');
    if (!href || href.startsWith('#') || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) continue;
    const name = decodeURIComponent(new URL(href, `https://lesson.invalid/${base.page}`).pathname.slice(1));
    const exists = designFile(workspace, name, true) !== null;
    inputs.set(`linked/${name.replace(/^drafts\//, 'lessons/')}`, { bytes: Buffer.from(String(exists)), read: false, rendering: false });
  }
  return { ...base, inputHash: framed(inputs), inputs };
}

function selectedSourceIds(workspace: string, page: string, vault: string): string[] {
  const citations = extractCitations(readFileSync(join(workspace, page), 'utf8'));
  const schema = loadSchema(fileURLToPath(new URL('../../', import.meta.url)));
  const rows = checkCitations(citations, buildManifest(vault).entries, schema, new Date());
  if (rows.some(row => row.status === 'uncovered')) throw new Error('lesson input: a cited source cannot be resolved');
  return rows.flatMap(row => row.status === 'uncovered' ? [] : [row.id]);
}

function addSources(inputs: Map<string, Input>, vault: string, ids: readonly string[]) {
  const files = walkEntries(vault);
  const pending = [...new Set(ids)];
  for (const id of pending) {
    const matched = files.filter(file => basename(file, '.md') === id);
    const file = matched[0];
    if (matched.length !== 1 || !file) throw new Error('lesson input: a cited source cannot be resolved');
    const name = relative(vault, file).replaceAll('\\', '/');
    inputs.set(`vault/${name}`, { bytes: designFile(vault, name), read: true, rendering: false });
    const entry = readEntry(file, { vaultPath: vault });
    if (ids.includes(id) && entry.data.type === 'note' && Array.isArray(entry.data.sources)) for (const source of entry.data.sources) if (typeof source === 'string' && !pending.includes(source)) pending.push(source);
  }
}

export function lessonClaimsSnapshot(workspace: string, selector: string, vault: string, extra: readonly string[] = []) {
  const base = designSnapshot(workspace, selector);
  const inputs = new Map([...base.inputs].filter(([name, input]) => !input.rendering && (name.startsWith('workspace/') || name.startsWith('executable/'))));
  inputs.set('repair', { bytes: Buffer.from(base.repairHash), read: false, rendering: false });
  inputs.set('extra', { bytes: Buffer.from(JSON.stringify([...extra].sort())), read: false, rendering: false });
  addSources(inputs, vault, [...selectedSourceIds(workspace, base.page, vault), ...extra]);
  return { inputHash: framed(inputs), repairHash: base.repairHash };
}
