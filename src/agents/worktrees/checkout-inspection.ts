import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { runGitWorkerOperation } from "../../infra/git-worker.js";
import { lstatIfExists } from "../../infra/path-existence.js";
import { withManagedWorktreeGit } from "./checkout-policy.js";
import { worktreePathExists } from "./git.js";
import { getRegistryWorktreeProvisionedPaths } from "./registry.js";
import { resolveRegisteredRepository } from "./repository-paths.js";
import { worktreeGitRoot } from "./source-root.js";
import type { ManagedWorktreeRecord } from "./types.js";

/** A broken link is orphaned only when its original repository is still available. */
export async function hasMissingManagedWorktreeGitdir(
  record: ManagedWorktreeRecord,
  checkoutPath = record.path,
) {
  const marker = path.join(checkoutPath, ".git");
  const stat = await lstatIfExists(marker, "ENOENT");
  if (!stat?.isFile() || stat.size > 32_768) {
    return false;
  }
  const link = await fs.readFile(marker, "utf8");
  const target = /^gitdir: ([^\r\n\0]+)\r?\n?$/u.exec(link)?.[1];
  if (!target || target !== target.trim()) {
    return false;
  }
  const gitdir = path.resolve(checkoutPath, target);
  if (await worktreePathExists(gitdir)) {
    return false;
  }
  const repository = await resolveRegisteredRepository(worktreeGitRoot(record), record.source);
  const worktrees = path.join(repository.commonDir, "worktrees");
  if (repository.fingerprint !== record.repoFingerprint || path.dirname(gitdir) !== worktrees) {
    return false;
  }
  const metadata = await lstatIfExists(worktrees, "ENOENT");
  return !metadata || metadata.isDirectory();
}

export async function inspectManagedWorktreeCheckout(
  record: ManagedWorktreeRecord,
  kind: "lossless" | "provisioned" | "nested-repository",
  context: {
    env: NodeJS.ProcessEnv;
    getConfig: () => OpenClawConfig;
    signal?: AbortSignal;
    beforeRun?: () => void;
  },
) {
  const input =
    kind === "nested-repository"
      ? { kind, checkoutPath: record.path }
      : {
          kind,
          checkoutPath: record.path,
          provisionedPaths: await getRegistryWorktreeProvisionedPaths(context.env, record.id),
        };
  // Known provisioning ledgers need only filesystem checks. Legacy rows without
  // a ledger retain Git admission so missing metadata still reaches orphan recovery.
  const guard = { signal: context.signal, assertCurrent: context.beforeRun };
  if (input.kind === "provisioned" && input.provisionedPaths !== undefined) {
    return await runGitWorkerOperation({ type: "worktree.cleanup-inspection", input }, guard);
  }
  return await withManagedWorktreeGit({ record, ...context }, async (git) =>
    runGitWorkerOperation(
      { type: "worktree.cleanup-inspection", input },
      { ...guard, git: git.worker },
    ),
  );
}
