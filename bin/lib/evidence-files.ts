// Files of the bound repository that a draft names as evidence. The reviewer reads them as entries of a
// throwaway copy of the vault. They never enter the vault, and the ledger keeps only hashes that cover them.
import { constants, copyFileSync, mkdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { evidenceFileDeclarations } from './citations.ts';
import { compareContainment, isInside, mayBeInside, realLocation } from './containment.ts';
import type { EvidenceFile, GateCut } from './gate-contract.ts';
import { ENTRY_FOLDERS, TYPE_FOLDER, walkEntries } from './fsutil.ts';
import { serializeFrontmatter } from './frontmatter.ts';
import { contentHash } from './gate-format.ts';
import { LEDGER_FILENAME } from './gate-ledger.ts';
import { readReplyFile } from './gate-reply.ts';
import { findProjectConfigPath, isRelativeInside, loadProjectConfig } from './projectconfig.ts';
import { isPlainName, screenName } from './screen.ts';
import { fencedBlock, sourceHeading } from './stored-body.ts';
import { isoDay } from './time.ts';
import { errorCode } from './unknowns.ts';

export const REVIEW_COPY = 'review-copy';
const EVIDENCE_FILE_MAX_BYTES = 1_000_000;
const NOT_EVIDENCE = new Set(['NOTES.md', 'MISSION.md', 'GATE-LOG.md', LEDGER_FILENAME]);
const decoder = new TextDecoder('utf-8', { fatal: true });

type Schema = Parameters<typeof loadProjectConfig>[1]['schema'];
type Config = NonNullable<ReturnType<typeof loadProjectConfig>>['config'];
type GatedDraftRule = (root: string, config: Config) => (file: string) => boolean;
type NamedFiles = NonNullable<GateCut['evidenceFiles']>;

function readText(file: string): Buffer {
  const bytes = readReplyFile(file, EVIDENCE_FILE_MAX_BYTES);
  try { decoder.decode(bytes); } catch { throw new Error('is not UTF-8 text'); }
  if (bytes.includes(0)) throw new Error('is not UTF-8 text');
  return bytes;
}

type DraftRule = (root: string, file: string) => boolean;

function placeProblem(root: string, file: string, isDraft: DraftRule): string | undefined {
  const names = relative(root, file).split(sep);
  if (names.some(name => name.startsWith('.'))) return 'is hidden: a name in its path begins with a dot';
  if (NOT_EVIDENCE.has(basename(file)) || names.includes('learning-records')) return 'is a file that is never evidence';
  return isDraft(root, file) ? 'is a gated draft, which is no evidence' : undefined;
}

function pathProblem(root: string, path: string, page: string, vaultPath: string | undefined, isDraft: DraftRule): string | undefined {
  if (!isPlainName(path)) return 'cannot be printed as written: rename the file';
  if (!isRelativeInside(path)) return 'must be relative to the folder of .research-vault.json, with no .. segment';
  const file = resolve(root, path);
  if (!isInside(root, file)) return 'is outside the repository';
  if (vaultPath && mayBeInside(vaultPath, file)) return 'is in the vault: cite the id of the entry';
  if (compareContainment(file, page)) return 'is the draft itself';
  const problem = placeProblem(root, file, isDraft);
  const realRoot = realLocation(root);
  const realFile = realLocation(file);
  if (problem || !realRoot || !realFile || (realRoot === root && realFile === file)) return problem;
  return placeProblem(realRoot, realFile, isDraft);
}

export function isMarkdownDraft(page: string): boolean {
  return ['.md', '.markdown'].includes(extname(page).toLowerCase());
}

export function readEvidenceFiles(text: string, page: string, vaultPath: string | undefined, schema: Schema, gatedDraftRule: GatedDraftRule): NamedFiles | undefined {
  const declarations = evidenceFileDeclarations(text);
  if (!declarations.length) return undefined;
  const files: EvidenceFile[] = [];
  const problems: string[] = [];
  const binding = loadProjectConfig(dirname(page), { schema });
  if (!isMarkdownDraft(page) || !binding || (vaultPath && mayBeInside(vaultPath, page))) {
    return { files, problems: ['evidence-file: only a Markdown draft of a bound repository, outside the vault, can name a repository file'] };
  }
  const root = dirname(binding.path);
  const rules = new Map<string, ReturnType<GatedDraftRule>>();
  const isDraft: DraftRule = (folder, candidate) => {
    let rule = rules.get(folder);
    if (!rule) {
      rule = gatedDraftRule(folder, binding.config);
      rules.set(folder, rule);
    }
    return rule(candidate);
  };
  for (const declaration of declarations) {
    if ('invalid' in declaration) {
      problems.push(`evidence-file: ${screenName(declaration.invalid)}: write <!-- evidence-file: source|snippet|experiment <path> --> on a line of its own`);
      continue;
    }
    const { type, path } = declaration;
    const file = resolve(root, path);
    let problem = pathProblem(root, path, page, vaultPath, isDraft);
    if (!problem) {
      try {
        const bytes = readText(file);
        files.push({ id: `repository-file-${files.length + 1}`, type, path, file, sha256: contentHash(bytes), bytes });
        continue;
      } catch (error) { problem = errorCode(error) === 'ENOENT' ? 'does not exist' : error instanceof Error ? error.message : 'cannot be read'; }
    }
    problems.push(`evidence-file: ${screenName(path)}: ${problem}`);
  }
  return { files, problems };
}

// Each place on the way to a path, by its real folder: its folders and links, and those that a link leads through.
function placesTo(root: string, path: string): Set<string> {
  const realRoot = realLocation(root) ?? root;
  const places = new Set<string>();
  const visit = (step: string): void => {
    const parent = dirname(step);
    const place = join(realLocation(parent) ?? parent, basename(step));
    if (place === realRoot || places.has(place) || !isInside(realRoot, place, undefined, null)) return;
    places.add(place);
    visit(parent);
    let target: string;
    try { target = readlinkSync(place); } catch { return; }
    visit(resolve(dirname(place), target));
  };
  visit(path);
  return places;
}

// What a draft's evidence depends on, for the staged check. A link that is gone or leads elsewhere counts like the file.
// Nothing is read or refused here.
export function evidenceFilePaths(text: string, page: string): string[] {
  const declarations = evidenceFileDeclarations(text);
  const binding = declarations.length ? findProjectConfigPath(dirname(page)) : null;
  if (!binding) return [];
  const root = dirname(binding);
  return declarations.flatMap(item => {
    if ('invalid' in item || !isRelativeInside(item.path)) return [];
    const file = resolve(root, item.path);
    return [...placesTo(root, file).add(realLocation(file) ?? file)];
  });
}

// An unknown --extra id would put its text, perhaps a path, into the ledger.
export function evidenceFileProblems({ cut, evidence }: { cut: GateCut; evidence: { fingerprint: (id: string) => string | null } }, extra: readonly string[] = []): string[] {
  if (!cut.evidenceFiles) return [];
  return [...cut.evidenceFiles.problems, ...extra.filter(id => evidence.fingerprint(id) === null)
    .map(id => `--extra ${screenName(id)}: no entry of the vault has this id; name a repository file on an evidence-file line of the draft`)];
}

// A reviewer may rest a claim of any unit on any listed entry, so every unit's hash covers every file.
export function withEvidenceFiles(cut: GateCut, text: string, evidenceFiles: NamedFiles): GateCut {
  const { files, problems } = evidenceFiles;
  const digest = contentHash(JSON.stringify([files.map(({ type, path, sha256 }) => [type, path, sha256]), problems]));
  const units = cut.units.map(unit => ({ ...unit, hashInput: JSON.stringify(['evidence-files-1', digest, contentHash(unit.hashInput)]) }));
  if (cut.ranges.length) return { ...cut, units, evidenceFiles };
  // A draft without a heading is one section, so that it can be reviewed in parts.
  return { units: units.map(unit => ({ ...unit, earlier: { hashInput: text, section: unit.id, enclosing: [], tables: 0 } })),
    ranges: units.map(({ id }) => ({ unit: id, start: 1, end: text.split(/\r?\n/).length })), markdown: true, evidenceFiles };
}

// The rules for the entry's type in agents/claims-reviewer.md apply to it. It gives no run data for a log, since the gate knows none.
export function evidenceFileEntry({ id, type, path, sha256, bytes }: EvidenceFile): string {
  const title = `Repository file ${path}`;
  const data = { id, type, title, status: 'active', repository_path: path, content_hash: `sha256:${sha256}`,
    ...(type === 'source' && { verifications: [{ date: isoDay(new Date()), method: 'refetched-source', result: 'confirmed',
      notes: 'read from this file of the repository when this copy was made' }] }) };
  return serializeFrontmatter(data, `${sourceHeading(title)}${type === 'experiment' ? '\n## Result\n\n' : '\n'}${fencedBlock(decoder.decode(bytes))}\n`);
}

// The reviewer searches the whole vault for contradictions, so the copy holds every entry.
export function writeReviewCopy(vaultPath: string, folder: string, files: readonly EvidenceFile[]): void {
  for (const name of ENTRY_FOLDERS) mkdirSync(join(folder, name), { recursive: true });
  for (const path of walkEntries(vaultPath)) copyFileSync(path, join(folder, relative(vaultPath, path)), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  for (const file of files) writeFileSync(join(folder, TYPE_FOLDER[file.type], `${file.id}.md`), evidenceFileEntry(file), { flag: 'wx' });
}
