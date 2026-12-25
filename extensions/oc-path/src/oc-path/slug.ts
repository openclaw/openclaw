const NON_SLUG_CHARS = /[^\p{L}\p{M}\p{N}-]+/gu;
const NON_ASCII_SLUG_CHARS = /[^a-z0-9-]+/g;
const COLLAPSE_HYPHENS = /-+/g;
const TRIM_HYPHENS = /^-+|-+$/g;

export function asciiSlug(slug: string): string {
  return slug
    .replace(NON_ASCII_SLUG_CHARS, "-")
    .replace(COLLAPSE_HYPHENS, "-")
    .replace(TRIM_HYPHENS, "");
}

type SlugNode = { slug: string };
type SlugIndex = {
  exact: Map<string, number>;
  normalized: Map<string, number | undefined>;
};
const slugIndexes = new WeakMap<readonly SlugNode[], SlugIndex>();

function indexBySlug(nodes: readonly SlugNode[]): SlugIndex {
  const cached = slugIndexes.get(nodes);
  if (cached) {
    return cached;
  }
  const exact = new Map<string, number>();
  const normalized = new Map<string, number | undefined>();
  for (const [i, node] of nodes.entries()) {
    const alias = asciiSlug(node.slug);
    if (!exact.has(alias)) {
      exact.set(alias, i);
    }
  }
  for (const [i, { slug }] of nodes.entries()) {
    if (!exact.has(slug)) {
      exact.set(slug, i);
    }
    const key = slug.normalize("NFC");
    normalized.set(key, normalized.has(key) ? undefined : i);
  }
  const index = { exact, normalized };
  slugIndexes.set(nodes, index);
  return index;
}

export function slugIndex(nodes: readonly SlugNode[], segment: string): number | undefined {
  const { exact, normalized } = indexBySlug(nodes);
  const key = segment.toLowerCase();
  return exact.get(key) ?? normalized.get(key.normalize("NFC"));
}

export function findBySlug<T extends SlugNode>(
  nodes: readonly T[],
  segment: string,
): T | undefined {
  const index = slugIndex(nodes, segment);
  return index === undefined ? undefined : nodes[index];
}

export function addressOf(nodes: readonly SlugNode[], node: SlugNode): string | undefined {
  return [node.slug, asciiSlug(node.slug)].find((slug) => findBySlug(nodes, slug) === node);
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(NON_SLUG_CHARS, "-")
    .replace(COLLAPSE_HYPHENS, "-")
    .replace(TRIM_HYPHENS, "");
}
