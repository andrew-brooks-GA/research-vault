import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpVault, fixtureVault, put, codeRepo, testEnv } from './helpers.mjs';
import { reviewRequest, runCodexReview } from '../bin/lib/codex-review.ts';
import { coreGate } from '../bin/lib/gate.ts';
import { teachGate } from '../bin/lib/teach-gate.ts';

function setup(t) {
  const root = tmpVault('rv-review-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = fixtureVault(join(root, 'research'));
  const draft = join(root, 'draft.md');
  writeFileSync(join(root, '.research-vault.json'), JSON.stringify({ vault: 'research' }));
  writeFileSync(draft, '# Claim\n\nSee 2026-01-01-fx-experiment.\n');
  return { root, vault, draft, out: join(root, 'review.json') };
}
const response = text => ({ status: 0, stdout: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }) + '\n' + JSON.stringify({ type: 'turn.completed' }), stderr: '' });
function answer(prompt, { units, outside = [], unread } = {}) {
  const round = /"round": "(r-[a-f0-9]+)"/.exec(prompt)?.[1];
  assert.ok(round, 'prompt includes the issued round code');
  const handles = [...prompt.matchAll(/^unit .+ (u\d+) evidence:/gm)].map(match => match[1]);
  return JSON.stringify({ round, units: units ?? handles.map(unit => ({
    unit, result: 'no-claims',
    claims: [...prompt.matchAll(/^verify .+ (\S+)@([^=]+)=(.+)$/gm)]
      .filter(match => prompt.indexOf('verify ' + match[0].slice(7)) > prompt.indexOf(' ' + unit + ' evidence:'))
      .map(match => ({
        claim: 'Fixture verification', pin: `${match[1]}@${match[2]}=${match[3]}`,
        verdict: 'supported', evidence: [{ id: match[1], quote: '' }],
      })),
  })), outside, unread });
}

const cli = fileURLToPath(new URL('../bin/research-vault.mjs', import.meta.url));

function reviewWithFakeCodex({ root, draft, vault, out, fakeAnswer = answer }, ...flags) {
  const bin = join(root, 'bin');
  const marker = join(root, 'codex-input');
  mkdirSync(bin);
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\nset -e\n/bin/cat > "$RV_CODEX_INPUT"\n' +
    `printf '%s\\n' '${response(fakeAnswer(reviewRequest(teachGate, { root, draft, vault }).prompt)).stdout}'\n`, { mode: 0o700 });
  const result = spawnSync(process.execPath, [cli, 'host', 'review', 'codex', '--draft', draft, '--out', out, '--vault', vault, ...flags], {
    cwd: root, env: testEnv({ PATH: bin, RV_CODEX_INPUT: marker }), encoding: 'utf8', timeout: 30000,
  });
  return { result, marker };
}

function setupPinnedReview(t) {
  const { root, vault } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const draft = join(root, 'src/a.lua');
  const entry = put(vault, 'source', '2020-01-01-pinned-doc', { source_type: 'article', volatility: 'fast' });
  writeFileSync(draft, `-- per ${entry}@dep=1.2.3\nlocal function example()\n  return 1\nend\n`);
  return { root, vault, draft, out: join(root, 'review.json') };
}

test('fresh Codex review declares exact evidence and preserves policy, without writing a ledger', t => {
  const options = setup(t);
  const request = reviewRequest(teachGate, options);
  assert.match(request.prompt, /2026-01-01-fx-experiment \[experiment, active\]/);
  assert.match(request.prompt, /changed units: sec:claim/);
  const r = runCodexReview(teachGate, options, { spawn: (command, args, opts) => {
    assert.equal(command, 'codex'); assert.ok(args.includes('--ephemeral'));
    assert.ok(args.includes('read-only')); assert.ok(args.includes('project_doc_max_bytes=0'));
    assert.ok(!args.includes('resume')); assert.ok(!args.includes('fork'));
    assert.notEqual(opts.cwd, options.root);
    assert.equal(opts.input, request.prompt);
    return response(answer(opts.input));
  } });
  assert.equal(r.verdict, 'PASS'); assert.equal(r.actualModel, null);
  assert.equal(JSON.parse(readFileSync(options.out)).configuredModel, 'gpt-6.1-sol');
  assert.equal(existsSync(join(options.root, '.research-vault-ledger.jsonl')), false);
});

test('the Codex claims child is asked for only a bare JSON reply', t => {
  const options = setup(t);
  runCodexReview(teachGate, options, { spawn: (_command, _args, { input }) => {
    assert.match(input, /Reply with one bare JSON object of this shape, without a fence, VERDICT line or other text\./);
    assert.doesNotMatch(input, /4\. Output:|markdown table \(claim|Your final message is the table|```|VERDICT:/);
    assert.match(input, /An id with no entry makes the claims that rest on it `unsupported`, with the id named\. A file you could not open is `unread` instead\./);
    assert.match(input, /When an omitted entry contradicts the draft, the verdict is `contradicted`\. Put the entry's id and words in `evidence`, and begin `fix` with the id\./);
    return response(answer(input));
  } });
});

test('a Codex review request uses the supplied core gate for a lesson page', t => {
  const { root, vault } = setup(t);
  const draft = join(root, 'lesson.html');
  writeFileSync(draft, '<section data-block="note">Add the numbers.</section>');
  assert.deepEqual(reviewRequest(coreGate, { draft, vault }).units, ['all']);
});

test('the Codex prompt lists a plain changed lesson image unit like gate evidence --changed', t => {
  const { root, vault } = setup(t);
  const draft = join(root, 'lesson.html');
  writeFileSync(draft, '<section data-block="mission"><img src="../assets/ab c.png"></section>');
  const request = reviewRequest(teachGate, { draft, vault });
  assert.match(request.prompt, /changed units: mission, rest, img:\.\.\/assets\/ab c\.png/);
});

test('reviewRequest refuses a changed lesson block with a marked name before returning a prompt', t => {
  const { root, vault, out } = setup(t);
  const draft = join(root, 'lesson.html');
  const html = '<section data-block="top\u200bic">One.</section>';
  writeFileSync(draft, html);
  assert.throws(() => reviewRequest(teachGate, { draft, vault }), {
    message: 'review draft has a changed unit whose name cannot be printed as it is; give it a plain name',
  });
  assert.equal(readFileSync(draft, 'utf8'), html);
  assert.equal(existsSync(out), false);
  assert.equal(existsSync(join(root, '.research-vault-ledger.jsonl')), false);
});

test('the Codex prompt screens the file key on its unit range line', t => {
  const { root, vault } = setup(t);
  const draft = join(root, 'a\u200bb.md');
  writeFileSync(draft, '# Claim\n');
  const request = reviewRequest(teachGate, { draft, vault });
  assert.ok(request.prompt.includes('unit sec:claim "ab.md" [name screened]:1-1 prose u1 evidence:none\n'));
});

test('S-23: host review codex starts the codex CLI with RESEARCH_VAULT_ALLOW_NETWORK unset', t => {
  const { root, draft, vault, out } = setup(t);
  const bin = join(root, 'bin');
  const network = join(root, 'codex-network');
  const input = join(root, 'codex-input');
  mkdirSync(bin);
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\nset -e\n' +
    'printf \'%s\' "${RESEARCH_VAULT_ALLOW_NETWORK-unset}" > "$RV_CODEX_NETWORK"\n' +
    '/bin/cat > "$RV_CODEX_INPUT"\n' +
    `printf '%s\\n' '${response(answer(reviewRequest(teachGate, { root, draft, vault }).prompt)).stdout}'\n`, { mode: 0o700 });
  const result = spawnSync(process.execPath, [cli, 'host', 'review', 'codex', '--draft', draft, '--out', out, '--vault', vault], {
    cwd: root, env: testEnv({ PATH: bin, RV_CODEX_NETWORK: network, RV_CODEX_INPUT: input }), encoding: 'utf8', timeout: 30000,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(readFileSync(network, 'utf8'), 'unset');
  assert.ok(readFileSync(input, 'utf8').split('\n').includes(`Draft: ${draft}`));
  assert.ok(existsSync(out));
});

test('host review codex reports the --out path and ledger status on stderr', t => {
  const options = setup(t);
  const { result } = reviewWithFakeCodex(options);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(result.stderr.split('\n').find(line => line.startsWith('Codex review report: ')),
    `Codex review report: ${options.out}; ledger unchanged`);
});

test('host review codex refuses unread files before a failing claim with an empty fix', t => {
  const options = setup(t);
  const { result, marker } = reviewWithFakeCodex({ ...options, fakeAnswer: prompt => answer(prompt, {
    unread: ['draft.md', '2026-01-01-fx-experiment'],
    units: [{ unit: 'u1', result: 'reviewed', claims: [{ claim: 'The experiment failed.', verdict: 'unsupported', evidence: [], fix: '' }] }],
  }) });
  assert.ifError(result.error);
  assert.ok(existsSync(marker));
  assert.equal(existsSync(options.out), false);
  assert.equal(existsSync(join(options.root, '.research-vault-ledger.jsonl')), false);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'error: the Codex reviewer could not read draft.md, 2026-01-01-fx-experiment; this is no verdict on the draft. Check that the codex CLI can read the draft and the vault, or use a fresh native reviewer\n');
});

for (const [minutes, milliseconds, flags] of [
  [3, 180_000, []],
  [30, 1_800_000, ['--role', 'lesson-reader', '--timeout', '30']],
]) {
  test(`host review codex reports a ${minutes}-minute timeout without writing a report`, t => {
    const { root, vault, draft, out } = setup(t);
    const preload = `
      import assert from 'node:assert/strict';
      import childProcess from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      childProcess.spawnSync = (command, _args, options) => {
        assert.equal(command, 'codex');
        assert.equal(options.timeout, ${milliseconds});
        return { status: null, error: Object.assign(new Error('spawnSync codex ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
      };
      syncBuiltinESMExports();`;
    const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`,
      cli, 'host', 'review', 'codex', '--draft', draft, '--out', out, '--vault', vault, ...flags], {
      cwd: root, env: testEnv({ PATH: root }), encoding: 'utf8', timeout: 30000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr,
      `error: the Codex review reached its limit of ${minutes} minutes; no report was written. Allow more time with --timeout <minutes>, up to 120\n`);
    assert.equal(existsSync(out), false);
    assert.equal(existsSync(join(root, '.research-vault-ledger.jsonl')), false);
  });
}

test('host review codex reviews a code file whose pinned entry is past its window when the pin equals the declared version', t => {
  const options = setupPinnedReview(t);
  const { root, draft, vault, out } = options;
  const check = spawnSync(process.execPath, [cli, 'check', draft, '--vault', vault, '--check'], {
    cwd: root, env: testEnv(), encoding: 'utf8', timeout: 30000,
  });
  assert.equal(check.status, 0, check.error?.message ?? check.stderr);

  const { result, marker } = reviewWithFakeCodex(options);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.ok(existsSync(marker));
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).verdict, 'PASS');
});

test('host review codex still refuses a stale entry behind a matching pin when --extra also names it', t => {
  const options = setupPinnedReview(t);
  const { result, marker } = reviewWithFakeCodex(options, '--extra', '2020-01-01-pinned-doc');
  assert.equal(result.status, 2, result.error?.message ?? result.stderr);
  assert.match(result.stderr, /review evidence is stale or superseded; verify it first/);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(options.out), false);
});

test("S-23: SECURITY.md's inventory says what host review codex hands to codex and that RESEARCH_VAULT_ALLOW_NETWORK does not gate it", () => {
  const security = readFileSync(new URL('../SECURITY.md', import.meta.url), 'utf8');
  const inventory = security.split('\n').find(line => line.startsWith('- **Programs it runs**'));
  const handoff = '`host review codex` writes a prompt to the `codex` CLI with the body of the role\'s agent file and the draft path, ' +
    'adding the vault path and evidence list for claims reviews and attaching any existing images referenced by a claims-reviewed page as files.';
  const provider = '`RESEARCH_VAULT_ALLOW_NETWORK` does not gate the review, and the CLI reads files itself ' +
    '(the draft and, for a claims review, the vault\'s entries; its read-only sandbox does not limit it to those) ' +
    'and may send their contents, the prompt and the attached images to its model provider.';
  assert.ok(inventory?.includes(handoff), 'the inventory must state what the plugin hands to the CLI');
  assert.ok(inventory?.includes(provider), 'the inventory must state what may reach the model provider and that the plugin network gate does not apply');
});

test('review rejects process failure, missing/conflicting verdicts and changed inputs', t => {
  const o = setup(t);
  for (const result of [{ status: 1, stderr: 'no auth' }, response('No verdict'), response('VERDICT: PASS\nVERDICT: FAIL-as-sent')]) {
    assert.throws(() => runCodexReview(teachGate, o, { spawn: () => result }));
    assert.equal(existsSync(o.out), false);
  }
  assert.throws(() => runCodexReview(teachGate, o, { spawn: (_command, _args, opts) => { writeFileSync(o.draft, 'changed'); return response(answer(opts.input)); } }), /draft changed/);
  assert.equal(existsSync(o.out), false);
});

test('review refuses stale extra evidence and detects a new contradictory entry during execution', t => {
  const o = setup(t);
  assert.throws(() => reviewRequest(teachGate, { ...o, extra: ['2026-01-01-old'] }), /stale/);
  assert.throws(() => runCodexReview(teachGate, o, { spawn: (_command, _args, opts) => {
    put(o.vault, 'note', '2026-11-13-contradiction', { sources: [], confidence: 'high' }, 'Not so.');
    return response(answer(opts.input));
  } }), /evidence changed/);
  assert.equal(existsSync(o.out), false);
});

test('lesson reader needs no vault and refuses to replace an existing report', t => {
  const root = tmpVault('rv-reader-'); t.after(() => rmSync(root, { recursive: true, force: true }));
  const draft = join(root, 'README.md'), out = join(root, 'reader.json');
  writeFileSync(draft, '# Read this\n');
  const result = runCodexReview(teachGate, { draft, out, role: 'lesson-reader' }, { spawn: (_command, args) => {
    assert.ok(!args.includes('--output-schema'));
    return response('Findings\nVERDICT: REVISE');
  } });
  assert.equal(result.verdict, 'REVISE');
  assert.throws(() => runCodexReview(teachGate, { draft, out, role: 'lesson-reader' }), /already exists/);
});

test('relative --vault becomes absolute before the fresh session starts', t => {
  const o = setup(t);
  const request = reviewRequest(teachGate, { ...o, vault: relative(process.cwd(), o.vault) });
  assert.equal(request.vaultPath, o.vault);
  assert.ok(request.prompt.includes(`Vault: ${o.vault}`));
});

test('code drafts use code links instead of treating runtime URL literals as prose citations', t => {
  const { root, vault } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const draft = join(root, 'src/a.lua');
  writeFileSync(draft, readFileSync(draft, 'utf8').replace('return 1', 'return "https://example.org/runtime-url"'));
  const request = reviewRequest(teachGate, { draft, vault });
  assert.match(request.prompt, /unit sym:f/);
  assert.ok(!request.prompt.includes('https://example.org/runtime-url'));
});

test('unattached code citations stop review just as they stop check --check', t => {
  const { root, vault } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const draft = join(root, 'src/a.lua');
  writeFileSync(draft, readFileSync(draft, 'utf8') + '\n-- per 2026-01-01-fx-doc\n');
  assert.throws(() => reviewRequest(teachGate, { draft, vault }), /code evidence is not clean/);
});

for (const [kind, line] of [['null', 'null'], ['number', '42'], ['text', '"text"'], ['list', '[]']]) {
  test(`review ignores a JSON ${kind} line before a valid response`, t => {
    const options = setup(t);
    const text = answer(reviewRequest(teachGate, options).prompt);
    const result = response(text);
    result.stdout = line + '\n' + result.stdout;
    assert.equal(runCodexReview(teachGate, options, { spawn: () => result }).response, text);
  });
}

test('review without a completed item rejects the missing verdict without writing a report', t => {
  const options = setup(t);
  const result = { status: 0, stdout: '{"type":"item.completed"}\n{"type":"turn.completed"}', stderr: '' };
  assert.throws(() => runCodexReview(teachGate, options, { spawn: () => result }), /unusable claims reply/);
  assert.equal(existsSync(options.out), false);
});

test('review rejects numeric agent message text without writing a report', t => {
  const options = setup(t);
  assert.throws(() => runCodexReview(teachGate, options, { spawn: () => response(42) }), { message: 'Codex review returned an error' });
  assert.equal(existsSync(options.out), false);
});

test('review rejects a verdict for the other role without writing a report', t => {
  const options = setup(t);
  assert.throws(() => runCodexReview(teachGate, options, { spawn: () => response('VERDICT: READS') }),
    /unusable claims reply/);
  assert.equal(existsSync(options.out), false);
});

test('reviewRequest rejects citations stale on the supplied day', t => {
  const options = setup(t);
  const text = 'See 2026-01-01-clock.\n';
  put(options.vault, 'source', '2026-01-01-clock', { source_type: 'article', volatility: 'fast' });
  writeFileSync(options.draft, text);
  const now = new Date('2026-04-02');
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-04-01') });
  assert.throws(() => reviewRequest(teachGate, { ...options, now }), { message: 'citations are not clean; run check --check on the draft' });
  assert.equal(readFileSync(options.draft, 'utf8'), text);
  assert.equal(existsSync(options.out), false);
});

test('reviewRequest reads a stepping clock once', t => {
  const options = setup(t);
  const RealDate = globalThis.Date;
  const start = RealDate.parse('2026-04-01');
  let reads = 0;
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [start + 86400000 * reads++]));
    }
  };
  try {
    reviewRequest(teachGate, options);
    assert.equal(reads, 1);
  } finally {
    globalThis.Date = RealDate;
  }
});

test('reviewRequest reads a stepping clock once for a code draft', t => {
  const { root, vault } = codeRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const draft = join(root, 'src/a.lua');
  const RealDate = globalThis.Date;
  const start = RealDate.parse('2026-04-01');
  let reads = 0;
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [start + 86400000 * reads++]));
    }
  };
  try {
    reviewRequest(teachGate, { draft, vault });
    assert.equal(reads, 1);
  } finally {
    globalThis.Date = RealDate;
  }
});

test('the claims review passes the reply schema, and the file holds it', t => {
  const options = setup(t);
  const report = runCodexReview(teachGate, options, { spawn: (_command, args, opts) => {
    const schemaPath = args[args.indexOf('--output-schema') + 1];
    assert.ok(args.includes('--output-schema'));
    const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
    assert.deepEqual(schema.required, ['round', 'units', 'outside', 'unread']);
    assert.deepEqual(schema.properties.unread, { type: 'array', items: { type: 'string' } });
    assert.equal(schema.additionalProperties, false);
    return response(answer(opts.input));
  } });
  assert.equal(report.verdict, 'PASS');
  assert.match(report.reviewHash, /^[a-f0-9]{64}$/);
});

test('a reply that leaves a unit out reports INCOMPLETE', t => {
  const options = setup(t);
  const report = runCodexReview(teachGate, options, { spawn: (_command, _args, opts) => response(answer(opts.input, { units: [] })) });
  assert.equal(report.verdict, 'INCOMPLETE');
  assert.equal(JSON.parse(readFileSync(options.out, 'utf8')).outcome, 'incomplete');
});

test('gate record accepts the report with its own hash', t => {
  const options = setup(t);
  const report = runCodexReview(teachGate, options, { spawn: (_command, _args, opts) => response(answer(opts.input)) });
  const result = teachGate.record(options.root, options.draft, options.vault, {
    extra: [], expect: report.reviewHash, reply: readFileSync(options.out),
  });
  assert.equal(result.status, 0, result.text);
  assert.equal(teachGate.gateStatus(options.root, options.draft, { vaultPath: options.vault }).verdict, 'PASS');
  const row = JSON.parse(readFileSync(join(options.root, '.research-vault-ledger.jsonl'), 'utf8'));
  assert.deepEqual(row.reviewedBy.requested, { model: 'gpt-6.1-sol', effort: 'high' });
});

function recordFailure(options, final = false) {
  const request = reviewRequest(teachGate, { ...options, final });
  const unit = {
    unit: 'u1', result: 'reviewed', claims: [{
      claim: 'A disputed fixture claim.', verdict: 'unsupported', evidence: [], fix: 'Supply evidence.',
    }],
  };
  const result = teachGate.record(options.root, options.draft, options.vault, {
    extra: [], expect: request.round.reviewHash, reply: Buffer.from(answer(request.prompt, { units: [unit] })),
  });
  assert.equal(result.status, 0, result.text);
}

test('the claims review asks about the units gate evidence lists after a failed round', t => {
  const options = setup(t);
  writeFileSync(options.draft, '# Claim\n\nSee 2026-01-01-fx-experiment.\n\n# Other\n');
  const request = reviewRequest(teachGate, options);
  const units = [
    { unit: 'u1', result: 'reviewed', claims: [{ claim: 'Fixture', verdict: 'unsupported', evidence: [], fix: 'Narrow.' }] },
    { unit: 'u2', result: 'no-claims', claims: [] },
  ];
  const result = teachGate.record(options.root, options.draft, options.vault, {
    extra: [], expect: request.round.reviewHash, reply: Buffer.from(answer(request.prompt, { units })),
  });
  assert.equal(result.status, 0, result.text);
  const next = reviewRequest(teachGate, options);
  assert.deepEqual(next.units, ['sec:claim']);
  assert.match(next.prompt, /changed units: sec:claim\n/);
});

test('the claims review with --final asks about a unit that waits for a decision', t => {
  const options = setup(t);
  recordFailure(options);
  recordFailure(options);
  assert.throws(() => reviewRequest(teachGate, options), /no changed units/);
  assert.deepEqual(reviewRequest(teachGate, { ...options, final: true }).units, ['sec:claim']);
});

test('a host claims review with an unanswered unit exits 1 and reports INCOMPLETE', t => {
  const options = setup(t);
  const { result } = reviewWithFakeCodex({ ...options, fakeAnswer: prompt => answer(prompt, { units: [] }) });
  assert.equal(result.status, 1, `status=${result.status} signal=${result.signal} stderr=${result.stderr}`);
  assert.equal(JSON.parse(readFileSync(options.out, 'utf8')).verdict, 'INCOMPLETE');
});
