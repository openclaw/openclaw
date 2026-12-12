import { isCrustaceanSlug } from "../session-slug.js";

const WORKTREE_NAME_MAX_LENGTH = 64;
export const WORKTREE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function validateName(name: string): string {
  if (!WORKTREE_NAME_PATTERN.test(name)) {
    throw new Error("worktree name must match [a-z0-9][a-z0-9-]{0,63}");
  }
  return name;
}

function appendNameSuffix(name: string, value: string): string {
  const suffix = `-${value}`;
  return `${name.slice(0, WORKTREE_NAME_MAX_LENGTH - suffix.length).replace(/-+$/g, "")}${suffix}`;
}

const WORKTREE_ID_SUFFIX_LENGTH = 6;

/**
 * Ends a generated name with the start of its worktree's random ID, plus `ordinal` when a local
 * collision forces another candidate. Branches are named `openclaw/<name>` and outlive their
 * checkouts on GitHub, so a readable name alone can collide with an old remote branch; the ID
 * makes that very unlikely without a lookup. Truncation shortens the readable name, never the ID.
 */
export function appendWorktreeIdSuffix(name: string, worktreeId: string, ordinal = 1): string {
  const id = worktreeId
    .replace(/[^a-z0-9]/giu, "")
    .toLowerCase()
    .slice(0, WORKTREE_ID_SUFFIX_LENGTH);
  const suffix = [id, ordinal > 1 ? String(ordinal) : ""].filter(Boolean).join("-");
  return suffix ? appendNameSuffix(name, suffix) : name;
}

/** Converts a short human-readable title into a valid managed-worktree name. */
export function slugifyWorktreeTitle(
  title: string,
  maxLength = WORKTREE_NAME_MAX_LENGTH,
): string | undefined {
  const slug = title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length <= maxLength) {
    return slug || undefined;
  }
  const truncated = slug.slice(0, maxLength);
  const wordBoundary = truncated.lastIndexOf("-");
  return wordBoundary > 0 ? truncated.slice(0, wordBoundary) : truncated;
}

/** Whether a managed branch is the generated two-word fallback (`openclaw/crisp-shrimp-8a82bd`). */
export function isFallbackWorktreeBranch(worktree: { id: string; branch: string }): boolean {
  const id = appendWorktreeIdSuffix("", worktree.id);
  const generated = new RegExp(`^openclaw/(.+)${id}(?:-\\d+)?$`, "u").exec(worktree.branch)?.[1];
  return generated !== undefined && isCrustaceanSlug(generated.replace(/-$/u, ""));
}
