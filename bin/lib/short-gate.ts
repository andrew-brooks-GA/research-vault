import type { GateFormatProvider, GateRange, GateUnit } from './gate-contract.ts';
import { repeatedUnitName, slugOf } from './gate-markdown.ts';
import type { MarkdownUnit } from './gate-markdown.ts';
import { isShortPage, shortSteps } from './short-lesson.ts';
import type { ShortStep } from './short-lesson.ts';

export { isShortPage };

type NamedStep = ShortStep & { unit: string };

// A short page's steps under the name of a heading section, `sec:<slug of the step's heading>`, which the reviewer
// finds by the line range on its `unit` line; a repeated name gets one more `#`, as in mdUnits.
const REST_UNIT = 'rest';
function stepUnits(html: string): NamedStep[] {
  const unitCounts = new Map<string, number>();
  return shortSteps(html).map((step: ShortStep) => {
    return { ...step, unit: repeatedUnitName(`sec:${slugOf(step.heading)}`, unitCounts) };
  });
}

// A step is hashed with its place among the steps and what the steps before it hold that it builds on (shortSteps), so
// a changed command or definition reopens the steps after it. `rest` holds every byte outside the steps.
export const shortProvider: GateFormatProvider = ({ text: html, page }) => {
  if (!page || !isShortPage(page)) return undefined;
  const steps = stepUnits(html);
  if (!steps.length) return undefined;
  let rest = '', offset = 0;
  const units = steps.map(({ unit, start, end, premises }: NamedStep, place: number): GateUnit => {
    rest += html.slice(offset, start) + '\0';
    offset = end;
    return { id: unit, hashInput: JSON.stringify([place, premises, html.slice(start, end)]), invalidatesExactPass: 'never' };
  });
  units.push({ id: REST_UNIT, hashInput: 'rest\0' + rest + html.slice(offset), invalidatesExactPass: 'never' });
  const ranges = stepRanges(html, steps).map((range: MarkdownUnit): GateRange => range.unit === REST_UNIT ? { ...range, skippedWhenUncited: true } : range);
  return { units, ranges };
};

// The line ranges of a short page's units: one for each step, and one for each stretch of `rest` that is not blank.
function stepRanges(html: string, steps: readonly NamedStep[]): MarkdownUnit[] {
  const lineAt = (offset: number) => html.slice(0, offset).split('\n').length;
  const ranges: MarkdownUnit[] = [];
  const addRest = (from: number, to: number) => {
    const between = html.slice(from, to);
    if (between.trim()) ranges.push({ unit: REST_UNIT, start: lineAt(from + between.search(/\S/)), end: lineAt(from + between.trimEnd().length) });
  };
  let offset = 0;
  for (const { unit, start, end } of steps) {
    addRest(offset, start);
    ranges.push({ unit, start: lineAt(start), end: lineAt(end) });
    offset = end;
  }
  if (steps.length) addRest(offset, html.length);
  return ranges;
}
