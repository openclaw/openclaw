import fs from "node:fs/promises";
import path from "node:path";
import { isCrustaceanSlug } from "../agents/session-slug.js";
import {
  appendWorktreeIdSuffix,
  isFallbackWorktreeBranch,
  slugifyWorktreeTitle,
} from "../agents/worktrees/name.js";
import type { ManagedWorktreeRecord } from "../agents/worktrees/types.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { isPathInside } from "../infra/path-guards.js";

/** The readable part of a session branch: a label or title cut at a word, at most 40 characters. */
export function sessionBranchSlug(title: string | undefined): string | undefined {
  return slugifyWorktreeTitle(title ?? "", 40);
}

/**
 * A session created with a first message gets a generated fallback branch
 * (`openclaw/crisp-shrimp-8a82bd`) because its worktree exists before its title. Its first
 * publication pushes to `openclaw/<title slug>-8a82bd` instead; the worktree and local branch keep
 * their name, and the publication row records the remote branch for later publications. Only the
 * explicit label or the generated title names a branch: never message text or a chat subject,
 * channel or space. Incognito sessions keep the fallback.
 */
export function readableFirstPublicationBranch(
  worktree: Pick<ManagedWorktreeRecord, "id" | "branch">,
  entry: SessionEntry | undefined,
): string | undefined {
  if (entry?.incognito || !isFallbackWorktreeBranch(worktree)) {
    return undefined;
  }
  // Chat-group ingress writes the subject, channel or space into displayName; a group session's
  // displayName is therefore never a generated title.
  const groupNamed = Boolean(
    entry?.groupId || entry?.subject || entry?.groupChannel || entry?.space,
  );
  const slug = sessionBranchSlug(
    entry?.label?.trim() || (groupNamed ? undefined : entry?.displayName?.trim()),
  );
  return slug && !isCrustaceanSlug(slug)
    ? `openclaw/${appendWorktreeIdSuffix(slug, worktree.id)}`
    : undefined;
}

/** A nested source workspace keeps its relative cwd inside the new checkout. */
export async function prepareSessionWorktreeCwd(
  worktreePath: string,
  sourceRoot: string | undefined,
  workspace: string | undefined,
): Promise<string> {
  const relative =
    sourceRoot && workspace ? path.relative(sourceRoot, await fs.realpath(workspace)) : "";
  const nestedCwd = path.resolve(worktreePath, relative);
  if (relative && isPathInside(worktreePath, nestedCwd)) {
    await fs.mkdir(nestedCwd, { recursive: true });
    return nestedCwd;
  }
  return worktreePath;
}

/** A new workspace starts unbound; reuse retains the original PR on that exact workspace. */
export function createSessionWorktreeBinding(
  worktree: Pick<ManagedWorktreeRecord, "id" | "branch" | "repoRoot">,
  canonicalWorkspaceDir: string | undefined,
  previous?: SessionEntry["worktree"],
): NonNullable<SessionEntry["worktree"]> {
  return {
    id: worktree.id,
    branch: worktree.branch,
    repoRoot: worktree.repoRoot,
    canonicalWorkspaceDir,
    ...(previous?.id === worktree.id && previous.githubPullRequest
      ? { githubPullRequest: previous.githubPullRequest }
      : {}),
  };
}
