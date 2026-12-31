import { addressProblem } from './addresses.ts';
import { secretSafe, secretWarning } from './secrets.ts';
import { traceEntry, tracePhase } from './trace.ts';
import { readFileSync } from 'node:fs';
import { basename, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkFrontmatter, walkEntries, readEntry, assertEntryLinkInside, FOLDER_TYPE, writeAtomic, UTF16_BOM } from './fsutil.ts';
import { isMcpCapture } from './stored-body.ts';
import { loadSchema, stageAllowedInFolder, fieldOrder } from './schema.ts';
import { parseFrontmatter, serializeFrontmatter, QUOTED_SCALAR_MIN_LENGTH } from './frontmatter.ts';
import { CONTROLLED_FIELDS, VERIFICATION_CONTROLLED_FIELDS, isAllowedValue, fieldShapeErrors } from './validate.ts';
import { BLOCKLIST, loadBlocklist, matchBlock } from './blocklist.ts';
import { excerptProblems } from './excerpt.ts';
import type { ExcerptProblems } from './excerpt.ts';
import { isUnverifiedSource, manifestState, MANIFEST_FILENAME } from './manifest.ts';
import { publishManifest, snapshotCollector } from './manifest-stamp.ts';
import type { ManifestSnapshot } from './manifest-stamp.ts';
import { assertInsideVault, escapePathControls } from './containment.ts';
import { screenText } from './screen.ts';
import { textValue, tryTextValue } from './escape.ts';
import { isRecord } from './unknowns.ts';
import type { VaultRoot } from './resolve.ts';
import type { HeldVault } from './writer-lock.ts';
import type { ShapedFields } from './validate.ts';

export type Finding = { file: string; code: string; msg: string };
export const WARN_SOURCE_UNVERIFIED = 'WARN_SOURCE_UNVERIFIED';
export const UNVERIFIED_SOURCE_MESSAGE = 'no check has confirmed this source; a fill, a found quote or a failed check does not count. Use the research-verify skill';

type StringSlot = { field: string; get: () => unknown; set: (replacement: string) => void };
type VaultSchema = ReturnType<typeof loadSchema>;
type ContributorType = { type?: 'source' | 'note' | undefined };
type SynthesisCheck = { file: string; contributors: ContributorType[]; words: number };

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MONOLITHIC_SYNTHESIS_WORDS = 1500;

// lint's enum coverage is driven from the same CONTROLLED_FIELDS / VERIFICATION_CONTROLLED_FIELDS
// maps the fail-fast validator (validate.ts) uses, so the two cannot silently diverge. These
// tables only supply the emitted violation code + human label per field; the field list itself
// (hence coverage) comes from validate.ts.
const ENUM_META: Record<string, { code: string; label: string }> = {
  domain:          { code: 'ENUM_DOMAIN',          label: 'domain' },
  volatility:      { code: 'ENUM_VOLATILITY',      label: 'volatility' },
  status:          { code: 'ENUM_STATUS',          label: 'status' },
  confidence:      { code: 'ENUM_CONFIDENCE',      label: 'confidence' },
  outcome:         { code: 'ENUM_OUTCOME',         label: 'outcome' },
  state:           { code: 'ENUM_QUESTION_STATE',  label: 'question state' },
  synthesis_basis: { code: 'ENUM_SYNTHESIS_BASIS', label: 'synthesis_basis' },
  authority_tier:  { code: 'ENUM_AUTHORITY_TIER',  label: 'authority_tier' },
  authority_basis: { code: 'ENUM_AUTHORITY_BASIS', label: 'authority_basis' },
};
// method/result are required-valid: an absent value lints as `unknown method: undefined`
// (lint is detective, so it flags the hole); validate skips absent fields. by_type is optional.
const VERIFICATION_ENUM_META: Record<string, { code: string; label: string; required: boolean }> = {
  method:  { code: 'ENUM_METHOD',  label: 'method',             required: true },
  result:  { code: 'ENUM_RESULT',  label: 'result',             required: true },
  by_type: { code: 'ENUM_BY_TYPE', label: 'verification by_type', required: false },
};

const isArray: (value: unknown) => value is unknown[] = Array.isArray;

function entryParseMessage(error: unknown) {
  // If readEntry could not construct its wrapper, preserve the error that escaped it.
  if (!(error instanceof Error) || !(error.cause instanceof Error)) throw error;
  return escapePathControls(error.cause.message);
}

// Like readEntry, recheck containment for links after the walk. Lint and fix need the
// original text as well as unvalidated frontmatter, so they parse these same bytes.
function readLintSource(abs: string): string {
  assertEntryLinkInside(abs);
  const raw = tracePhase('entry-read', () => readFileSync(abs, 'utf8'));
  traceEntry(Buffer.byteLength(raw));
  return raw;
}

type ParsedEntry = ReturnType<typeof parseFrontmatter>;
type LintSource = { raw: string; firstRead: boolean; parsed: { entry: ParsedEntry } | { error: string } };

function readForLint(abs: string, vaultPath: string): LintSource | { error: string } {
  let firstRead = true;
  let raw;
  try { raw = readLintSource(abs); } catch {
    firstRead = false;
    try { raw = readLintSource(abs); } catch {
      try {
        const { raw: text, data, body } = readEntry(abs, { vaultPath, includeRaw: true });
        return { raw: text, firstRead, parsed: { entry: { data, body } } };
      } catch (caught) { return { error: entryParseMessage(caught) }; }
    }
  }
  try { return { raw, firstRead, parsed: { entry: parseFrontmatter(raw) } }; }
  catch (caught) {
    if (!(caught instanceof Error)) throw caught;
    return { raw, firstRead, parsed: { error: escapePathControls(caught.message) } };
  }
}

function checkShapes<Data extends Record<string, unknown>>(data: Data, report: (msg: string) => void): data is Data & ShapedFields {
  const shapes = fieldShapeErrors(data);
  for (const msg of shapes) report(msg);
  return shapes.length === 0;
}

function ownValue<Mapped>(map: Readonly<Record<string, Mapped>>, value: unknown) {
  const key = typeof value === 'symbol' ? String(value) : tryTextValue(value);
  if (key === undefined || !Object.hasOwn(map, key)) return undefined;
  const found = map[key];
  if (found === undefined) throw new Error('ownValue: expected a value for an own key');
  return found;
}

// Quote artifact: a string value that is itself a complete single-quoted scalar, e.g. a title
// stored as `"'Tool: X'"`. The parser used to keep single quotes as literal text, and any
// rewrite then double-quoted the whole value. Returns the unwrapped value, or null. The inner
// text must be a valid single-quoted body (every `'` doubled), so `'a' and 'b'` is left alone.
export function unwrapQuoteArtifact(scalar: unknown): string | null {
  if (typeof scalar !== 'string' || scalar.length < QUOTED_SCALAR_MIN_LENGTH || scalar[0] !== "'" || scalar.at(-1) !== "'") return null;
  const inner = scalar.slice(1, -1);
  return /^(?:[^']|'')*$/.test(inner) ? inner.replace(/''/g, "'") : null;
}

// Every string scalar in an entry with a setter, so lint and fix walk the same set.
function* stringSlots(data: Record<string, unknown>): Generator<StringSlot, void, unknown> {
  for (const [field, value] of Object.entries(data)) {
    if (typeof value === 'string') yield { field: field, get: () => data[field], set: (replacement: string) => { data[field] = replacement; } };
    else if (isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (typeof item === 'string') yield { field: `${field}[${i}]`, get: () => value[i], set: (replacement: string) => { value[i] = replacement; } };
        else if (item && typeof item === 'object')
          for (const ik of Object.keys(item)) if (typeof Reflect.get(item, ik) === 'string')
            yield { field: `${field}[${i}].${ik}`, get: (): unknown => Reflect.get(item, ik), set: (replacement: string) => { Reflect.set(item, ik, replacement); } };
      }
    } else if (isRecord(value)) {
      for (const ik of Object.keys(value)) if (typeof value[ik] === 'string')
        yield { field: `${field}.${ik}`, get: () => value[ik], set: (replacement: string) => { value[ik] = replacement; } };
    }
  }
}

type SnapshotCollector = ReturnType<typeof snapshotCollector>;

function lintPass(vaultPath: string, schema: VaultSchema, { onEntry, excerpts }:
  { onEntry?: SnapshotCollector['consume']; excerpts: ExcerptProblems }) {
  // Dangling-ref coverage = every declared edge field (backlink-forming + reference-only),
  // shared with the manifest's backlink builder via schema/frontmatter.schema.json.
  const edgeFields = [...schema.fields.edge_fields.backlink, ...schema.fields.edge_fields.reference_only];
  const violations: Finding[] = [];
  // A message can contain a string sliced from the entry. Copy the message so the
  // finding doesn't keep the source text alive.
  const add = (file: string, code: string, msg: string) => violations.push({ file, code, msg: structuredClone(secretSafe(msg)) });
  const warnings: (Finding | SynthesisCheck)[] = [];
  const warn = (file: string, code: string, msg: string) => warnings.push({ file, code, msg: structuredClone(secretSafe(msg)) });
  const files = walkEntries(vaultPath, {
    onSkippedLink: (file: string) => warn(file, 'WARN_ENTRY_LINK_SKIPPED', 'skipped entry link: its target is outside the vault or cannot be resolved'),
  });
  const idTypes = new Map<string, ContributorType>(files.map((abs) => [basename(abs, '.md'), {}]));
  // The source blocklist (spec 32): a list that does not parse is a violation; a match is a warning.
  let blocklist: ReturnType<typeof loadBlocklist> = [];
  try { blocklist = loadBlocklist(vaultPath); } catch (caught) {
    if (!(caught instanceof Error)) throw caught;
    add(join(vaultPath, BLOCKLIST), 'BLOCKLIST_INVALID', caught.message);
  }

  function inspectEntry(abs: string, source: ReturnType<typeof readForLint>): void {
    if ('error' in source) {
      add(abs, 'PARSE', source.error);
      return;
    }
    const { raw, firstRead, parsed } = source;
    const secret = secretWarning(raw);
    if (secret !== null) warn(abs, 'WARN_SECRET', secret);
    if (raw.charCodeAt(0) === UTF16_BOM) add(abs, 'ENCODING_BOM', 'file has a UTF-8 BOM');
    const header = 'entry' in parsed && isMcpCapture(parsed.entry.data.captured_via) ? raw.slice(0, raw.length - parsed.entry.body.length) : raw;
    if (/\r/.test(header)) add(abs, 'ENCODING_CRLF', 'file has CRLF line endings');
    if (/\u00C3\u00A2\u00E2\u201A\u00AC/.test(raw)) add(abs, 'ENCODING_MOJIBAKE', 'double-encoded UTF-8 detected');
    if ('error' in parsed) {
      add(abs, 'PARSE', parsed.error);
      return;
    }
    const { data, body } = parsed.entry;
    // The old type pass ignored failed first reads and accepted truthy types even on
    // malformed entries. A later duplicate with another truthy type clears this slot.
    if (firstRead && data.type) {
      const target = idTypes.get(basename(abs, '.md'));
      if (target) target.type = data.type === 'source' || data.type === 'note' ? data.type : undefined;
    }
    const folder = basename(dirname(abs));
    if (!checkShapes(data, (msg: string) => add(abs, 'FIELD_SHAPE', msg))) return;
    onEntry?.({ id: basename(abs, '.md'), path: abs, raw, data });

    for (const derivedField of schema.fields.derived_forbidden) if (derivedField in data) add(abs, 'STORED_DERIVED', `stored derived field: ${derivedField}`);
    // An entry value a message quotes (type, stage, enum value, source_url, ref, topic, title, summary,
    // subject) passes screenText (S-11): each message is a line of lint's text output.
    if (FOLDER_TYPE[folder] && data.type !== FOLDER_TYPE[folder]) add(abs, 'TYPE_FOLDER', `type ${screenText(data.type)} in folder ${folder}`);
    if (data.stage && !stageAllowedInFolder(schema, folder, data.stage)) add(abs, 'STAGE_FOLDER', `stage ${screenText(data.stage)} not allowed in ${folder}`);
    // Enum checks driven from CONTROLLED_FIELDS (validate.ts). Shape-check array-valued
    // controlled fields (domain) BEFORE enum iteration, or a bare scalar `domain: security`
    // would be walked character-by-character into garbage per-char violations.
    for (const [field, key] of Object.entries(CONTROLLED_FIELDS)) {
      const val = data[field]; if (!val) continue;
      const meta = ENUM_META[field];
      if (meta === undefined) throw new Error('lintVault: expected metadata for a controlled field');
      if (field === 'domain') {
        if (!isArray(val)) throw new Error('lintVault: expected a domain list');
        for (const domain of val) if (!isAllowedValue(schema, key, domain)) add(abs, meta.code, `unknown ${meta.label}: ${screenText(domain)}`);
      } else if (!isAllowedValue(schema, key, val)) {
        add(abs, meta.code, `unknown ${meta.label}: ${screenText(val)}`);
      }
    }
    for (const verification of (data.verifications || [])) {
      for (const [field, key] of Object.entries(VERIFICATION_CONTROLLED_FIELDS)) {
        const meta = VERIFICATION_ENUM_META[field];
        if (meta === undefined) throw new Error('lintVault: expected metadata for a controlled verification field');
        const val = verification[field];
        if (!meta.required && (val === undefined || val === null || val === '')) continue;
        if (!isAllowedValue(schema, key, val)) add(abs, meta.code, `unknown ${meta.label}: ${screenText(val)}`);
      }
    }
    if (data.type === 'source' && data.source_url && addressProblem(data.source_url) !== null)
      add(abs, 'URL_INVALID', `source_url is not a valid URL: ${screenText(secretSafe(data.source_url))}`);
    // A tool-output source is ground truth only for the tool version that produced it;
    // without subject.version it cannot participate in version-pinned reconciliation
    // (tool-probe verification, version succession). Hard violation, unlike the advisory
    // WARN_MISSING_VERSION for docs. See meta/prompt-templates/probe-tool.md.
    const subject = isRecord(data.subject) ? data.subject : null;
    if (data.authority_basis === 'tool-output' && !subject?.version)
      add(abs, 'TOOL_OUTPUT_VERSION', 'authority_basis tool-output requires subject.version (the probed tool version)');
    for (const edgeField of edgeFields) {
      const val = data[edgeField]; if (!val) continue;
      for (const ref of isArray(val) ? val : [val]) if (ref && (typeof ref !== 'string' || !idTypes.has(ref))) add(abs, 'DANGLING_REF', `${edgeField} -> missing id ${screenText(ref)}`);
    }
    // Types, topics and aliases are strings from the vault: own keys only, so `constructor` is a name like any other (S-13).
    const required = ownValue(schema.fields.required_by_type, data.type) ?? [];
    // Presence-only is not enough: a required field present but empty ('' or []) is as broken
    // as an absent one. Capture refuses to emit these; hand-authored entries still can.
    for (const requiredField of required) {
      const fieldValue = data[requiredField];
      if (!(requiredField in data) || fieldValue === undefined || fieldValue === null || fieldValue === '' || (Array.isArray(fieldValue) && fieldValue.length === 0))
        add(abs, 'MISSING_REQUIRED', `missing required field: ${requiredField}`);
    }
    if (data.status === 'superseded' && !data.superseded_by &&
        !(isArray(data.verifications) && data.verifications.some(row => isRecord(row) && row.result === 'outdated')))
      add(abs, 'SUPERSEDE', 'superseded without superseded_by');
    if (subject && !subject.name) add(abs, 'SUBJECT_SHAPE', 'subject requires name');
    // readEntry applies fieldShapeErrors by default. Report the title shape here.
    if (isArray(data.title) || isRecord(data.title))
      add(abs, 'TITLE_SHAPE', 'title must be one value, not a list or a map; put quotes around a title that starts with [ and ends with ]');

    if (data.type === 'source' && data.volatility === 'fast' && data.source_type === 'docs' && !subject?.version)
      warn(abs, 'WARN_MISSING_VERSION', 'fast docs source without subject.version');

    if (data.excerpt_of) {
      const problem = excerpts.problemOf(basename(abs, '.md'));
      if (problem) warn(abs, 'WARN_EXCERPT_STALE', `${screenText(problem)}; cut it again (capture --excerpt) and cite the new entry`);
    }
    if (isUnverifiedSource(data) && !data.excerpt_of)
      warn(abs, WARN_SOURCE_UNVERIFIED, UNVERIFIED_SOURCE_MESSAGE);

    // A note/synthesis without a one-line summary is opaque to the manifest: retrieval,
    // advise, and export must open the body to know what it claims. Advisory only —
    // the field is optional and the detective floor is unaffected. See AGENTS.md §9.
    if ((data.type === 'note' || data.type === 'synthesis') && !(data.summary && textValue(data.summary).trim()))
      warn(abs, 'WARN_MISSING_SUMMARY', 'no summary: one-line claim; add it so search/advise/export can use the entry without a body read');

    // An answered question with no answer_summary exports nothing — the default export emits
    // only answered questions carrying a non-empty answer_summary. Advisory; exit code unaffected.
    if (data.type === 'question' && data.state === 'answered' && !(data.answer_summary && textValue(data.answer_summary).trim()))
      warn(abs, 'WARN_ANSWERED_NO_SUMMARY', 'answered question has no answer_summary; it exports nothing — add one (capture --answer-summary) so the answer is emitted');

    for (const slot of stringSlots(data))
      if (unwrapQuoteArtifact(slot.get()) !== null)
        warn(abs, 'WARN_QUOTE_ARTIFACT', `${slot.field} value is itself wrapped in quotes (${screenText(slot.get())}); run lint --fix to unwrap`);

    const blocked = data.type === 'source' && data.source_url ? matchBlock(blocklist, data.source_url) : null;
    // The blocklist row's fields pass screenText (S-11): the message is a line of lint's text output.
    if (blocked) warn(abs, 'WARN_SOURCE_BLOCKED', `source_url matches the blocklist: ${screenText(blocked.pattern)} (${screenText(blocked.scope)}): ${screenText(blocked.reason)}`);

    if ((data.topics || []).some(topic => isRecord(topic) || isArray(topic)))
      add(abs, 'TOPIC_SHAPE', 'a topic must be text; put quotes around a topic that holds a colon');

    for (const topic of (data.topics || [])) {
      const alias = ownValue(schema.taxonomy.topic_aliases, topic);
      if (alias !== undefined) warn(abs, 'WARN_TOPIC_ALIAS', `topic '${screenText(topic)}' should be normalized to '${screenText(alias)}'`);
    }

    // Keep the warning position and the contributor type slots. These are keyed by
    // filenames, so even a long missing reference needn't survive this entry's checks.
    if (data.type === 'synthesis' && data.synthesis_basis !== 'primary-rollup') {
      const contributors: ContributorType[] = [];
      for (const id of new Set(data.contributing_ids || [])) {
        const target = idTypes.get(id);
        if (target) contributors.push(target);
      }
      let words = 0;
      const word = /\S+/g;
      while (word.test(body)) words++;
      if (contributors.length || words > MONOLITHIC_SYNTHESIS_WORDS) warnings.push({ file: abs, contributors, words });
    }
  }

  function finish() {
    // Synthesis note-coverage and monolithic-synthesis checks share the absence of a
    // contributing note and the primary-rollup exemption. See AGENTS.md §2.5–2.6.
    const resolvedWarnings = warnings.flatMap((warning): Finding | Finding[] => {
      if ('code' in warning) return warning;
      const { file, contributors, words } = warning;
      if (contributors.some(({ type }) => type === 'note')) return [];
      const findings: Finding[] = [];
      if (contributors.some(({ type }) => type === 'source'))
        findings.push({ file, code: 'WARN_SYNTHESIS_NO_NOTE_COVERAGE', msg: 'synthesis cites sources directly with no contributing note; distill load-bearing sources to notes first, or set synthesis_basis: primary-rollup for a factual rollup' });
      if (words > MONOLITHIC_SYNTHESIS_WORDS)
        findings.push({ file, code: 'WARN_SYNTHESIS_MONOLITHIC', msg: `synthesis body is ${words} words with no contributing note; extract notes and trim to cross-source claims, or set synthesis_basis: primary-rollup if this is a factual rollup` });
      return findings;
    });
    return { violations, warnings: resolvedWarnings, ids: [...idTypes.keys()] };
  }
  return { files, inspectEntry, finish };
}

export function lintVault(vaultPath: string, pluginRoot: string, schema = loadSchema(pluginRoot, { vaultPath })) {
  const pass = lintPass(vaultPath, schema, { excerpts: excerptProblems(vaultPath) });
  for (const abs of pass.files) pass.inspectEntry(abs, readForLint(abs, vaultPath));
  return pass.finish();
}

type LintFindings = { violations: Finding[]; warnings: Finding[] };
type LintReading = { lint: LintFindings; snapshot: () => ManifestSnapshot };
type LintOptions = { now?: unknown; schema?: VaultSchema; reading?: LintReading | undefined };
type ManifestFailure = { onManifestFailure?: (error: unknown) => void };

function combinedPass(vaultPath: string, schema: VaultSchema, now: unknown) {
  const excerpts = excerptProblems(vaultPath);
  let collector: SnapshotCollector | undefined;
  let failure: unknown;
  try { collector = snapshotCollector(vaultPath, now, excerpts); }
  catch (error) { failure = error; }

  const pass = lintPass(vaultPath, schema, { excerpts, onEntry(entry) {
    // Finish lint even if the manifest cannot be built. Keep its first error.
    try { collector?.consume(entry); }
    catch (error) { failure = error; collector = undefined; }
  } });
  return {
    ...pass,
    finish(): LintReading {
      const { violations, warnings } = pass.finish();
      return {
        lint: { violations, warnings },
        snapshot() {
          if (!collector) throw failure;
          return collector.finish();
        },
      };
    },
  };
}

export function fixVault(vaultPath: HeldVault, pluginRoot: string,
  { topics = false, schema = loadSchema(pluginRoot, { vaultPath }), now, onKept }: {
    topics?: boolean | undefined; schema?: VaultSchema; now?: Date; onKept?: (line: string) => void;
  } = {}):
  { fixed: number; reading?: LintReading } {
  const aliases = schema.taxonomy.topic_aliases;
  let pass: ReturnType<typeof combinedPass> | undefined = combinedPass(vaultPath, schema, now);
  const files = pass.files;
  let fixed = 0;
  for (const abs of files) {
    let source;
    try { source = readForLint(abs, vaultPath); }
    catch { pass = undefined; continue; } // Let the next lint pass report the error.
    if ('raw' in source) {
      const { raw, parsed } = source;
      let out = raw.replace(/^\uFEFF/, '').replace(/\r/g, '');
      if ('entry' in parsed) {
        const { body } = parsed.entry;
        const data: Parameters<typeof serializeFrontmatter>[0] = parsed.entry.data;
        for (const slot of stringSlots(data)) {
          const unwrapped = unwrapQuoteArtifact(slot.get());
          if (unwrapped !== null) slot.set(unwrapped);
        }
        // Opt-in: a topic rewrite changes meaning where the quote unwrap changes form (spec 24 D3).
        if (topics && isArray(data.topics)) data.topics = [...new Set(data.topics.map((topic: unknown) => ownValue(aliases, topic) ?? topic))];
        const order = fieldOrder(schema, data.type);
        out = serializeFrontmatter(data, body, order, { preserve: false });
        try { checkFrontmatter(abs, data, out); }
        catch (error) {
          onKept?.(`lint --fix left an entry as it is: ${error instanceof Error ? error.message : String(error)}`);
          pass = undefined;
          continue;
        }
      }
      if (out !== raw) {
        pass = undefined;
        assertInsideVault(vaultPath, abs);
        writeAtomic(abs, out, { vaultPath });
        fixed++;
      }
    }
    try { pass?.inspectEntry(abs, source); }
    catch { pass = undefined; } // Let the next lint pass report the error.
  }
  if (pass) {
    try { return { fixed, reading: pass.finish() }; }
    catch { /* Let the next lint pass report the error. */ }
  }
  return { fixed };
}

function lintWithManifest(vaultPath: VaultRoot, { now, schema, reading, onManifestFailure }:
  LintOptions & ManifestFailure, manifestWork: (reading: LintReading) => void): LintFindings {
  if (!reading) {
    const pass = combinedPass(vaultPath, schema ?? loadSchema(PLUGIN_ROOT, { vaultPath }), now);
    for (const abs of pass.files) pass.inspectEntry(abs, readForLint(abs, vaultPath));
    reading = pass.finish();
  }
  const { violations } = reading.lint;
  // An incomplete graph must never replace (or be compared with) the stored manifest.
  if (!violations.some(violation => violation.code === 'PARSE' || violation.code === 'FIELD_SHAPE')) {
    try { manifestWork(reading); }
    catch (error) {
      if (!onManifestFailure) throw error;
      onManifestFailure(error);
    }
  }
  return reading.lint;
}

export function lintAndCompare(vaultPath: VaultRoot, options: LintOptions & ManifestFailure = {}): LintFindings {
  return lintWithManifest(vaultPath, options, ({ lint, snapshot }) => {
    if (manifestState(vaultPath, options.now, snapshot().manifest) !== 'current') {
      lint.violations.push({ file: join(vaultPath, MANIFEST_FILENAME), code: 'MANIFEST_STALE', msg: 'manifest out of date (run lint)' });
    }
  });
}

export function lintAndRebuild(held: HeldVault, options: LintOptions & ManifestFailure = {}): LintFindings {
  return lintWithManifest(held, options, ({ snapshot }) => publishManifest(held, snapshot()));
}
