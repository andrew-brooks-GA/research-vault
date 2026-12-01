import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { advise, OPEN_QUESTION_DAYS } from '../lib/advise.ts';
import { resolveVault } from '../lib/resolve.ts';
import { screenText } from '../lib/screen.ts';
import type { parseArgs } from '../lib/args.ts';

type AdviseReport = ReturnType<typeof advise>;

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
  const r = advise(vaultPath, PLUGIN_ROOT, { now: now.toISOString().slice(0, 10) });
  if (args.json) { process.stdout.write(JSON.stringify(r, null, 2) + '\n'); return 0; }
  // Text lines: each value from an entry or the usage log passes screenText (S-11); --json is data.
  const t = (v: unknown) => screenText(v);
  const section = (label: string, ids: readonly string[]) => process.stdout.write(`${label} (${ids.length}): ${ids.length ? ids.map(t).join(', ') : '\u2014'}\n`);
  process.stdout.write(`stale (${r.stale.length}): ${r.stale.length ? r.stale.map((s: AdviseReport['stale'][number]) => t(s.id)).join(', ') : '\u2014'}\n`);
  process.stdout.write(`stale evidence (${r.staleEvidence.length})\n`);
  const w = Math.max(0, ...r.staleEvidence.map((d: AdviseReport['staleEvidence'][number]) => t(d.id).length));
  for (const d of r.staleEvidence) for (const v of d.via) process.stdout.write(`  ${t(d.id).padEnd(w)} <- ${v.reason} ${t(v.id)}  via ${v.path.map(t).join(' -> ')}\n`);
  section('orphans', r.orphans);
  section('sources without notes', r.sourcesWithoutNotes);
  section('unverified sources (captured, never independently checked)', r.unverifiedSources);
  section('notes/synthesis without a summary', r.missingSummaries);
  section('stub bodies (scaffold or empty, no prose)', r.stubBodies);
  section('aliasable topics', r.aliasable);
  section('quote residue (baked-in \\" — see upgrade notes)', r.quoteResidue);
  process.stdout.write(`open questions over ${OPEN_QUESTION_DAYS} days (${r.openQuestions.length}): ${r.openQuestions.length ? r.openQuestions.map((q: AdviseReport['openQuestions'][number]) => `${t(q.id)} (${t(q.state)}, ${q.ageDays}d)`).join(', ') : '\u2014'}\n`);
  process.stdout.write(`supersede suspects (${r.supersedeSuspects.length}): ${r.supersedeSuspects.length ? r.supersedeSuspects.map((p: AdviseReport['supersedeSuspects'][number]) => `${t(p.older)} -> ${t(p.newer)} (${p.by})`).join(', ') : '\u2014'}\n`);
  process.stdout.write(`near duplicates (${r.nearDuplicates.length}): ${r.nearDuplicates.length ? r.nearDuplicates.map((p: AdviseReport['nearDuplicates'][number]) => `${t(p.older)} -> ${t(p.newer)} (${p.by})`).join(', ') : '\u2014'}\n`);
  const u = r.usage, topics = Object.entries(u.topics);
  process.stdout.write(`usage (${u.entries.length}): ${u.entries.length ? u.entries.map((e: AdviseReport['usage']['entries'][number]) => `${t(e.id)} (surfaced ${e.surfaced}, cited ${e.cited})`).join(', ') : '\u2014'}\n`);
  process.stdout.write(`topics queried (${topics.length}): ${topics.length ? topics.map(([k, c]: [string, AdviseReport['usage']['topics'][string]]) => `${t(k)} (${c.queried} queried, ${c.noMatch} no-match)`).join(', ') : '\u2014'}\n`);
  section('cold sources under a queried topic', u.cold.queried);
  section('cold sources never queried', u.cold.unqueried);
  return 0;
}
