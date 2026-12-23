const NON_SLUG_CHARS = /[^\p{L}\p{M}\p{N}-]+/gu;
const NON_ASCII_SLUG_CHARS = /[^a-z0-9-]+/g;
const COLLAPSE_HYPHENS = /-+/g;
const TRIM_HYPHENS = /^-+|-+$/g;

function asciiSlug(slug: string): string {
  return slug
    .replace(NON_ASCII_SLUG_CHARS, "-")
    .replace(COLLAPSE_HYPHENS, "-")
    .replace(TRIM_HYPHENS, "");
}

type SlugNode = { slug: string };
const slugIndexes = new WeakMap<readonly SlugNode[], Map<string, SlugNode>>();

function indexBySlug(nodes: readonly SlugNode[]): Map<string, SlugNode> {
  const cached = slugIndexes.get(nodes);
  if (cached) {
    return cached;
  }
  const index = new Map<string, SlugNode>();
  for (const toKey of [asciiSlug, (slug: string) => slug.normalize("NFC")]) {
    for (const node of nodes) {
      const key = toKey(node.slug);
      if (!index.has(key)) {
        index.set(key, node);
      }
    }
  }
  slugIndexes.set(nodes, index);
  return index;
}

export function findBySlug<T extends SlugNode>(
  nodes: readonly T[],
  segment: string,
): T | undefined {
  // SAFETY: the index for this array only holds its own nodes.
  return indexBySlug(nodes).get(segment.toLowerCase().normalize("NFC")) as T | undefined;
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
