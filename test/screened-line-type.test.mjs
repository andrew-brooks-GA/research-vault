import { guardType, typeQualifier } from './guard-type-helper.mjs';

const fixtures = [
  ['rejects a direct predicate', 'function isLine(x: unknown): x is ScreenedLine { return true; }', 'predicate'],
  ['rejects a predicate with an inline import', 'function isLine(x: unknown): x is import("screen").ScreenedLine { return true; }', 'predicate'],
  ['rejects a predicate qualified by a namespace', 'function isLine(x: unknown): x is screen.ScreenedLine { return true; }', 'predicate'],
  ['rejects a predicate split over lines', 'function isLine(x: unknown): x\n  is\n  ScreenedLine { return true; }', 'predicate'],
  ['rejects an arrow function predicate', 'const isLine = (x: unknown): x is ScreenedLine => true;', 'predicate'],
  ['rejects a predicate using the screen return type', 'function isLine(x: unknown): x is ReturnType<typeof screenText> { return true; }', 'predicate'],
  ['rejects a predicate spelling out the brand', 'function isLine(x: unknown): x is string & { readonly screenedLineBrand: never } { return true; }', 'brand'],
  ['rejects the brand name even in a string', 'const key = "screenedLineBrand";', 'brand'],
  ['rejects a direct alias', 'type L = ScreenedLine;', 'alias'],
  ['rejects a union alias', 'type L = ScreenedLine | null;', 'alias'],
  ['rejects an intersection alias', 'type L = { extra: string } & ScreenedLine;', 'alias'],
  ['rejects a generic default on an alias', 'type L<T = ScreenedLine> = T;', 'alias'],
  ['rejects an alias using the screen return type', 'type L = ReturnType<typeof screenText>;', 'alias'],
  ['rejects a method return type after an object alias property', 'type L = { input: string\n  get(): ScreenedLine };', 'alias'],
  ['rejects renaming ScreenedLine on import', 'import type { ScreenedLine as L } from "screen";', 'rename'],
  ['rejects renaming an inline type import', 'import { type ScreenedLine as L } from "screen";', 'rename'],
  ['rejects renaming screenText on import', 'import { screenText as screen } from "screen";', 'rename'],
  ['rejects renaming screenText on export', 'export { screenText as screen } from "screen";', 'rename'],
  ['rejects an as assertion', 'const line = value as ScreenedLine;', 'assertion'],
  ['rejects an as assertion qualified by a namespace', 'const line = value as screen.ScreenedLine;', 'assertion'],
  ['allows importing the type', 'import type { ScreenedLine } from "screen";', null],
  ['allows a parameter type', 'function use(line: ScreenedLine): void {}', null],
  ['allows an object alias property type', 'type Box = { line: ScreenedLine };', null],
  ['allows an array type argument', 'function use(lines: Array<ScreenedLine>): void {}', null],
  ['allows a nullable return type', 'function pick(): ScreenedLine | null { return null; }', null],
  ['ignores predicates and assertions in comments', '// : x is ScreenedLine; value as ScreenedLine', null],
  ['ignores predicates and assertions in strings', 'const text = ": x is ScreenedLine; value as ScreenedLine";', null],
];

// Source-scan guard: confines written ScreenedLine predicates, aliases, renames, as assertions
// and brand text to the screen module, checks renames of screenText and requires one private
// predicate. The scan follows names, not types. Review covers forms it does not see, including
// generic predicates, overloads, indexed access through a type carrying ScreenedLine and
// readonly array assertions. A `satisfies` expression also falls outside the scan.
guardType({
  ownerFile: 'bin/lib/screen.ts',
  ownerName: 'screen module',
  typeName: 'ScreenedLine',
  watchedTypes: new RegExp(String.raw`(?<![\w$])(?:ScreenedLine|typeof\s+${typeQualifier.source}screenText)(?![\w$])`),
  watchedRenames: /(?<![\w$])(?:ScreenedLine|screenText)/,
  brand: 'screenedLineBrand',
  privatePredicate: 'isScreenedLine',
  predicateSignature: /\bfunction\s+isScreenedLine\s*\([^)]*\)\s*:\s*text\s+is\s+ScreenedLine\b/,
  assertionTarget: String.raw`${typeQualifier.source}ScreenedLine(?![\w$])`,
  checkOwnerAssertions: false,
}, fixtures);
