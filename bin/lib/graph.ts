// Bounded BFS over the manifest's typed edges. Shared by `related` and advise's stale-evidence check.

import { compareText } from './ordering.ts';

// Only these rels mean "this entry's claims rest on that entry". `related` is association,
// `superseded_by` is replacement, source_id/prompt_id/contributing are provenance for standalone types.
export const DEPENDENCY_RELS: string[] = ['sources', 'contributing_ids'];

type Entry = { id: string };
type Edge = { from: string; rel: string; to: string };
type Manifest = { entries: readonly Entry[]; edges: readonly Edge[] };
type TraverseOptions = { depth?: number; direction?: 'out' | 'in' | 'both'; rels?: readonly string[] | null };
type TraversalNode = { id: string; distance: number; missing?: true };
type TraversalResult = { nodes: TraversalNode[]; edges: Edge[]; parents: Record<string, string> };

// direction: out = follow from===current, in = follow to===current, both = either.
// rels: optional allowlist of rels to follow and return.
// -> { nodes: [{ id, distance, missing? }] sorted by (distance, id),
//      edges: induced subgraph over reached nodes, in manifest order,
//      parents: { [id]: predecessor } — deterministic because candidate edges are scanned in
//      manifest order (sorted by from, rel, to) }
export function traverse(manifest: Manifest, startId: string, { depth = 1, direction = 'both', rels = null }: TraverseOptions = {}): TraversalResult {
  const rows = new Set(manifest.entries.map((entry: Entry) => entry.id));
  const edges = rels ? manifest.edges.filter((edge: Edge) => rels.includes(edge.rel)) : manifest.edges;
  const incident = new Map<string, Edge[]>();
  for (const edge of edges) for (const id of new Set([edge.from, edge.to])) {
    let bucket = incident.get(id);
    if (bucket === undefined) incident.set(id, bucket = []);
    bucket.push(edge);
  }
  const distance = new Map([[startId, 0]]);
  const parents: Record<string, string> = {}; Object.setPrototypeOf(parents, null); // keyed by ids from entries (S-13)
  let frontier = [startId];
  for (let hop = 1; hop <= depth && frontier.length; hop++) {
    const next = [];
    for (const cur of frontier) {
      if (!rows.has(cur)) continue; // dangling id: a node, never expanded
      for (const edge of incident.get(cur) ?? []) {
        const nb = edge.from === cur && direction !== 'in' ? edge.to : edge.to === cur && direction !== 'out' ? edge.from : null;
        if (nb === null || distance.has(nb)) continue;
        distance.set(nb, hop); parents[nb] = cur; next.push(nb);
      }
    }
    frontier = next;
  }
  const nodes = [...distance].map<TraversalNode>(([id, dist]: [string, number]) => rows.has(id) ? { id, distance: dist } : { id, distance: dist, missing: true })
    .sort((left: TraversalNode, right: TraversalNode) => left.distance - right.distance || compareText(left.id, right.id));
  return { nodes, edges: edges.filter((edge: Edge) => distance.has(edge.from) && distance.has(edge.to)), parents };
}
