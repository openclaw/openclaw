const NON_SLUG_CHARS = /[^\p{L}\p{M}\p{N}-]+/gu;
const COLLAPSE_HYPHENS = /-+/g;
const TRIM_HYPHENS = /^-+|-+$/g;

export function slugify(text: string): string {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(NON_SLUG_CHARS, "-")
    .replace(COLLAPSE_HYPHENS, "-")
    .replace(TRIM_HYPHENS, "");
}
