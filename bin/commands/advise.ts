import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { advise, OPEN_QUESTION_DAYS } from '../lib/advise.ts';
import { resolveVault } from '../lib/resolve.ts';
import { screenText } from '../lib/screen.ts';
import type { parseArgs } from '../lib/args.ts';
import { EXIT_OK } from '../lib/exit-codes.ts';
import { isoDay } from '../lib/time.ts';
import { JSON_INDENT } from '../lib/units.ts';

type AdviseReport = ReturnType<typeof advise>;

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
  const report = advise(vaultPath, PLUGIN_ROOT, { now: isoDay(now) });
  if (args.json) { process.stdout.write(JSON.stringify(report, null, JSON_INDENT) + '\n'); return EXIT_OK; }
  // Text lines: each value from an entry or the usage log passes screenText (S-11); --json is data.
  const displayText = (value: unknown) => screenText(value);
  const section = (label: string, ids: readonly string[]) => process.stdout.write(`${label} (${ids.length}): ${ids.length ? ids.map(displayText).join(', ') : '\u2014'}\n`);
  process.stdout.write(`stale (${report.stale.length}): ${report.stale.length ? report.stale.map((staleEntry: AdviseReport['stale'][number]) => displayText(staleEntry.id)).join(', ') : '\u2014'}\n`);
  process.stdout.write(`stale evidence (${report.staleEvidence.length})\n`);
  const idWidth = Math.max(0, ...report.staleEvidence.map((dependent: AdviseReport['staleEvidence'][number]) => displayText(dependent.id).length));
  for (const dependent of report.staleEvidence) for (const dependency of dependent.via) process.stdout.write(`  ${displayText(dependent.id).padEnd(idWidth)} <- ${dependency.reason} ${displayText(dependency.id)}  via ${dependency.path.map(displayText).join(' -> ')}\n`);
  section('orphans', report.orphans);
  section('sources without notes', report.sourcesWithoutNotes);
  section('unverified sources (captured, never independently checked)', report.unverifiedSources);
  section('notes/synthesis without a summary', report.missingSummaries);
  section('stub bodies (scaffold or empty, no prose)', report.stubBodies);
  section('aliasable topics', report.aliasable);
  section('quote residue (baked-in \\" — see upgrade notes)', report.quoteResidue);
  process.stdout.write(`open questions over ${OPEN_QUESTION_DAYS} days (${report.openQuestions.length}): ${report.openQuestions.length ? report.openQuestions.map((question: AdviseReport['openQuestions'][number]) => `${displayText(question.id)} (${displayText(question.state)}, ${question.ageDays}d)`).join(', ') : '\u2014'}\n`);
  process.stdout.write(`supersede suspects (${report.supersedeSuspects.length}): ${report.supersedeSuspects.length ? report.supersedeSuspects.map((suspect: AdviseReport['supersedeSuspects'][number]) => `${displayText(suspect.older)} -> ${displayText(suspect.newer)} (${suspect.by})`).join(', ') : '\u2014'}\n`);
  process.stdout.write(`near duplicates (${report.nearDuplicates.length}): ${report.nearDuplicates.length ? report.nearDuplicates.map((duplicate: AdviseReport['nearDuplicates'][number]) => `${displayText(duplicate.older)} -> ${displayText(duplicate.newer)} (${duplicate.by})`).join(', ') : '\u2014'}\n`);
  const usage = report.usage, topics = Object.entries(usage.topics);
  process.stdout.write(`usage (${usage.entries.length}): ${usage.entries.length ? usage.entries.map((usageEntry: AdviseReport['usage']['entries'][number]) => `${displayText(usageEntry.id)} (surfaced ${usageEntry.surfaced}, cited ${usageEntry.cited})`).join(', ') : '\u2014'}\n`);
  process.stdout.write(`topics queried (${topics.length}): ${topics.length ? topics.map(([topic, counts]: [string, AdviseReport['usage']['topics'][string]]) => `${displayText(topic)} (${counts.queried} queried, ${counts.noMatch} no-match)`).join(', ') : '\u2014'}\n`);
  section('cold sources under a queried topic', usage.cold.queried);
  section('cold sources never queried', usage.cold.unqueried);
  return EXIT_OK;
}
