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

export function sessionBranchSlug(title: string | undefined): string | undefined {
  return slugifyWorktreeTitle(title ?? "", 40);
}

export function readableFirstPublicationBranch(
  worktree: Pick<ManagedWorktreeRecord, "id" | "branch">,
  entry: SessionEntry | undefined,
): string | undefined {
  if (entry?.incognito || !isFallbackWorktreeBranch(worktree)) {
    return undefined;
  }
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
