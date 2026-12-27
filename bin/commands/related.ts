import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sameWords } from '../lib/fsutil.ts';
import { advisoryManifest } from '../lib/manifest-stamp.ts';
import { malformedNotice } from '../lib/malformed.ts';
import type { MalformedEntry } from '../lib/malformed.ts';
import { displayPath } from '../lib/containment.ts';
import { traverse } from '../lib/graph.ts';
import { loadSchema } from '../lib/schema.ts';
import { resolveVault } from '../lib/resolve.ts';
import { csvList } from '../lib/args.ts';
import { screenText } from '../lib/screen.ts';
import type { parseArgs } from '../lib/args.ts';
import { EXIT_OK, EXIT_ERROR } from '../lib/exit-codes.ts';
import { JSON_INDENT } from '../lib/units.ts';

type TraverseOptions = NonNullable<Parameters<typeof traverse>[2]>;
type Direction = NonNullable<TraverseOptions['direction']>;
type RelatedOptions = TraverseOptions & { now?: unknown; malformed?: MalformedEntry[] };
type ManifestEntry = ReturnType<typeof advisoryManifest>['entries'][number];
type Traversal = ReturnType<typeof traverse>;
type TraversalNode = Traversal['nodes'][number];
type Edge = Traversal['edges'][number];
type RelatedNode = TraversalNode | (Pick<TraversalNode, 'id' | 'distance'> & Pick<ManifestEntry,
  'type' | 'title' | 'status' | 'volatility' | 'last_verified' | 'summary' | 'stage' | 'state' | 'confidence' |
  'outcome' | 'authority_tier' | 'authority_basis' | 'subject' | 'series' | 'superseded_by'>);
type RelatedResult = {
  id: string;
  depth: number;
  direction: Direction;
  forward: string[];
  backlinks: string[];
  nodes: RelatedNode[];
  edges: Edge[];
};

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIRECTIONS: Direction[] = ['out', 'in', 'both'];
const USAGE = 'usage: related <id> [--depth N] [--direction out|in|both] [--rel a,b] [--format mermaid]';

export function relatedTo(vaultPath: string, id: string | undefined, { depth = 1, direction = 'both', rels = null, now, malformed }: RelatedOptions = {}): RelatedResult {
  const manifest = advisoryManifest(vaultPath, now, { onMalformed: malformed && ((entry) => malformed.push(entry)) });
  if (id === undefined) throw new Error('related requires an entry id');
  const omitted = malformed?.find((entry) => basename(entry.path, '.md') === id);
  if (omitted) throw new Error(`${displayPath(omitted.path)}: ${screenText(omitted.problem)}`);
  const rows = new Map(manifest.entries.map((entry: ManifestEntry): [string, ManifestEntry] => [entry.id, entry]));
  if (!rows.has(id)) throw new Error(`not found: ${id}${sameWords(vaultPath, id)}`);
  // Depth-1 unfiltered compatibility arrays; --depth/--direction/--rel do not affect them.
  const forward = [...new Set(manifest.edges.filter((edge: Edge) => edge.from === id).map((edge: Edge) => edge.to))].sort();
  const traversal = traverse(manifest, id, { depth, direction, rels });
  const nodes = traversal.nodes.map((node: TraversalNode) => {
    const nodeEntry = rows.get(node.id);
    if (!nodeEntry) return node;
    const { id: _id, type, title, status, volatility, last_verified, summary, stage, state, confidence, outcome, authority_tier, authority_basis, subject, series, superseded_by } = nodeEntry;
    return { id: node.id, distance: node.distance, type, title, status, volatility, last_verified, summary, stage, state, confidence, outcome, authority_tier, authority_basis, subject, series, superseded_by };
  });
  const backlinks = Object.hasOwn(manifest.backlinks, id) ? manifest.backlinks[id] : [];
  if (backlinks === undefined) throw new Error('relatedTo: expected an own backlink value');
  return { id, depth, direction, forward, backlinks, nodes, edges: traversal.edges };
}

export async function run(args: ReturnType<typeof parseArgs>): Promise<number> {
  const now = new Date();
  const fail = (msg: string) => { process.stderr.write(`${msg}\n${USAGE}\n`); return EXIT_ERROR; };
  const malformed: MalformedEntry[] = [];
  const opts: RelatedOptions = { now, malformed };
  if ('depth' in args) {
    opts.depth = Number(args.depth);
    if (!Number.isInteger(opts.depth) || opts.depth < 1) return fail('--depth must be an integer >= 1');
  }
  if ('direction' in args) {
    const raw = args.direction;
    const direction = DIRECTIONS.find((candidate: Direction) => candidate === raw);
    if (direction === undefined) return fail(`--direction must be one of ${DIRECTIONS.join('|')}`);
    opts.direction = direction;
  }
  if ('rel' in args) {
    const { backlink, reference_only } = loadSchema(PLUGIN_ROOT).fields.edge_fields;
    const known = [...backlink, ...reference_only];
    opts.rels = csvList(args.rel);
    const bad = opts.rels.filter((relation: string) => !known.includes(relation));
    if (!opts.rels.length || bad.length) return fail(`--rel must name relations from: ${known.join(', ')}`);
  }
  const { path: vaultPath } = resolveVault({ flag: args.vault ?? null });
  const id = args._[1];
  const neighborhood = relatedTo(vaultPath, id, opts);
  const notice = malformedNotice(malformed);
  if (notice) process.stderr.write(`related: ${notice}\n`);
  // Mermaid is text: ids and relations from entries pass screenText (S-11). The default JSON is data,
  // escaped by JSON.stringify, and not screened.
  if (args.format === 'mermaid') {
    const lines = ['graph TD', ...(neighborhood.edges.length ? neighborhood.edges.map((edge: Edge) => `  ${screenText(edge.from)} -->|${screenText(edge.rel)}| ${screenText(edge.to)}`) : [`  ${screenText(id)}`])];
    process.stdout.write(lines.join('\n') + '\n');
  } else process.stdout.write(JSON.stringify(neighborhood, null, JSON_INDENT) + '\n');
  return EXIT_OK;
}
