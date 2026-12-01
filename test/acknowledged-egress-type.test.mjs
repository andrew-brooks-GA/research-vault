import { guardType, typeQualifier } from './guard-type-helper.mjs';

// Split fixture imports so the dependency scan does not count them as test-file imports.
const embedTextsImport = 'import { embedTexts } from ' + '"./embed.ts";';
const fixtures = [
  ['rejects a direct predicate', 'function isEgress(x: unknown): x is AcknowledgedEgress { return true; }', 'predicate'],
  ['rejects a predicate with an inline import', 'function isEgress(x: unknown): x is import("embed").AcknowledgedEgress { return true; }', 'predicate'],
  ['rejects a predicate qualified by a namespace', 'function isEgress(x: unknown): x is embeddingModule.AcknowledgedEgress { return true; }', 'predicate'],
  ['rejects a predicate split over lines', 'function isEgress(x: unknown): x\n  is\n  AcknowledgedEgress { return true; }', 'predicate'],
  ['rejects an arrow function predicate', 'const isEgress = (x: unknown): x is AcknowledgedEgress => true;', 'predicate'],
  ['rejects a predicate using the gate result cfg type', "function isEgress(x: unknown): x is GateResult['cfg'] { return true; }", 'predicate'],
  ['rejects a predicate using the gate return type', "function isEgress(x: unknown): x is ReturnType<typeof embeddingGate>['cfg'] { return true; }", 'predicate'],
  ['rejects a predicate using the embedTexts parameter type', `${embedTextsImport}\nexport function f(x: { url: string }): x is Parameters<typeof embedTexts>[0] { return true; }`, 'predicate'],
  ['rejects a predicate spelling out the brand', 'function isEgress(x: unknown): x is { url: string } & { readonly acknowledgedEgressBrand: never } { return true; }', 'brand'],
  ['rejects the brand name even in a string', 'const key = "acknowledgedEgressBrand";', 'brand'],
  ['rejects a direct alias', 'type E = AcknowledgedEgress;', 'alias'],
  ['rejects a union alias', 'type E = string | AcknowledgedEgress;', 'alias'],
  ['rejects an intersection alias', 'type E = { extra: string } & AcknowledgedEgress;', 'alias'],
  ['rejects an indexed access alias', "type E = GateResult['cfg'];", 'alias'],
  ['rejects a generic default on an alias', 'type E<T = AcknowledgedEgress> = T;', 'alias'],
  ['rejects an alias to the gate result type', 'type E = GateResult;', 'alias'],
  ['rejects an alias using the gate return type', "type E = ReturnType<typeof embeddingGate>['cfg'];", 'alias'],
  ['rejects an alias using the embedTexts parameter type', 'type V = Parameters<typeof embedTexts>[0];', 'alias'],
  ['rejects a method return type after an object alias property', 'type E = { url: string\n  get(): AcknowledgedEgress };', 'alias'],
  ['rejects renaming AcknowledgedEgress on import', 'import type { AcknowledgedEgress as E } from "embed";', 'rename'],
  ['rejects renaming an inline type import', 'import { type AcknowledgedEgress as E } from "embed";', 'rename'],
  ['rejects renaming embeddingGate on export', 'export { embeddingGate as getEgress } from "embed";', 'rename'],
  ['rejects renaming embedTexts on import', 'import { embedTexts as e } from ' + '"./embed.ts";', 'rename'],
  ['rejects an as assertion', 'const cfg = value as AcknowledgedEgress;', 'assertion'],
  ['allows a parameter type', 'function use(cfg: AcknowledgedEgress): void {}', null],
  ['allows a return type', 'function getEgress(): AcknowledgedEgress { return cfg; }', null],
  ['allows an array type argument', 'function use(settings: Array<AcknowledgedEgress>): void {}', null],
  ['allows a promise return type', 'function getEgress(): Promise<AcknowledgedEgress> { return promise; }', null],
  ['allows a map value type', 'function use(settings: Map<string, AcknowledgedEgress>): void {}', null],
  ['allows an interface property type', 'interface Box { cfg: AcknowledgedEgress }', null],
  ['allows an object alias property type', 'type Box = { cfg: AcknowledgedEgress };', null],
  ['allows exporting embedTexts through a value binding', `${embedTextsImport} export const g = embedTexts;`, null],
  ['allows calling embedTexts after a semicolon-free type alias', `${embedTextsImport}\ntype V = string\nawait embedTexts(cfg, ["text"]);`, null],
  ['ignores predicates and assertions in comments', '// : x is AcknowledgedEgress; value as AcknowledgedEgress', null],
  ['ignores predicates and assertions in strings', 'const text = ": x is AcknowledgedEgress; value as AcknowledgedEgress";', null],
];

// Source-scan guard: confines written AcknowledgedEgress predicates, aliases, renames,
// as assertions and brand text in tracked TypeScript. npm run lint rejects angle-bracket
// assertions. The scan follows names. Generic predicates, overloads, array covariance, and
// indexed access or `typeof` through any value, function or container carrying the type
// escape it. Review covers the remaining forms, including spread copies that retain the
// object brand after changing the url.
const egressNames = /(?<![\w$])(?:AcknowledgedEgress|GateResult|embeddingGate)(?![\w$])/;
const embedTextsType = new RegExp(String.raw`(?<![\w$])typeof\s+${typeQualifier.source}embedTexts(?![\w$])`);
guardType({
  ownerFile: 'bin/lib/embed.ts',
  ownerName: 'embedding module',
  typeName: 'AcknowledgedEgress',
  watchedTypes: new RegExp(`(?:${egressNames.source}|${embedTextsType.source})`),
  watchedRenames: new RegExp(String.raw`${egressNames.source}|(?<![\w$])embedTexts`),
  brand: 'acknowledgedEgressBrand',
  privatePredicate: 'isAcknowledged',
  predicateSignature: /\bfunction\s+isAcknowledged\s*\([^)]*\)\s*:\s*_cfg\s+is\s+AcknowledgedEgress\b/,
}, fixtures);
