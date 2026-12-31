// Files of the bound repository that a draft names as evidence. The reviewer reads them as entries of a
// throwaway copy of the vault. They never enter the vault, and the ledger keeps only hashes that cover them.
import { basename, dirname, extname, relative, resolve, sep } from 'node:path';
import { evidenceFileDeclarations } from './citations.ts';
import { compareContainment, isInside, mayBeInside, realLocation } from './containment.ts';
import type { EvidenceFile, GateCut } from './gate-contract.ts';
import { contentHash } from './gate-format.ts';
import { LEDGER_FILENAME } from './gate-ledger.ts';
import { readReplyFile } from './gate-reply.ts';
import { isRelativeInside, loadProjectConfig } from './projectconfig.ts';
import { isPlainName, screenName } from './screen.ts';
import { errorCode } from './unknowns.ts';

const EVIDENCE_FILE_MAX_BYTES = 1_000_000;
const NOT_EVIDENCE = new Set(['NOTES.md', 'MISSION.md', 'GATE-LOG.md', LEDGER_FILENAME]);
const decoder = new TextDecoder('utf-8', { fatal: true });

type Schema = Parameters<typeof loadProjectConfig>[1]['schema'];
type Config = NonNullable<ReturnType<typeof loadProjectConfig>>['config'];
type IsGatedDraft = (root: string, file: string, config: Config) => boolean;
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

export function readEvidenceFiles(text: string, page: string, vaultPath: string | undefined, schema: Schema, isGatedDraft: IsGatedDraft): NamedFiles | undefined {
  const declarations = evidenceFileDeclarations(text);
  if (!declarations.length) return undefined;
  const files: EvidenceFile[] = [];
  const problems: string[] = [];
  const binding = loadProjectConfig(dirname(page), { schema });
  if (!['.md', '.markdown'].includes(extname(page).toLowerCase()) || !binding || (vaultPath && mayBeInside(vaultPath, page))) {
    return { files, problems: ['evidence-file: only a Markdown draft of a bound repository, outside the vault, can name a repository file'] };
  }
  const root = dirname(binding.path);
  const isDraft: DraftRule = (folder, candidate) => isGatedDraft(folder, candidate, binding.config);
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
