import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardType, hasTypeAlias, listTrackedFiles, readCode, readSource } from './guard-type-helper.mjs';

// Source-scan guard: fails when a code file under bin/, hooks/, mcp/ or scripts/ other than manifest.ts and packet.ts writes the name writeFolderManifest; a string or computed key is not seen.
function checkFolderManifestWriter() {
  const folderWriter = /(?<![\w$])writeFolderManifest(?![\w$])/;
  assert.match(readCode('import { writeFolderManifest } from "manifest";'), folderWriter);
  assert.match(readCode('manifest.writeFolderManifest(folder, contents);'), folderWriter);
  assert.doesNotMatch(readCode('// writeFolderManifest(folder, contents);'), folderWriter);
  assert.doesNotMatch(readCode('const name = "writeFolderManifest";'), folderWriter);

  const allowed = new Set(['bin/lib/manifest.ts', 'bin/lib/packet.ts']);
  const findings = listTrackedFiles('bin/', 'hooks/', 'mcp/', 'scripts/')
    .filter((file) => (/\.[cm]?[jt]s$/.test(file) || file === 'bin/research-vault')
      && !allowed.has(file) && folderWriter.test(readCode(readSource(file))));
  assert.deepEqual(findings, [], 'writeFolderManifest named outside the manifest and packet modules');
}

const writerLockFile = 'bin/lib/writer-lock.ts';
const heldAlias = 'export type HeldVault = VaultRoot & { readonly heldVaultBrand: never };';
const allowedAliases = [{ file: writerLockFile, line: heldAlias }];
const watchedTypes = /(?<![\w$])(?:VaultRoot|VaultResolution|resolveVault)(?![\w$])/;

test('the allowed alias is that one line in that one file', () => {
  assert.equal(hasTypeAlias(writerLockFile, heldAlias, watchedTypes, allowedAliases), false);
  assert.equal(hasTypeAlias('other', heldAlias, watchedTypes, allowedAliases), true);
  assert.equal(hasTypeAlias(writerLockFile, 'type Forged = VaultRoot;', watchedTypes, allowedAliases), true);
});
const fixtures = [
  ['rejects a direct predicate', 'function isRoot(x: unknown): x is VaultRoot { return true; }', 'predicate'],
  ['rejects a predicate with an inline import', 'function isRoot(x: unknown): x is import("resolver").VaultRoot { return true; }', 'predicate'],
  ['rejects a predicate qualified by a namespace', 'function isRoot(x: unknown): x is resolver.VaultRoot { return true; }', 'predicate'],
  ['rejects a predicate split over lines', 'function isRoot(x: unknown): x\n  is\n  VaultRoot { return true; }', 'predicate'],
  ['rejects an arrow function predicate', 'const isRoot = (x: unknown): x is VaultRoot => true;', 'predicate'],
  ['rejects a predicate using the resolution path type', "function isRoot(x: unknown): x is VaultResolution['path'] { return true; }", 'predicate'],
  ['rejects a predicate using the resolver return type', "function isRoot(x: unknown): x is ReturnType<typeof resolveVault>['path'] { return true; }", 'predicate'],
  ['rejects a predicate spelling out the brand', 'function isRoot(x: unknown): x is string & { readonly vaultRootBrand: never } { return true; }', 'brand'],
  ['rejects the brand name even in a string', 'const key = "vaultRootBrand";', 'brand'],
  ['rejects a direct alias', 'type V = VaultRoot;', 'alias'],
  ['rejects a union alias', 'type V = string | VaultRoot;', 'alias'],
  ['rejects an intersection alias', 'type V = { extra: string } & VaultRoot;', 'alias'],
  ['rejects an indexed access alias', "type V = VaultResolution['path'];", 'alias'],
  ['rejects a generic default on an alias', 'type V<T = VaultRoot> = T;', 'alias'],
  ['rejects an alias to the resolution type', 'type V = VaultResolution;', 'alias'],
  ['rejects an alias using the resolver return type', "type V = ReturnType<typeof resolveVault>['path'];", 'alias'],
  ['rejects a method return type after an object alias property', 'type V = { root: string\n  get(): VaultRoot };', 'alias'],
  ['rejects renaming VaultRoot on import', 'import type { VaultRoot as V } from "resolver";', 'rename'],
  ['rejects renaming VaultResolution on import', 'import { type VaultResolution as V } from "resolver";', 'rename'],
  ['rejects renaming resolveVault on export', 'export { resolveVault as getRoot } from "resolver";', 'rename'],
  ['rejects an as assertion', 'const root = value as VaultRoot;', 'assertion'],
  ['allows a parameter type', 'function use(root: VaultRoot): void {}', null],
  ['allows a return type', 'function getRoot(): VaultRoot { return root; }', null],
  ['allows an array type argument', 'function use(roots: Array<VaultRoot>): void {}', null],
  ['allows a promise return type', 'function getRoot(): Promise<VaultRoot> { return promise; }', null],
  ['allows a map value type', 'function use(roots: Map<string, VaultRoot>): void {}', null],
  ['allows an interface property type', 'interface Box { root: VaultRoot }', null],
  ['allows an object alias property type', 'type Box = { root: VaultRoot };', null],
  ['ignores predicates and assertions in comments', '// : x is VaultRoot; value as VaultRoot', null],
  ['ignores predicates and assertions in strings', 'const text = ": x is VaultRoot; value as VaultRoot";', null],
];

// Source-scan guard: checks written predicates, aliases, renames, as assertions and brand text.
// npm run lint rejects angle-bracket assertions. The compiler still permits generic predicates
// instantiated with VaultRoot, overloads and array covariance. Review covers the remaining forms.
guardType({
  allowedAliases,
  ownerFile: 'bin/lib/resolve.ts',
  ownerName: 'resolver',
  typeName: 'VaultRoot',
  watchedTypes,
  brand: 'vaultRootBrand',
  privatePredicate: 'isVaultPath',
  predicateSignature: /\bfunction\s+isVaultPath\s*\([^)]*\)\s*:\s*value\s+is\s+VaultRoot\b/,
  checkAsyncExport: false,
  extraScan: {
    name: 'source scan: only manifest.ts and packet.ts name writeFolderManifest',
    run: checkFolderManifestWriter,
  },
}, fixtures);
