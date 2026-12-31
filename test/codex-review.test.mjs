import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, existsSync, renameSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpVault, fixtureVault, put, codeRepo, testEnv, vaultSnapshot } from './helpers.mjs';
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
const unusablePath = out => `${out}.unusable.txt`;
const ledgerPath = root => join(root, '.research-vault-ledger.jsonl');
function assertNoReviewOutput({ root, out }) {
  assert.equal(existsSync(out), false);
  assert.equal(existsSync(unusablePath(out)), false);
  assert.equal(existsSync(ledgerPath(root)), false);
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

function reviewWithFakeCodex({ root, draft, vault, out, extra = [], fakeAnswer = answer }, ...flags) {
  const bin = join(root, 'bin');
  const marker = join(root, 'codex-input');
  mkdirSync(bin);
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\nset -e\n/bin/cat > "$RV_CODEX_INPUT"\n' +
    `printf '%s\\n' '${response(fakeAnswer(reviewRequest(teachGate, { draft, vault, extra }).prompt)).stdout}'\n`, { mode: 0o700 });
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
  const report = JSON.parse(readFileSync(options.out));
  assert.equal(report.configuredModel, 'gpt-6.1-sol');
  assert.equal(report.role, 'claims-reviewer');
  assert.equal(existsSync(join(options.root, '.research-vault-ledger.jsonl')), false);
});

test('Codex refuses repository evidence before starting a review', t => {
  const options = setup(t);
  writeFileSync(options.draft, '# Claim\n\n<!-- evidence-file: source facts.md -->\n');
  writeFileSync(join(options.root, 'facts.md'), 'Repository facts.\n');
  const before = vaultSnapshot(options.root);
  let started = false;
  assert.throws(() => runCodexReview(teachGate, options, { spawn: () => {
    started = true;
    return response('');
  } }), { message: "this draft names files of its repository; add --parts '<new folder>'" });
  assert.equal(started, false);
  assert.deepEqual(vaultSnapshot(options.root), before);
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

test('host review codex refuses the lesson-reader role without starting Codex or writing a report', t => {
  const options = setup(t);
  const { result, marker } = reviewWithFakeCodex({ ...options, fakeAnswer: () => 'VERDICT: READS' }, '--role', 'lesson-reader');
  assert.ifError(result.error);
  assert.equal(existsSync(marker), false);
  assertNoReviewOutput(options);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'error: role must be claims-reviewer\n');
});

test('host review codex refuses unread files before a failing claim with an empty fix', t => {
  const options = setup(t);
  const { result, marker } = reviewWithFakeCodex({ ...options, fakeAnswer: prompt => answer(prompt, {
    unread: ['draft.md', '2026-01-01-fx-experiment'],
    units: [{ unit: 'u1', result: 'reviewed', claims: [{ claim: 'The experiment failed.', verdict: 'unsupported', evidence: [], fix: '' }] }],
  }) });
  assert.ifError(result.error);
  assert.ok(existsSync(marker));
  assertNoReviewOutput(options);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'error: the Codex reviewer could not read draft.md, 2026-01-01-fx-experiment; this is no verdict on the draft. Check that the codex CLI can read the draft and the vault, or use a fresh native reviewer\n');
});

for (const [minutes, milliseconds, flags] of [
  [3, 180_000, []],
  [30, 1_800_000, ['--role', 'claims-reviewer', '--timeout', '30']],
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
  const handoff = '`host review codex` writes a prompt to the `codex` CLI with the claims reviewer policy, the draft and vault paths and the evidence list. ' +
    'It attaches the images on that list as files.';
  const provider = '`RESEARCH_VAULT_ALLOW_NETWORK` does not gate the review, and the CLI reads files itself ' +
    '(the draft and the vault\'s entries; its read-only sandbox does not limit it to those) ' +
    'and may send their contents, the prompt and the attached images to its model provider.';
  assert.ok(inventory?.includes(handoff), 'the inventory must state what the plugin hands to the CLI');
  assert.ok(inventory?.includes(provider), 'the inventory must state what may reach the model provider and that the plugin network gate does not apply');
});

test('review saves nothing after a failed Codex process', t => {
  const options = setup(t);
  const result = { ...response('No verdict'), status: 1, stderr: 'no auth' };
  assert.throws(() => runCodexReview(teachGate, options, { spawn: () => result }),
    { message: 'Codex review failed: no auth' });
  assertNoReviewOutput(options);
});

test('review saves nothing after an unfinished turn', t => {
  const options = setup(t);
  const result = response('No verdict');
  result.stdout = result.stdout.split('\n')[0];
  assert.throws(() => runCodexReview(teachGate, options, { spawn: () => result }),
    { message: 'Codex review did not complete' });
  assertNoReviewOutput(options);
});

test('review detects a changed draft before handling an unusable answer', t => {
  const options = setup(t);
  let ran = false;
  assert.throws(() => runCodexReview(teachGate, options, { spawn: () => {
    ran = true;
    writeFileSync(options.draft, 'changed');
    return response('No verdict');
  } }), { message: 'draft changed during review; result not recorded' });
  assert.equal(ran, true);
  assertNoReviewOutput(options);
});

test('review refuses stale extra evidence', t => {
  const options = setup(t);
  assert.throws(() => reviewRequest(teachGate, { ...options, extra: ['2026-01-01-old'] }), /stale/);
  assertNoReviewOutput(options);
});

test('review names changed listed evidence alongside an added other entry', t => {
  const options = setup(t);
  assert.throws(() => runCodexReview(teachGate, options, { spawn: () => {
    writeFileSync(join(options.vault, 'experiments', '2026-01-01-fx-experiment.md'), 'Changed evidence.');
    put(options.vault, 'note', '2026-11-13-contradiction', { sources: [], confidence: 'high' }, 'Not so.');
    return response('No verdict');
  } }), { message: 'evidence changed during review; result not recorded: listed evidence 2026-01-01-fx-experiment (changed), other entry 2026-11-13-contradiction (added)' });
  assertNoReviewOutput(options);
});

test('review names a removed image', t => {
  const options = setup(t);
  const draft = join(options.root, 'lessons', '0001-image.html');
  const image = join(options.root, 'assets', 'shot.svg');
  mkdirSync(join(options.root, 'lessons'));
  mkdirSync(join(options.root, 'assets'));
  writeFileSync(draft, '<section data-block="mission"><img src="../assets/shot.svg"></section>');
  writeFileSync(image, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  assert.throws(() => runCodexReview(teachGate, { ...options, draft }, { spawn: (_command, args) => {
    assert.equal(args[args.indexOf('--image') + 1], image);
    rmSync(image);
    return response('No verdict');
  } }), { message: `evidence changed during review; result not recorded: image ${image} (removed)` });
  assertNoReviewOutput(options);
});

function imageReview(t, filename, markup) {
  const options = setup(t);
  const draft = join(options.root, 'lessons', '0001-image.html');
  const image = join(options.root, 'assets', filename);
  mkdirSync(join(options.root, 'lessons'));
  mkdirSync(join(options.root, 'assets'));
  writeFileSync(draft, `<section data-block="mission">${markup}</section>`);
  writeFileSync(image, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  return { ...options, draft, image };
}

test('the Codex review attaches a repeated evidence image once', t => {
  const options = imageReview(t, 'shot.svg', '<img src="../assets/shot.svg"><img src="/assets/shot.svg">');
  runCodexReview(teachGate, options, { spawn: (_command, args, { input }) => {
    assert.deepEqual(args.flatMap((arg, index) => arg === '--image' ? [args[index + 1]] : []), [options.image]);
    return response(answer(input));
  } });
});

test('the Codex review omits an unprintable image from attachments', t => {
  const options = imageReview(t, 'sh\u200bot.svg', '<img src="../assets/sh%E2%80%8Bot.svg">');
  runCodexReview(teachGate, options, { spawn: (_command, args, { input }) => {
    assert.ok(!args.includes('--image'));
    return response(answer(input));
  } });
});

test('a claim citing an unprintable image is unanswered and the evidence JSON omits it', t => {
  const options = imageReview(t, 'sh\u200bot.svg', '<img src="../assets/sh%E2%80%8Bot.svg">');
  const report = runCodexReview(teachGate, options, { spawn: (_command, _args, { input }) => {
    assert.doesNotMatch(input, /^image:/m);
    return response(answer(input, { units: [
      { unit: 'u1', result: 'reviewed', claims: [{ claim: 'It shows the result.', verdict: 'supported', evidence: [{ id: 'assets/sh\u200bot.svg', quote: '' }], fix: '', pin: '' }] },
      { unit: 'u2', result: 'no-claims', claims: [] },
      { unit: 'u3', result: 'no-claims', claims: [] },
    ] }));
  } });
  assert.equal(report.verdict, 'INCOMPLETE');
  const list = spawnSync(process.execPath, [cli, 'gate', 'evidence', options.draft, '--changed', '--json', '--vault', options.vault], {
    cwd: options.root, env: testEnv(), encoding: 'utf8', timeout: 30000,
  });
  assert.equal(list.status, 0, list.error?.message ?? list.stderr);
  const { images, reviewHash } = JSON.parse(list.stdout);
  assert.deepEqual(images, []);
  assert.equal(reviewHash, report.reviewHash);
});

test('review limits names and advises retrying when only other entries changed', t => {
  const options = setup(t);
  assert.throws(() => runCodexReview(teachGate, options, { spawn: () => {
    for (const name of ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta']) {
      put(options.vault, 'note', `2026-11-13-${name}`, { sources: [], confidence: 'high' });
    }
    return response('No verdict');
  } }), { message: 'evidence changed during review; result not recorded: other entry 2026-11-13-alpha (added), other entry 2026-11-13-beta (added), ' +
    'other entry 2026-11-13-delta (added), other entry 2026-11-13-epsilon (added), other entry 2026-11-13-eta (added) and 2 more\n' +
    'Review again when no other session writes to the vault.' });
  assertNoReviewOutput(options);
});

test('claims review refuses to replace an existing report and preserves its bytes', t => {
  const options = setup(t);
  const bytes = Buffer.from('existing report\n');
  writeFileSync(options.out, bytes);
  const { result, marker } = reviewWithFakeCodex(options, '--role', 'claims-reviewer');
  assert.ifError(result.error);
  assert.equal(existsSync(marker), false);
  assert.deepEqual(readFileSync(options.out), bytes);
  assert.equal(existsSync(unusablePath(options.out)), false);
  assert.equal(existsSync(ledgerPath(options.root)), false);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'error: review output already exists; choose a new report path\n');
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

test('review saves nothing when a completed turn has no message', t => {
  const options = setup(t);
  const result = { status: 0, stdout: '{"type":"item.completed"}\n{"type":"turn.completed"}', stderr: '' };
  assert.throws(() => runCodexReview(teachGate, options, { spawn: () => result }), /unusable claims reply/);
  assertNoReviewOutput(options);
});

test('review rejects numeric agent message text without writing a report', t => {
  const options = setup(t);
  assert.throws(() => runCodexReview(teachGate, options, { spawn: () => response(42) }), { message: 'Codex review returned an error' });
  assert.equal(existsSync(options.out), false);
});

test('host review codex saves the exact unusable reply without writing a report or ledger row', t => {
  const options = setup(t);
  const message = ' \r\nRésumé 🧪\nVERDICT: READS\n\t';
  const saved = unusablePath(options.out);
  const { result, marker } = reviewWithFakeCodex({ ...options, fakeAnswer: () => message });
  assert.equal(result.status, 2, result.error?.message ?? result.stderr);
  assert.equal(result.stdout, '');
  assert.ok(existsSync(marker));
  assert.deepEqual(readFileSync(saved), Buffer.from(message));
  assert.equal(existsSync(options.out), false);
  assert.equal(existsSync(ledgerPath(options.root)), false);
  assert.equal(result.stderr.replace(/ --expect [a-f0-9]{64} /, ' --expect <hash> '),
    'error: unusable claims reply: the reply must give one JSON object, bare or in one json fence\n' +
    `  Saved as it was sent: ${saved}\n` +
    `  research-vault gate record '${options.draft}' --reply '${saved}' --expect <hash> --requested gpt-6.1-sol/high --host codex/fresh-cli-read-only --vault '${options.vault}'\n`);
});

test('host review codex saves a contradicted claim with a blank unread file name', t => {
  const options = setup(t);
  const message = answer(reviewRequest(teachGate, options).prompt, {
    unread: [''],
    units: [{ unit: 'u1', result: 'reviewed', claims: [{
      claim: 'The experiment failed.', verdict: 'contradicted',
      evidence: [{ id: '2026-01-01-fx-experiment', quote: 'The experiment succeeded.' }],
      fix: 'Say the experiment succeeded.', pin: '',
    }] }],
  });
  const { result } = reviewWithFakeCodex({ ...options, fakeAnswer: () => message });
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(existsSync(options.out), false);
  assert.equal(existsSync(ledgerPath(options.root)), false);
  assert.deepEqual(readFileSync(unusablePath(options.out)), Buffer.from(message));
  assert.match(result.stderr, /^error: unusable claims reply: the reply does not match the reply schema\n/);
});

test('the printed command records the unusable reply and a corrected copy records a verdict under the same hash', t => {
  const options = setup(t);
  const { root } = options;
  const draft = join(root, "the draft's text.md");
  const vault = join(root, "the vault's evidence");
  const out = join(root, "the reviewer's report.json");
  const extra = '2026-01-01-fx-doc,2026-01-01-fx-snippet';
  const requested = 'example-model/medium';
  renameSync(options.draft, draft);
  renameSync(options.vault, vault);
  const { result } = reviewWithFakeCodex({ root, draft, vault, out, extra: extra.split(','), fakeAnswer: prompt => answer(prompt) + ',' },
    '--extra', extra, '--model', 'example-model', '--effort', 'medium');
  assert.equal(result.status, 2, result.error?.message ?? result.stderr);
  assert.equal(existsSync(ledgerPath(root)), false);
  const command = result.stderr.split('\n').find(line => line.startsWith('  research-vault gate record '))?.trim();
  const hash = / --expect ([a-f0-9]{64}) /.exec(command ?? '')?.[1];
  assert.ok(command && hash, result.stderr);
  assert.ok(command.includes(` --requested ${requested} --host codex/fresh-cli-read-only --vault `), command);
  assert.ok(command.endsWith(` --extra '${extra}'`), command);
  const bin = join(root, 'bin');
  writeFileSync(join(bin, 'research-vault'), '#!/bin/sh\nexec "$RV_TEST_NODE" "$RV_TEST_CLI" "$@"\n', { mode: 0o700 });
  const recorded = spawnSync('/bin/sh', ['-c', command], {
    cwd: root, env: testEnv({ PATH: `${bin}:${process.env.PATH}`, RV_TEST_NODE: process.execPath, RV_TEST_CLI: cli }),
    encoding: 'utf8', timeout: 30000,
  });
  assert.equal(recorded.status, 1, recorded.error?.message ?? recorded.stderr);
  assert.match(recorded.stderr, /unusable claims reply/);
  const first = readFileSync(ledgerPath(root), 'utf8');
  const row = JSON.parse(first);
  assert.equal(row.event, 'claims-unusable');
  assert.equal(row.round, hash);

  const corrected = join(root, 'corrected.txt');
  writeFileSync(corrected, readFileSync(unusablePath(out), 'utf8').slice(0, -1));
  const accepted = spawnSync(process.execPath, [cli, 'gate', 'record', draft, '--reply', corrected, '--expect', hash,
    '--requested', requested, '--vault', vault, '--extra', extra], {
    cwd: root, env: testEnv(), encoding: 'utf8', timeout: 30000,
  });
  assert.equal(accepted.status, 0, accepted.error?.message ?? accepted.stderr);
  assert.match(accepted.stdout, /recorded claims PASS/);
  const [unusableRow, verdictRow] = readFileSync(ledgerPath(root), 'utf8').trimEnd().split('\n');
  assert.equal(unusableRow + '\n', first);
  const verdict = JSON.parse(verdictRow);
  assert.equal(verdict.round, hash);
  assert.deepEqual(verdict.reviewedBy.requested, { model: 'example-model', effort: 'medium' });
});

test('host review codex saves an oversized reply and withholds the record command', t => {
  const options = setup(t);
  const message = 'é'.repeat(131_072) + '!';
  const saved = unusablePath(options.out);
  const { result } = reviewWithFakeCodex({ ...options, fakeAnswer: () => message });
  assert.equal(result.status, 2, result.error?.message ?? result.stderr);
  assert.equal(result.stdout, '');
  assert.deepEqual(readFileSync(saved), Buffer.from(message));
  assert.equal(existsSync(options.out), false);
  assert.equal(existsSync(ledgerPath(options.root)), false);
  assert.equal(result.stderr, 'error: unusable claims reply: the reply exceeds 262144 bytes\n' +
    `  Saved as it was sent: ${saved}\n  It is too large to record.\n`);
});

test('host review codex withholds a recovery command that would change when screened', t => {
  const options = setup(t);
  options.out = join(options.root, 'review\u200b.json');
  const { result } = reviewWithFakeCodex({ ...options, fakeAnswer: () => 'No verdict' });
  assert.equal(result.status, 2, result.error?.message ?? result.stderr);
  assert.doesNotMatch(result.stderr, /research-vault gate record/);
  assert.match(result.stderr, /Saved as it was sent:/);
  assert.equal(readFileSync(unusablePath(options.out), 'utf8'), 'No verdict');
  assert.equal(existsSync(options.out), false);
  assert.equal(existsSync(ledgerPath(options.root)), false);
});

test('host review codex refuses an existing unusable reply before starting Codex', t => {
  const options = setup(t);
  const saved = unusablePath(options.out);
  const original = Buffer.from('Earlier reply.\n');
  writeFileSync(saved, original);
  const { result, marker } = reviewWithFakeCodex(options);
  assert.equal(result.status, 2, result.error?.message ?? result.stderr);
  assert.match(result.stderr, /review output already exists/);
  assert.equal(existsSync(marker), false);
  assert.deepEqual(readFileSync(saved), original);
  assert.equal(existsSync(options.out), false);
  assert.equal(existsSync(ledgerPath(options.root)), false);
});

test('host review codex refuses a missing output folder before starting Codex', t => {
  const options = setup(t);
  const folder = join(options.root, 'mis\u200bsing');
  const out = join(folder, 'review.json');
  const { result, marker } = reviewWithFakeCodex({ ...options, out });
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(existsSync(folder), false);
  assertNoReviewOutput({ ...options, out });
  assert.equal(existsSync(marker), false);
  assert.equal(result.stderr, `error: the folder for --out does not exist: "${join(options.root, 'missing')}" [name screened]\n`);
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

test('a host claims review reports INCOMPLETE with the number of units asked on stderr', t => {
  const options = setup(t);
  writeFileSync(options.draft, '# Claim\n\nSee 2026-01-01-fx-experiment.\n\n# Other\n');
  const { result } = reviewWithFakeCodex({ ...options, fakeAnswer: prompt => answer(prompt, {
    units: [{ unit: 'u1', result: 'no-claims', claims: [] }],
  }) });
  assert.equal(result.status, 1, `status=${result.status} signal=${result.signal} stderr=${result.stderr}`);
  assert.equal(JSON.parse(readFileSync(options.out, 'utf8')).verdict, 'INCOMPLETE');
  assert.ok(result.stderr.split('\n').includes('Codex verdict INCOMPLETE for the 2 units asked. gate record decides about the draft.'));
});
