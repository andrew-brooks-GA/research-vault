import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRun, readRun, RESULT_TEXT_LIMITS } from '../bin/lib/research-run.ts';
import { handleDeskLine, handleDeskMessage } from '../bin/lib/desk.ts';
import { run as runResearch } from '../bin/commands/research.ts';
import { REPO_ROOT, testEnv, tmpVault, parseArgs } from './helpers.mjs';
import { runResearchStep } from '../bin/lib/research-step.ts';
import { resolverTripwire } from './resolver-tripwire.mjs';

const NOW = new Date('2026-01-01T00:00:00.000Z');
const CHILD_TIMEOUT_MS = 15000;
const HOURS_MS = 6 * 60 * 60 * 1000;
const START = ['--question', 'Why?', '--slots', '2', '--store-text', 'yes', '--live-check', 'no'];
const CHOICES = { question: 'Why?', slots: 2, storeText: true, liveCheck: false };
const EMPTY = { pages: [] };
const KEY = 'run-012345abcdef';
const CLI = join(REPO_ROOT, 'bin/research-vault.mjs');
const PLUGIN_TAXONOMY = JSON.parse(readFileSync(join(REPO_ROOT, 'schema/taxonomy.json'), 'utf8'));
const SERVER = join(REPO_ROOT, 'mcp/desk.mjs');
const sha = text => createHash('sha256').update(text).digest('hex');
const request = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
const accepted = { content: [{ type: 'text', text: 'accepted: hand_in' }] };
const refused = reason => ({ content: [{ type: 'text', text: 'refused: ' + reason }], isError: true });
const page = overrides => ({
  url: 'an address', title: 'A title', domain: 'a domain', topics: 'some topics',
  authorityTier: 'a tier', authorityBasis: 'a basis', summary: 'A summary',
  claims: [{ claim: 'A claim', quote: 'A quote' }], ...overrides,
});
const handInFile = result => ({ kind: 'hand-in', resultSha256: sha(JSON.stringify(result)), result });

function fixture(t, { missingVault = false } = {}) {
  const cwd = realpathSync.native(tmpVault('rv-research-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const vault = join(cwd, 'vault');
  if (!missingVault) mkdirSync(vault);
  return { cwd, vault, env: { RESEARCH_VAULT_PATH: vault }, now: NOW };
}

function runFixture(t, now = NOW, options = {}) {
  const fx = { ...fixture(t), now };
  const run = createRun(fx.vault, CHOICES, now, undefined, options);
  const folder = join(fx.vault, '.research-tasks', run.runKey);
  return { ...fx, ...run, folder, record: join(folder, 'run.json'), slot: join(folder, 'slot-1.json') };
}

function snapshot(root) {
  return readdirSync(root, { recursive: true }).sort().map(name => {
    const path = join(root, name);
    const stat = lstatSync(path, { bigint: true });
    if (stat.isSymbolicLink()) return [name, readlinkSync(path)];
    if (stat.isFile()) return [name, readFileSync(path), stat.mtimeNs];
    return [name];
  });
}

function child(fx, file, argv = [], { input, nodeArgs = [] } = {}) {
  const result = spawnSync(process.execPath, [...nodeArgs, file, ...argv], {
    cwd: fx.cwd, env: testEnv(fx.env), encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL', input,
  });
  assert.ifError(result.error);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

async function call(fx, name, args) {
  return (await handleDeskMessage(request(name, args), fx)).result;
}

function handIn(fx, result = EMPTY, ticket = fx.tickets.readers[0]) {
  return call(fx, 'hand_in', { ticket, result });
}

async function rejectsHandIn(fx, reason, result, ticket) {
  const before = snapshot(fx.vault);
  assert.deepEqual(await handIn(fx, result, ticket), refused(reason));
  assert.deepEqual(snapshot(fx.vault), before);
}

test('existing command help keeps its command when preceded by a research-only flag', () => {
  assert.deepEqual(parseArgs(['--slots', 'lint', '--help']), { _: ['lint'], help: true });
});

test('research command discovery does not consume a research-only flag’s value before the command', () => {
  assert.throws(() => parseArgs(['--slots', '2', 'research', 'start']), { message: 'no options table for 2' });
});

test('research start prints one ticket object and writes the exact hash-only six-hour record', { timeout: CHILD_TIMEOUT_MS }, t => {
  const fx = fixture(t, { missingVault: true });
  const realVault = join(fx.cwd, 'real-vault');
  const alias = join(fx.cwd, 'explicit-vault');
  mkdirSync(realVault);
  symlinkSync(realVault, alias, 'junction');
  const { status, stdout, stderr } = child(fx, CLI, [
    'research', 'start', '--question', ' Why? ', ...START.slice(2), '--vault', alias,
  ]);
  assert.equal(status, 0, stderr);
  assert.equal(stderr, '');
  const output = JSON.parse(stdout);
  const { runKey, tickets, expires } = output;
  assert.match(runKey, /^run-[a-z0-9]{12}$/);
  assert.equal(tickets.readers.length, 2);
  for (const [i, ticket] of tickets.readers.entries()) {
    assert.match(ticket, new RegExp(`^${runKey}\\.r${i + 1}\\.[A-Za-z0-9_-]{43}$`));
  }
  assert.match(tickets.step, new RegExp(`^${runKey}\\.s\\.[A-Za-z0-9_-]{43}$`));
  assert.match(tickets.judge, new RegExp(`^${runKey}\\.j\\.[A-Za-z0-9_-]{43}$`));
  assert.deepEqual(output, { runKey, tickets: { readers: tickets.readers, step: tickets.step, judge: tickets.judge, reviewer: tickets.reviewer, judge2: tickets.judge2, reviewer2: tickets.reviewer2 }, expires, version: 5, values: { domain: PLUGIN_TAXONOMY.domain, authorityTier: PLUGIN_TAXONOMY.authority_tier, authorityBasis: PLUGIN_TAXONOMY.authority_basis } });
  assert.equal(stdout, JSON.stringify(output) + '\n');
  const raw = readFileSync(join(realVault, '.research-tasks', runKey, 'run.json'), 'utf8');
  const created = JSON.parse(raw).created;
  assert.ok(Number.isFinite(Date.parse(created)));
  assert.ok(Date.parse(created) <= Date.now() + CHILD_TIMEOUT_MS);
  assert.equal(expires, new Date(Date.parse(created) + HOURS_MS).toISOString());
  assert.deepEqual(JSON.parse(raw), {
    schemaVersion: 5, vault: realVault, created: new Date(created).toISOString(), expires,
    question: 'Why?', storeText: true, liveCheck: false,
    slots: tickets.readers.map(ticket => ({ ticketSha256: sha(ticket) })), step: { ticketSha256: sha(tickets.step) },
    judge: { ticketSha256: sha(tickets.judge) }, reviewer: { ticketSha256: sha(tickets.reviewer) },
    judge2: { ticketSha256: sha(tickets.judge2) }, reviewer2: { ticketSha256: sha(tickets.reviewer2) },
  });
  for (const ticket of [...tickets.readers, tickets.step, tickets.judge, tickets.reviewer, tickets.judge2, tickets.reviewer2]) assert.ok(!raw.includes(ticket));
  assert.equal(existsSync(fx.vault), false);
  assert.deepEqual(readdirSync(realVault, { recursive: true }).sort(), [
    '.research-tasks', join('.research-tasks', runKey), join('.research-tasks', runKey, 'run.json'),
  ]);
});

test('research start records store-text no and live-check yes', t => {
  const fx = fixture(t);
  const { status, stdout, stderr } = child(fx, CLI, [
    'research', 'start', '--question', 'Why?', '--slots', '1', '--store-text', 'no', '--live-check', 'yes',
  ]);
  assert.equal(status, 0, stderr);
  const { runKey } = JSON.parse(stdout);
  const { storeText, liveCheck } = JSON.parse(readFileSync(join(fx.vault, '.research-tasks', runKey, 'run.json'), 'utf8'));
  assert.deepEqual({ storeText, liveCheck }, { storeText: false, liveCheck: true });
});

for (const [name, question] of [
  ...'-?:,[]{}#&*!|>\'"%@\x60'.split('').map(character => ['leading ' + character, character + 'value']),
  ['a YAML word', 'oFf'], ['a cleaned YAML word', 'N\u200eULL'], ['a YAML number', '0xFA'],
  ['a YAML numeric alphabet', '1,2:3E+4'], ['a YAML date', '2026-12-04'],
  ['whole <<', '<<'], ['whole =', '='],
  ['U+FEFF', 'Text \uFEFF here'], ['U+FFFE', 'Text \uFFFE here'], ['U+FFFF', 'Text \uFFFF here'],
]) {
  test('research start refuses a question with ' + name + ' before creating a run', { timeout: CHILD_TIMEOUT_MS }, t => {
    const fx = fixture(t);
    const before = snapshot(fx.cwd);
    const { status, stdout, stderr } = child(fx, CLI, [
      'research', 'start', '--question', '  ' + question + '  ', ...START.slice(2), '--vault', fx.vault,
    ]);
    assert.equal(status, 2);
    assert.equal(stdout, '');
    assert.match(stderr, /--question contains a prohibited frontmatter form/);
    assert.deepEqual(snapshot(fx.cwd), before);
  });
}

for (const [name, flag, value] of [
  ['an absent question', '--question'],
  ['an empty question', '--question', '   '],
  ['a question of 2001 characters', '--question', 'x'.repeat(2001)],
  ['a question with a line feed', '--question', 'why\n'],
  ['a question with a tab', '--question', 'why\t'],
  ['an absent slot count', '--slots'],
  ['zero slots', '--slots', '0'],
  ['nine slots', '--slots', '9'],
  ['a fractional slot count', '--slots', '1.5'],
  ['a slot count written as a word', '--slots', 'two'],
  ['a hexadecimal slot count', '--slots', '0x2'],
  ['a slot count with a decimal point', '--slots', '2.0'],
  ['a slot count with leading whitespace', '--slots', ' 2'],
  ['a slot count in scientific notation', '--slots', '1e0'],
  ['an absent store-text choice', '--store-text'],
  ['a store-text choice of maybe', '--store-text', 'maybe'],
  ['an absent live-check choice', '--live-check'],
  ['a live-check choice of maybe', '--live-check', 'maybe'],
  ['an unknown flag', '--unexpected=unexpected'],
  ['an extra positional', 'extra'],
]) {
  test(`research start refuses ${name} before creating any run files`, t => {
    const fx = fixture(t);
    writeFileSync(join(fx.cwd, 'outside'), 'kept');
    writeFileSync(join(fx.vault, 'inside'), 'kept');
    const before = snapshot(fx.cwd);
    const args = START.filter((_, i) => START[i - i % 2] !== flag);
    if (value !== undefined || !flag.startsWith('--') || flag.includes('=')) args.push(flag);
    if (value !== undefined) args.push(value);
    const { status, stdout, stderr } = child(fx, CLI, ['research', 'start', ...args]);
    assert.deepEqual({ status, stdout }, { status: 2, stdout: '' });
    assert.match(stderr, flag.startsWith('--unexpected') ? /^research-vault research: unknown option --unexpected\n$/ : /^error: /);
    assert.deepEqual(snapshot(fx.cwd), before);
  });
}

test('research start refuses an outside .research-tasks link and preserves both trees', t => {
  const fx = fixture(t);
  const outside = join(fx.cwd, 'tree');
  mkdirSync(outside);
  writeFileSync(join(outside, 'kept'), 'outside');
  symlinkSync(outside, join(fx.vault, '.research-tasks'), 'junction');
  const before = snapshot(fx.cwd);
  const { status, stdout, stderr } = child(fx, CLI, ['research', 'start', ...START]);
  assert.deepEqual({ status, stdout }, { status: 2, stdout: '' });
  assert.match(stderr, /^error: .*path is outside its workspace folder or cannot be resolved/);
  assert.deepEqual(snapshot(fx.cwd), before);
});

test('research start refuses the generated run folder link and preserves both trees', t => {
  const fx = fixture(t);
  const outside = join(fx.cwd, 'tree');
  const tasks = join(fx.vault, '.research-tasks');
  mkdirSync(outside);
  writeFileSync(join(outside, 'kept'), 'outside');
  mkdirSync(tasks);
  symlinkSync(outside, join(tasks, KEY), 'junction');
  const before = snapshot(fx.cwd);
  assert.throws(() => createRun(fx.vault, CHOICES, NOW, Buffer.from('012345abcdef', 'hex')),
    /path is outside its workspace folder or cannot be resolved/);
  assert.deepEqual(snapshot(fx.cwd), before);
});

test('run creation refuses a question with a lone surrogate before touching the vault', t => {
  const fx = fixture(t);
  const before = snapshot(fx.cwd);
  assert.throws(() => createRun(fx.vault, { ...CHOICES, question: '\ud800' }, NOW), /--question/);
  assert.deepEqual(snapshot(fx.cwd), before);
});

test('run creation refuses Unicode line and paragraph separators before touching the vault', t => {
  const fx = fixture(t);
  const before = snapshot(fx.cwd);
  for (const separator of ['\u2028', '\u2029']) {
    assert.throws(() => createRun(fx.vault, { ...CHOICES, question: `Why${separator}now?` }, NOW), /--question/);
    assert.deepEqual(snapshot(fx.cwd), before);
  }
});

for (const [name, existingTasks] of [
  ['removes the new run and tasks folders', false],
  ['preserves a pre-existing empty tasks folder', true],
]) {
  test(`a failed run record write ${name}`, t => {
    const fx = fixture(t);
    if (existingTasks) mkdirSync(join(fx.vault, '.research-tasks'));
    const before = snapshot(fx.vault);
    const failure = new Error('injected record write failure');
    assert.throws(() => createRun(fx.vault, CHOICES, NOW, undefined, {
      writeRecord(fd) {
        writeFileSync(fd, '{');
        throw failure;
      },
    }), error => error === failure);
    assert.deepEqual(snapshot(fx.vault), before);
  });
}

test('a reader ticket writes the exact hand-in and leaves the run record unchanged', async t => {
  const fx = runFixture(t);
  const original = readFileSync(fx.record);
  const result = { pages: [page({ subjectName: 'Subject', subjectVersion: '1' })] };
  assert.deepEqual(await handIn(fx, result, fx.tickets.readers[1]), accepted);
  assert.deepEqual(JSON.parse(readFileSync(join(fx.folder, 'slot-2.json'), 'utf8')), handInFile(result));
  assert.deepEqual(readFileSync(fx.record), original);
  assert.deepEqual(readdirSync(fx.folder).sort(), ['run.json', 'slot-2.json']);
  assert.deepEqual(readdirSync(fx.vault).sort(), ['.capture-operations', '.research-tasks']);
});

for (const [name, reason, prepare] of [
  ['an empty ticket', 'no-ticket', () => ''],
  ['a well-formed ticket whose hash was never issued', 'bad-ticket', fx => `${fx.runKey}.r1.${'A'.repeat(43)}`],
  ['a slot-two ticket with its slot digit changed to one', 'bad-ticket', fx => fx.tickets.readers[1].replace('.r2.', '.r1.')],
  ['a ticket whose run key was replaced with another run’s key', 'bad-ticket', fx => {
    const another = createRun(fx.vault, CHOICES, NOW);
    return fx.tickets.readers[0].replace(fx.runKey, another.runKey);
  }],
  ['a valid step ticket', 'wrong-tool', fx => fx.tickets.step],
  ['a well-formed step ticket that the run did not issue', 'bad-ticket', fx => {
    const issued = fx.tickets.step;
    return issued.slice(0, -1) + (issued.endsWith('A') ? 'E' : 'A');
  }],
  ['a slot-three ticket for a two-slot record written by hand', 'bad-ticket', fx => {
    const ticket = `${KEY}.r3.${'A'.repeat(43)}`;
    const folder = join(fx.vault, '.research-tasks', KEY);
    mkdirSync(folder);
    writeFileSync(join(folder, 'run.json'), JSON.stringify({
      schemaVersion: 1, vault: fx.vault, created: NOW.toISOString(), expires: '2026-01-01T06:00:00.000Z',
      question: 'Why?', storeText: false, liveCheck: true,
      slots: [{ ticketSha256: sha('unused') }, { ticketSha256: sha(ticket) }], step: { ticketSha256: sha('step') },
      judge: { ticketSha256: sha('judge') },
    }));
    return ticket;
  }],
  ['a ticket at the expiry instant', 'expired', fx => {
    fx.now = new Date('2026-01-01T06:00:00.000Z');
    return fx.tickets.readers[0];
  }],
  ['a ticket one millisecond after expiry', 'expired', fx => {
    fx.now = new Date('2026-01-01T06:00:00.001Z');
    return fx.tickets.readers[0];
  }],
]) {
  test(`hand_in refuses ${name} and leaves the vault unchanged`, async t => {
    const fx = runFixture(t);
    await rejectsHandIn(fx, reason, EMPTY, prepare(fx));
  });
}

test('hand_in accepts a ticket one millisecond before expiry', async t => {
  const fx = runFixture(t);
  fx.now = new Date('2026-01-01T05:59:59.999Z');
  assert.deepEqual(await handIn(fx), accepted);
  assert.deepEqual(JSON.parse(readFileSync(fx.slot, 'utf8')), handInFile(EMPTY));
});

test('hand_in refuses a well-formed ticket for an absent run and leaves the task folder untouched', async t => {
  const fx = runFixture(t);
  await rejectsHandIn(fx, 'bad-ticket', EMPTY, `${KEY}.r1.${'A'.repeat(43)}`);
});

test('hand_in refuses a ticket after research cancel and leaves the run unchanged', async t => {
  const fx = runFixture(t, new Date());
  assert.deepEqual(child(fx, CLI, ['research', 'cancel', fx.runKey]), { status: 0, stdout: '', stderr: '' });
  const refusal = { reason: 'cancelled' };
  await rejectsHandIn(fx, refusal.reason);
});

for (const [name, alter] of [
  ['an unknown field', record => { record.extra = true; }],
  ['an unknown schema version', record => { record.schemaVersion = 6; }],
  ['a different vault path', (record, fx) => { record.vault = fx.cwd; }],
  ['a missing field', record => { delete record.question; }],
  ['a field of the wrong type', record => { record.liveCheck = 'no'; }],
  ['no reader slots', record => { record.slots = []; }],
  ['nine reader slots', record => { record.slots = Array(9).fill(record.slots[0]); }],
  ['a malformed ticket hash', record => { record.slots[0].ticketSha256 = 'g'.repeat(64); }],
  ['an unknown slot field', record => { record.slots[0].extra = true; }],
  ['an expiry outside six hours', record => { record.expires = '2026-01-01T05:00:00.000Z'; }],
]) {
  test(`hand_in refuses a run record with ${name}`, async t => {
    const fx = runFixture(t);
    const record = JSON.parse(readFileSync(fx.record, 'utf8'));
    alter(record, fx);
    writeFileSync(fx.record, JSON.stringify(record));
    assert.throws(() => readRun(fx.vault, fx.runKey), /invalid research run/);
    await rejectsHandIn(fx, 'bad-ticket');
  });
}

// The correction round's tickets (spec 59 stage 3, step 1): judge2 of kind j2 and reviewer2 of kind v2, on a run of version 4.
test('research start prints a judge2 and a reviewer2 ticket and stores their hashes in the run record', { timeout: CHILD_TIMEOUT_MS }, t => {
  const fx = fixture(t);
  const { status, stdout, stderr } = child(fx, CLI, ['research', 'start', ...START]);
  assert.equal(status, 0, stderr);
  const { runKey, tickets, version } = JSON.parse(stdout);
  assert.equal(version, 5);
  assert.match(tickets.judge2, new RegExp(`^${runKey}\\.j2\\.[A-Za-z0-9_-]{43}$`));
  assert.match(tickets.reviewer2, new RegExp(`^${runKey}\\.v2\\.[A-Za-z0-9_-]{43}$`));
  const { judge2, reviewer2 } = JSON.parse(readFileSync(join(fx.vault, '.research-tasks', runKey, 'run.json'), 'utf8'));
  assert.deepEqual({ judge2, reviewer2 }, { judge2: { ticketSha256: sha(tickets.judge2) }, reviewer2: { ticketSha256: sha(tickets.reviewer2) } });
});

for (const [name, version, alter] of [
  ['a version-3 record with a judge2 key', 3, record => { record.judge2 = record.judge; }],
  ['a version-4 record without judge2', 4, record => { delete record.judge2; }],
  ['a version-4 record without reviewer2', 4, record => { delete record.reviewer2; }],
  ['a version-4 record whose judge2 is no ticket hash', 4, record => { record.judge2 = { ticketSha256: 'g'.repeat(64) }; }],
]) {
  test(`${name} is refused as an invalid run, and a hand-in on it stores nothing`, async t => {
    const fx = runFixture(t, NOW, { version });
    const record = JSON.parse(readFileSync(fx.record, 'utf8'));
    assert.equal(readRun(fx.vault, fx.runKey).schemaVersion, version);
    alter(record);
    writeFileSync(fx.record, JSON.stringify(record));
    assert.throws(() => readRun(fx.vault, fx.runKey), /invalid research run/);
    await rejectsHandIn(fx, 'bad-ticket');
  });
}

for (const role of ['judge2', 'reviewer2']) {
  test(`run_step refuses a ${role} ticket with wrong-tool and changes no file`, async t => {
    const fx = runFixture(t);
    const before = snapshot(fx.vault);
    assert.deepEqual(await call(fx, 'run_step', { ticket: fx.tickets[role] }), refused('wrong-tool'));
    assert.deepEqual(snapshot(fx.vault), before);
  });

  test(`read_evidence answers not-ready to a ${role} ticket and changes no file`, async t => {
    const fx = runFixture(t);
    const before = snapshot(fx.vault);
    assert.deepEqual(await call(fx, 'read_evidence', { ticket: fx.tickets[role], view: 'list' }), refused('not-ready'));
    assert.deepEqual(snapshot(fx.vault), before);
  });

  test(`a reader's hand-in whose claim holds a ${role} ticket is refused and stores nothing`, async t => {
    const fx = runFixture(t);
    await rejectsHandIn(fx, 'bad-result bad-text', { pages: [page({ claims: [{ claim: 'Use ' + fx.tickets[role], quote: 'A quote' }] })] });
  });
}

for (const [role, kind] of [['judge', 'j2'], ['reviewer', 'v2']]) {
  test(`a ${kind} ticket made from a version-3 run's ${role} ticket is bad-ticket, and nothing is stored`, async t => {
    const fx = runFixture(t, NOW, { version: 3 });
    const { tickets } = fx;
    assert.deepEqual(Object.keys(tickets), ['readers', 'step', 'judge', 'reviewer']);
    await rejectsHandIn(fx, 'bad-ticket', EMPTY, tickets[role].replace(/\.[jv]\./, `.${kind}.`));
  });
}

test('hand_in returns the fixed internal error for an incomplete run record without changing it', async t => {
  const fx = runFixture(t);
  writeFileSync(fx.record, '{');
  const before = snapshot(fx.folder);
  const input = JSON.stringify(request('hand_in', { ticket: fx.tickets.readers[0], result: EMPTY }));
  assert.equal(await handleDeskLine(input, fx), JSON.stringify({
    jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'internal error' },
  }));
  assert.deepEqual(snapshot(fx.folder), before);
});

test('research cancel exits 2 for an invalid run record and does not leave a marker', t => {
  const fx = runFixture(t, new Date());
  const record = JSON.parse(readFileSync(fx.record, 'utf8'));
  record.step = { ticketSha256: 'bad-hash' };
  writeFileSync(fx.record, JSON.stringify(record));
  const before = snapshot(fx.cwd);
  const { status, stdout, stderr } = child(fx, CLI, ['research', 'cancel', fx.runKey]);
  assert.deepEqual({ status, stdout }, { status: 2, stdout: '' });
  assert.match(stderr, /^error: /);
  assert.deepEqual(snapshot(fx.cwd), before);
});

test('research cancel selects its explicit vault and preserves the run record', async t => {
  const fx = runFixture(t);
  const before = snapshot(fx.folder);
  assert.equal(await runResearch({ _: ['research', 'cancel', fx.runKey], vault: fx.vault }), 0);
  assert.equal(readFileSync(join(fx.folder, 'cancelled'), 'utf8'), '');
  assert.deepEqual(snapshot(fx.folder).filter(([name]) => name !== 'cancelled'), before);
});

test('a copy of the exact run record can be read through the vault’s real path', t => {
  const fx = runFixture(t);
  const alias = join(fx.cwd, 'alias');
  symlinkSync(fx.vault, alias, 'junction');
  assert.deepEqual(readRun(alias, fx.runKey), JSON.parse(readFileSync(fx.record, 'utf8')));
});

test('hand_in accepts a repeat without changing the slot bytes or modification time', async t => {
  const fx = runFixture(t);
  assert.deepEqual(await handIn(fx), accepted);
  const before = snapshot(fx.folder);
  assert.deepEqual(await handIn(fx), accepted);
  assert.deepEqual(snapshot(fx.folder), before);
});

test('hand_in accepts a repeat with page and claim keys in a different order', async t => {
  const fx = runFixture(t);
  const original = page({ subjectName: 'Name', subjectVersion: 'Version' });
  assert.deepEqual(await handIn(fx, { pages: [original] }), accepted);
  const reordered = Object.fromEntries(Object.entries(original).reverse());
  reordered.claims = [{ quote: 'A quote', claim: 'A claim' }];
  const before = snapshot(fx.folder);
  assert.deepEqual(await handIn(fx, { pages: [reordered] }), accepted);
  assert.deepEqual(snapshot(fx.folder), before);
});

test('hand_in refuses another result for a used slot and preserves its file', async t => {
  const fx = runFixture(t);
  assert.deepEqual(await handIn(fx), accepted);
  await rejectsHandIn(fx, 'already-used', { pages: [page()] });
});

test('hand_in refuses a given-up slot and preserves its file', async t => {
  const fx = runFixture(t);
  mkdirSync(join(fx.vault, '.capture-operations'));
  writeFileSync(fx.slot, '{"kind":"given-up"}\n');
  await rejectsHandIn(fx, 'slot-closed');
});

test('hand_in for slot one leaves an existing slot two unchanged', async t => {
  const fx = runFixture(t);
  const otherSlot = join(fx.folder, 'slot-2.json');
  writeFileSync(otherSlot, '{"kind":"given-up"}\n');
  const before = snapshot(fx.folder).find(([name]) => name === 'slot-2.json');
  assert.deepEqual(await handIn(fx), accepted);
  assert.deepEqual(snapshot(fx.folder).find(([name]) => name === 'slot-2.json'), before);
});

test('hand_in for slot one does not create an unused slot two file', async t => {
  const fx = runFixture(t);
  assert.deepEqual(await handIn(fx), accepted);
  assert.deepEqual(readdirSync(fx.folder).sort(), ['run.json', 'slot-1.json']);
});

test('hand_in returns a fixed internal error and preserves an invalid slot file', async t => {
  const fx = runFixture(t);
  writeFileSync(fx.slot, JSON.stringify({ ...handInFile(EMPTY), resultSha256: sha('different') }));
  const before = snapshot(fx.folder);
  assert.deepEqual(await handleDeskMessage(request('hand_in', { ticket: fx.tickets.readers[0], result: EMPTY }), fx), {
    jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'internal error' },
  });
  assert.deepEqual(snapshot(fx.folder), before);
});

for (const [name, reason, result] of [
  ['an unknown result key', 'unknown-field', { pages: [], privateMarker: 'privateMarker' }],
  ['an unknown page key', 'unknown-field', { pages: [page({ privateMarker: 'privateMarker' })] }],
  ['an unknown claim key', 'unknown-field', { pages: [page({ claims: [{ claim: 'a', quote: 'b', privateMarker: 'privateMarker' }] })] }],
  ['a missing pages key', 'missing-field', {}],
  ['a number for a page title', 'wrong-type', { pages: [page({ title: 7 })] }],
  ['a title of 301 code points', 'too-long', { pages: [page({ title: 'a'.repeat(301) })] }],
  ['an empty summary', 'empty', { pages: [page({ summary: '  ' })] }],
  ['an empty optional subject version', 'empty', { pages: [page({ subjectVersion: '' })] }],
  ['a ninth page', 'too-many-pages', { pages: Array(9).fill(page()) }],
  ['a ninth claim', 'too-many-claims', { pages: [page({ claims: Array(9).fill({ claim: 'a', quote: 'b' }) })] }],
  ['a lone surrogate', 'bad-text', { pages: [page({ title: '\ud800' })] }],
  ['U+2028 in title', 'bad-text', { pages: [page({ title: 'first\u2028second' })] }],
  ['a tab in url', 'bad-text', { pages: [page({ url: 'https://example.org/fir\tst' })] }],
  ['a NUL character', 'bad-text', { pages: [page({ title: 'a\0b' })] }],
]) {
  test(`hand_in refuses ${name} without changing any run file`, async t => {
    const fx = runFixture(t);
    await rejectsHandIn(fx, 'bad-result ' + reason, result);
  });
}

for (const field of ['url', 'title', 'domain', 'topics', 'authorityTier', 'authorityBasis', 'summary', 'subjectName', 'subjectVersion']) {
  test(`hand_in refuses a line feed in ${field} without changing any run file`, async t => {
    const fx = runFixture(t);
    await rejectsHandIn(fx, 'bad-result bad-text', { pages: [page({ [field]: 'first\nsecond' })] });
  });
}

for (const field of ['topics', 'domain']) {
  for (const [name, value] of [
    ...['release]', 'a[b', '{x}', '- x', 'x: y', 'x #y', '"x"', 'true', 'oFf', '1.5', 'http,,tls',
      '0xFF', '0o17', '0b101', '2025-12-04', '1e3', '1_000', '12:30', '.5', '-.inf', 'deadbeef', 'x86-64']
      .map(value => [JSON.stringify(value), value]),
    ['a blank list', '  '], ['a value of 65 code points', '𐐀'.repeat(65)],
  ]) {
    test(`hand_in refuses ${name} in ${field} without changing any run file`, async t => {
      const fx = runFixture(t);
      await rejectsHandIn(fx, 'bad-result bad-text', { pages: [page({ [field]: value })] });
    });
  }
  for (const [name, value] of [
    ...['test-driven-development', 'C sharp', 'node.js', 'my_topic', '日本語', 'v2', 'es2025 modules', 'beta']
      .map(value => [value, value]),
    ['two comma-separated values with surrounding spaces', ' http , tls '],
    ['a value of 64 code points', '𐐀'.repeat(64)],
  ]) {
    test(`hand_in accepts ${name} in ${field}`, async t => {
      const fx = runFixture(t);
      const result = { pages: [page({ domain: 'learning', topics: 'http', [field]: value })] };
      assert.deepEqual(await handIn(fx, result), accepted);
      assert.deepEqual(JSON.parse(readFileSync(fx.slot, 'utf8')), handInFile(result));
    });
  }
}

const frontmatterFields = ['title', 'summary', 'subjectName', 'subjectVersion'];
for (const field of frontmatterFields) {
  for (const [name, value] of [
    ['a YAML keyword', 'false'],
    ['a leading quote mark', '"Quoted heading'],
    ['Markdown markup', 'Details [here](guide)'],
    ['an HTML opener', 'Details <em'],
    ['an address', 'Details https://example.org'],
    ['hidden characters', 'Guide‮󠁉 details'],
  ]) {
    test(`hand_in refuses ${name} in reader ${field}`, async t => {
      const fx = runFixture(t);
      await rejectsHandIn(fx, 'bad-result bad-text', { pages: [page({ [field]: value })] });
    });
  }
}

for (const [field, value] of [['title', 'Reference guide: examples'], ['subjectVersion', '22.6.0'], ['title', '日本語の資料']]) {
  test(`hand_in accepts ${value} as reader ${field}`, async t => {
    const fx = runFixture(t);
    const result = { pages: [page({ [field]: value })] };
    assert.deepEqual(await handIn(fx, result), accepted);
    assert.deepEqual(JSON.parse(readFileSync(fx.slot, 'utf8')), handInFile(result));
  });
}

const ticketText = `run-012345abcdef.v.${'A'.repeat(43)}`;
for (const field of ['url', 'domain', 'topics', 'authorityTier', 'authorityBasis', ...frontmatterFields, 'claim', 'quote']) {
  test(`hand_in refuses a ticket-shaped substring in reader ${field}`, async t => {
    const fx = runFixture(t);
    // A ticket from another run tests the shape independently of ticket validity.
    const text = field === 'url' ? 'https://example.org/' + ticketText : 'X ' + ticketText;
    const result = ['claim', 'quote'].includes(field) ? multilineResult(field, text) : { pages: [page({ [field]: text })] };
    await rejectsHandIn(fx, 'bad-result bad-text', result);
  });
}

const multilineResult = (field, text) => ({ pages: [page(field === 'summary' ? { summary: text }
  : { claims: [{ claim: 'The claim.', quote: 'The quotation.', [field]: text }] })] });

test('hand_in refuses hidden characters in a reader claim', async t => {
  const fx = runFixture(t);
  await rejectsHandIn(fx, 'bad-result bad-text', multilineResult('claim', 'before‮󠁉after'));
});

for (const field of ['summary', 'claim', 'quote']) {
  for (const [name, character] of [['U+000B', '\u000B'], ['U+000C', '\u000C']]) {
    test(`hand_in refuses ${name} in ${field} without changing any run file`, async t => {
      const fx = runFixture(t);
      await rejectsHandIn(fx, 'bad-result bad-text', multilineResult(field, 'first' + character + 'second'));
    });
  }
  for (const [name, character] of [['tab', '\t'], ['line feed', '\n'], ['carriage return', '\r']]) {
    if (field === 'summary') {
      if (name === 'line feed') continue; // The single-line field loop covers this case.
      test(`hand_in refuses a ${name} in summary without changing any run file`, async t => {
        const fx = runFixture(t);
        await rejectsHandIn(fx, 'bad-result bad-text', multilineResult(field, 'first' + character + 'second'));
      });
      continue;
    }
    test(`hand_in preserves a ${name} in ${field}`, async t => {
      const fx = runFixture(t);
      const result = multilineResult(field, 'first' + character + 'second');
      assert.deepEqual(await handIn(fx, result), accepted);
      assert.deepEqual(JSON.parse(readFileSync(fx.slot, 'utf8')), handInFile(result));
    });
  }
}

for (const [name, character] of [['U+FFFE', '\uFFFE'], ['U+FFFF', '\uFFFF']]) {
  for (const field of ['url', 'title', 'domain', 'topics', 'authorityTier', 'authorityBasis', 'summary',
    'subjectName', 'subjectVersion', 'claim', 'quote']) {
    test(`hand_in refuses ${name} in ${field} without changing any run file`, async t => {
      const fx = runFixture(t);
      const text = 'first' + character + 'second';
      const fields = field === 'claim' || field === 'quote'
        ? { claims: [{ claim: 'The claim.', quote: 'The quotation.', [field]: text }] }
        : { [field]: text };
      await rejectsHandIn(fx, 'bad-result bad-text', { pages: [page(fields)] });
    });
  }
}

// A JSON toJSON property also exercises the recursive serializer on Node versions with a fast path.
const nestedValue = '{"toJSON":null,"nested":' + '['.repeat(99999) + '0' + ']'.repeat(99999) + '}';
for (const [name, resultJson, reason] of [
  ['an unknown result key with a value nested 100000 levels deep', `{"pages":[],"extra":${nestedValue}}`, 'unknown-field'],
  ['a pages value nested 100000 levels deep', `{"pages":${nestedValue}}`, 'wrong-type'],
]) {
  test(`the wire handler refuses ${name} without changing any run file`, async t => {
    const fx = runFixture(t);
    const before = snapshot(fx.folder);
    const input = JSON.stringify(request('hand_in', { ticket: fx.tickets.readers[0], result: null }))
      .replace('"result":null', '"result":' + resultJson);
    assert.equal(await handleDeskLine(input, fx), JSON.stringify({
      jsonrpc: '2.0', id: 1, result: refused('bad-result ' + reason),
    }));
    assert.deepEqual(snapshot(fx.folder), before);
  });
}

test('hand_in accepts a title of 300 characters outside the Basic Multilingual Plane', async t => {
  const fx = runFixture(t);
  assert.equal(RESULT_TEXT_LIMITS.title, 300);
  const result = { pages: [page({ title: '🧭'.repeat(300) })] };
  assert.deepEqual(await handIn(fx, result), accepted);
  assert.deepEqual(JSON.parse(readFileSync(fx.slot, 'utf8')), handInFile(result));
});

test('the server refuses a roughly 300000-byte hand-in at the result limit and keeps the run unchanged', t => {
  const fx = runFixture(t, new Date());
  const result = { pages: [page({ title: 'é'.repeat(150000) })] };
  const input = JSON.stringify(request('hand_in', { ticket: fx.tickets.readers[0], result })) + '\n';
  assert.ok(Buffer.byteLength(input) >= 300000 && Buffer.byteLength(input) < 301000);
  const before = snapshot(fx.folder);
  assert.deepEqual(child(fx, SERVER, [], { input }), {
    status: 0, stdout: JSON.stringify({ jsonrpc: '2.0', id: 1, result: refused('too-large') }) + '\n', stderr: '',
  });
  assert.deepEqual(snapshot(fx.folder), before);
});

function sizedResult(bytes) {
  const claims = Array(8).fill({ claim: 'A claim', quote: '🧭'.repeat(1000) });
  const result = { pages: Array.from({ length: 8 }, () => page({ claims })) };
  const remaining = bytes - Buffer.byteLength(JSON.stringify(result));
  result.pages[0].summary += '🧭'.repeat(Math.floor(remaining / 4)) + 'a'.repeat(remaining % 4);
  assert.equal(Buffer.byteLength(JSON.stringify(result)), bytes);
  return result;
}

test('hand_in accepts a result of exactly 262144 UTF-8 bytes', async t => {
  const fx = runFixture(t);
  const result = sizedResult(262144);
  assert.deepEqual(await handIn(fx, result), accepted);
  assert.deepEqual(JSON.parse(readFileSync(fx.slot, 'utf8')), handInFile(result));
});

test('hand_in refuses a result of 262145 UTF-8 bytes and leaves the run unchanged', async t => {
  const fx = runFixture(t);
  const result = sizedResult(262145);
  const before = snapshot(fx.folder);
  assert.deepEqual(await handIn(fx, result), refused('too-large'));
  assert.deepEqual(snapshot(fx.folder), before);
});

for (const [name, tool, makeArgs, reason] of [
  ['an unknown tool', 'constructor', () => null, 'unknown-tool'],
  ['non-object arguments', 'hand_in', ticket => Object.assign([], { ticket, result: EMPTY }), 'bad-arguments'],
  ['a non-string ticket', 'hand_in', () => ({ ticket: 7, result: EMPTY }), 'bad-arguments'],
  ['an extra hand-in argument', 'hand_in', ticket => ({ ticket, result: EMPTY, value: 'removed' }), 'bad-arguments'],
  ['an absent result', 'hand_in', ticket => ({ ticket }), 'bad-arguments'],
  ['a null result', 'hand_in', ticket => ({ ticket, result: null }), 'bad-arguments'],
  ['an array result', 'hand_in', ticket => ({ ticket, result: [] }), 'bad-arguments'],
  ['a non-plain result', 'hand_in', ticket => ({ ticket, result: new Date() }), 'bad-arguments'],
  ['an extra read_evidence argument', 'read_evidence', ticket => ({ ticket, result: EMPTY }), 'bad-arguments'],
  ['an extra run_step argument', 'run_step', ticket => ({ ticket, result: EMPTY }), 'bad-arguments'],
]) {
  test(`desk refuses ${name} before checking a ticket and leaves the run unchanged`, async t => {
    const fx = runFixture(t);
    const before = snapshot(fx.folder);
    assert.deepEqual(await call(fx, tool, makeArgs(fx.tickets.readers[0])), refused(reason));
    assert.deepEqual(snapshot(fx.folder), before);
  });
}

test('refusal text never repeats a marker in a tool name, ticket, result key or string value', async t => {
  const fx = runFixture(t);
  const before = snapshot(fx.folder);
  const marker = 'privateMarker';
  const validTicket = fx.tickets.readers[0];
  const cases = [
    [marker, null, 'unknown-tool'],
    ['hand_in', { ticket: marker, result: { pages: [page({ title: marker })] } }, 'bad-ticket'],
    ['hand_in', { ticket: validTicket, result: { pages: [], [marker]: marker } }, 'bad-result unknown-field'],
    ['hand_in', { ticket: validTicket, result: { pages: [page({ title: marker + '\0' })] } }, 'bad-result bad-text'],
  ];
  for (const [tool, args, reason] of cases) {
    const answer = await handleDeskLine(JSON.stringify(request(tool, args)), fx);
    assert.doesNotMatch(answer, new RegExp(marker));
    assert.equal(answer, JSON.stringify({ jsonrpc: '2.0', id: 1, result: refused(reason) }));
    assert.deepEqual(snapshot(fx.folder), before);
  }
});

for (const [name, ticket, reason] of [['an empty ticket', '', 'no-ticket'], ['a malformed ticket', 'malformed', 'bad-ticket']]) {
  test(`read_evidence refuses ${name} without resolving or touching a missing vault`, { timeout: 20000 }, t => {
    const fx = fixture(t, { missingVault: true });
    const before = snapshot(fx.cwd);
    const input = JSON.stringify(request('read_evidence', { ticket, view: 'list' })) + '\n';
    const stdout = JSON.stringify({ jsonrpc: '2.0', id: 1, result: refused(reason) }) + '\n';
    assert.deepEqual(child(fx, SERVER, [], { input, nodeArgs: resolverTripwire({ vault: fx.vault }) }), {
      status: 0, stdout, stderr: '',
    });
    assert.deepEqual(snapshot(fx.cwd), before);
  });
}

for (const [name, ticket, reason] of [['an empty ticket', '', 'no-ticket'], ['a malformed ticket', 'malformed', 'bad-ticket']]) {
  test(`run_step refuses ${name} without resolving or touching a missing vault`, { timeout: 20000 }, t => {
    const fx = fixture(t, { missingVault: true });
    const before = snapshot(fx.cwd);
    const input = JSON.stringify(request('run_step', { ticket })) + '\n';
    const stdout = JSON.stringify({ jsonrpc: '2.0', id: 1, result: refused(reason) }) + '\n';
    assert.deepEqual(child(fx, SERVER, [], { input, nodeArgs: resolverTripwire({ vault: fx.vault }) }), {
      status: 0, stdout, stderr: '',
    });
    assert.equal(existsSync(fx.vault), false);
    assert.deepEqual(snapshot(fx.cwd), before);
  });
}

test('desk probe-run receives the normal unknown-command diagnostic and usage lists research', t => {
  const fx = fixture(t);
  const before = snapshot(fx.cwd);
  const { status, stdout, stderr } = child(fx, CLI, ['desk', 'probe-run']);
  assert.deepEqual({ status, stdout }, { status: 1, stdout: '' });
  assert.match(stderr, /^unknown command: desk\nresearch-vault <command> \[options\]\n/);
  const commands = stderr.match(/^commands: (.+)$/m)[1].split('|');
  assert.ok(commands.includes('research'));
  assert.ok(!commands.includes('desk'));
  assert.deepEqual(snapshot(fx.cwd), before);
});

test('research start prints plugin reader values even when the vault taxonomy differs', { timeout: CHILD_TIMEOUT_MS }, t => {
  const fx = fixture(t);
  writeFileSync(join(fx.vault, 'taxonomy.json'), JSON.stringify({
    ...PLUGIN_TAXONOMY, domain: ['local-domain'], authority_tier: ['local-tier'], authority_basis: ['local-basis'],
  }));
  const { status, stdout, stderr } = child(fx, CLI, ['research', 'start', ...START, '--vault', fx.vault]);
  assert.equal(status, 0, stderr);
  assert.deepEqual(JSON.parse(stdout).values, {
    domain: PLUGIN_TAXONOMY.domain, authorityTier: PLUGIN_TAXONOMY.authority_tier, authorityBasis: PLUGIN_TAXONOMY.authority_basis,
  });
});

test('capture uses plugin domains to refuse an unlisted page and capture a listed page with a malformed vault taxonomy', async t => {
  const fx = runFixture(t);
  writeFileSync(join(fx.vault, 'taxonomy.json'), '{');
  writeFileSync(join(fx.cwd, '.research-vault.json'), JSON.stringify({
    vault: 'vault', taxonomy_extensions: { domain: ['local-domain'] },
  }));
  const allowed = page({ url: 'https://example.org/guide', title: 'Domain guide', domain: 'software-engineering',
    authorityTier: 'primary', authorityBasis: 'official-docs', claims: [] });
  assert.deepEqual(await handIn(fx, { pages: [{ ...allowed, domain: 'unlisted-research-domain' }] }), accepted);
  const refusedNetwork = () => { assert.fail('neither page should make a request'); };
  const transport = { lookup: refusedNetwork, request: refusedNetwork };
  const result = await call({ ...fx, transport }, 'run_step', {
    ticket: fx.tickets.step, giveUp: [2],
  });
  assert.equal(JSON.parse(result.content[0].text).next, 'no-pages');
  assert.deepEqual((await runResearchStep(fx.tickets.step, [], { flag: fx.vault, now: fx.now, transport })).pages, [
    { i: 0, status: 'failed', code: 'invalid-value', quotesChecked: 0, quotesFound: 0 },
  ]);
  assert.equal(existsSync(join(fx.vault, 'sources')), false);
  assert.equal(existsSync(join(fx.folder, 'fetch-count.json')), false);

  const control = { ...fx, ...createRun(fx.vault, { ...CHOICES, storeText: false }, fx.now), transport };
  assert.deepEqual(await handIn(control, { pages: [allowed] }), accepted);
  const captured = await call(control, 'run_step', { ticket: control.tickets.step, giveUp: [2] });
  assert.equal(JSON.parse(captured.content[0].text).next, 'judge');
  assert.equal((await runResearchStep(control.tickets.step, [], { flag: fx.vault, now: fx.now, transport })).pages[0].status, 'captured');
  assert.ok(statSync(join(fx.vault, 'sources', '2026-01-01-domain-guide.md')).isFile());
});

// The unprotected workflow keeps its quote and plan files in the run folder. The folder is made by the CLI, at its own place in the vault.
const researchCli = (cwd, ...argv) => spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'research-vault.mjs'), 'research', ...argv], {
  cwd, env: testEnv(), encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL',
});

test('research folder creates the run folder of an unprotected run inside the vault and prints its path', () => {
  const vault = realpathSync(tmpVault('rv-run-folder-'));
  const result = researchCli(vault, 'folder', 'run-abc123', '--vault', vault);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, join(vault, '.research-tasks', 'run-abc123') + '\n');
  assert.ok(statSync(join(vault, '.research-tasks', 'run-abc123')).isDirectory());
  assert.equal(researchCli(vault, 'folder', 'run-abc123', '--vault', vault).status, 0, 'a second call finds the folder and succeeds');
});

test('research folder refuses a .research-tasks that is a link to a folder outside the vault and creates nothing there', () => {
  const vault = realpathSync(tmpVault('rv-run-folder-'));
  const outside = realpathSync(tmpVault('rv-run-outside-'));
  const before = readdirSync(outside).sort();
  symlinkSync(outside, join(vault, '.research-tasks'), 'dir');
  const result = researchCli(vault, 'folder', 'run-abc123', '--vault', vault);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^error: \.research-tasks\/: path is outside its workspace folder or cannot be resolved\n$/);
  assert.deepEqual(readdirSync(outside).sort(), before, 'the outside folder holds the same names');
});

test('research folder refuses a run folder that is a link to a folder outside the vault, and a run key of another shape', () => {
  const vault = realpathSync(tmpVault('rv-run-folder-'));
  const outside = realpathSync(tmpVault('rv-run-outside-'));
  const before = readdirSync(outside).sort();
  mkdirSync(join(vault, '.research-tasks'));
  symlinkSync(outside, join(vault, '.research-tasks', 'run-abc123'), 'dir');
  const linked = researchCli(vault, 'folder', 'run-abc123', '--vault', vault);
  assert.equal(linked.status, 2, linked.stdout + linked.stderr);
  assert.equal(linked.stdout, '');
  assert.deepEqual(readdirSync(outside).sort(), before, 'the outside folder holds the same names');
  const shaped = researchCli(vault, 'folder', '../x', '--vault', vault);
  assert.equal(shaped.status, 2);
  assert.equal(shaped.stderr, 'error: research folder takes a run key: run- and six or more letters or digits\n');
  assert.deepEqual(readdirSync(vault).filter((name) => name === 'x'), []);
});

test('research folder refuses an existing run folder that holds a link, and leaves the link and its target as they are', () => {
  const vault = realpathSync(tmpVault('rv-run-folder-'));
  const outside = join(realpathSync(tmpVault('rv-run-outside-')), 'target.txt');
  writeFileSync(outside, 'keep\n');
  const run = join(vault, '.research-tasks', 'run-abc123');
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, 'plan-1.json'), '[]');
  assert.equal(researchCli(vault, 'folder', 'run-abc123', '--vault', vault).status, 0, 'a run folder of regular files is accepted');
  symlinkSync(outside, join(run, 'quotes-1.json'));
  const result = researchCli(vault, 'folder', 'run-abc123', '--vault', vault);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'error: research folder: the run folder holds an entry that is not a regular file. Use a new run key.\n');
  assert.equal(readlinkSync(join(run, 'quotes-1.json')), outside);
  assert.equal(readFileSync(outside, 'utf8'), 'keep\n');
});

