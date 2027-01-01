import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { checkQuotes, claimsTable, readReply, replyInstructions, replySchema } from '../bin/lib/gate-reply.ts';
import { testEnv } from './helpers.mjs';

const CODE = 'r-7be4103f9c2a';
const SOURCE = '2026-12-27-first-source';
const EXTRA = '2026-12-27-extra-source';
const OTHER = '2026-12-27-other-source';
const IMAGE = 'images/chart.png';
const PIN = `${SOURCE}@tool=1.2.0`;
const FIRST = { handle: 'u1', unit: 'sec:result', basis: 'own', verify: [] };
const SECOND = { handle: 'u2', unit: 'sec:detail', basis: 'own', verify: [] };
const ROUND = {
  code: CODE, units: [FIRST, SECOND], evidence: new Set([SOURCE, EXTRA, OTHER, IMAGE]), extra: new Set([EXTRA]),
  markdown: true, lineCount: 12,
  ranges: [
    { unit: FIRST.unit, start: 2, end: 7 },
    { unit: 'sec:result/alpha', start: 5, end: 5, row: true },
    { unit: SECOND.unit, start: 9, end: 11 },
  ],
};
const LESSON = {
  code: CODE, evidence: ROUND.evidence, extra: new Set(), markdown: false,
  units: [{ ...FIRST, unit: 'block:step' }], other: new Map([['o1', 'block:note']]),
};

const supported = {
  claim: 'The tool keeps both results.',
  verdict: 'supported',
  evidence: [{ id: SOURCE, quote: 'The tool keeps both results.' }],
};
const contradicted = {
  claim: 'The tool keeps neither result.',
  verdict: 'contradicted',
  evidence: [{ id: SOURCE, quote: 'The tool keeps both results.' }],
  fix: 'Say what the tool keeps.',
};
const noClaims = (unit = 'u2') => ({ unit, result: 'no-claims', claims: [] });
const reviewed = (claim = supported, unit = 'u1') => ({ unit, result: 'reviewed', claims: [claim] });
const body = (units = [reviewed(), noClaims()], outside = []) => ({ round: CODE, units, outside });
const fenced = (value, verdict) => [
  '```json', JSON.stringify(value, null, 2), '```', ...(verdict ? [`VERDICT: ${verdict}`] : []),
].join('\n');
const read = (value, round = ROUND) => readReply(JSON.stringify(value), round);
const states = reply => reply.units?.map(({ unit, state }) => [unit, state]);
const NONE_ROUND = { ...ROUND, units: [{ ...FIRST, basis: 'none' }, SECOND] };
const VERIFY_ROUND = { ...ROUND, units: [{ ...FIRST, verify: [PIN] }, SECOND] };
const COMPARISON = { claim: 'The passages agree.', verdict: 'supported', pin: 'F-12345678' };
const COMPARE_ROUND = { ...ROUND, units: [{ ...FIRST, compare: [{ id: COMPARISON.pin }] }, SECOND] };
const findingAt = (line, finding = 'The entry states the opposite.') => ({ line, finding });
const schemaProblem = place => ({ problem: `the reply does not match the reply schema: ${place}` });

test('a fenced reply gives each unit its state', () => {
  const reply = readReply(fenced(body([reviewed(contradicted, 'u2'), reviewed()]), 'FAIL-as-sent'), ROUND);
  assert.deepEqual(states(reply), [['sec:result', 'answered'], ['sec:detail', 'failing']]);
});

test('a non-breaking space after the verdict colon is accepted', () => {
  assert.deepEqual(states(readReply(`${fenced(body())}\nVERDICT:\u00A0PASS`, ROUND)),
    [['sec:result', 'answered'], ['sec:detail', 'answered']]);
});

test('a verdict without a colon can mark a unit failing', () => {
  const block = fenced(body([reviewed(contradicted), noClaims()]));
  assert.deepEqual(states(readReply(`${block}\nVERDICT FAIL-as-sent`, ROUND)),
    [['sec:result', 'failing'], ['sec:detail', 'answered']]);
});

test('a verdict without a colon can mark a unit answered', () => {
  const block = fenced(body());
  for (const space of [' ', '\t', ' \t']) {
    assert.deepEqual(states(readReply(`${block}\nVERDICT${space}PASS`, ROUND)),
      [['sec:result', 'answered'], ['sec:detail', 'answered']]);
  }
});

test('an unknown verdict without a colon gives the unknown verdict reason', () => {
  assert.deepEqual(readReply(`${fenced(body())}\nVERDICT MERIT`, ROUND),
    { problem: 'the reply gives an unknown VERDICT' });
});

test('a conflicting verdict without a colon gives the disagreement reason', () => {
  assert.deepEqual(readReply(`${fenced(body())}\nVERDICT FAIL-as-sent`, ROUND),
    { problem: 'the FAIL-as-sent line disagrees with the JSON reply' });
});

test('prose after a verdict without a colon is refused', () => {
  assert.deepEqual(readReply(`${fenced(body())}\nVERDICT PASS\nThe review is complete.`, ROUND),
    { problem: 'the reply must give one JSON object, bare or in one json fence' });
});

test('a second verdict without a colon is refused', () => {
  assert.deepEqual(readReply(`${fenced(body())}\nVERDICT PASS\nVERDICT PASS`, ROUND),
    { problem: 'the reply must give one JSON object, bare or in one json fence' });
});

test('a verdict without a separator is refused', () => {
  assert.deepEqual(readReply(`${fenced(body())}\nVERDICTPASS`, ROUND),
    { problem: 'the reply must give one JSON object, bare or in one json fence' });
});

test('a bare JSON reply is read', () => {
  assert.deepEqual(states(read(body())), [['sec:result', 'answered'], ['sec:detail', 'answered']]);
});

test('only whitespace-only lines can precede the verdict after a closing fence', () => {
  const part = { ...ROUND, part: { number: 1, count: 2, contradictionOnly: new Set() } };
  const block = fenced(body());
  for (const round of [ROUND, part]) {
    for (const padding of ['\n', '\n\n', '\n \t\r\n\n  \n']) {
      assert.deepEqual(states(readReply(block + padding + 'VERDICT: PASS', round)),
        [['sec:result', 'answered'], ['sec:detail', 'answered']]);
    }
    for (const tail of ['\ntext\nVERDICT: PASS', '\n' + block + '\nVERDICT: PASS',
      '\nVERDICT: PASS\nVERDICT: PASS', '\nVERDICT: PASS\ntext', '\n\nVERDICT: FAIL-as-sent']) {
      const reply = readReply(block + tail, round);
      assert.match(reply.problem, /one JSON object|line disagrees/);
      assert.equal(reply.units, undefined);
    }
  }
});

test('an indented fence is read', () => {
  const text = fenced(body(), 'PASS').split('\n').map(line => `  ${line}`).join('\r\n');
  assert.deepEqual(states(readReply(text, ROUND)), [['sec:result', 'answered'], ['sec:detail', 'answered']]);
});

test('a reply with another round code is unusable', () => {
  assert.match(read({ ...body(), round: 'r-111111111111' }).problem, /different round/);
});

test('the reader checks the round code before unread files', () => {
  const round = 'r-111111111111';
  assert.deepEqual(read({ round, unread: ['draft.md'] }), { problem: 'the reply names a different round', code: round });
});

test('the reader screens unread file names and needs no units or pins', () => {
  assert.deepEqual(read({ round: CODE, unread: ['draft.md', 'images/chart\n\u202e.png'] }, VERIFY_ROUND), {
    unread: ['draft.md', '"images/chart .png" [name screened]'],
  });
});

test('unread values other than arrays of strings are schema problems', () => {
  for (const [unread, place] of [['draft.md', 'unread must be a list'], [null, 'unread must be a list'],
    [['draft.md', 1], 'unread[1] must be text']]) {
    assert.deepEqual(read({ ...body(), unread }), schemaProblem(place));
  }
});

test('blank unread file names are schema problems', () => {
  for (const name of ['', ' \t']) {
    assert.deepEqual(read({ ...body(), unread: [name] }), schemaProblem('unread[0] must not be empty'));
  }
});

test('a schema fault locates a missing round even with unread files', () => {
  assert.deepEqual(read({ unread: ['draft.md'] }), schemaProblem('round is missing'));
});

test('a schema fault locates a round that is not text', () => {
  assert.deepEqual(read({ ...body(), round: 42 }), schemaProblem('round must be text'));
});

test('a schema fault locates null claim evidence', () => {
  assert.deepEqual(read(body([reviewed({ ...supported, evidence: null })])),
    schemaProblem('units[0].claims[0].evidence must be a list'));
});

test('a schema fault locates an evidence item that is not an object', () => {
  assert.deepEqual(read(body([reviewed({ ...supported, evidence: [false] })])),
    schemaProblem('units[0].claims[0].evidence[0] must be an object'));
});

test('a schema fault locates a missing fix on a contradicted claim', () => {
  const { fix, ...claim } = contradicted;
  assert.deepEqual(read(body([reviewed(claim)])), schemaProblem('units[0].claims[0].fix is missing'));
});

test('a schema fault locates an empty fix on a contradicted claim', () => {
  assert.deepEqual(read(body([reviewed({ ...contradicted, fix: ' \t' })])),
    schemaProblem('units[0].claims[0].fix must not be empty'));
});

test('a schema fault locates a fractional outside line', () => {
  assert.deepEqual(read(body(undefined, [findingAt(1.5)])), schemaProblem('outside[0].line must be a whole number'));
});

test('a schema fault lists the allowed words at an unknown unit result', () => {
  assert.deepEqual(read(body([{ ...reviewed(), result: 'uncertain' }])),
    schemaProblem('units[0].result must be one of reviewed, no-claims, needs-evidence'));
});

test('a schema fault locates the first of two faults', () => {
  const claim = { ...supported, evidence: [...supported.evidence, { id: SOURCE, quote: true }] };
  const second = { ...reviewed(supported, 'u2'), claims: [supported, claim] };
  assert.deepEqual(read(body([reviewed(), second], [findingAt(1.5)])),
    schemaProblem('units[1].claims[1].evidence[1].quote must be text'));
});

test('a repeated handle is unusable', () => {
  assert.match(read(body([reviewed(), noClaims('u1')])).problem, /repeats a handle/);
});

test('a table reply is unusable and the reason says so', () => {
  const table = '| Claim | Location | Verdict | Evidence |\n| --- | --- | --- | --- |\nVERDICT: FAIL-as-sent';
  assert.match(readReply(table, ROUND).problem, /gives a table/);
});

test('a PASS line over a failing claim is unusable', () => {
  assert.match(readReply(fenced(body([reviewed(contradicted), noClaims()]), 'PASS'), ROUND).problem, /PASS line disagrees/);
});

test('a FAIL-as-sent line over supported claims is unusable', () => {
  assert.match(readReply(fenced(body(), 'FAIL-as-sent'), ROUND).problem, /FAIL-as-sent line disagrees/);
});

test('a missing unit is unanswered and the others keep their states', () => {
  assert.deepEqual(states(read(body([reviewed()]))), [['sec:result', 'answered'], ['sec:detail', 'unanswered']]);
});

test('a supported claim that names an entry off the list leaves its unit unanswered', () => {
  assert.equal(read(body([reviewed({ ...supported, evidence: [{ id: 'unlisted', quote: '' }] })])).units?.[0].state, 'unanswered');
});

test('a supported claim without evidence leaves its unit unanswered', () => {
  assert.equal(read(body([reviewed({ ...supported, evidence: [] })])).units?.[0].state, 'unanswered');
});

test('a reviewed unit with no evidence of its own is unanswered when it names another unit\'s entry', () => {
  assert.equal(read(body(), NONE_ROUND).units?.[0].state, 'unanswered');
});

test('a reviewed unit with no evidence of its own is answered when it names an extra entry', () => {
  const claim = { ...supported, evidence: [{ id: EXTRA, quote: '' }] };
  assert.equal(read(body([reviewed(claim)]), NONE_ROUND).units?.[0].state, 'answered');
});

test('a no-claims unit with an unanswered verify line is unanswered', () => {
  assert.equal(read(body([noClaims('u1')]), VERIFY_ROUND).units?.[0].state, 'unanswered');
});

test('a missing comparison names the finding id as the required pin', () => {
  const round = { ...ROUND, units: [{ ...FIRST, compare: [{ id: 'F-12345678' }] }, SECOND] };
  const reply = read(body(), round);
  assert.equal(reply.units?.[0].reason, "an open finding needs exactly one claim with the finding's id as its pin");
});

test('a comparison claim with no evidence field answers the unit beside a supported claim', () => {
  const unit = { ...reviewed(), claims: [COMPARISON, supported] };
  const reply = read(body([unit, noClaims()]), COMPARE_ROUND);
  assert.deepEqual(reply.units?.[0], {
    unit: 'sec:result', state: 'answered', claims: [{ ...COMPARISON, evidence: [] }, supported],
  });
});

test('comparison instructions ask for an empty evidence list', () => {
  const sentence = 'This comparison needs no evidence: give it "evidence": [].';
  for (const form of ['bare', 'fenced']) assert.ok(replyInstructions(COMPARE_ROUND, form).includes(sentence));
});

test('a verify line answered with another version is unanswered', () => {
  const claim = { ...supported, pin: `${SOURCE}@tool=1.3.0` };
  assert.equal(read(body([reviewed(claim)]), VERIFY_ROUND).units?.[0].state, 'unanswered');
});

test('a contradicted claim may name an entry off the list', () => {
  const claim = { ...contradicted, evidence: [{ id: 'unlisted', quote: 'It keeps both.' }] };
  assert.equal(read(body([reviewed(claim)])).units?.[0].state, 'failing');
});

test('an outside line in a table names the row\'s unit', () => {
  assert.equal(read(body(undefined, [findingAt(5)])).outside?.[0].unit, 'sec:result/alpha');
});

test('an outside line inside a unit asked about makes that unit failing', () => {
  assert.deepEqual(states(read(body(undefined, [findingAt(3)]))), [['sec:result', 'failing'], ['sec:detail', 'answered']]);
});

test('an outside handle names a lesson\'s block', () => {
  const outside = { unit: 'o1', finding: 'The note overstates the result.' };
  assert.deepEqual(read(body([reviewed()], [outside]), LESSON).outside, [{ ...outside, unit: 'block:note' }]);
});

test('an outside line in a lesson is unusable', () => {
  assert.match(read(body([reviewed()], [{ ...findingAt(2), unit: 'o1' }]), LESSON).problem, /no valid location/);
});

function quoteResult(texts, quote = supported.evidence[0].quote, id = SOURCE) {
  const reply = read(body([reviewed({ ...supported, evidence: [{ id, quote }] })]));
  return checkQuotes(reply, new Map(texts)).units[0].claims[0].evidence[0].result;
}

test('a quote found as it stands is exact', () => {
  assert.equal(quoteResult([[SOURCE, { text: 'Here: The tool keeps both results. See below.' }]]), 'exact');
});

test('a quote that differs in case and spacing is normalised', () => {
  assert.equal(quoteResult([[SOURCE, { text: 'THE TOOL keeps\nboth    results.' }]]), 'normalised');
});

test('a quote found only in another listed entry is other-entry', () => {
  assert.equal(quoteResult([[SOURCE, { text: 'A different sentence.' }], [OTHER, { text: 'The tool keeps both results.' }]]), 'other-entry');
});

test('a quote found nowhere is missing', () => {
  assert.equal(quoteResult([[SOURCE, { text: 'A different sentence.' }]]), 'missing');
});

test('an image\'s quote is unchecked', () => {
  assert.equal(quoteResult([[IMAGE, { image: true }]], 'The chart shows two results.', IMAGE), 'unchecked');
});

test('the printed example is a reply the validator can read once its placeholders are filled', () => {
  const prompt = replyInstructions(ROUND);
  const example = prompt.match(/^```json\n[\s\S]*?^```$/m)?.[0]
    .replaceAll('<the claim>', 'The tool keeps both results.')
    .replace('<entry id or image path>', SOURCE)
    .replace('<its exact words>', 'The tool keeps both results.')
    .replace('<the smallest change that would fix it>', 'Name the two results.')
    .replace('<what a listed entry contradicts there>', 'The entry states the opposite.');
  assert.deepEqual(states(readReply(`${example}\nVERDICT: FAIL-as-sent`, ROUND)),
    [['sec:result', 'failing'], ['sec:detail', 'failing']]);
});

function assertMatchesReplySchema(value, schema) {
  switch (schema.type) {
    case 'object':
      assert.deepEqual(Object.keys(value).sort(), schema.required.toSorted());
      for (const [key, property] of Object.entries(schema.properties)) assertMatchesReplySchema(value[key], property);
      break;
    case 'array':
      assert.ok(Array.isArray(value));
      for (const item of value) assertMatchesReplySchema(item, schema.items);
      break;
    case 'string':
      assert.equal(typeof value, 'string');
      if (schema.enum) assert.ok(schema.enum.includes(value));
      break;
    case 'integer':
      assert.ok(Number.isInteger(value));
      break;
    default:
      assert.fail(`unexpected reply schema type ${schema.type}`);
  }
}

function filledBareExample(prompt) {
  assert.doesNotMatch(prompt, /```/);
  const example = prompt.match(/^\{\n[\s\S]+?^\}$/m)?.[0]
    .replaceAll('<the claim>', 'The tool keeps both results.')
    .replaceAll('<entry id or image path>', SOURCE)
    .replaceAll('<its exact words>', 'The tool keeps both results.');
  const parsed = JSON.parse(example);
  assertMatchesReplySchema(parsed, replySchema);
  return { example, parsed };
}

test('the bare example fits the strict schema and reader for a Markdown round', () => {
  const { example, parsed } = filledBareExample(replyInstructions(ROUND, 'bare'));
  assert.deepEqual(parsed.outside, []);
  assert.deepEqual(parsed.unread, []);
  assert.deepEqual(parsed.units[0].claims[0], { ...supported, fix: '', pin: '' });
  assert.deepEqual(states(readReply(example, ROUND)), [['sec:result', 'answered'], ['sec:detail', 'unanswered']]);
});

test('bare instructions say what unread lists and what to leave empty', () => {
  assert.ok(replyInstructions(ROUND, 'bare').split('\n').includes(
    '- `unread` lists the draft and each listed entry or image that you tried to open and could not, and nothing else. If it has an item, leave `units` and `outside` empty.',
  ));
});

test('the bare example fits the strict schema and reader for a page with no other units', () => {
  const round = { ...LESSON, other: new Map() };
  const prompt = replyInstructions(round, 'bare');
  const { example, parsed } = filledBareExample(prompt);
  assert.deepEqual(parsed.outside, []);
  assert.match(prompt, /Leave "outside" empty\./);
  assert.deepEqual(states(readReply(example, round)), [['block:step', 'answered']]);
});

test('the bare example selects the first pinned code unit and answers its verification', () => {
  const round = { ...LESSON, units: [
    { ...FIRST, unit: 'sym:show' }, { ...SECOND, unit: 'sym:hide', verify: [PIN] },
    { ...FIRST, unit: 'sym:copy', handle: 'u3', verify: [`${OTHER}@tool=1.1.0`] },
  ] };
  const { example, parsed } = filledBareExample(replyInstructions(round, 'bare'));
  assert.deepEqual(parsed.outside, []);
  assert.deepEqual(parsed.units.map(({ unit }) => unit), ['u2']);
  assert.deepEqual(parsed.units[0].claims[0], { ...supported, fix: '', pin: PIN });
  assert.deepEqual(states(readReply(example, round)), [['sym:show', 'unanswered'], ['sym:hide', 'answered'], ['sym:copy', 'unanswered']]);
});

test('bare Markdown outside findings use a line and an empty unit field', () => {
  assert.match(replyInstructions({ ...ROUND, units: [FIRST] }, 'bare'), /line number in "line" and use "unit": ""/);
});

test('both part reply forms describe contradictions with other passages', () => {
  const round = { ...ROUND, units: [FIRST], part: { number: 1, count: 2, contradictionOnly: new Set([OTHER]) } };
  const rule = /and for a statement on any line that another passage of the draft contradicts\./;
  for (const form of ['bare', 'fenced']) {
    const prompt = replyInstructions(round, form);
    assert.match(prompt, rule);
    assert.match(prompt, /quote both sides with the entry id or line number, in at most 250 characters/);
    if (form === 'bare') assert.match(prompt, /Give its line number in "line" and use "unit": ""\./);
  }
});

test('bare page outside findings use a zero line and the other unit handle', () => {
  assert.match(replyInstructions(LESSON, 'bare'), /Use "line": 0 and give its handle in "unit"/);
});

test('the reply schema allows exactly the words of the contract', () => {
  const answer = replySchema.properties.units.items.properties;
  assert.deepEqual(answer.result.enum, ['reviewed', 'no-claims', 'needs-evidence']);
  assert.deepEqual(answer.claims.items.properties.verdict.enum, ['supported', 'exceeds-evidence', 'unsupported', 'contradicted']);
});

test('a validated reply is the same after it is written as JSON and read again', () => {
  const reply = read(body([reviewed({ ...supported, fix: '', pin: '' }), noClaims()], [findingAt(5)]));
  assert.deepEqual(JSON.parse(JSON.stringify(reply)), reply);
  assert.deepEqual(reply, {
    round: CODE,
    units: [{ unit: 'sec:result', state: 'answered', claims: [supported] }, { unit: 'sec:detail', state: 'answered', claims: [] }],
    outside: [{ unit: 'sec:result/alpha', line: 5, finding: 'The entry states the opposite.' }],
  });
});

test('a reply over the byte cap is unusable', () => {
  const justOver = 'é'.repeat(131_072);
  assert.match(readReply(JSON.stringify({ ...body(), round: justOver }), ROUND).problem, /exceeds 262144 bytes/);
});

test('two fenced objects are unusable', () => {
  const block = fenced(body());
  assert.match(readReply(`${block}\n${block}`, ROUND).problem, /one JSON object/);
});

test('an unrecognised claim verdict is unusable', () => {
  assert.match(read(body([reviewed({ ...supported, verdict: 'probably', fix: 'Clarify the result.' })])).problem, /reply schema/);
});

test('an unknown handle is unusable', () => {
  assert.match(read(body([noClaims('u3')])).problem, /unknown handle/);
});

test('a needs-evidence result is failing', () => {
  assert.equal(read(body([{ ...noClaims('u1'), result: 'needs-evidence' }])).units?.[0].state, 'failing');
});

test('a no-claims unit can answer a verification request', () => {
  const answer = { ...noClaims('u1'), claims: [{ ...supported, pin: PIN }] };
  assert.equal(read(body([answer]), VERIFY_ROUND).units?.[0].state, 'answered');
});

test('answering a verification request twice leaves its unit unanswered', () => {
  const claim = { ...supported, pin: PIN };
  assert.equal(read(body([{ ...reviewed(claim), claims: [claim, claim] }]), VERIFY_ROUND).units?.[0].state, 'unanswered');
});

test('a no-claims unit with an ordinary claim is unanswered', () => {
  assert.equal(read(body([{ ...reviewed(), result: 'no-claims' }])).units?.[0].state, 'unanswered');
});

test('a reviewed unit with no claim is unanswered', () => {
  assert.equal(read(body([{ ...noClaims('u1'), result: 'reviewed' }])).units?.[0].state, 'unanswered');
});

test('a unit with evidence may cite another unit\'s listed entry', () => {
  const claim = { ...supported, evidence: [{ id: OTHER, quote: '' }] };
  assert.equal(read(body([reviewed(claim)])).units?.[0].state, 'answered');
});

test('an outside line before the first unit belongs to the first unit', () => {
  assert.equal(read(body(undefined, [findingAt(1)])).outside?.[0].unit, 'sec:result');
});

test('an outside line between units belongs to the preceding unit', () => {
  assert.equal(read(body(undefined, [findingAt(8)])).outside?.[0].unit, 'sec:result');
});

test('an outside line beyond the draft is unusable', () => {
  assert.match(read(body(undefined, [findingAt(13)])).problem, /no valid location/);
});

test('an unknown outside handle is unusable', () => {
  assert.match(read(body([reviewed()], [{ unit: 'o2', finding: 'Contradiction.' }]), LESSON).problem, /no valid location/);
});

test('a required schema placeholder for an outside line is accepted as absent', () => {
  const outside = { line: 0, unit: 'o1', finding: 'Contradiction.' };
  assert.deepEqual(read(body([reviewed()], [outside]), LESSON).outside, [{ unit: 'block:note', finding: 'Contradiction.' }]);
});

test('an empty quote is unchecked', () => {
  assert.equal(quoteResult([[SOURCE, { text: 'The tool keeps both results.' }]], ''), 'unchecked');
});

test('quote normalisation makes Markdown emphasis, quote marks and dashes equivalent', () => {
  assert.equal(quoteResult([[SOURCE, { text: 'The tool keeps **“both results”** — always.' }]],
    'The tool keeps "both results" - always.'), 'normalised');
});

test('an ellipsis joins long quote pieces found in order', () => {
  const text = 'The tool keeps both results even after a delay unless the report expires.';
  assert.equal(quoteResult([[SOURCE, { text }]], 'The tool keeps both results … xy … unless the report expires.'), 'normalised');
});

test('an ellipsis cannot join quote pieces in reverse order', () => {
  const text = 'Unless the report expires the tool keeps both results.';
  assert.equal(quoteResult([[SOURCE, { text }]], 'the tool keeps both results...unless the report expires'), 'missing');
});

test('an ellipsis with no long piece cannot match an entry', () => {
  assert.equal(quoteResult([[SOURCE, { text: 'A little text.' }]], 'no … match'), 'missing');
});

test('checking quotes leaves a failing claim\'s evidence alone', () => {
  const reply = read(body([reviewed(contradicted)]));
  assert.deepEqual(checkQuotes(reply, new Map()).units[0].claims[0], contradicted);
});

test('the reply instructions name the verification text and extra ids when relevant', () => {
  const prompt = replyInstructions({ ...NONE_ROUND, units: [{ ...NONE_ROUND.units[0], verify: [PIN] }] });
  assert.match(prompt, /^reply format:/);
  assert.match(prompt, /with "pin" set to the text after the unit's name/);
  assert.match(prompt, /when every claim rests on one of these entries: 2026-12-27-extra-source/);
});

test('lesson instructions give an outside handle', () => {
  const prompt = replyInstructions(LESSON);
  assert.match(prompt, /"unit":"o1"/);
  assert.match(prompt, /"outside" is for a statement in one of the other units above/);
});

test('the reply schema requires the placeholder fields', () => {
  assert.deepEqual(replySchema.properties.units.items.properties.claims.items.required, ['claim', 'verdict', 'evidence', 'fix', 'pin']);
  assert.deepEqual(replySchema.properties.outside.items.required, ['line', 'unit', 'finding']);
});

test('the claims table screens cells and gives an outside finding its location', () => {
  const reply = read(body([reviewed({ ...supported, claim: 'Line one |\nLine two\u202e' })], [findingAt(5)]));
  assert.equal(claimsTable(reply, ROUND), [
    '| Claim | Location | Verdict | Evidence |',
    '| --- | --- | --- | --- |',
    '| Line one \\| Line two | sec:result | supported | 2026-12-27-first-source |',
    '| The entry states the opposite. | sec:result/alpha (line 5) | contradicted |  |',
  ].join('\n'));
});

test('the printed example uses only real handles when the round asks about one unit', () => {
  const prompt = replyInstructions(LESSON);
  const example = /^```json\n([\s\S]*?)^```$/m.exec(prompt)?.[1];
  assert.deepEqual(JSON.parse(example).units.map(({ unit }) => unit), ['u1']);
});

// A child deadline bounds the quadratic regressions without comparing short timings.
function assertScanCompletes(scan) {
  const module = new URL('../bin/lib/gate-reply.ts', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { checkQuotes, readReply } from ${JSON.stringify(module.href)};
    (${scan})({ assert, checkQuotes, readReply });
  `], { encoding: 'utf8', env: testEnv(), timeout: 10_000 });
  assert.ok(child.status === 0 && !child.error, `status ${child.status}, signal ${child.signal}, stderr ${child.stderr}, error ${child.error}`);
}

test('quote normalisation scales on unclosed marks', () => {
  assertScanCompletes(({ assert, checkQuotes }) => {
    const reply = checkQuotes({
      units: [{ claims: [{ verdict: 'supported', evidence: [{ id: 'source', quote: 'absent quote' }] }] }],
    }, new Map([['source', { text: '*a '.repeat(300_000) }]]));
    assert.equal(reply.units[0].claims[0].evidence[0].result, 'missing');
  });
});

test('a malformed reply with blank lines is rejected without searching them repeatedly', () => {
  assertScanCompletes(({ assert, readReply }) => {
    const blankLines = '\n'.repeat(250_000);
    // Stay below the reply byte cap on each call.
    for (let i = 0; i < 10; i += 1) {
      const reply = readReply('a' + blankLines + i, {});
      assert.match(reply.problem, /one JSON object/);
    }
  });
});

test('a malformed fenced reply scans verdict padding once', () => {
  assertScanCompletes(({ assert, readReply }) => {
    const spaces = ' '.repeat(250_000);
    for (const separator of [':', ' ']) {
      for (let i = 0; i < 4; i += 1) {
        const reply = readReply('```json\n{}\n```\nVERDICT' + separator + spaces + '\nx' + i, {});
        assert.match(reply.problem, /one JSON object/);
      }
    }
  });
});
