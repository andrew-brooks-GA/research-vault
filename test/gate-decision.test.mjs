import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contentApproval, gateDecision } from '../bin/lib/gate-decision.ts';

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
  const decision = gateDecision({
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
