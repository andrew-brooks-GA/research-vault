import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs, { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, realpathSync, rmSync, symlinkSync,
  utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { handleDeskLine, handleDeskMessage } from '../bin/lib/desk.ts';
import { handInProposal, noPreflight, PROPOSAL_LIMITS } from '../bin/lib/research-proposal.ts';
import { cancelRun, checkHandInTicket, createRun } from '../bin/lib/research-run.ts';
import { testEnv, tmpVault, watchFileOpens } from './helpers.mjs';

// Contract limits in code points: title 200, summary 300, question 600, claim 600,
// p 2000, quote 1200, code 4000.
// There are up to 16 added claims, up to 12 notes, up to 12 questions, up to 16 references.
// There are 1 to 40 note blocks, 0 to 20 question blocks and 1 to 20 list items.
// There are 1 to 20 answer blocks, 0 to 60 evidence blocks and 0 to 20 recommendation blocks.
// The source step names its evidence files quotes-<i>.json.
const NOW = new Date('2026-01-02T03:04:00.000Z');
const EXPIRED = new Date('2026-01-02T09:04:00.000Z');
const FOUND = 'A whole sentence appears inside the stored page.';
const ABSENT = 'This whole sentence does not occur anywhere.';
const MARKER = 'privateProposalMarker';
const FIRST = 'proposal-1.json';
const PLAN = 'plan-result-1.json';
const ACCEPTED = { content: [{ type: 'text', text: 'accepted: hand_in' }] };
const INTERNAL = { code: -32603, message: 'internal error' };
const request = (name, args) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
const refusal = reason => ({ content: [{ type: 'text', text: 'refused: ' + reason }], isError: true });
// A shape refusal such as bad-proposal unknown-field is assembled from its prefix and reason.
const badProposal = reason => 'bad-proposal ' + reason;
const file = (fx, name) => join(fx.folder, name);
const load = (fx, name = FIRST) => JSON.parse(readFileSync(file(fx, name), 'utf8'));
const save = (fx, name, data) => writeFileSync(file(fx, name), JSON.stringify(data) + '\n');
const hash = result => createHash('sha256').update(JSON.stringify(result)).digest('hex');
const envelope = result => ({ kind: 'proposal', resultSha256: hash(result), result });
const paragraph = (p = 'The reference explains the result.', refs = ['c0']) => ({ p, refs });
const note = (title = 'Reference finding') => ({ title, summary: 'The reference supports this finding.',
  confidence: 'medium', blocks: [paragraph()] });
const question = (title = 'Open issue') => ({ title, question: 'Which cases need more evidence?', blocks: [] });
const page = (url, title, quotes) => ({
  url, title, domain: 'software-engineering', topics: 'http', authorityTier: 'primary', authorityBasis: 'official-docs',
  summary: 'An example summary.', claims: quotes.map(quote => ({ claim: 'This is a claim.', quote })),
});
function proposal() {
  return {
    claims: [
      { n: 0, verdict: 'verified' }, { n: 1, verdict: 'cut', claim: 'The wording is narrower.', reason: 'says-more' },
      { n: 2, verdict: 'dropped', reason: 'not-found' }, { n: 3, verdict: 'dropped', reason: 'not-found' },
    ],
    added: [{ page: 0, quote: FOUND }],
    notes: [{ ...note(), blocks: [paragraph(undefined, ['c0', 'a0']), { quote: 'c1' },
      { list: [paragraph()] }, { code: 'first\nsecond', language: 'js' }] }],
    questions: [question()],
    synthesis: { title: 'Overall finding', summary: 'The results are consistent.', confidence: 'medium',
      basis: 'interpretive', notes: [0], questions: [0], answer: [paragraph()], evidence: [paragraph()], recommendation: [paragraph()] },
  };
}

function run(vault, now = NOW) {
  const issued = createRun(vault, { question: 'What do the references say?', slots: 1, storeText: true, liveCheck: false }, now, undefined, { version: 1 });
  return { ...issued, folder: join(vault, '.research-tasks', issued.runKey) };
}

function fixture(t, extension, now = NOW) {
  const cwd = realpathSync.native(tmpVault('rv-proposal-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const vault = join(cwd, 'vault');
  mkdirSync(vault);
  if (extension) writeFileSync(join(cwd, '.research-vault.json'),
    JSON.stringify({ vault: 'vault', taxonomy_extensions: { confidence: [extension] } }));
  return { ...run(vault, now), cwd, vault, flag: vault, now, env: testEnv({ RESEARCH_VAULT_PATH: vault }) };
}

function transport() {
  const padding = 'Additional detail gives the source enough substance for a stored comparison. '.repeat(4);
  return {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    request(_options, respond) {
      const request = new EventEmitter();
      request.destroy = () => {};
      request.end = () => process.nextTick(() => {
        const response = new EventEmitter();
        response.statusCode = 200;
        response.headers = {};
        respond(response);
        response.emit('data', Buffer.from(`<html><p>${FOUND}</p><p>${padding}</p></html>`));
        response.emit('end');
      });
      return request;
    },
  };
}

async function call(fx, name, args, options) {
  const reply = await handleDeskMessage(request(name, args), { ...fx, ...options });
  return reply.result ?? reply.error;
}

async function closeReader(fx, extraPages = []) {
  const pages = [page('https://docs.example.org/guide.html', 'Reference guide', [FOUND, FOUND, ABSENT]),
    page('https://127.0.0.1/failed', 'Failed page', [ABSENT]), ...extraPages];
  assert.deepEqual(await call(fx, 'hand_in', { ticket: fx.tickets.readers[0], result: { pages } }), ACCEPTED);
}

async function finish(fx, extraPages) {
  await closeReader(fx, extraPages);
  const answer = await call(fx, 'run_step', { ticket: fx.tickets.step }, { transport: transport(), monotonicNow: () => 0 });
  assert.equal(JSON.parse(answer.content[0].text).status, 'complete');
}

async function finishedFixture(t, extension, now) {
  const fx = fixture(t, extension, now);
  await finish(fx);
  return fx;
}

const handIn = (fx, result = proposal(), { ticket = fx.tickets.judge, ...options } = {}) =>
  call(fx, 'hand_in', { ticket, result }, options);

function state(root, dir = root) {
  return readdirSync(dir).sort().flatMap(name => {
    const path = join(dir, name);
    const relative = path.slice(root.length + 1);
    const entry = lstatSync(path);
    if (entry.isSymbolicLink()) return [[relative, readlinkSync(path)]];
    if (entry.isDirectory()) return [[relative, null], ...state(root, path)];
    return [[relative, readFileSync(path)]];
  });
}

async function reject(fx, expected, ask) {
  const before = state(fx.vault);
  const reply = await ask();
  assert.deepEqual(state(fx.vault), before);
  assert.deepEqual(reply, typeof expected === 'string' ? refusal(expected) : expected);
  return reply;
}

async function accept(fx, result, name = FIRST, expected = result) {
  assert.deepEqual(await handIn(fx, result), ACCEPTED);
  assert.deepEqual(load(fx, name), envelope(expected));
}

function wrongSecret(ticket) {
  const [runKey, kind, secret] = ticket.split('.');
  return [runKey, kind, (secret.startsWith('A') ? 'B' : 'A') + secret.slice(1)].join('.');
}

test('judge hand-in writes only the exact proposal envelope in the run', async t => {
  const fx = await finishedFixture(t);
  const result = proposal();
  const before = state(fx.vault);
  await accept(fx, result);
  const relative = file(fx, FIRST).slice(fx.vault.length + 1);
  assert.deepEqual(state(fx.vault).filter(([path]) => path !== relative), before);
});

function reorderedProposal() {
  function reverse(value) {
    if (Array.isArray(value)) return value.map(reverse);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).reverse()
      .map(([key, entry]) => [key, reverse(entry)]));
    return value;
  }
  const result = reverse(proposal());
  result.notes[0].title = 'Reference \u202efinding';
  return result;
}

test('judge hand-in rebuilds the proposal in contract order and stores the cleaned title', async t => {
  const fx = await finishedFixture(t);
  const expected = proposal();
  const result = reorderedProposal();
  await accept(fx, result, FIRST, expected);
  assert.equal(readFileSync(file(fx, FIRST), 'utf8'), JSON.stringify(envelope(expected)) + '\n');
});

test('judge hand-in refuses an open reader slot before checking proposal size or fields', async t => {
  const fx = fixture(t);
  await reject(fx, 'not-ready', () => handIn(fx, { [MARKER]: 'x'.repeat(262145) }));
});

test('judge hand-in refuses a closed reader slot whose pages have no final rows', async t => {
  const fx = fixture(t);
  await closeReader(fx);
  await reject(fx, 'not-ready', () => handIn(fx));
});

for (const [name, reason, options] of [
  ['a reader ticket validates the same object as a reader result', 'bad-result unknown-field', fx => ({ ticket: fx.tickets.readers[0] })],
  ['a step ticket refuses hand-in', 'wrong-tool', fx => ({ ticket: fx.tickets.step })],
  ['a judge secret from another run refuses hand-in', 'bad-ticket', fx =>
    ({ ticket: fx.runKey + run(fx.vault).tickets.judge.slice(fx.runKey.length) })],
  ['a wrong judge secret refuses hand-in', 'bad-ticket', fx => ({ ticket: wrongSecret(fx.tickets.judge) })],
  ['a cancelled judge ticket refuses hand-in', 'cancelled', async fx => { await cancelRun(fx.vault, fx.runKey); return {}; }],
  ['an expired judge ticket refuses hand-in', 'expired', () => ({ now: EXPIRED })],
]) {
  test(name, async t => {
    const fx = await finishedFixture(t);
    const opts = await options(fx);
    await reject(fx, reason, () => handIn(fx, proposal(), opts));
  });
}

function cutShortRun(t, role) {
  const fx = fixture(t);
  writeFileSync(file(fx, 'run.json'), '{');
  return { fx, ticket: `${fx.runKey}.${role}.${'A'.repeat(43)}` };
}

test('a cut-short run record gives a made-up reader ticket the internal error on hand_in', async t => {
  const { fx, ticket } = cutShortRun(t, 'r1');
  await reject(fx, INTERNAL, () => handIn(fx, { pages: [] }, { ticket }));
});

test('a cut-short run record gives a made-up step ticket the internal error on run_step', async t => {
  const { fx, ticket } = cutShortRun(t, 's');
  await reject(fx, INTERNAL, () => call(fx, 'run_step', { ticket }));
});

const at = (value, path) => path.reduce((item, key) => item[key], value);
function set(value, path, entry) {
  at(value, path.slice(0, -1))[path.at(-1)] = entry;
}

function refuses(name, reason, edit) {
  test(name, async t => {
    const fx = await finishedFixture(t);
    const result = proposal();
    edit(result, fx);
    await reject(fx, badProposal(reason), () => handIn(fx, result));
  });
}

function accepts(name, edit) {
  test(name, async t => {
    const fx = await finishedFixture(t);
    const result = proposal();
    edit(result);
    await accept(fx, result);
  });
}

const shapes = [
  ['proposal', [], ['claims', 'added', 'notes', 'questions', 'synthesis']],
  ['verified claim row', ['claims', 0], ['n', 'verdict']],
  ['cut claim row', ['claims', 1], ['n', 'verdict'], ['claim', 'reason']],
  ['dropped claim row', ['claims', 2], ['n', 'verdict'], ['reason']],
  ['added claim', ['added', 0], ['page', 'quote']],
  ['note', ['notes', 0], ['title', 'summary', 'confidence', 'blocks']],
  ['question', ['questions', 0], ['title', 'question', 'blocks']],
  ['synthesis', ['synthesis'], ['title', 'summary', 'confidence', 'basis', 'notes', 'questions', 'answer', 'evidence', 'recommendation']],
  ['paragraph block', ['notes', 0, 'blocks', 0], ['p', 'refs']],
  ['quote block', ['notes', 0, 'blocks', 1], ['quote']],
  ['list block', ['notes', 0, 'blocks', 2], ['list']],
  ['list item', ['notes', 0, 'blocks', 2, 'list', 0], ['p', 'refs']],
  ['code block', ['notes', 0, 'blocks', 3], ['code', 'language']],
];

for (const [name, path, required, variants = []] of shapes) {
  refuses(`${name} refuses an unknown field`, 'unknown-field', result => { at(result, path)[MARKER] = 'extra'; });
  if (path.length) refuses(`${name} requires an object`, 'wrong-type', result => set(result, path, null));
  for (const key of required) {
    refuses(`${name} requires ${key}`, 'missing-field', result => { delete at(result, path)[key]; });
  }
  for (const key of variants) {
    refuses(`${name} requires ${key}`, 'bad-verdict', result => { delete at(result, path)[key]; });
  }
}

for (const [name, path] of [
  ['claims', ['claims']], ['added', ['added']], ['notes', ['notes']], ['questions', ['questions']],
  ['claim n', ['claims', 0, 'n']], ['claim verdict', ['claims', 0, 'verdict']],
  ['cut claim', ['claims', 1, 'claim']], ['cut reason', ['claims', 1, 'reason']],
  ['dropped reason', ['claims', 2, 'reason']], ['added page', ['added', 0, 'page']], ['added quote', ['added', 0, 'quote']],
  ['note title', ['notes', 0, 'title']], ['note summary', ['notes', 0, 'summary']],
  ['note confidence', ['notes', 0, 'confidence']], ['note blocks', ['notes', 0, 'blocks']],
  ['question title', ['questions', 0, 'title']], ['question text', ['questions', 0, 'question']],
  ['question blocks', ['questions', 0, 'blocks']],
  ['synthesis title', ['synthesis', 'title']], ['synthesis summary', ['synthesis', 'summary']],
  ['synthesis confidence', ['synthesis', 'confidence']], ['synthesis basis', ['synthesis', 'basis']],
  ['synthesis notes', ['synthesis', 'notes']], ['synthesis questions', ['synthesis', 'questions']],
  ['note position', ['synthesis', 'notes', 0]], ['question position', ['synthesis', 'questions', 0]],
  ['synthesis answer', ['synthesis', 'answer']], ['synthesis evidence', ['synthesis', 'evidence']],
  ['synthesis recommendation', ['synthesis', 'recommendation']],
  ['paragraph text', ['notes', 0, 'blocks', 0, 'p']], ['paragraph refs', ['notes', 0, 'blocks', 0, 'refs']],
  ['paragraph reference', ['notes', 0, 'blocks', 0, 'refs', 0]], ['quote reference', ['notes', 0, 'blocks', 1, 'quote']],
  ['list items', ['notes', 0, 'blocks', 2, 'list']],
  ['list item text', ['notes', 0, 'blocks', 2, 'list', 0, 'p']],
  ['list item refs', ['notes', 0, 'blocks', 2, 'list', 0, 'refs']],
  ['code text', ['notes', 0, 'blocks', 3, 'code']], ['code language', ['notes', 0, 'blocks', 3, 'language']],
]) {
  refuses(`${name} refuses the wrong type`, 'wrong-type', result => set(result, path, null));
}

test('the hand-in tool rejects a non-object result before dispatch', async t => {
  const fx = await finishedFixture(t);
  await reject(fx, 'bad-arguments', () => handIn(fx, null));
});

refuses('a block refuses two kinds of key', 'unknown-field', result => { result.notes[0].blocks[0].quote = 'c0'; });
refuses('a quote block refuses a list key', 'unknown-field', result => { result.notes[0].blocks[1].list = [paragraph()]; });
refuses('a list block refuses a code key', 'unknown-field', result => { result.notes[0].blocks[2].code = 'example'; });
refuses('a claim number refuses the string zero', 'wrong-type', result => { result.claims[0].n = '0'; });
refuses('a paragraph refuses a number as its text', 'wrong-type', result => { result.notes[0].blocks[0].p = 7; });
for (const [name, path] of [['proposal', []], ['note', ['notes', 0]], ['block', ['notes', 0, 'blocks', 0]]]) {
  for (const key of ['__proto__', 'constructor']) {
    refuses(`${name} refuses an own ${key} key`, 'unknown-field', result => {
      Object.defineProperty(at(result, path), key, { value: 'extra', enumerable: true });
    });
  }
}
refuses('a cut validates the wording type before a missing reason', 'wrong-type', result => {
  result.claims[1] = { n: 1, verdict: 'cut', claim: 7 };
});
refuses('a cut validates the wording text before a missing reason', 'bad-text', result => {
  result.claims[1] = { n: 1, verdict: 'cut', claim: 'Line one\nLine two' };
});
refuses('a cut validates the wording length before a missing reason', 'too-long', result => {
  result.claims[1] = { n: 1, verdict: 'cut', claim: 'x'.repeat(601) };
});
refuses('a block requires a kind', 'missing-field', result => { result.notes[0].blocks[0] = {}; });
refuses('a code block missing code still requires code', 'missing-field', result => {
  result.notes[0].blocks[3] = { language: 'js' };
});
refuses('the first failure follows proposal field order', 'wrong-type', result => {
  result.synthesis = {};
  result.claims = null;
  for (const key of ['claims', 'added', 'notes', 'questions']) {
    const value = result[key];
    delete result[key];
    result[key] = value;
  }
});

for (const [name, path, limit] of [
  ['title', ['notes', 0, 'title'], 200], ['summary', ['notes', 0, 'summary'], 300],
  ['question', ['questions', 0, 'question'], 600], ['claim', ['claims', 1, 'claim'], 600],
  ['p', ['notes', 0, 'blocks', 0, 'p'], 2000], ['quote', ['added', 0, 'quote'], 1200],
  ['code', ['notes', 0, 'blocks', 3, 'code'], 4000],
]) {
  test(`${name} accepts its limit of ${limit} code points`, async t => {
    const fx = await finishedFixture(t);
    const result = proposal();
    set(result, path, 'x' + '😀'.repeat(limit - 1));
    await accept(fx, result);
  });
  refuses(`${name} refuses more than ${limit} code points`, 'too-long', result => {
    set(result, path, 'x' + '😀'.repeat(limit));
  });
}

test('a note title accepts 200 code points after removing U+202E from 201', async t => {
  const fx = await finishedFixture(t);
  const result = proposal();
  const expected = proposal();
  result.notes[0].title = 'r\u202e' + 'r'.repeat(199);
  expected.notes[0].title = 'r'.repeat(200);
  await accept(fx, result, FIRST, expected);
});

const copies = (count, entry) => Array.from({ length: count }, (_, i) => entry(i));
for (const [name, path, max, item] of [
  ['added', ['added'], 16, () => ({ page: 0, quote: FOUND })],
  ['notes', ['notes'], 12, i => note(`Detail ${i}`)],
  ['questions', ['questions'], 12, i => question(`Open ${i}`)],
  ['note blocks', ['notes', 0, 'blocks'], 40, () => paragraph()],
  ['question blocks', ['questions', 0, 'blocks'], 20, () => paragraph()],
  ['list items', ['notes', 0, 'blocks', 2, 'list'], 20, () => paragraph()],
  ['synthesis answer', ['synthesis', 'answer'], 20, () => paragraph()],
  ['synthesis evidence', ['synthesis', 'evidence'], 60, () => paragraph()],
  ['synthesis recommendation', ['synthesis', 'recommendation'], 20, () => paragraph()],
]) {
  accepts(`${name} accepts ${max} items`, result => set(result, path, copies(max, item)));
  refuses(`${name} refuses ${max + 1} items`, 'too-many', result => set(result, path, copies(max + 1, item)));
}

async function proposalWithReferences(t, added) {
  const fx = fixture(t);
  await finish(fx, [page('https://docs.example.org/more.html', 'More references', copies(8, () => FOUND))]);
  const result = proposal();
  result.claims.push(...copies(8, i => ({ n: i + 4, verdict: 'verified' })));
  result.added = copies(added, () => ({ page: 0, quote: FOUND }));
  result.notes[0].blocks[0].refs = ['c0', 'c1', ...copies(8, i => `c${i + 4}`), ...copies(added, i => `a${i}`)];
  return { fx, result };
}

test('paragraph refs accepts 16 distinct existing references', async t => {
  const { fx, result } = await proposalWithReferences(t, 6);
  await accept(fx, result);
});

test('paragraph refs refuses 17 distinct existing references', async t => {
  const { fx, result } = await proposalWithReferences(t, 7);
  await reject(fx, badProposal('too-many'), () => handIn(fx, result));
});

for (const [name, path] of [
  ['note blocks', ['notes', 0, 'blocks']], ['list items', ['notes', 0, 'blocks', 2, 'list']], ['synthesis answer', ['synthesis', 'answer']],
]) {
  refuses(`${name} refuses zero items`, 'empty', result => set(result, path, []));
}

for (const [name, edit] of [
  ['a missing claim row', result => result.claims.pop()],
  ['a repeated claim number', result => { result.claims[1].n = 0; }],
  ['claim numbers out of order', result => {
    const [first, second] = result.claims;
    result.claims.splice(0, 2, second, first);
  }],
  ['an extra claim row', result => result.claims.push({ n: 4, verdict: 'dropped', reason: 'other' })],
  ['a claim number outside the run', result => { result.claims[0].n = 99; }],
  ['an unknown verdict', result => { result.claims[0].verdict = 'unknown'; }],
  ['a dropped claim with claim text', result => { result.claims[2].claim = 'Extra text.'; }],
  ['a verified claim with a reason', result => { result.claims[0].reason = 'other'; }],
  ['a verified claim with claim text', result => { result.claims[0].claim = 'Extra text.'; }],
  ['a reason outside the verdict list', result => { result.claims[2].reason = 'unknown'; }],
  ['a cut with valid wording and an unlisted reason', result => { result.claims[1].reason = 'unknown'; }],
  ['verifying a claim with an unfound quote', result => { result.claims[2] = { n: 2, verdict: 'verified' }; }],
  ['cutting a claim with an unfound quote', result => { result.claims[2] = { ...result.claims[1], n: 2 }; }],
  ['verifying a failed page claim with no quotes file', result => { result.claims[3] = { n: 3, verdict: 'verified' }; }],
]) {
  refuses(`claims refuse ${name}`, 'bad-verdict', edit);
}

test('a nonfailed page without a quotes file also requires its claims to be dropped', async t => {
  const fx = await finishedFixture(t);
  rmSync(file(fx, 'quotes-0.json'));
  await reject(fx, badProposal('bad-verdict'), () => handIn(fx));
});

refuses('added claims refuse a page number outside the run', 'bad-page', result => { result.added[0].page = 2; });
refuses('added claims refuse a failed page without a source', 'bad-page', result => { result.added[0].page = 1; });
refuses('added claims refuse a fractional page number', 'bad-page', result => { result.added[0].page = 0.5; });

for (const ref of ['x1', 'c', 'c-1', 'c01', 'c4', 'c2', 'a1']) {
  refuses(`a paragraph refuses reference ${ref}`, 'bad-ref', result => { result.notes[0].blocks[0].refs = [ref]; });
}
refuses('a paragraph refuses a repeated reference', 'bad-ref', result => { result.notes[0].blocks[0].refs = ['c0', 'c0']; });
refuses('a quote block refuses a dropped claim reference', 'bad-ref', result => { result.notes[0].blocks[1].quote = 'c2'; });

const oneLineFields = [
  ['note title', ['notes', 0, 'title']], ['note summary', ['notes', 0, 'summary']],
  ['question title', ['questions', 0, 'title']], ['question text', ['questions', 0, 'question']],
  ['synthesis title', ['synthesis', 'title']], ['synthesis summary', ['synthesis', 'summary']],
  ['cut wording', ['claims', 1, 'claim']], ['note paragraph', ['notes', 0, 'blocks', 0, 'p']],
  ['list item paragraph', ['notes', 0, 'blocks', 2, 'list', 0, 'p']],
  ['answer paragraph', ['synthesis', 'answer', 0, 'p']], ['evidence paragraph', ['synthesis', 'evidence', 0, 'p']],
  ['recommendation paragraph', ['synthesis', 'recommendation', 0, 'p']],
];
const rawFields = [['code text', ['notes', 0, 'blocks', 3, 'code']], ['added quote', ['added', 0, 'quote']]];
const forbidden = [
  ['opening tag', () => '<b'], ['closing tag', () => '</'], ['declaration', () => '<!'],
  ['processing instruction', () => '<?'], ['image opener', () => '!['], ['link delimiter', () => ']('],
  ['wiki link opener', () => '[['], ['URL delimiter', () => '://'], ['run key', fx => fx.runKey],
  ['citation ID', () => '2026-12-04-some-entry'],
];
const inlineForms = [
  ['backtick', () => 'Prose with \u0060inline code'],
  ['link definition', () => 'See [x]: //host/a'],
  ['link definition exposed by cleaning U+200E', () => '[x]\u200e: definition'],
  ['footnote definition', () => 'See [^1]: text'],
  ['autolink', () => '<7@example>'],
  ['angle bracket pair', () => 'Compare < 7 and 8 > 2'],
  ['comment delimiter', () => 'Comment %% here'],
  ['www address at the start', () => 'www.x'],
  ['www address after a space', () => 'See www.x'],
  ['uppercase WWW address', () => 'See WWW.x'],
  ['mixed-case WWW address', () => 'See wWw.x'],
  ['www address after letters', () => 'preWWW.example.org'],
  ['www address after an ASCII digit', () => '9www.x'],
  ['www address after a vulgar fraction', () => '½www.x'],
  ['www address after U+0345', () => 'a\u0345wWw.example.org'],
  ['www address inside wwww.x', () => 'wwww.x'],
  ['www address after punctuation', () => 'See (www.example.org)'],
  ['www address after a superscript digit', () => '²www.x'],
  ['mail address', () => 'a@b.org'],
  ['mail address with a digit before @', () => 'Contact 7@example.org'],
  ['mail address with an underscore before @', () => 'x_@example.org'],
  ['mail address with a plus before @', () => 'a+@b.co.uk'],
  ['mail address with a non-ASCII digit in the host', () => 'a@b١.org'],
  ['mail address followed by a sentence-ending dot', () => 'a@b.org.'],
];
const plainForms = [
  'react@18.3.1', 'lodash@4.17.21', 'pkg@1.0', 'user@host', 'pkg@1.ab2', 'pkg@1.ab.2', 'user@b².org',
  'ww.x', 'wwww', 'w.w.w.',
];
const blockForms = [
  ['heading marker', '#Heading'], ['block quote marker', '>Quote'], ['table marker', '|Cell'],
  ['dash list marker', '- Item'], ['plus list marker', '+ Item'], ['asterisk list marker', '* Item'],
  ['dot list marker', '123456789. Item'], ['parenthesis list marker', '1) Item'],
  ['dash rule', '---Rule'], ['asterisk rule', '***Rule'], ['underscore rule', '___Rule'],
  ['equals rule', '===Rule'], ['tilde fence', '~~~Fence'], ['mixed rule', '_=~Rule'],
];
const joiners = [['200B', '\u200b'], ['200C', '\u200c'], ['200D', '\u200d'], ['2060', '\u2060'], ['FEFF', '\ufeff']];
const fillers = [['115F', '\u115f'], ['1160', '\u1160'], ['3164', '\u3164'], ['FFA0', '\uffa0']];
const extraLookalikeIgnorables = [
  ...fillers, ['00AD', '\u00ad'], ['034F', '\u034f'], ['180E', '\u180e'], ['FE0F', '\ufe0f'], ['E0100', '\u{e0100}'],
];
const splitWith = (value, character) => value.slice(0, 2) + character + value.slice(2);
const frontmatterForms = [
  ...'-?:,[]{}#&*!|>\'"%@\x60'.split('').map(character => ['leading ' + character, character + 'value']),
  ...['NuLl', 'TrUe', 'FaLsE', 'YeS', 'No', 'On', 'oFf'].map(word => ['YAML word ' + word, word]),
  ...['~', 'Y', 'n', '.InF', '-.INF', '+.inf', '.NaN'].map(word => ['YAML word ' + word, word]),
  ...['0xFA', '0O17', '0b101', 'deadbeef', '1:03:12'].map(word => ['YAML number-like value ' + word, word]),
  ['U+FEFF in a scalar', 'Bo\uFEFFm text'],
  ['U+FFFE in a scalar', 'Invalid \uFFFE text'],
  ['U+FFFF in a scalar', 'Invalid \uFFFF text'],
  ['YAML word NULL exposed by cleaning U+200E', 'N\u200eULL'],
  ['YAML number', '+1_000.2e-3'], ['YAML date', '2026-12-04'], ['YAML numeric punctuation', '1,2:3E+4'],
];
const layout = [
  ['line feed', '\n'], ['tab', '\t'], ['line separator', '\u2028'], ['paragraph separator', '\u2029'],
];
const malformed = [['lone surrogate', '\ud800'], ['U+0000', '\0']];
const article = form => /^[aeiou]/.test(form) ? 'an' : 'a';

refuses('one-line prose is checked for markup after hidden characters are removed', 'forbidden-text', result => {
  result.notes[0].summary = '<\u202eb';
});

for (const [name, path] of oneLineFields) {
  for (const [form, value] of forbidden) {
    refuses(`${name} refuses ${article(form)} ${form}`, 'forbidden-text', (result, fx) => set(result, path, `${MARKER} ${value(fx)}`));
  }
  for (const [form, value] of inlineForms) {
    refuses(`${name} refuses ${article(form)} ${form}`, 'forbidden-text', (result, fx) => set(result, path, value(fx)));
  }
  for (const value of plainForms) {
    accepts(`${name} accepts plain text ${value}`, result => set(result, path, value));
  }
  for (const [form, value] of blockForms) {
    refuses(`${name} refuses a leading ${form} after trimming`, 'forbidden-text', result => set(result, path, '  ' + value));
  }
  refuses(`${name} refuses a heading marker exposed by cleaning U+200E before trimming`, 'forbidden-text', result =>
    set(result, path, '\u200e  #Heading'));
  for (const [codePoint, character] of [...joiners, ...extraLookalikeIgnorables]) {
    refuses(`${name} refuses a run key split by U+${codePoint}`, 'forbidden-text', (result, fx) =>
      set(result, path, MARKER + ' ' + splitWith(fx.runKey, character)));
    refuses(`${name} refuses an entry ID split by U+${codePoint}`, 'forbidden-text', result =>
      set(result, path, MARKER + ' ' + splitWith('2026-12-04-some-entry', character)));
  }
  refuses(`${name} refuses an uppercase run key`, 'forbidden-text', (result, fx) =>
    set(result, path, MARKER + ' ' + fx.runKey.toUpperCase()));
  refuses(`${name} refuses an entry ID without a leading word boundary`, 'forbidden-text', result =>
    set(result, path, 'Prefix2026-12-04-Éntry'));
  refuses(`${name} refuses a run key split by removable U+200E`, 'forbidden-text', (result, fx) =>
    set(result, path, MARKER + ' ' + splitWith(fx.runKey, '\u200e')));
  refuses(`${name} refuses an entry ID split by removable U+200E`, 'forbidden-text', result =>
    set(result, path, MARKER + ' ' + splitWith('2026-12-04-some-entry', '\u200e')));
  if (['title', 'summary', 'question'].includes(path.at(-1))) {
    for (const [form, value] of [...frontmatterForms, ['whole <<', '<<'], ['whole =', '=']]) {
      refuses(`${name} refuses ${form} as a frontmatter value`, 'forbidden-text', result => set(result, path, '  ' + value + '  '));
    }
  }
  for (const [form, value] of [...layout, ...malformed, ['control character', '\u0001']]) {
    refuses(`${name} refuses ${article(form)} ${form}`, 'bad-text', result => set(result, path, `${MARKER}${value}`));
  }
  refuses(`${name} refuses text empty after cleaning and trimming`, 'empty', result => set(result, path, ' \u202e '));
}

for (const [name, path] of [...oneLineFields, ...rawFields]) {
  refuses(`${name} refuses text consisting only of U+200B`, 'empty', result => set(result, path, '\u200b'));
  refuses(`${name} refuses punctuation and emoji without letters or numbers`, 'empty', result => set(result, path, '!?😀'));
  for (const [codePoint, character] of fillers) {
    refuses(`${name} refuses only Hangul filler U+${codePoint}`, 'empty', result => set(result, path, character));
  }
}

accepts('a one-line paragraph keeps allowed joiners in the stored text', result => {
  result.notes[0].blocks[0].p = 'A' + joiners.map(([, character]) => character).join('') + 'b';
});
for (const [codePoint, character] of extraLookalikeIgnorables) {
  accepts(`a paragraph keeps U+${codePoint} in stored text without a look-alike`, result => {
    result.notes[0].blocks[0].p = 'A' + character + 'b';
  });
}
accepts('a note paragraph accepts only non-Latin letters', result => { result.notes[0].blocks[0].p = '漢字'; });
accepts('a note paragraph accepts only a non-ASCII digit', result => { result.notes[0].blocks[0].p = '٣'; });

for (const [name, path] of rawFields) {
  accepts(`${name} accepts only non-Latin letters`, result => set(result, path, '漢字'));
  for (const [form, value] of [...forbidden, ...(name === 'code text' ? layout.map(([label, text]) => [label, () => text]) : [])]) {
    test(`${name} accepts ${article(form)} ${form}`, async t => {
      const fx = await finishedFixture(t);
      const result = proposal();
      set(result, path, `${MARKER} ${value(fx)}`);
      await accept(fx, result);
    });
  }
  for (const [form, value] of malformed) {
    refuses(`${name} refuses ${article(form)} ${form}`, 'bad-text', result => set(result, path, `${MARKER}${value}`));
  }
  test(`${name} stores its cleaned text`, async t => {
    const fx = await finishedFixture(t);
    const result = proposal();
    const expected = proposal();
    set(result, path, 'a\u202eb');
    set(expected, path, 'ab');
    await accept(fx, result, FIRST, expected);
  });
  refuses(`${name} refuses an empty string`, 'empty', result => set(result, path, ''));
}

test('code text stores text without carriage returns', async t => {
  const fx = await finishedFixture(t);
  const result = proposal();
  const expected = proposal();
  result.notes[0].blocks[3].code = 'left\rright\r\nnext';
  expected.notes[0].blocks[3].code = 'leftright\nnext';
  await accept(fx, result, FIRST, expected);
});

accepts('code text accepts a run of backticks', result => {
  result.notes[0].blocks[3].code = 'const fence = "```"';
});
for (const [form, value] of [...layout, ['carriage return', '\r'], ['control character', '\u0085']]) {
  refuses('an added quote refuses ' + form, 'bad-text', result => { result.added[0].quote = 'Page text' + value; });
}
for (const [form, value] of [['U+FFFE', '\uFFFE'], ['U+FFFF', '\uFFFF']]) {
  refuses('an added quote refuses ' + form, 'bad-text', result => { result.added[0].quote = 'Page' + value + ' text'; });
  refuses('code text refuses ' + form, 'bad-text', result => { result.notes[0].blocks[3].code = 'Code' + value + ' text'; });
}
for (const [form, value] of [['U+000B', '\u000B'], ['U+000C', '\u000C']]) {
  refuses('code text refuses ' + form, 'bad-text', result => { result.notes[0].blocks[3].code = 'Code' + value + ' text'; });
}
refuses('an added quote refuses a backtick', 'forbidden-text', result => {
  result.added[0].quote = 'The example uses `flag`.';
});
for (const [form, value] of [
  ...inlineForms.filter(([form]) => !['backtick', 'link definition exposed by cleaning U+200E'].includes(form)),
  ...blockForms.map(([form, value]) => [form, () => value]),
  ...frontmatterForms.filter(([form]) => !['YAML word ~', 'leading `', 'YAML word NULL exposed by cleaning U+200E',
    'U+FFFE in a scalar', 'U+FFFF in a scalar'].includes(form)).map(([form, value]) => [form, () => value]),
]) {
  accepts('an added quote accepts page text with ' + form, result => { result.added[0].quote = value(); });
}

refuses('a note needs at least one claim reference', 'no-support', result => { result.notes[0].blocks = [paragraph('Unsourced.', [])]; });
refuses('a synthesis without a note needs at least one claim reference', 'no-support', result => {
  result.notes = [];
  result.synthesis.notes = [];
  for (const key of ['answer', 'evidence', 'recommendation']) result.synthesis[key][0].refs = [];
});
accepts('a synthesis accepts note position 1 in a two-note proposal', result => {
  result.notes.push(note('More detail'));
  result.synthesis.notes = [1];
});
accepts('a synthesis accepts question position 1 in a two-question proposal', result => {
  result.questions.push(question('Another issue'));
  result.synthesis.questions = [1];
});
for (const section of ['answer', 'evidence', 'recommendation']) {
  accepts(`a synthesis without notes accepts its only reference in ${section}`, result => {
    result.notes = [];
    result.synthesis.notes = [];
    for (const key of ['answer', 'evidence', 'recommendation']) {
      if (key !== section) result.synthesis[key][0].refs = [];
    }
  });
}
refuses('a synthesis refuses note position 2 in a two-note proposal', 'bad-position', result => {
  result.notes.push(note('More detail'));
  result.synthesis.notes = [2];
});
refuses('a synthesis refuses a repeated note position', 'bad-position', result => { result.synthesis.notes = [0, 0]; });
refuses('a synthesis refuses a missing question position', 'bad-position', result => { result.synthesis.questions = [1]; });
refuses('a synthesis refuses a repeated question position', 'bad-position', result => { result.synthesis.questions = [0, 0]; });

test('a synthesis can rely on a note alone', async t => {
  const fx = await finishedFixture(t);
  const result = proposal();
  result.synthesis.answer = [paragraph('See the note.', [])];
  result.synthesis.evidence = [];
  result.synthesis.recommendation = [];
  await accept(fx, result);
});

test('a synthesis can cite a claim with empty added, notes and questions lists', async t => {
  const fx = await finishedFixture(t);
  const result = proposal();
  result.added = [];
  result.notes = [];
  result.questions = [];
  result.synthesis.notes = [];
  result.synthesis.questions = [];
  await accept(fx, result);
});

for (const [name, block] of [['a quote block', { quote: 'c0' }], ['a list item', { list: [paragraph()] }]]) {
  test(`a note can rest on a reference in ${name}`, async t => {
    const fx = await finishedFixture(t);
    const result = proposal();
    result.notes[0].blocks = [block];
    await accept(fx, result);
  });
}

refuses('a note refuses confidence absent from the vault taxonomy', 'invalid-value', result => {
  result.notes[0].confidence = 'local-confidence';
});
refuses('a synthesis refuses confidence absent from the vault taxonomy', 'invalid-value', result => {
  result.synthesis.confidence = 'local-confidence';
});
test('a vault binding can extend the confidence values used by a proposal', async t => {
  const fx = await finishedFixture(t, 'local-confidence');
  const result = proposal();
  result.notes[0].confidence = 'local-confidence';
  result.synthesis.confidence = 'local-confidence';
  await accept(fx, result);
});
refuses('the synthesis refuses a basis outside its list', 'invalid-value', result => { result.synthesis.basis = 'unknown'; });
accepts('the synthesis accepts the primary-rollup basis', result => { result.synthesis.basis = 'primary-rollup'; });
test('the list of plain code fence languages is fixed', () => {
  assert.deepEqual(PROPOSAL_LIMITS.languages, 'text plaintext js javascript ts typescript jsx tsx json jsonc yaml yml toml ini xml html css scss sh bash zsh shell console powershell python py ruby rb go rust rs java kotlin swift c cpp c++ csharp cs php sql diff markdown md dockerfile makefile lua r perl haskell elixir erlang scala zig graphql proto'.split(' '));
});

for (const language of ['dataviewjs', 'dataview', 'query', 'mermaid', 'tasks', 'Python', 'unknownlang']) {
  refuses(`code refuses the ${language} fence language`, 'invalid-value', result => { result.notes[0].blocks[3].language = language; });
}

for (const [name, path] of [
  ['title', ['notes', 0, 'title']], ['summary', ['notes', 0, 'summary']],
  ['question', ['questions', 0, 'question']], ['paragraph', ['notes', 0, 'blocks', 0, 'p']],
  ['cut claim', ['claims', 1, 'claim']], ['code', ['notes', 0, 'blocks', 3, 'code']], ['added quote', ['added', 0, 'quote']],
]) {
  refuses(`judge hand-in refuses a ticket-shaped substring in ${name}`, 'forbidden-text',
    result => set(result, path, `Before run-012345abcdef.s.${'A'.repeat(43)} after`));
}
for (const language of ['js {run}', 'js run', 'js ']) {
  refuses(`code refuses the ${JSON.stringify(language)} fence language`, 'invalid-value',
    result => { result.notes[0].blocks[3].language = language; });
}

refuses('judge hand-in refuses a ticket-shaped substring revealed by cleaning code', 'forbidden-text',
  result => { result.notes[0].blocks[3].code = `Before ru\u202en-012345abcdef.\u200es.${'A'.repeat(43)} after`; });

refuses('code refuses an uppercase language letter', 'invalid-value', result => { result.notes[0].blocks[3].language = 'jsX'; });
refuses('code refuses an exclamation mark in its language', 'invalid-value', result => { result.notes[0].blocks[3].language = 'js!'; });
refuses('code refuses a language with a space', 'invalid-value', result => { result.notes[0].blocks[3].language = 'js code'; });
refuses('code refuses a language longer than 20 characters', 'invalid-value', result => { result.notes[0].blocks[3].language = 'x'.repeat(21); });

refuses('two notes whose titles differ by dropped words collide', 'duplicate-title', result => {
  result.notes.push(note('The Reference and Finding'));
});
refuses('a note title collides with a question title of the same slug', 'duplicate-title', result => {
  result.questions[0].title = 'The Reference and Finding';
});
refuses('a note title collides with the synthesis title', 'duplicate-title', result => {
  result.synthesis.title = result.notes[0].title;
});
refuses('two question titles with the same slug collide', 'duplicate-title', result => {
  result.questions.push(question('The Open Issue'));
});
refuses('a question title collides with the synthesis title of the same slug', 'duplicate-title', result => {
  result.synthesis.title = 'The Open Issue';
});
refuses('a title of only dropped words has no usable slug', 'duplicate-title', result => {
  result.notes[0].title = 'the a an';
});
refuses('a title of only non-Latin letters has no usable slug', 'duplicate-title', result => {
  result.notes[0].title = '漢字';
});
test('a title with a genuine t- slug can be accepted', async t => {
  const fx = await finishedFixture(t);
  const result = proposal();
  result.notes[0].title = 'T cells';
  await accept(fx, result);
});

function proposalOfSize(bytes) {
  const result = proposal();
  const blocks = copies(17, () => ({ code: 'x', language: 'js' }));
  result.notes[0].blocks.push(...blocks);
  let remaining = bytes - Buffer.byteLength(JSON.stringify(result));
  for (const block of blocks) {
    const emoji = Math.min(3999, Math.floor(remaining / 4));
    block.code += '😀'.repeat(emoji);
    remaining -= emoji * 4;
    if (remaining < 4 && emoji < 3999) {
      block.code += 'x'.repeat(remaining);
      break;
    }
  }
  assert.equal(Buffer.byteLength(JSON.stringify(result)), bytes);
  return result;
}

test('judge hand-in accepts a result of exactly 262144 UTF-8 bytes', async t => {
  const fx = await finishedFixture(t);
  await accept(fx, proposalOfSize(262144));
});

test('judge hand-in refuses a result of 262145 UTF-8 bytes', async t => {
  const fx = await finishedFixture(t);
  const before = state(fx.vault);
  const reply = await handIn(fx, proposalOfSize(262145));
  assert.deepEqual(reply, refusal('too-large'));
  assert.deepEqual(state(fx.vault), before);
});

test('judge hand-in checks 262144 UTF-8 bytes before unknown fields', async t => {
  const fx = await finishedFixture(t);
  await reject(fx, 'too-large', () => handIn(fx, { [MARKER]: '😀'.repeat(65536) }));
});

function deeplyNested(fx, interior) {
  // An indexed property also exercises serializers that use a fast path for nested arrays.
  const nested = '{"0":' + '['.repeat(100000) + interior + ']'.repeat(100000) + '}';
  const input = JSON.stringify(request('hand_in', { ticket: fx.tickets.judge, result: { [MARKER]: null } }))
    .replace('"' + MARKER + '":null', '"' + MARKER + '":' + nested);
  return handleDeskLine(input, fx).then(JSON.parse).then(reply => reply.result ?? reply.error);
}

test('judge hand-in refuses a 100000-deep unknown field with the shape error', async t => {
  const fx = await finishedFixture(t);
  await reject(fx, badProposal('unknown-field'), () => deeplyNested(fx, 'null'));
});

test('judge hand-in still checks the byte limit when JSON is too deep to stringify', async t => {
  const fx = await finishedFixture(t);
  await reject(fx, 'too-large', () => deeplyNested(fx, JSON.stringify('x'.repeat(70000))));
});

test('judge hand-in counts UTF-8 bytes when JSON is too deep to stringify', async t => {
  const fx = await finishedFixture(t);
  // The array brackets add 200000 bytes, and the emoji add 64000 bytes but only 32000 code units.
  await reject(fx, 'too-large', () => deeplyNested(fx, JSON.stringify('😀'.repeat(16000))));
});

test('an identical pending proposal is accepted without changing bytes or modification time', async t => {
  const fx = await finishedFixture(t);
  await accept(fx, proposal());
  const path = file(fx, FIRST);
  utimesSync(path, NOW, NOW);
  const before = state(fx.vault);
  const mtime = lstatSync(path).mtimeMs;
  assert.deepEqual(await handIn(fx), ACCEPTED);
  assert.deepEqual(state(fx.vault), before);
  assert.equal(lstatSync(path).mtimeMs, mtime);
});

test('a reordered pending proposal with a removable character is accepted without a write', async t => {
  const fx = await finishedFixture(t);
  await accept(fx, proposal());
  const path = file(fx, FIRST);
  utimesSync(path, NOW, NOW);
  const before = state(fx.vault);
  const mtime = lstatSync(path).mtimeMs;
  assert.deepEqual(await handIn(fx, reorderedProposal()), ACCEPTED);
  assert.deepEqual(state(fx.vault), before);
  assert.equal(lstatSync(path).mtimeMs, mtime);
});

test('a different proposal is refused while the latest proposal is pending', async t => {
  const fx = await finishedFixture(t);
  await accept(fx, proposal());
  const result = proposal();
  result.synthesis.title = 'Different findings';
  await reject(fx, 'already-used', () => handIn(fx, result));
});

test('proposal shape is checked before the pending slot is consulted', async t => {
  const fx = await finishedFixture(t);
  await accept(fx, proposal());
  await reject(fx, badProposal('missing-field'), () => handIn(fx, {}));
});

test('a refused plan accepts the same content into proposal-2.json and ignores extra plan keys', async t => {
  const fx = await finishedFixture(t);
  const result = proposal();
  await accept(fx, result);
  save(fx, PLAN, { status: 'refused', feedback: MARKER });
  const before = state(fx.vault);
  const next = 'proposal-2.json';
  await accept(fx, result, next);
  const relative = file(fx, next).slice(fx.vault.length + 1);
  assert.deepEqual(state(fx.vault).filter(([path]) => path !== relative), before);
});

test('three proposals exhaust the slot after three refused plans', async t => {
  const fx = await finishedFixture(t);
  for (const [name, plan] of [[FIRST, PLAN], ['proposal-2.json', 'plan-result-2.json'], ['proposal-3.json', 'plan-result-3.json']]) {
    await accept(fx, proposal(), name);
    save(fx, plan, { status: 'refused' });
  }
  await reject(fx, 'no-proposal-left', () => handIn(fx));
});

for (const status of ['complete', 'needs-repair']) {
  test(`a ${status} plan closes the proposal slot`, async t => {
    const fx = await finishedFixture(t);
    await accept(fx, proposal());
    save(fx, PLAN, { status });
    await reject(fx, 'slot-closed', () => handIn(fx));
  });
}

for (const [name, bytes] of [
  ['invalid JSON', '{'], ['a non-object', 'null'], ['an array', '[]'], ['a missing status', '{}'],
  ['a non-string status', '{"status":7}'], ['an unrecognised status', JSON.stringify({ status: MARKER })],
]) {
  test(`a plan result with ${name} gives the fixed internal error`, async t => {
    const fx = await finishedFixture(t);
    await accept(fx, proposal());
    writeFileSync(file(fx, PLAN), bytes);
    await reject(fx, INTERNAL, () => handIn(fx));
  });
}

for (const [name, edit] of [
  ['a wrong resultSha256', saved => { saved.resultSha256 = '0'.repeat(64); }],
  ['an extra envelope key', saved => { saved.extra = MARKER; }],
]) {
  test(`a saved proposal with ${name} returns the fixed internal error`, async t => {
    const fx = await finishedFixture(t);
    const saved = envelope(proposal());
    edit(saved);
    save(fx, FIRST, saved);
    await reject(fx, INTERNAL, () => handIn(fx));
  });
}

for (const [name, target] of [[FIRST, () => envelope(proposal())], [PLAN, () => ({ status: 'refused' })]]) {
  test(`a link at ${name} is refused without following or changing its target`, async t => {
    const fx = await finishedFixture(t);
    if (name === PLAN) await accept(fx, proposal());
    const outside = join(fx.cwd, 'outside.json');
    writeFileSync(outside, JSON.stringify(target()));
    symlinkSync(outside, file(fx, name), 'file');
    const before = state(fx.cwd);
    const link = file(fx, name);
    await reject(fx, INTERNAL, async () => {
      let reply;
      const opens = await watchFileOpens(t, async () => { reply = await handIn(fx); });
      for (const [method, path] of opens) {
        assert.notEqual(resolve(path), link, method + ' opened the link');
        assert.notEqual(resolve(path), outside, method + ' opened the target');
      }
      return reply;
    });
    assert.deepEqual(state(fx.cwd), before);
  });
}

test('two overlapping library hand-ins publish one proposal and refuse the losing content', async t => {
  const fx = await finishedFixture(t);
  const first = proposal();
  const second = proposal();
  second.synthesis.title = 'Other conclusions';
  const checked = checkHandInTicket(fx.tickets.judge, fx);
  assert.equal(checked.reason, undefined);
  const before = state(fx.vault);
  const publish = fs.linkSync;
  let winner;
  let loser;
  // Pause the first hand-in just before the exclusive link and publish the second while it waits.
  try {
    fs.linkSync = (source, destination) => {
      if (destination === file(fx, FIRST) && winner === undefined) {
        fs.linkSync = publish;
        syncBuiltinESMExports();
        winner = handInProposal(checked, second, noPreflight);
      }
      return publish(source, destination);
    };
    syncBuiltinESMExports();
    loser = handInProposal(checked, first, noPreflight);
  } finally {
    fs.linkSync = publish;
    syncBuiltinESMExports();
  }
  assert.equal(winner, 'accepted');
  assert.equal(loser, 'already-used');
  assert.deepEqual(load(fx), envelope(second));
  const relative = file(fx, FIRST).slice(fx.vault.length + 1);
  assert.deepEqual(state(fx.vault).filter(([path]) => path !== relative), before);
});

test('two overlapping Desk hand-ins of the same proposal both accept and write one file', { timeout: 15000 }, async t => {
  const fx = await finishedFixture(t, undefined, new Date());
  const result = proposal();
  const before = state(fx.vault);
  const publish = fs.linkSync;
  const script = `
    import { readFileSync } from 'node:fs';
    import { handleDeskMessage } from ${JSON.stringify(new URL('../bin/lib/desk.ts', import.meta.url).href)};
    const { call, options } = JSON.parse(readFileSync(0, 'utf8'));
    process.stdout.write(JSON.stringify(await handleDeskMessage(call, options)));
  `;
  let child;
  // Run a second Desk caller while the first is paused just before exclusive publication.
  const link = t.mock.method(fs, 'linkSync', (source, destination) => {
    if (destination === file(fx, FIRST)) {
      child = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
        cwd: fx.cwd, env: testEnv({ RESEARCH_VAULT_PATH: fx.vault }), encoding: 'utf8', timeout: 10000,
        input: JSON.stringify({ call: request('hand_in', { ticket: fx.tickets.judge, result }),
          options: { cwd: fx.cwd, flag: fx.vault } }),
      });
    }
    return publish(source, destination);
  });
  syncBuiltinESMExports();
  let loser;
  try { loser = await handIn(fx, result); }
  finally {
    link.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(child, 'a second caller reached the publication race');
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout).result, ACCEPTED);
  assert.deepEqual(loser, ACCEPTED);
  assert.deepEqual(load(fx), envelope(result));
  const relative = file(fx, FIRST).slice(fx.vault.length + 1);
  assert.deepEqual(state(fx.vault).filter(([path]) => path !== relative), before);
});

function markedProposal() {
  const result = proposal();
  for (const [name, path] of [...oneLineFields, ...rawFields]) set(result, path, `${MARKER} ${name}`);
  return result;
}

for (const [name, reason, edit] of [
  ['unknown key', 'unknown-field', result => { result[MARKER] = MARKER; }],
  ['unknown reference', 'bad-ref', result => { result.notes[0].blocks[0].refs = [MARKER]; }],
  ['forbidden text', 'forbidden-text', result => { result.notes[0].title += ' <b'; }],
]) {
  test(`a refusal for ${name} carries no marker from any proposal field`, async t => {
    const fx = await finishedFixture(t);
    const result = markedProposal();
    edit(result);
    const reply = await reject(fx, badProposal(reason), () => handIn(fx, result));
    assert.ok(!JSON.stringify(reply).includes(MARKER));
  });
}

test('an internal error carries no marker from the proposal or plan', async t => {
  const fx = await finishedFixture(t);
  await accept(fx, proposal());
  save(fx, PLAN, { status: MARKER });
  const reply = await reject(fx, INTERNAL, () => handIn(fx, markedProposal()));
  assert.ok(!JSON.stringify(reply).includes(MARKER));
});

for (const accepted of [true, false]) {
  test(`Desk logs one hand-in line for an ${accepted ? 'accepted' : 'unaccepted'} proposal`, async t => {
    const fx = await finishedFixture(t);
    const log = join(fx.cwd, 'desk.log');
    const ask = () => handIn(fx, accepted ? proposal() : {}, { env: { ...fx.env, RESEARCH_VAULT_DESK_LOG: log } });
    if (accepted) assert.deepEqual(await ask(), ACCEPTED);
    else await reject(fx, badProposal('missing-field'), ask);
    assert.ok(existsSync(log), 'the Desk call writes its log line');
    assert.equal(readFileSync(log, 'utf8'), JSON.stringify({ tool: 'hand_in', accepted }) + '\n');
  });
}
