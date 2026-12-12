import fs from "node:fs/promises";
import path from "node:path";
import { isCrustaceanSlug } from "../agents/session-slug.js";
import { appendWorktreeIdSuffix, slugifyWorktreeTitle } from "../agents/worktrees/name.js";
import { updateRegistryWorktree } from "../agents/worktrees/registry.js";
import type { ManagedWorktreeRecord } from "../agents/worktrees/types.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.sqlite-entry.js";
import type { SessionAccessScope } from "../config/sessions/session-accessor.types.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isPathInside } from "../infra/path-guards.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runPublicationCommand } from "./github-publication-git-transport.js";
import { resolveExplicitSessionName } from "./session-title-state.js";

const log = createSubsystemLogger("session-worktree");

/** The readable part of a session branch: a label or title cut at a word, at most 40 characters. */
export function sessionBranchSlug(title: string | undefined): string | undefined {
  return slugifyWorktreeTitle(title ?? "", 40);
}

/** Whether the branch is the generated two-word fallback for this worktree. */
export function isFallbackSessionBranch(worktree: Pick<ManagedWorktreeRecord, "id" | "branch">) {
  const id = appendWorktreeIdSuffix("", worktree.id);
  const generated = new RegExp(`^openclaw/(.+)${id}(?:-\\d+)?$`, "u").exec(worktree.branch)?.[1];
  return generated !== undefined && isCrustaceanSlug(generated);
}

/**
 * A session created with a first message gets a generated fallback branch
 * (`openclaw/crisp-shrimp-8a82bd`) because its worktree exists before its title. Its first
 * publication uses `openclaw/<title slug>-8a82bd` instead. Only the label or generated title
 * names a branch, never message text, and incognito sessions keep the fallback.
 */
export function readableFirstPublicationBranch(
  worktree: Pick<ManagedWorktreeRecord, "id" | "branch">,
  entry: SessionEntry | undefined,
): string | undefined {
  if (entry?.incognito || !isFallbackSessionBranch(worktree)) {
    return undefined;
  }
  const slug = sessionBranchSlug(resolveExplicitSessionName(entry));
  return slug && !isCrustaceanSlug(slug)
    ? `openclaw/${appendWorktreeIdSuffix(slug, worktree.id)}`
    : undefined;
}

/**
 * Records the branch a first publication pushed as the session's `worktree.branch`. The local
 * branch is renamed first (files and HEAD commit stay), because retirement, restore and eviction
 * read `refs/heads/<branch>` in the checkout. The registry row is the authority and the session
 * binding mirrors it. Best effort: the push already succeeded, and a later publication derives
 * the same name while the fallback is unpublished.
 */
export async function recordPublishedSessionBranch(
  scope: SessionAccessScope,
  worktree: ManagedWorktreeRecord,
  branch: string,
): Promise<void> {
  if (branch === worktree.branch) {
    return;
  }
  const setRegistryBranch = (from: ManagedWorktreeRecord, to: string) =>
    updateRegistryWorktree(
      process.env,
      worktree.id,
      { branch: to },
      { workerAuthority: { predicates: [{ kind: "live-binding", record: from }] } },
    );
  const renameLocalBranch = async (from: string, to: string) => {
    const renamed = await runPublicationCommand(["git", "branch", "-m", from, to], {
      cwd: worktree.path,
    });
    if (renamed.code !== 0) {
      throw new Error(`git branch -m failed: ${renamed.stderr.toString().trim()}`);
    }
  };
  let localRenamed = false;
  let registryRecorded = false;
  try {
    await renameLocalBranch(worktree.branch, branch);
    localRenamed = true;
    await setRegistryBranch(worktree, branch);
    registryRecorded = true;
    const patched = await patchSessionEntryCore(
      scope,
      (entry) =>
        entry.worktree?.id === worktree.id && entry.worktree.branch === worktree.branch
          ? { worktree: { ...entry.worktree, branch } }
          : null,
      { requireWriteSuccess: true, skipMaintenance: true, preserveActivity: true },
    );
    if (patched?.worktree?.branch !== branch) {
      throw new Error("The session no longer has this worktree.");
    }
  } catch (error) {
    // Turn admission refuses a session whose binding and registry name differ, so undo the
    // writes; the next publication derives the same branch and records it again.
    // A Gateway stop between the writes is an accepted gap.
    if (registryRecorded) {
      await setRegistryBranch({ ...worktree, branch }, worktree.branch).catch(() => undefined);
    }
    if (localRenamed) {
      await renameLocalBranch(branch, worktree.branch).catch(() => undefined);
    }
    log.warn("Published session branch was not recorded", {
      worktreeId: worktree.id,
      error: formatErrorMessage(error),
    });
  }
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
