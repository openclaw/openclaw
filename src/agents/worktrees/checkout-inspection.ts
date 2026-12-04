import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { runGitWorkerOperation } from "../../infra/git-worker.js";
import { withManagedWorktreeGit } from "./checkout-policy.js";
import { worktreePathExists } from "./git.js";
import { getRegistryWorktreeProvisionedPaths } from "./registry.js";
import { resolveRegisteredRepository } from "./repository-paths.js";
import type { ManagedWorktreeRecord } from "./types.js";

/** A broken link is orphaned only when its original repository is still available. */
export async function hasMissingManagedWorktreeGitdir(record: ManagedWorktreeRecord) {
  const link = await fs.readFile(path.join(record.path, ".git"), "utf8");
  const target = /^gitdir: (.+)\r?\n?$/u.exec(link)?.[1]?.trim();
  if (!target) {
    return false;
  }
  const gitdir = path.resolve(record.path, target);
  if (await worktreePathExists(gitdir)) {
    return false;
  }
  const repository = await resolveRegisteredRepository(record.repoRoot);
  return (
    repository.fingerprint === record.repoFingerprint &&
    path.dirname(gitdir) === path.join(repository.commonDir, "worktrees")
  );
}

export async function inspectManagedWorktreeCheckout(
  record: ManagedWorktreeRecord,
  kind: "lossless" | "provisioned" | "nested-repository" | "custody",
  context: {
    env: NodeJS.ProcessEnv;
    getConfig: () => OpenClawConfig;
    signal?: AbortSignal;
    beforeRun?: () => void;
    provisionedPaths?: readonly string[];
  },
) {
  const input =
    kind === "nested-repository"
      ? { kind, checkoutPath: record.path }
      : {
          kind,
          checkoutPath: record.path,
          provisionedPaths:
            context.provisionedPaths ??
            (await getRegistryWorktreeProvisionedPaths(context.env, record.id)),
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
