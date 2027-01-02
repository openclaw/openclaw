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

export function appendWorktreeIdSuffix(name: string, worktreeId: string, ordinal = 1): string {
  const id = worktreeId
    .replace(/[^a-z0-9]/giu, "")
    .toLowerCase()
    .slice(0, WORKTREE_ID_SUFFIX_LENGTH);
  const suffix = [id, ordinal > 1 ? String(ordinal) : ""].filter(Boolean).join("-");
  return suffix ? appendNameSuffix(name, suffix) : name;
}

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
  if (!slug || !(maxLength >= 1)) {
    return undefined;
  }
  if (slug.length <= maxLength) {
    return slug;
  }
  const wordBoundary = slug.lastIndexOf("-", maxLength);
  return wordBoundary > 0 ? slug.slice(0, wordBoundary) : slug.slice(0, maxLength);
}

export function isFallbackWorktreeBranch(worktree: { id: string; branch: string }): boolean {
  const id = appendWorktreeIdSuffix("", worktree.id);
  const generated = new RegExp(`^openclaw/(.+)${id}(?:-\\d+)?$`, "u").exec(worktree.branch)?.[1];
  return generated !== undefined && isCrustaceanSlug(generated.replace(/-$/u, ""));
}
