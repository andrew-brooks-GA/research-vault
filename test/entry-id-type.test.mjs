import { guardType, typeQualifier } from './guard-type-helper.mjs';

const fixtures = [
  ['rejects a direct predicate', 'function isId(x: unknown): x is EntryId { return true; }', 'predicate'],
  ['rejects a predicate with an inline import', 'function isId(x: unknown): x is import("ids").EntryId { return true; }', 'predicate'],
  ['rejects a predicate qualified by a namespace', 'function isId(x: unknown): x is ids.EntryId { return true; }', 'predicate'],
  ['rejects a predicate split over lines', 'function isId(x: unknown): x\n  is\n  EntryId { return true; }', 'predicate'],
  ['rejects an arrow function predicate', 'const isId = (x: unknown): x is EntryId => true;', 'predicate'],
  ['rejects a predicate using the validator return type', 'function isId(x: unknown): x is NonNullable<ReturnType<typeof entryIdOrNull>> { return true; }', 'predicate'],
  ['rejects a predicate spelling out the brand', 'function isId(x: unknown): x is string & { readonly entryIdBrand: never } { return true; }', 'brand'],
  ['rejects the brand name even in a string', 'const key = "entryIdBrand";', 'brand'],
  ['rejects a direct alias', 'type I = EntryId;', 'alias'],
  ['rejects a union alias', 'type I = EntryId | null;', 'alias'],
  ['rejects an intersection alias', 'type I = { extra: string } & EntryId;', 'alias'],
  ['rejects a generic default on an alias', 'type I<T = EntryId> = T;', 'alias'],
  ['rejects an alias using the validator return type', 'type I = NonNullable<ReturnType<typeof entryIdOrNull>>;', 'alias'],
  ['rejects a method return type after an object alias property', 'type I = { input: string\n  get(): EntryId };', 'alias'],
  ['rejects renaming EntryId on import', 'import type { EntryId as I } from "ids";', 'rename'],
  ['rejects renaming an inline type import', 'import { type EntryId as I } from "ids";', 'rename'],
  ['rejects renaming entryIdOrNull on import', 'import { entryIdOrNull as validate } from "ids";', 'rename'],
  ['rejects renaming entryIdOrNull on export', 'export { entryIdOrNull as validate } from "ids";', 'rename'],
  ['rejects an as assertion', 'const id = value as EntryId;', 'assertion'],
  ['rejects an as assertion qualified by a namespace', 'const id = value as ids.EntryId;', 'assertion'],
  ['allows importing the type', 'import type { EntryId } from "ids";', null],
  ['allows a parameter type', 'function use(id: EntryId): void {}', null],
  ['allows an object alias property type', 'type Box = { id: EntryId };', null],
  ['allows an array type argument', 'function use(ids: Array<EntryId>): void {}', null],
  ['allows a nullable return type', 'function pick(): EntryId | null { return null; }', null],
  ['ignores predicates and assertions in comments', '// : x is EntryId; value as EntryId', null],
  ['ignores predicates and assertions in strings', 'const text = ": x is EntryId; value as EntryId";', null],
];

// Source-scan guard: confines written EntryId predicates, aliases, renames, as assertions
// and brand text to ids.ts and checks for one private predicate. It also checks renames of
// entryIdOrNull. The scan follows names, not types. Review covers forms it does not see,
// such as generic predicates, overloads and indexed access through the result of prepareEntry.
// npm run lint rejects angle-bracket assertions.
guardType({
  ownerFile: 'bin/lib/ids.ts',
  ownerName: 'ids module',
  typeName: 'EntryId',
  watchedTypes: new RegExp(String.raw`(?<![\w$])(?:EntryId|typeof\s+${typeQualifier.source}entryIdOrNull)(?![\w$])`),
  watchedRenames: /(?<![\w$])(?:EntryId|entryIdOrNull)/,
  brand: 'entryIdBrand',
  privatePredicate: 'isValidatedEntryId',
  predicateSignature: /\bfunction\s+isValidatedEntryId\s*\([^)]*\)\s*:\s*id\s+is\s+EntryId\b/,
  assertionTarget: String.raw`${typeQualifier.source}EntryId(?![\w$])`,
  checkOwnerAssertions: false,
}, fixtures);
