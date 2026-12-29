// The import graph misses import() with a non-string-literal argument,
// createRequire, import.meta.resolve and .cjs files. Its builder,
// scripts/deps.mjs, does not scan its own imports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { posix } from 'node:path';
import { build, context, isCodeFile } from '../scripts/deps.ts';
import { javascriptFiles } from './launcher-paths.mjs';

const inGraph = (file) => /^(?:bin|hooks|mcp|scripts)\//.test(file) && isCodeFile(file);
const { nodes, edges } = build(context());
const graphImports = (edges) => edges.filter(({ kind, from, to }) =>
  kind === 'import' && inGraph(from) && !to.startsWith('node:'));
const imports = graphImports(edges);
const isLib = (file) => file.startsWith('bin/lib/');
const isCommand = (file) => file.startsWith('bin/commands/');
const isOtherBinFile = (file) => file.startsWith('bin/') && !isLib(file) && !isCommand(file);
const isHook = (file) => file.startsWith('hooks/');
const isMcp = (file) => file.startsWith('mcp/');
const isScript = (file) => file.startsWith('scripts/');

const teachingFiles = new Set([
  'bin/lib/brand.ts',
  'bin/lib/cast.ts',
  'bin/lib/fit-store.ts',
  'bin/lib/fit.ts',
  'bin/lib/labs.ts',
  'bin/lib/lesson-format.ts',
  'bin/lib/lesson.ts',
  'bin/lib/rubric.ts',
  'bin/lib/serve-file.ts',
  'bin/lib/short-advice.ts',
  'bin/lib/short-checks.ts',
  'bin/lib/short-course.ts',
  'bin/lib/short-lesson.ts',
  'bin/lib/short-reader.ts',
  'bin/lib/short-replay.ts',
  'bin/lib/short-run.ts',
  'bin/lib/task-requirements.ts',
  'bin/lib/task.ts',
  'bin/lib/teach-export.ts',
  'bin/lib/teach-pages.ts',
  'bin/lib/teach-server.ts',
  'bin/lib/teach.ts',
  'bin/lib/lesson-gate.ts',
  'bin/lib/short-gate.ts',
  'bin/lib/teach-gate.ts',
]);

function exampleCycle(start, group, outgoing) {
  // Breadth-first search finds the shortest cycle through the first file.
  const previous = new Map([[start, null]]);
  for (const [file] of previous) {
    for (const { to } of outgoing.get(file) ?? []) {
      if (to === start) {
        const path = [start];
        for (let step = file; step !== null; step = previous.get(step)) path.push(step);
        return path.reverse().join(' -> ');
      }
      if (group.has(to) && !previous.has(to)) previous.set(to, file);
    }
  }
}

function cyclicImportGroups() {
  const edges = imports.filter(({ to }) => inGraph(to));
  const outgoing = Map.groupBy(edges, ({ from }) => from);
  const incoming = Map.groupBy(edges, ({ to }) => to);
  const visited = new Set();
  const finishOrder = [];

  // Kosaraju's first pass records when each file's outgoing search is done.
  for (const start of outgoing.keys()) {
    const pending = [[start, false]];
    while (pending.length) {
      const [file, expanded] = pending.pop();
      if (expanded) finishOrder.push(file);
      else if (!visited.has(file)) {
        visited.add(file);
        pending.push([file, true]);
        for (const { to } of outgoing.get(file) ?? []) {
          if (!visited.has(to)) pending.push([to, false]);
        }
      }
    }
  }

  // In reverse finish order, each search along incoming edges finds one component.
  visited.clear();
  const groups = [];
  for (const start of finishOrder.reverse()) {
    if (visited.has(start)) continue;
    visited.add(start);
    const group = new Set([start]);
    for (const file of group) {
      for (const { from } of incoming.get(file) ?? []) {
        if (!visited.has(from)) {
          visited.add(from);
          group.add(from);
        }
      }
    }
    if (group.size > 1 || (outgoing.get(start) ?? []).some(({ to }) => to === start)) {
      const files = [...group].sort();
      groups.push([files.join(', '), '  Example cycle: ' + exampleCycle(files[0], group, outgoing)].join('\n'));
    }
  }
  return groups.sort();
}

function forbiddenImports(source, allowed, list = imports) {
  return list.filter(({ from, to }) => source(from) && !allowed(to, from))
    .map(({ from, to }) => `${from} -> ${to}`).sort();
}

function teachingImportChains(list, teaching) {
  const incoming = Map.groupBy(list, ({ to }) => to);
  // Walking incoming edges from all teaching files finds each importer's shortest chain.
  const next = new Map([...teaching].map((file) => [file, null]));
  for (const file of next.keys()) {
    for (const { from } of incoming.get(file) ?? []) {
      if (!next.has(from)) next.set(from, file);
    }
  }

  const chains = [];
  for (const file of next.keys()) {
    if (!isLib(file) || teaching.has(file)) continue;
    const chain = [];
    for (let step = file; step !== null; step = next.get(step)) chain.push(step);
    chains.push(chain.join(' -> '));
  }
  return chains.sort();
}

const libraryViolations = (list) => forbiddenImports(isLib, (to) => isLib(to) || to === 'skills/research-teach/assets/quiz.js', list);
const launcherImport = (to, from) => javascriptFiles.get(from) === to;
const entryImport = (to, from) => isLib(to) || launcherImport(to, from);
const hookViolations = (list) => forbiddenImports(isHook, entryImport, list);
const mcpViolations = (list) => forbiddenImports(isMcp, entryImport, list);
const otherBinViolations = (list) => forbiddenImports(isOtherBinFile, (to, from) => isLib(to) || isCommand(to) || launcherImport(to, from)
  || (from === 'bin/research-vault.ts' && to === 'bin/command-registry.ts'), list);
const processGroupImport = (to, from) => to === 'scripts/process-group.mjs'
  && (from === 'scripts/check.mjs' || from === 'scripts/run-tests.mjs');
const scriptViolations = (list) => forbiddenImports(isScript, (to, from) => isLib(to) || to === 'test/helpers.mjs'
  || launcherImport(to, from) || processGroupImport(to, from), list);

test('imports among code files in bin, hooks, mcp and scripts are acyclic', () => {
  const groups = cyclicImportGroups();
  if (groups.length) assert.fail(['Cyclic import groups:', ...groups].join('\n'));
});

// The gate spec's D15 table orders imports between its modules, including type-only imports.
test('gate modules import only from earlier rows of the gate module table', () => {
  const rows = [
    ['gate-contract'],
    ['gate-work'],
    ['gate-format', 'gate-markdown'],
    ['gate-ledger'],
    ['gate-evidence'],
    ['evidence-size'],
    ['gate-reply'],
    ['gate-decision'],
    ['gate-state'],
    ['gate-round'],
    ['gate-next'],
    ['gate-files'],
    ['gate-render'],
    ['gate-record'],
    ['reply-transcript'],
    ['gate'],
  ];
  const rowOf = new Map(rows.flatMap((names, row) => names.map(name => [`bin/lib/${name}.ts`, row])));
  const violations = forbiddenImports(from => rowOf.has(from), (to, from) =>
    !rowOf.has(to) || rowOf.get(to) < rowOf.get(from));
  assert.equal(violations.length, 0, ['Forbidden gate imports:', ...violations].join('\n'));
});

test('library code imports only library code and the browser quiz', () => {
  const violations = libraryViolations(imports);
  assert.equal(violations.length, 0, ['Forbidden library imports:', ...violations].join('\n'));
});

test('the library rule reports a TypeScript import of a command', () => {
  const imports = graphImports([{ kind: 'import', from: "bin/lib/x.ts", to: "bin/commands/y.ts" }]);
  assert.deepEqual(libraryViolations(imports), ["bin/lib/x.ts -> bin/commands/y.ts"]);
});

test('core library files cannot reach teaching files through imports', () => {
  const chains = teachingImportChains(imports, teachingFiles);
  assert.equal(chains.length, 0, ['Core imports reaching teaching files:', ...chains].join('\n'));
});

test('the teaching rule reports one shortest chain per core importer', () => {
  const imports = graphImports([
    { kind: 'import', from: "bin/lib/entry.ts", to: "bin/lib/indirect.ts" },
    { kind: 'import', from: "bin/lib/indirect.ts", to: "bin/lib/bridge.ts" },
    { kind: 'import', from: "bin/lib/entry.ts", to: "bin/lib/bridge.ts" },
    { kind: 'import', from: "bin/lib/bridge.ts", to: 'bin/lib/fit-store.ts' },
    { kind: 'import', from: 'bin/lib/fit-store.ts', to: 'bin/lib/lesson.ts' },
    { kind: 'import', from: "bin/commands/fixture.ts", to: 'bin/lib/fit-store.ts' },
  ]);
  const teaching = new Set(['bin/lib/fit-store.ts', 'bin/lib/lesson.ts']);
  assert.deepEqual(teachingImportChains(imports, teaching), [
    "bin/lib/bridge.ts -> bin/lib/fit-store.ts",
    "bin/lib/entry.ts -> bin/lib/bridge.ts -> bin/lib/fit-store.ts",
    "bin/lib/indirect.ts -> bin/lib/bridge.ts -> bin/lib/fit-store.ts",
  ]);
});

// Guard against stale list entries after a teaching file is renamed or deleted.
test('every listed teaching file exists in the dependency graph', () => {
  const missing = [...teachingFiles].filter((file) => !nodes.has(file)).sort();
  assert.equal(missing.length, 0, ['Listed teaching files missing from the graph:', ...missing].join('\n'));
});

// Guard against new teaching files with the recognized prefixes being left off the list.
test('every library file with a teaching prefix is listed', () => {
  const teachingPrefix = /^(?:teach|lesson|short-|fit|labs|rubric|task|serve|brand|cast)/;
  const unlisted = [...nodes].filter((file) => isLib(file) && isCodeFile(file)
    && teachingPrefix.test(posix.basename(file)) && !teachingFiles.has(file)).sort();
  assert.equal(unlisted.length, 0, ['Teaching files missing from the list:', ...unlisted].join('\n'));
});

test('the layering rules receive no imports from declaration files', () => {
  const imports = graphImports([{ kind: 'import', from: "bin/lib/x.d.ts", to: "bin/commands/y.ts" }]);
  assert.deepEqual(imports, []);
});

test('commands import only library code', () => {
  const violations = forbiddenImports(isCommand, isLib);
  assert.equal(violations.length, 0, ['Forbidden command imports:', ...violations].join('\n'));
});

test('hooks import only library code', () => {
  const violations = hookViolations(imports);
  assert.equal(violations.length, 0, ['Forbidden hook imports:', ...violations].join('\n'));
});

test('the hook layering rule allows a launcher to import its own TypeScript source', () => {
  const imports = graphImports([{ kind: 'import', from: 'hooks/pre-web.mjs', to: "hooks/pre-web.ts" }]);
  assert.deepEqual(hookViolations(imports), []);
});

test('the hook layering rule rejects a launcher importing a different hook TypeScript source', () => {
  const imports = graphImports([{ kind: 'import', from: 'hooks/pre-web.mjs', to: "hooks/stop-gate.ts" }]);
  assert.deepEqual(hookViolations(imports), ["hooks/pre-web.mjs -> hooks/stop-gate.ts"]);
});

test('MCP entries import only library code and their own launcher source', () => {
  const violations = mcpViolations(imports);
  assert.equal(violations.length, 0, ['Forbidden MCP imports:', ...violations].join('\n'));
});

test('the MCP layering rule reports a fixture entry importing a command', () => {
  const imports = graphImports([{ kind: 'import', from: "mcp/fixture.ts", to: "bin/commands/y.ts" }]);
  assert.deepEqual(mcpViolations(imports), ["mcp/fixture.ts -> bin/commands/y.ts"]);
});

test('bin code imports only library code, commands and its CLI entry dependencies', () => {
  const violations = otherBinViolations(imports);
  assert.equal(violations.length, 0, ['Forbidden imports from outside bin/lib and bin/commands:', ...violations].join('\n'));
});

test('the bin entry layering rule allows a launcher to import its own TypeScript source', () => {
  const imports = graphImports([{ kind: 'import', from: 'bin/research-vault.mjs', to: "bin/research-vault.ts" }]);
  assert.deepEqual(otherBinViolations(imports), []);
});

test('the bin entry layering rule rejects a launcher importing a hook TypeScript source', () => {
  const imports = graphImports([{ kind: 'import', from: 'bin/research-vault.mjs', to: "hooks/pre-web.ts" }]);
  assert.deepEqual(otherBinViolations(imports), ["bin/research-vault.mjs -> hooks/pre-web.ts"]);
});

test('scripts follow their import boundaries', () => {
  const violations = scriptViolations(imports);
  assert.equal(violations.length, 0, ['Forbidden script imports:', ...violations].join('\n'));
});

test('the script layering rule allows a launcher to import its own TypeScript source', () => {
  const imports = graphImports([{ kind: 'import', from: 'scripts/deps.mjs', to: "scripts/deps.ts" }]);
  assert.deepEqual(scriptViolations(imports), []);
});

test('the script layering rule rejects a launcher importing a different script TypeScript source', () => {
  const imports = graphImports([{ kind: 'import', from: 'scripts/deps.mjs', to: "scripts/check-encoding.ts" }]);
  assert.deepEqual(scriptViolations(imports), ["scripts/deps.mjs -> scripts/check-encoding.ts"]);
});

test('the graph has import edges from library code, commands, hooks, MCP entries and scripts', () => {
  const layers = [
    ['bin/lib/', isLib],
    ['bin/commands/', isCommand],
    ['hooks/', isHook],
    ['mcp/', isMcp],
    ['scripts/', isScript],
  ];
  const missing = layers.filter(([, inLayer]) => !imports.some(({ from }) => inLayer(from)))
    .map(([dir]) => dir);
  assert.equal(missing.length, 0, ['No import edges from:', ...missing].join('\n'));
});

test('the CLI entry, its launcher and the registry are the only graph files in bin outside bin/lib and bin/commands', () => {
  const files = [...nodes].filter((file) => inGraph(file) && isOtherBinFile(file));
  assert.deepEqual(files.sort(), ['bin/command-registry.ts', 'bin/research-vault.mjs', 'bin/research-vault.ts']);
});
