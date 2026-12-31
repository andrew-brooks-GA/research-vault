// Bounded BFS over the manifest's typed edges. Shared by `related` and advise's stale-evidence check.

import { compareText } from './ordering.ts';

// Only these rels mean "this entry's claims rest on that entry". `related` is association,
// `superseded_by` is replacement, source_id/prompt_id/contributing are provenance for standalone types.
export const DEPENDENCY_RELS: string[] = ['sources', 'contributing_ids'];
export const PRIVATE_RELS: readonly string[] = [...DEPENDENCY_RELS, 'contributing', 'source_id', 'excerpt_of'];

type Entry = { id: string; private?: boolean | undefined };
type Edge = { from: string; rel: string; to: string };
type Manifest = { entries: readonly Entry[]; edges: readonly Edge[] };
type ReachOptions = { depth?: number; direction?: 'out' | 'in' | 'both' };
type TraverseOptions = ReachOptions & { rels?: readonly string[] | null };
type TraversalNode = { id: string; distance: number; missing?: true };
type TraversalResult = { nodes: TraversalNode[]; edges: Edge[]; parents: Record<string, string> };

export type LinkIndex = { ids: ReadonlySet<string>; edges: readonly Edge[]; incident: ReadonlyMap<string, readonly Edge[]> };

// Build once for walks that share a manifest and relation allowlist. Each bucket keeps manifest order.
export function linkIndex(manifest: Manifest, rels?: readonly string[] | null): LinkIndex {
  const ids = new Set(manifest.entries.map(entry => entry.id));
  const edges = rels ? manifest.edges.filter(edge => rels.includes(edge.rel)) : manifest.edges;
  const incident = new Map<string, Edge[]>();
  for (const edge of edges) for (const id of new Set([edge.from, edge.to])) {
    let bucket = incident.get(id);
    if (bucket === undefined) incident.set(id, bucket = []);
    bucket.push(edge);
  }
  return { ids, edges, incident };
}

// Each walk records its own distances and predecessors. Visiting incident edges in manifest order
// picks a deterministic predecessor. Direction follows outgoing edges, incoming edges, or both.
export function reach({ ids, incident }: LinkIndex, startId: string, { depth = 1, direction = 'both' }: ReachOptions = {}): { nodes: TraversalNode[]; parents: Record<string, string> } {
  const distance = new Map([[startId, 0]]);
  const parents: Record<string, string> = {}; Object.setPrototypeOf(parents, null); // keyed by ids from entries (S-13)
  let frontier = [startId];
  for (let hop = 1; hop <= depth && frontier.length; hop++) {
    const next = [];
    for (const current of frontier) {
      if (!ids.has(current)) continue; // A dangling id appears as a node and ends that branch.
      for (const edge of incident.get(current) ?? []) {
        const neighbor = edge.from === current && direction !== 'in' ? edge.to : edge.to === current && direction !== 'out' ? edge.from : null;
        if (neighbor === null || distance.has(neighbor)) continue;
        distance.set(neighbor, hop); parents[neighbor] = current; next.push(neighbor);
      }
    }
    frontier = next;
  }
  const nodes = [...distance].map<TraversalNode>(([id, hops]) => ids.has(id) ? { id, distance: hops } : { id, distance: hops, missing: true })
    .sort((left: TraversalNode, right: TraversalNode) => left.distance - right.distance || compareText(left.id, right.id));
  return { nodes, parents };
}

// Walk incoming dependencies once from all labelled entries. A cycle has no effect after its first visit.
export function privateEntryIds(manifest: Manifest, rels = PRIVATE_RELS): Set<string> {
  const pending = manifest.entries.filter(entry => entry.private === true).map(entry => entry.id);
  const labelled = new Set(pending);
  if (pending.length === 0) return labelled;
  const { incident } = linkIndex(manifest, rels);
  for (const id of pending) for (const edge of incident.get(id) ?? []) {
    if (edge.to !== id || labelled.has(edge.from)) continue;
    labelled.add(edge.from);
    pending.push(edge.from);
  }
  return labelled;
}

// Return the induced subgraph in manifest edge order, including cross edges between reached nodes.
export function traverse(manifest: Manifest, startId: string, { depth = 1, direction = 'both', rels = null }: TraverseOptions = {}): TraversalResult {
  const index = linkIndex(manifest, rels);
  const { nodes, parents } = reach(index, startId, { depth, direction });
  const reached = new Set(nodes.map(node => node.id));
  return { nodes, edges: index.edges.filter(edge => reached.has(edge.from) && reached.has(edge.to)), parents };
}
