import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { recordShort, replayKey } from '../bin/lib/short-checks.ts';
import { shortBlocks } from '../bin/lib/short-lesson.ts';

// A pre-completion-marker ledger and its pair, independent of storeRun.
export function storePair({ vault, subject, html, now }) {
  const name = basename(subject.file, '.html');
  const snippet = `2026-12-21-replay-commands-abcdef01-lesson-${name}`;
  const experiment = `2026-12-21-replay-output-abcdef01-lesson-${name}`;
  const blocks = shortBlocks(html);
  const image = 'sha256:' + 'a'.repeat(64);
  const rows = blocks.slice(1).map(({ command, output }) => [command, 'ok', 0, output ?? '']);
  const bodies = ['# Commands', '# Output\n\n## Setup\n\n`teach replay` ran the commands of `' + subject.file + '` on 2026-12-21 in one new container of the image `golang:1.25` (image id `' + image + '`), with no network.\n' + rows.map(() => 'The block ended with exit status 0. It printed nothing.').join('\n')];
  const paths = {};
  for (const [type, id, body] of [['snippet', snippet, bodies[0]], ['experiment', experiment, bodies[1]]]) {
    mkdirSync(join(vault, type + 's'), { recursive: true });
    paths[type] = join(vault, type + 's', id + '.md');
    writeFileSync(paths[type], `---\ntitle: "Run"\ntype: ${type}\nstatus: active\n---\n${body}\n`);
  }
  const run = createHash('sha256').update(JSON.stringify(['golang:1.25', 'bash', image, false, rows, bodies])).digest('hex');
  recordShort(subject, vault, { event: 'replay', verdict: 'PASS', blocks: replayKey(blocks), network: false, run, snippet, experiment }, now);
  return paths;
}
