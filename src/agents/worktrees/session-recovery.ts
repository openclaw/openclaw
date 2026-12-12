import fs from "node:fs/promises";
import path from "node:path";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { isMissingPathError } from "../../infra/errors.js";
import { lstatIfExists } from "../../infra/path-existence.js";
import { withWorktreeMutationLease, type WorktreeAllocationGuard } from "./allocation.js";
import { WorktreeRestoreError } from "./errors.js";
import { listGitWorktrees, requireGit } from "./git.js";
import { WORKTREE_NAME_PATTERN } from "./name.js";
import { readPendingWorktrees } from "./pending-slots.js";
import { readRegistryWorktree, readRegistryWorktrees } from "./registry-read.js";
import { insertRegistryWorktree } from "./registry.js";
import { resolveRegisteredRepository } from "./repository-paths.js";
import { captureWorktreeRunEndContext } from "./run-end-lifecycle.js";
import { resolveManagedWorktreeRoot } from "./storage-root.js";
import type { ManagedWorktreeRecord } from "./types.js";

export type SessionWorktreeRecoveryTarget = {
  sessionKey: string;
  binding: NonNullable<SessionEntry["worktree"]>;
  createdAt?: number;
  updatedAt?: number;
};

type RecoveryPlan = { kind: "live" | "fresh"; record: ManagedWorktreeRecord };
type InspectOptions = { configuredRoot?: string; signal?: AbortSignal; beforeRun: () => void };

/** A session binding is evidence for its own managed branch, never for a foreign checkout. */
async function inspectBinding(
  target: SessionWorktreeRecoveryTarget,
  env: NodeJS.ProcessEnv,
  options: InspectOptions,
): Promise<RecoveryPlan> {
  const { binding } = target;
  const name = binding.branch.startsWith("openclaw/")
    ? binding.branch.slice("openclaw/".length)
    : "";
  if (!WORKTREE_NAME_PATTERN.test(name)) {
    throw new WorktreeRestoreError(
      "conflict",
      "The recorded branch does not identify a managed checkout",
    );
  }
  const repository = await resolveRegisteredRepository(binding.repoRoot);
  const root = resolveManagedWorktreeRoot(
    env,
    options.configuredRoot ?? getRuntimeConfigSnapshot()?.worktreeRoot,
  );
  const canonicalRoot = await fs.realpath(root).catch((error: unknown) => {
    if (!isMissingPathError(error)) {
      throw error;
    }
    return path.resolve(root);
  });
  const parent = path.join(canonicalRoot, repository.fingerprint);
  const destination = path.join(parent, name);
  const parentStat = await lstatIfExists(parent, "ENOENT");
  if (parentStat && !parentStat.isDirectory()) {
    throw new WorktreeRestoreError("conflict", "The managed checkout directory is unavailable");
  }
  const [registrations, records, pending, stat] = await Promise.all([
    listGitWorktrees(repository.repoRoot, options),
    readRegistryWorktrees(env),
    readPendingWorktrees(env),
    lstatIfExists(destination, "ENOENT"),
  ]);
  options.beforeRun();
  const ref = "refs/heads/" + binding.branch;
  const claimsDestination = (record: ManagedWorktreeRecord) =>
    record.path === destination ||
    (record.repoFingerprint === repository.fingerprint && record.branch === binding.branch);
  if (
    records.some((record) => record.id !== binding.id && claimsDestination(record)) ||
    pending.some(({ record }) => record.id === binding.id || claimsDestination(record))
  ) {
    throw new WorktreeRestoreError("conflict", "Another worktree owns this branch or directory");
  }
  const registration = registrations.find((entry) => entry.path === destination);
  if (
    (registration && (registration.branch !== ref || registration.lockedReason !== undefined)) ||
    registrations.some((entry) => entry.branch === ref && entry.path !== destination)
  ) {
    throw new WorktreeRestoreError("conflict", "Another checkout owns this branch or directory");
  }
  let kind: RecoveryPlan["kind"] = "fresh";
  if (stat) {
    if (!stat.isDirectory()) {
      throw new WorktreeRestoreError("conflict", "The checkout path is occupied");
    }
    if (registration && (await lstatIfExists(path.join(destination, ".git"), "ENOENT"))?.isFile()) {
      const checkout = await resolveRegisteredRepository(destination);
      if (
        checkout.sourceRoot !== destination ||
        checkout.commonDir !== repository.commonDir ||
        (await requireGit(destination, ["symbolic-ref", "HEAD"], options)) !== ref
      ) {
        throw new WorktreeRestoreError("conflict", "The checkout no longer matches this session");
      }
      kind = "live";
    } else if (registration || (await fs.readdir(destination)).length) {
      throw new WorktreeRestoreError("conflict", "The checkout path is occupied");
    }
  }
  if (kind === "fresh") {
    // Ignored provisioned files live only in the lost database ledger. A Git ref alone
    // cannot promise a full snapshot restore. Never replace that recovery point with HEAD.
    const saved = await requireGit(
      repository.repoRoot,
      [
        "for-each-ref",
        "--format=%(refname)",
        "refs/openclaw/snapshots/" + binding.id,
        "refs/openclaw/snapshots/*/" + binding.id,
        "refs/openclaw/removals/" + binding.id,
      ],
      options,
    );
    if (saved) {
      throw new WorktreeRestoreError(
        "snapshot-invalid",
        "The saved snapshot is preserved. Recover its worktree registry record before restoring it",
      );
    }
    const branch = await requireGit(
      repository.repoRoot,
      ["for-each-ref", "--format=%(refname)", ref],
      options,
    );
    await requireGit(
      repository.repoRoot,
      ["rev-parse", "--verify", (branch === ref ? ref : "HEAD") + "^{commit}"],
      options,
    );
  }
  options.beforeRun();
  return {
    kind,
    record: {
      id: binding.id,
      name,
      repoFingerprint: repository.fingerprint,
      repoRoot: repository.repoRoot,
      branch: binding.branch,
      path: destination,
      baseRef: "HEAD",
      ownerKind: "session",
      ownerId: target.sessionKey,
      createdAt: target.createdAt ?? Date.now(),
      lastActiveAt: target.updatedAt ?? Date.now(),
      ...(kind === "fresh" ? { removedAt: Date.now() } : {}),
    },
  };
}

/** Called under the same mutation lease as ordinary restore; only it materializes a checkout. */
export async function recoverSessionWorktreeRecord(
  target: SessionWorktreeRecoveryTarget,
  env: NodeJS.ProcessEnv,
  guard: WorktreeAllocationGuard,
  allowFresh: boolean,
  configuredRoot?: string,
) {
  const existing = await readRegistryWorktree(captureWorktreeRunEndContext(env), target.binding.id);
  guard.commitGuard();
  if (existing) {
    if (
      existing.ownerKind !== "session" ||
      existing.ownerId !== target.sessionKey ||
      existing.branch !== target.binding.branch ||
      existing.repoRoot !== target.binding.repoRoot
    ) {
      throw new WorktreeRestoreError("conflict", "The worktree no longer belongs to this session");
    }
    return existing;
  }
  const plan = await inspectBinding(target, env, {
    configuredRoot,
    signal: guard.signal,
    beforeRun: guard.commitGuard,
  });
  if (plan.kind === "fresh" && !allowFresh) {
    return undefined;
  }
  await insertRegistryWorktree(env, plan.record, {
    // Existing ignored files may have been provisioned. Do not invent an empty ledger:
    // cleanup must preserve that checkout when it cannot account for its local files.
    ...(plan.kind === "fresh" ? { provisionedPaths: [] } : {}),
    workerAuthority: guard.workerAuthority,
  });
  return plan.record;
}

export async function observeMissingSessionWorktree(
  target: SessionWorktreeRecoveryTarget,
  env: NodeJS.ProcessEnv,
  assertCurrent: () => void,
) {
  const plan = await inspectBinding(target, env, { beforeRun: assertCurrent });
  if (plan.kind === "fresh") {
    return { record: undefined, freshRestorable: true as const };
  }
  const record = await withWorktreeMutationLease(
    { env, id: target.binding.id, commitGuard: assertCurrent },
    (guard) => recoverSessionWorktreeRecord(target, env, guard, false),
  );
  return { record };
}
