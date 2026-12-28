import { readFileSync, writeFileSync } from 'node:fs';
import { CLAIMS_EVENTS, GATE_ACTIONS, VERDICTS } from '../bin/lib/gate-contract.ts';
import { EXIT_FAIL } from '../bin/lib/exit-codes.ts';
import { ITEM_CODE_TEXTS, ITEM_KINDS, NEXT_STEPS, SLOT_STATES, STAGES, STEP_REFUSALS, STEP_STATUSES } from '../bin/lib/research-contract.ts';
import type { ItemCode } from '../bin/lib/research-contract.ts';

type Block = { name: string; render: () => string; markers?: readonly [string, string] };
type FileBlock = Block & { file: string };
const FIRST_ARGUMENT = 2;

function judgeText(name: string, codes: readonly ItemCode[]): string {
  const lines = codes.map(code => {
    const text = ITEM_CODE_TEXTS[code];
    if (text === null) throw new Error(`Missing judge explanation for ${code}`);
    return `- ${text}`;
  });
  const literal = lines.join('\n').replace(/[\\`$]/g, character => '\\' + character);
  return `const ${name} = \`${literal}\``;
}

const choice = (values: readonly string[]) => ({ type: 'string', enum: values });
const integer = { type: 'integer' };
const array = (items: object) => ({ type: 'array', items });
const object = (properties: object, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false });

function clerkSchema(): string {
  const answer = object({
    status: choice(STEP_STATUSES), next: choice(NEXT_STEPS), stage: choice(STAGES), handIns: integer,
    items: array(object({ kind: choice(ITEM_KINDS), index: integer, code: choice(Object.keys(ITEM_CODE_TEXTS)) })),
    slots: array(choice(SLOT_STATES)),
  }, ['status', 'next', 'stage', 'handIns', 'items']);
  const schema = object({ result: choice(['answer', 'refused', 'error']), refusal: choice(STEP_REFUSALS), answer }, ['result']);
  return `const clerkResult = ${JSON.stringify(schema)}`;
}

function gateWords(): string {
  return [
    '| Kind | Word | Meaning |',
    '|---|---|---|',
    ...VERDICTS.map(word => `| Verdict | \`${word}\` | |`),
    ...Object.entries(CLAIMS_EVENTS).map(([kind, word]) => `| Ledger event | \`${word}\` | ${kind} |`),
    ...Object.entries(GATE_ACTIONS).map(([word, meaning]) => `| Action | \`${word}\` | ${meaning} |`),
  ].join('\n');
}

export const GENERATED_BLOCKS: readonly FileBlock[] = [{
  file: 'workflows/research-orchestrate-protected.js',
  name: 'judge-item-codes',
  render: () => [
    judgeText('refusedCodes', ['id-taken', 'quote-not-found', 'citation-mismatch', 'invalid-value', 'error']),
    judgeText('correctionCodes', ['bad-keep', 'bad-replaces', 'unchanged']),
  ].join('\n'),
}, {
  file: 'workflows/research-orchestrate-protected.js',
  name: 'clerk-schema',
  render: clerkSchema,
}, {
  file: 'docs/REFERENCE.md',
  name: 'gate-words',
  markers: ['<!-- <generated gate-words> -->', '<!-- </generated gate-words> -->'],
  render: gateWords,
}];

function markerIndex(lines: readonly string[], marker: string): number {
  const matches = (line: string): boolean => line.replace(/\r?\n$/, '') === marker;
  const index = lines.findIndex(matches);
  if (index === -1 || index !== lines.findLastIndex(matches)) {
    throw new Error(`expected exactly one marker line ${marker}`);
  }
  return index;
}

export function renderBlocks(text: string, blocks: readonly Block[]): string {
  for (const { name, render, markers = [`// <generated ${name}>`, `// </generated ${name}>`] } of blocks) {
    const lines = text.split(/(?<=\n)/);
    const start = markerIndex(lines, markers[0]);
    const end = markerIndex(lines, markers[1]);
    if (start >= end) throw new Error(`markers for ${name} are out of order`);
    const newline = lines[start]?.endsWith('\r\n') ? '\r\n' : '\n';
    const rendered = render();
    const body = rendered ? rendered.replaceAll('\n', newline) + newline : '';
    text = lines.slice(0, start + 1).join('') + body + lines.slice(end).join('');
  }
  return text;
}

function changedBlocks(file: string, text: string, blocks: readonly Block[]) {
  const names: string[] = [];
  for (const block of blocks) {
    try {
      const rendered = renderBlocks(text, [block]);
      if (rendered !== text) names.push(block.name);
      text = rendered;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${file}: ${block.name}: ${message}`, { cause: error });
    }
  }
  return { file, text, names };
}

export function main(args = process.argv.slice(FIRST_ARGUMENT)): void {
  const write = args.length === 1 && args[0] === '--write';
  if (args.length && !write) {
    console.error('Usage: node scripts/generated-blocks.mjs [--write]');
    process.exitCode = EXIT_FAIL;
    return;
  }
  try {
    const changes = [...Map.groupBy(GENERATED_BLOCKS, block => block.file)].map(([file, blocks]) => {
      const text = readFileSync(file, 'utf8');
      return changedBlocks(file, text, blocks);
    });
    for (const { file, text, names } of changes) {
      if (!names.length) continue;
      if (write) writeFileSync(file, text, 'utf8');
      else {
        for (const name of names) console.error(`${file}: ${name} drift. Run node scripts/generated-blocks.mjs --write`);
        process.exitCode = EXIT_FAIL;
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = EXIT_FAIL;
  }
}
