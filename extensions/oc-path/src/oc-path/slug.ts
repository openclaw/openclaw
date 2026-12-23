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

export function findBySlug<T extends { slug: string }>(
  nodes: readonly T[],
  segment: string,
): T | undefined {
  const target = segment.toLowerCase();
  const normalizedTarget = target.normalize("NFC");
  return (
    nodes.find((node) => asciiSlug(node.slug) === target) ??
    nodes.find((node) => node.slug.normalize("NFC") === normalizedTarget)
  );
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(NON_SLUG_CHARS, "-")
    .replace(COLLAPSE_HYPHENS, "-")
    .replace(TRIM_HYPHENS, "");
}
