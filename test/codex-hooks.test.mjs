import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdirSync, readdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { editedPaths, adaptCodex } from '../hooks/codex.ts';
import { assertVaultUntouched, outsideVaultRepo, testEnv, tmpVault } from './helpers.mjs';

test('Codex patch normalization includes creations, edits, moves and deletes once', () => {
  const cwd = tmpVault('rv-patch-');
  const evt = { cwd, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: a.md\n+x\n*** Update File: b.md\n*** Move to: c.md\n*** Delete File: a.md\n*** End Patch' } };
  assert.deepEqual(editedPaths(evt), ['a.md', 'b.md', 'c.md'].map(p => join(cwd, p)));
  const calls = [];
  const output = adaptCodex('PostToolUse', evt, { invoke: (file, payload) => { calls.push(payload.tool_input.file_path); return JSON.stringify({ hookSpecificOutput: { additionalContext: payload.tool_input.file_path } }); } });
  assert.deepEqual(calls, editedPaths(evt));
  assert.ok(output.hookSpecificOutput.additionalContext.includes('c.md'));
});

test('Codex adapter rejects traversal and shell-shaped patches rather than evaluating them', () => {
  const cwd = tmpVault('rv-patch-');
  const evt = command => ({ cwd, tool_name: 'apply_patch', tool_input: { command } });
  assert.throws(() => adaptCodex('PostToolUse', evt('*** Begin Patch\n*** Add File: ../outside.md\n+x\n*** End Patch')), /escapes/);
  assert.throws(() => editedPaths(evt('sh -c "touch anything"')), /unrecognized/);
});

test('Codex adapter preserves Stop decisions and merges session guidance for a vault with content', t => {
  assert.deepEqual(adaptCodex('Stop', {}, { invoke: () => '{"decision":"block","reason":"missing verdict"}' }), { decision: 'block', reason: 'missing verdict' });
  const cwd = tmpVault('rv-codex-session-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const vault = join(cwd, 'research');
  mkdirSync(vault);
  writeFileSync(join(vault, 'AGENTS.md'), '# Vault instructions\n');
  writeFileSync(join(cwd, '.research-vault.json'), '{"vault":"research"}');
  const summary = `research-vault: 0 entries; 0 stale; ${vault} (project)`;
  const result = adaptCodex('SessionStart', { cwd }, { invoke: () => summary });
  assert.deepEqual(result, {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: summary + '\nresearch-vault (Codex): search the vault explicitly before web research; hosted web search may not invoke local hooks. Read the bound vault AGENTS.md before writing.',
    },
  });
});

test('Codex PostToolUse gives only a notice for a refused outside vault', (t) => {
  const fixture = outsideVaultRepo(t);
  const { cwd, binding, entry, id, title } = fixture;
  const hook = fileURLToPath(new URL('../hooks/codex.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [hook, 'PostToolUse'], {
    cwd, env: testEnv(), encoding: 'utf8',
    input: JSON.stringify({ cwd, tool_name: 'Write', tool_input: { file_path: entry } }),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const output = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(output), ['systemMessage']);
  assert.match(output.systemMessage, /Codex hook skipped.*vault outside its repository/);
  assert.ok(output.systemMessage.includes(binding));
  assert.ok(!output.systemMessage.includes(id));
  assert.ok(!output.systemMessage.includes(title));
  assertVaultUntouched(fixture);
});

test('Codex Dependencies calls the dependency script with --hook', t => {
  const cwd = tmpVault('rv-codex-deps-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'research'));
  writeFileSync(join(cwd, '.research-vault.json'), '{"vault":"research"}');
  const previousEnv = process.env;
  process.env = testEnv();
  const calls = [];
  // Observe the actual spawn arguments: invoke's signature does not expose --hook.
  const mock = t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0, stdout: '' };
  });
  syncBuiltinESMExports();
  try {
    adaptCodex('Dependencies', { cwd, tool_input: { file_path: join(cwd, 'file.md') } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, process.execPath);
    assert.deepEqual(calls[0].args, [fileURLToPath(new URL('../scripts/deps.mjs', import.meta.url)), '--hook']);
    assert.equal(JSON.parse(calls[0].options.input).tool_input.file_path, join(cwd, 'file.md'));
    assert.ok(calls[0].options.timeout > 0 && calls[0].options.timeout <= 25000);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    process.env = previousEnv;
  }
});

for (const input of ['null', '5', '[]']) {
  test(`Codex skips non-object hook input ${input} with a plain reason`, t => {
    const cwd = tmpVault('rv-codex-input-');
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const hook = fileURLToPath(new URL('../hooks/codex.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [hook], {
      cwd, env: testEnv(), encoding: 'utf8', input, timeout: 30000, killSignal: 'SIGKILL',
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(cwd), []);
    assert.deepEqual(JSON.parse(result.stdout), { systemMessage: 'research-vault Codex hook skipped: hook input is not a JSON object' });
  });
}

for (const output of ['5', 'null', '[]']) {
  test(`Codex PreToolUse rejects non-object hook output ${output}`, () => {
    let calls = 0;
    const invoke = () => { calls++; return output; };
    assert.throws(() => adaptCodex('PreToolUse', {}, { invoke }), { message: 'invalid hook output' });
    assert.equal(calls, 1);
  });
}

test('Codex SessionStart omits guidance for an empty vault folder', t => {
  const cwd = tmpVault('rv-codex-empty-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const vault = join(cwd, 'research');
  mkdirSync(vault);
  writeFileSync(join(cwd, '.research-vault.json'), '{"vault":"research"}');
  const invoke = () => '5';
  assert.deepEqual(adaptCodex('SessionStart', { cwd }, { invoke }), {});
  assert.deepEqual(readdirSync(vault), []);
});

test('Codex SessionStart reports invalid hook output when the handler prints null', () => {
  let calls = 0;
  const invoke = () => { calls++; return 'null'; };
  assert.throws(() => adaptCodex('SessionStart', {}, { invoke }), { message: 'invalid hook output' });
  assert.equal(calls, 1);
});

test('Codex drops both a non-string systemMessage and a non-string additionalContext', () => {
  const invoke = () => '{"systemMessage":7,"hookSpecificOutput":{"additionalContext":{"x":1}}}';
  assert.deepEqual(adaptCodex('PreToolUse', {}, { invoke }), {});
});

test('Codex uses the current directory when cwd is a number', () => {
  const invoke = (_file, payload) => {
    assert.equal(payload.cwd, process.cwd());
    return '{"systemMessage":"handler ran"}';
  };
  assert.deepEqual(adaptCodex('PreToolUse', { cwd: 5 }, { invoke }), { systemMessage: 'handler ran' });
});

test('Codex resolves the handler for an event name supplied as a one-element array', () => {
  const files = [];
  const invoke = file => { files.push(file); return '{}'; };
  adaptCodex(['PreToolUse'], {}, { invoke });
  assert.deepEqual(files, [fileURLToPath(new URL('../hooks/pre-web.mjs', import.meta.url))]);
});

test('Codex rejects toString as an unknown hook event without invoking a handler', () => {
  let calls = 0;
  const invoke = () => { calls++; return '{}'; };
  assert.throws(() => adaptCodex('toString', {}, { invoke }), { message: 'unknown hook event: toString' });
  assert.equal(calls, 0);
});

test('Codex rejects a truthy non-string file_path before resolving it', () => {
  let calls = 0;
  const invoke = () => { calls++; return ''; };
  const evt = { tool_input: { file_path: 5 } };
  assert.throws(() => adaptCodex('PostToolUse', evt, { invoke }), { message: 'invalid edited path' });
  assert.equal(calls, 0);
});

test('the Codex adapter shares one waiting time among the files of an edit', t => {
  const cwd = realpathSync(tmpVault('rv-codex-wait-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, '.research-vault.json'), '{"vault":"research"}');
  mkdirSync(join(cwd, 'research'));
  const patch = ['*** Begin Patch', ...Array.from({ length: 5 }, (_, index) =>
    `*** Update File: research/entry-${index}.md`), '*** End Patch'].join('\n');
  const waits = [];
  let clock = 0;
  const previous = process.env;
  process.env = testEnv({ RESEARCH_VAULT_LOCK_WAIT_MS: '5000' });
  try {
    adaptCodex('PostToolUse', { cwd, tool_name: 'apply_patch', tool_input: { patch } }, {
      now: () => clock,
      invoke: (_file, _payload, _timeout, waitMs) => {
        waits.push(waitMs);
        clock += 3000;
        return '';
      },
    });
  } finally { process.env = previous; }
  assert.deepEqual(waits, [5000, 2000, 0, 0, 0]);
});

test('Codex PostToolUse presents bounded findings for each file of a two-file edit', t => {
  const cwd = realpathSync(tmpVault('rv-codex-bounded-edit-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'research'));
  mkdirSync(join(cwd, 'docs'));
  writeFileSync(join(cwd, '.research-vault.json'), JSON.stringify({ vault: 'research', references: { globs: ['docs/*.md'] } }));
  const files = ['docs/first.md', 'docs/second.md'];
  const contexts = files.map(file => {
    const urls = Array.from({ length: 60 }, (_, i) => `https://e.com/${file}/${i}`);
    writeFileSync(join(cwd, file), urls.join('\n'));
    return [
      ...urls.slice(0, 40).map(url => `research-vault: UNCOVERED ${url} in ${file}`),
      'research-vault: 20 more left out; correct these and save the file again to see them',
      'The claims gate requires the draft to pass its citation or code-link check.',
    ].join('\n');
  });
  const command = ['*** Begin Patch', ...files.flatMap(file => [`*** Update File: ${file}`, '@@', '-old', '+new']), '*** End Patch'].join('\n');
  const hook = fileURLToPath(new URL('../hooks/codex.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [hook, 'PostToolUse'], {
    cwd, env: testEnv(), encoding: 'utf8', timeout: 20000,
    input: JSON.stringify({ cwd, tool_name: 'apply_patch', tool_input: { command } }),
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: contexts.join('\n') } });
});
