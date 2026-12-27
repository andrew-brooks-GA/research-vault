// The Codex host payload includes bin/lib/research-claim.ts.
// Spec 58 part one, plan step 3: the run's claim, which lets one caller at a time work on a run. The step takes it
// with an integer lease, as it always has; a recovery (plan step 9) takes it with a lease that carries its own start.
import { createRunFile, readRunJson } from './research-run.ts';
import { MS_PER_MINUTE, MS_PER_SECOND } from './time.ts';
import { isIntegerInRange, isRecord } from './unknowns.ts';

const CLAIM_LIMIT_MINUTES = 10; // A claim expires after 10 minutes.
export const CLAIM_LENGTH_MS = CLAIM_LIMIT_MINUTES * MS_PER_MINUTE;
const LEASE_WAIT_SECONDS = 120;
export const LEASE_WAIT_MS = LEASE_WAIT_SECONDS * MS_PER_SECOND;
export const LEASE_POLL_MS = MS_PER_SECOND;
const claimFile = (i: number) => `step-lease-${i}.json`;
const releaseFile = (i: number) => `step-release-${i}.json`;

// A step's lease is the time it expires. A recovery's lease is { issued, expires }, at most one claim length long.
export type RecoveryLease = { issued: number; expires: number };
export type Lease = number | RecoveryLease;
export type ClaimSlot = { file: string; release: string; successor: string };

const invalidLease = (): never => { throw new Error('invalid research step lease'); };
const wholeTime = (value: unknown): value is number => isIntegerInRange(value, 0, Number.MAX_SAFE_INTEGER);

// When a stored lease expires. A step's lease may not pass `latestExpiry`, the run's expiry plus one claim length.
// A recovery's lease is not tied to the run's expiry, so what stops a lease far in the future from stranding the run
// is its own start: no more than one claim length ahead of the reader's clock. A released lease is checked for its
// shape only, since two processes whose clocks differ a little must still read each other's history.
function leaseExpiry(stored: unknown, now: number, latestExpiry: number, released: boolean): number {
  if (isIntegerInRange(stored, 0, latestExpiry)) return stored;
  if (!isRecord(stored) || Object.keys(stored).some(key => key !== 'issued' && key !== 'expires')) return invalidLease();
  const { issued, expires } = stored;
  if (!wholeTime(issued) || !wholeTime(expires) || !isIntegerInRange(expires - issued, 0, CLAIM_LENGTH_MS)) return invalidLease();
  if (!released && issued > now + CLAIM_LENGTH_MS) return invalidLease();
  return expires;
}

// The first lease file that does not exist yet, or nothing while an earlier lease is neither released nor expired.
export function nextClaim(run: string, now: number, latestExpiry: number): ClaimSlot | undefined {
  for (let i = 0; ; i++) {
    const file = claimFile(i);
    const release = releaseFile(i);
    // Reading release first avoids mistaking a just-published pair for an orphan release.
    const released = readRunJson(run, release);
    const stored = readRunJson(run, file);
    if (released !== undefined && (released !== true || stored === undefined)) throw new Error('invalid research step release');
    if (stored === undefined) return { file, release, successor: claimFile(i + 1) };
    const expires = leaseExpiry(stored, now, latestExpiry, released === true);
    if (!released && now < expires) return;
  }
}

export const leaseExpires = (lease: Lease): number => typeof lease === 'number' ? lease : lease.expires;

// Whether the lease this caller created is still the run's live claim. Compared by value: a lease read again from
// disk is a new object.
export function holdsLease(run: string, slot: ClaimSlot, lease: Lease, now: number): boolean {
  if (now >= leaseExpires(lease)) return false;
  const stored = readRunJson(run, slot.file);
  const same = typeof lease === 'number' ? stored === lease
    : isRecord(stored) && stored.issued === lease.issued && stored.expires === lease.expires;
  return same && readRunJson(run, slot.release) === undefined && readRunJson(run, slot.successor) === undefined;
}

export const createLease = (run: string, slot: ClaimSlot, lease: Lease): boolean => createRunFile(run, slot.file, lease);
export const releaseLease = (run: string, slot: ClaimSlot): boolean => createRunFile(run, slot.release, true);
