type SuffixTrieNode = {
  pathCount: number;
  children: Map<string, SuffixTrieNode>;
};

/**
 * Count each raw path once, even when distinct paths have identical segments.
 * A missing unique depth leaves the fallback spelling to the caller.
 */
export function shortestSuffixLabels(
  segmentsByPath: ReadonlyMap<string, readonly string[]>,
  render: (path: string, segments: readonly string[], depth: number | undefined) => string,
): Map<string, string> {
  // A reversed-segment trie keeps suffix resolution linear in total path length.
  const suffixTrie: SuffixTrieNode = { pathCount: 0, children: new Map() };
  for (const segments of segmentsByPath.values()) {
    let node = suffixTrie;
    for (let i = segments.length - 1; i >= 0; i--) {
      const segment = segments[i]!;
      let child = node.children.get(segment);
      if (!child) {
        child = { pathCount: 0, children: new Map() };
        node.children.set(segment, child);
      }
      node = child;
      node.pathCount += 1;
    }
  }
  const labels = new Map<string, string>();
  for (const [path, segments] of segmentsByPath) {
    let node = suffixTrie;
    let depth: number | undefined;
    for (let i = segments.length - 1; i >= 0; i--) {
      // Every segment was inserted in the first pass.
      node = node.children.get(segments[i]!)!;
      if (node.pathCount === 1) {
        depth = segments.length - i;
        break;
      }
    }
    labels.set(path, render(path, segments, depth));
  }
  return labels;
}
