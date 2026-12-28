import { compareText } from '../lib/ordering.ts';
import { buildManifest, danglingEdges } from '../lib/manifest.ts';
import { publishManifest, snapshotManifest } from '../lib/manifest-stamp.ts';
import { resolveVault } from '../lib/resolve.ts';
import { screenText } from '../lib/screen.ts';
import { textValue } from '../lib/escape.ts';
import type { parseArgs } from '../lib/args.ts';
import { EXIT_OK } from '../lib/exit-codes.ts';
import { JSON_INDENT } from '../lib/units.ts';
import { reportWriteRefusal, writeToVault } from '../lib/writer-lock.ts';
import type { HeldVault } from '../lib/writer-lock.ts';

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
  const outcome = args.rebuild
    ? await writeToVault(vaultPath, 'manifest', held => rebuild(held, now), { now })
    : { result: buildManifest(vaultPath, now) };
  if ('refused' in outcome && outcome.refused) return reportWriteRefusal('manifest', outcome.refused);
  const manifest = outcome.result;
  // `--topics` takes no value here (a boolean in manifest's table, args.ts; capture --topics takes a list).
  // The vocabulary search sees by default: no superseded. Each topic passes screenText (S-11).
  if (args.topics === true) {
    const counts = new Map<string, number>();
    for (const entry of manifest.entries) if (entry.status !== 'superseded') for (const rawTopic of entry.topics) {
      const topic = textValue(rawTopic);
      counts.set(topic, (counts.get(topic) ?? 0) + 1);
    }
    process.stdout.write([...counts].sort(([leftTopic]: [string, number], [rightTopic]: [string, number]) => compareText(leftTopic, rightTopic)).map(([topic, count]: [string, number]) => `${screenText(topic)} ${count}\n`).join(''));
  } else if (!args.rebuild) process.stdout.write(JSON.stringify(manifest, null, JSON_INDENT) + '\n');
  return EXIT_OK;
}

function rebuild(vault: HeldVault, now: Date) {
  const snapshot = snapshotManifest(vault, now);
  const { manifest } = snapshot;
  const dangling = danglingEdges(manifest);
  // Ids from file names and entry fields pass screenText (S-11): one line per edge. The JSON is data.
  if (dangling.length) process.stderr.write([`manifest: ${dangling.length} dangling edge(s)`, ...dangling.map((edge: ReturnType<typeof danglingEdges>[number]) => `  ${screenText(edge.from)} --${edge.rel}--> ${screenText(edge.to)}`)].join('\n') + '\n');
  publishManifest(vault, snapshot);
  process.stdout.write(`manifest: ${manifest.entries.length} entries\n`);
  return manifest;
}
