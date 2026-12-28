import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contentApproval, legacyGateDecision } from '../bin/lib/gate-decision.ts';
import * as decisions from '../bin/lib/gate-decision.ts';
import { pinProblem } from '../bin/lib/codelinks.ts';

test('an exact passing row supplies the verdict and timestamp with no pending units', () => {
  const approval = contentApproval({
    file: 'draft.md',
    sha256: 'draft-hash',
    units: [{ id: 'intro', hash: 'intro-hash', invalidatesExactPass: 'always', shipped: false }],
    rows: [{
      event: 'claims', file: 'draft.md', sha256: 'draft-hash', verdict: 'MERIT',
      ts: '2026-12-25T12:00:00.000Z', units: { intro: 'intro-hash' },
    }],
    reviewerHashes: [],
    excerptPrints: new Map(),
    acceptsLegacyWholePass: false,
  });
  assert.deepEqual(approval, { verdict: 'MERIT', ts: '2026-12-25T12:00:00.000Z', units: [], pending: [] });
});

test('a draft with no rows has no verdict and every unit is pending', () => {
  const approval = contentApproval({
    file: 'draft.md',
    sha256: 'draft-hash',
    units: [
      { id: 'intro', hash: 'intro-hash', invalidatesExactPass: 'always', shipped: false },
      { id: 'example', hash: 'example-hash', invalidatesExactPass: 'always', shipped: false },
    ],
    rows: [],
    reviewerHashes: [],
    excerptPrints: new Map(),
    acceptsLegacyWholePass: false,
  });
  assert.deepEqual(approval, { verdict: null, ts: null, units: ['intro', 'example'], pending: ['intro', 'example'] });
});

test('covering every unit hash in rows of the file gives the last verdict by unit', () => {
  const approval = contentApproval({
    file: 'draft.md',
    sha256: 'draft-hash',
    units: [
      { id: 'intro', hash: 'intro-hash', invalidatesExactPass: 'always', shipped: false },
      { id: 'example', hash: 'example-hash', invalidatesExactPass: 'always', shipped: false },
    ],
    rows: [
      { event: 'claims', file: 'draft.md', sha256: 'first-hash', verdict: 'PASS', units: { intro: 'intro-hash' } },
      {
        event: 'claims', file: 'draft.md', sha256: 'second-hash', verdict: 'MERIT',
        ts: '2026-12-25T12:00:00.000Z', units: { example: 'example-hash' },
      },
      { event: 'claims', file: 'other.md', sha256: 'draft-hash', verdict: 'PASS', units: { intro: 'intro-hash' } },
    ],
    reviewerHashes: [],
    excerptPrints: new Map(),
    acceptsLegacyWholePass: false,
  });
  assert.deepEqual(approval, { verdict: 'MERIT (by unit)', ts: '2026-12-25T12:00:00.000Z', units: [], pending: [] });
});

test('an uninstalled reviewer leaves the unit pending and reports reviewerChanged', () => {
  const approval = contentApproval({
    file: 'draft.md',
    sha256: 'draft-hash',
    units: [{ id: 'intro', hash: 'intro-hash', invalidatesExactPass: 'always', shipped: false }],
    rows: [{
      event: 'claims', file: 'draft.md', sha256: 'draft-hash', verdict: 'PASS',
      reviewer: 'previous-reviewer', units: { intro: 'intro-hash' },
    }],
    reviewerHashes: ['installed-reviewer'],
    excerptPrints: new Map(),
    acceptsLegacyWholePass: false,
  });
  assert.deepEqual(approval, { verdict: null, ts: null, units: ['intro'], pending: ['intro'], reviewerChanged: true });
});

test('a changed excerpt print reopens its unit and reports the excerpt in ended', () => {
  const approval = contentApproval({
    file: 'draft.md',
    sha256: 'draft-hash',
    units: [{ id: 'intro', hash: 'intro-hash', invalidatesExactPass: 'always', shipped: false }],
    rows: [{
      event: 'claims', file: 'draft.md', sha256: 'draft-hash', verdict: 'PASS',
      units: { intro: 'intro-hash' }, excerpts: { intro: { 'source-excerpt': 'old-print' } },
    }],
    reviewerHashes: [],
    excerptPrints: new Map([['source-excerpt', 'new-print']]),
    acceptsLegacyWholePass: false,
  });
  assert.deepEqual(approval, { verdict: null, ts: null, units: ['intro'], pending: ['intro'], ended: ['source-excerpt'] });
});

test('a pending always unit voids an exact pass and a pending never unit preserves it', () => {
  const snapshot = {
    file: 'draft.md',
    sha256: 'draft-hash',
    units: [{ id: 'intro', hash: 'new-hash', invalidatesExactPass: 'always', shipped: false }],
    rows: [{
      event: 'claims', file: 'draft.md', sha256: 'draft-hash', verdict: 'PASS',
      ts: '2026-12-25T12:00:00.000Z', units: { intro: 'old-hash' },
    }],
    reviewerHashes: [],
    excerptPrints: new Map(),
    acceptsLegacyWholePass: false,
  };
  assert.deepEqual(contentApproval(snapshot), { verdict: null, ts: null, units: ['intro'], pending: ['intro'] });
  assert.deepEqual(contentApproval({
    ...snapshot,
    units: [{ id: 'intro', hash: 'new-hash', invalidatesExactPass: 'never', shipped: false }],
  }), { verdict: 'PASS', ts: '2026-12-25T12:00:00.000Z', units: [], pending: ['intro'] });
});

test('a shipped unit is excluded from the pending units', () => {
  const approval = contentApproval({
    file: 'lesson.html',
    sha256: 'draft-hash',
    units: [
      { id: 'intro', hash: 'intro-hash', invalidatesExactPass: 'always', shipped: false },
      { id: 'script', hash: 'script-hash', invalidatesExactPass: 'always', shipped: true },
    ],
    rows: [],
    reviewerHashes: [],
    excerptPrints: new Map(),
    acceptsLegacyWholePass: false,
  });
  assert.deepEqual(approval.pending, ['intro']);
});

test('an exact legacy whole-page row covers the units only when the legacy flag is set', () => {
  const snapshot = {
    file: 'lesson.html',
    sha256: 'draft-hash',
    units: [{ id: 'intro', hash: 'intro-hash', invalidatesExactPass: 'always', shipped: false }],
    rows: [{
      event: 'claims', file: 'lesson.html', sha256: 'draft-hash', verdict: 'PASS',
      ts: '2026-12-25T12:00:00.000Z', units: { all: 'whole-page-hash' },
    }],
    reviewerHashes: [],
    excerptPrints: new Map(),
    acceptsLegacyWholePass: true,
  };
  assert.deepEqual(contentApproval(snapshot), { verdict: 'PASS', ts: '2026-12-25T12:00:00.000Z', units: [], pending: [] });
  assert.deepEqual(contentApproval({ ...snapshot, acceptsLegacyWholePass: false }), {
    verdict: null, ts: null, units: ['intro'], pending: ['intro'],
  });
});

test('gateDecision exposes content-pending units even when an exact pass displays none', () => {
  const decision = legacyGateDecision({
    file: 'draft.md',
    sha256: 'draft-hash',
    units: [{ id: 'intro', hash: 'new-hash', invalidatesExactPass: 'never', shipped: false }],
    rows: [{
      event: 'claims', file: 'draft.md', sha256: 'draft-hash', verdict: 'PASS',
      units: { intro: 'old-hash' },
    }],
    reviewerHashes: [],
    excerptPrints: new Map(),
    acceptsLegacyWholePass: false,
  });
  assert.equal(decision.verdict, 'PASS');
  assert.deepEqual(decision.approval.units, []);
  assert.deepEqual(decision.units, ['intro']);
});

const pin = { id: '2026-01-01-fx-doc', key: 'dep', version: '1.2.3' };
const required = { unit: 'sym:f', ...pin };
const pinnedUnit = { id: 'sym:f', hash: 'unit-hash', invalidatesExactPass: 'never', shipped: false, pins: [pin] };
const item = { ...pin, evidence: 'current-print' };
const passingRow = {
  event: 'claims', file: 'src/a.lua', sha256: 'draft-hash', verdict: 'PASS',
  units: { 'sym:f': 'unit-hash' }, pins: { 'sym:f': [item] },
};
const pinnedSnapshot = {
  file: 'src/a.lua', sha256: 'draft-hash', units: [pinnedUnit], rows: [passingRow],
  reviewerHashes: [], excerptPrints: new Map(), acceptsLegacyWholePass: false,
  versions: { dep: '1.2.3' }, pinEvidence: new Map([[pin.id, 'current-print']]),
};

test('pin freshness gives the version arrow for a differing pin', () => {
  assert.deepEqual(decisions.pinFreshness({ ...pinnedSnapshot, versions: { dep: '2.0.0' } }, pinProblem),
    [{ ...required, reason: 'dep 1.2.3 -> 2.0.0' }]);
});

test('pin freshness gives the no-key reason for an undeclared key', () => {
  assert.deepEqual(decisions.pinFreshness({ ...pinnedSnapshot, versions: {} }, pinProblem),
    [{ ...required, reason: 'no key dep in code.versions' }]);
});

test('pin freshness omits a pin equal to its declaration', () => {
  assert.deepEqual(decisions.pinFreshness(pinnedSnapshot, pinProblem), []);
});

test('pin freshness omits pins when versions is null', () => {
  assert.deepEqual(decisions.pinFreshness({ ...pinnedSnapshot, versions: null }, pinProblem), []);
});

test('version verification accepts a matching pin record', () => {
  assert.deepEqual(decisions.versionVerification(pinnedSnapshot), []);
});

for (const [name, patch] of [
  ['a row without pins', { pins: undefined }],
  ['a record for another version', { pins: { 'sym:f': [{ ...item, version: '9' }] } }],
  ['a record for another evidence print', { pins: { 'sym:f': [{ ...item, evidence: 'old-print' }] } }],
  ['a record under a unit key with another hash', { units: { 'sym:f': 'another-hash', 'sym:g': 'unit-hash' } }],
  ['a record under a unit key that ended', { excerpts: { 'sym:f': { excerpt: 'old-excerpt-print' } } }],
  ['a pins field that is not a map', { pins: [item] }],
  ['a pins list that is not an array', { pins: { 'sym:f': item } }],
  ['a pin item without evidence', { pins: { 'sym:f': [pin] } }],
]) {
  test(`version verification rejects ${name}`, () => {
    assert.deepEqual(decisions.versionVerification({ ...pinnedSnapshot, rows: [{ ...passingRow, ...patch }] }), [required]);
  });
}

test('version verification requires a current evidence print', () => {
  const snapshot = { ...pinnedSnapshot, pinEvidence: new Map([[pin.id, null]]) };
  assert.deepEqual(decisions.versionVerification(snapshot), [required]);
});

test('version verification shares a record between units with the same hash and pin', () => {
  const snapshot = { ...pinnedSnapshot, units: [pinnedUnit, { ...pinnedUnit, id: 'sym:g' }] };
  assert.deepEqual(decisions.versionVerification(snapshot), []);
});

test('gateDecision blocks and adds the unit to the worklist for a missing pin record', () => {
  const row = { ...passingRow, pins: undefined };
  const decision = legacyGateDecision({ ...pinnedSnapshot, rows: [row] }, pinProblem);
  assert.equal(decision.approval.verdict, 'PASS');
  assert.equal(decision.verdict, null);
  assert.deepEqual(decision.units, ['sym:f']);
});

test('gateDecision blocks without adding a unit for an unfresh recorded pin', () => {
  const decision = legacyGateDecision({ ...pinnedSnapshot, versions: { dep: '2.0.0' } }, pinProblem);
  assert.equal(decision.approval.verdict, 'PASS');
  assert.equal(decision.verdict, null);
  assert.deepEqual(decision.units, []);
});

test('legacy verification uses a matching pin at the end of a large later row', () => {
  const pin = { id: 'source', key: 'library', version: '1' };
  const obsolete = { ...pin, evidence: 'old' };
  const records = Array(150_000).fill(obsolete);
  records.push({ ...pin, evidence: 'current' });
  const row = { event: 'claims', file: 'draft.lua', verdict: 'PASS', units: { 'sym:show': 'unit-hash' } };
  const snapshot = {
    file: 'draft.lua', sha256: 'draft-hash',
    units: [{ id: 'sym:show', hash: 'unit-hash', pins: [pin] }],
    rows: [{ ...row, pins: { 'sym:show': [obsolete] } }, { ...row, pins: { 'sym:show': records } }],
    reviewerHashes: [], excerptPrints: new Map(), pinEvidence: new Map([['source', 'current']]),
  };
  assert.deepEqual(decisions.versionVerification(snapshot), []);
});
