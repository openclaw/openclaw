import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { sha256Hex as sourceName } from "@openclaw/normalization-core/node-crypto";
import { resolveStateDir } from "../../config/state-dir.js";
import { gitNullConfigPath } from "../../infra/git-exec.js";
import { mergeProcessEnv } from "../../infra/process-env.js";
import { withWorktreeMutationLease } from "./allocation.js";
import { listGitWorktrees, requireGit, worktreePathExists } from "./git.js";
import { readPendingWorktrees } from "./pending-slots.js";
import { readRegistryWorktrees } from "./registry-read.js";
import { captureWorktreeRunEndContext } from "./run-end-lifecycle.js";
import {
  assertWorktreeSourceUnexposed,
  withOwnedWorktreeSource,
  withWorktreeSourceTopology,
} from "./source-access.js";
import { findWorktreeSource } from "./source-store.js";
import type { ManagedWorktreeRecord, ManagedWorktreeSource } from "./types.js";

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const INITIAL_COMMIT = `tree ${EMPTY_TREE}\nauthor OpenClaw <openclaw@localhost> 0 +0000\ncommitter OpenClaw <openclaw@localhost> 0 +0000\n\nEmpty workspace\n`;
const INITIAL_COMMIT_ID = createHash("sha1")
  .update(`commit ${Buffer.byteLength(INITIAL_COMMIT)}\0${INITIAL_COMMIT}`)
  .digest("hex");

function sourceParent(env: NodeJS.ProcessEnv): string {
  return path.join(resolveStateDir(env), "worktree-sources", "empty");
}

function sourceGitOptions(params: {
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  commitGuard: () => void;
}) {
  const gitEnv = Object.fromEntries(
    Object.entries(mergeProcessEnv([process.env, params.env])).filter(
      ([key]) => !key.toUpperCase().startsWith("GIT_"),
    ),
  );
  gitEnv.GIT_CONFIG_NOSYSTEM = "1";
  gitEnv.GIT_CONFIG_GLOBAL = gitNullConfigPath();
  gitEnv.GIT_NO_REPLACE_OBJECTS = "1";
  return {
    baseEnv: gitEnv,
    env: gitEnv,
    signal: params.signal,
    beforeRun: params.commitGuard,
  };
}

async function hasEmptySourceLayout(sourceRoot: string): Promise<boolean> {
  const root = await fs.lstat(sourceRoot);
  const metadata = await fs.lstat(path.join(sourceRoot, ".git"));
  const entries = await fs.readdir(sourceRoot);
  return (
    root.isDirectory() && metadata.isDirectory() && entries.length === 1 && entries[0] === ".git"
  );
}

async function validateSource(
  sourceRoot: string,
  gitOptions: Parameters<typeof requireGit>[2],
): Promise<void> {
  if (
    !(await hasEmptySourceLayout(sourceRoot)) ||
    (await requireGit(sourceRoot, ["symbolic-ref", "HEAD"], gitOptions)) !== "refs/heads/main" ||
    (await requireGit(sourceRoot, ["rev-parse", "--verify", "HEAD^{commit}"], gitOptions)) !==
      INITIAL_COMMIT_ID ||
    (await requireGit(sourceRoot, ["status", "--porcelain=v1"], gitOptions)) !== ""
  ) {
    throw new Error("The empty workspace source has changed.");
  }
}

/** Only the session's immutable empty source permits adopting unrelated Git ancestry. */
export async function isEmptyWorktreeSource(params: {
  env: NodeJS.ProcessEnv;
  ownerId: string;
  repoRoot: string;
  source?: ManagedWorktreeSource;
  signal?: AbortSignal;
  commitGuard: () => void;
}): Promise<boolean> {
  params.commitGuard();
  const parent = sourceParent(params.env);
  if (!(await worktreePathExists(parent))) {
    return false;
  }
  const expected = path.join(await fs.realpath(parent), sourceName(params.ownerId), "workspace");
  params.commitGuard();
  if (path.relative(expected, params.repoRoot) !== "") {
    return false;
  }
  const source = params.source ?? (await findWorktreeSource(params.env, expected));
  if (!source || source.exposedAt !== undefined) {
    return false;
  }
  if (source.repoRoot !== expected || source.originPath !== expected) {
    return false;
  }
  await withOwnedWorktreeSource({ ...params, source }, ({ guard }) =>
    source.ownership === "captured"
      ? requireGit(
          source.storagePath,
          ["rev-parse", "--verify", "refs/heads/main^{commit}"],
          sourceGitOptions({ ...params, signal: guard.signal, commitGuard: guard.commitGuard }),
        ).then((commit) => {
          if (commit !== INITIAL_COMMIT_ID) {
            throw new Error("The empty workspace source has changed.");
          }
        })
      : validateSource(
          source.storagePath,
          sourceGitOptions({ ...params, signal: guard.signal, commitGuard: guard.commitGuard }),
        ),
  );
  params.commitGuard();
  return true;
}

/** Creation retains this session's empty-source lease through pending publication. */
export async function ensureEmptyWorktreeSource(params: {
  env: NodeJS.ProcessEnv;
  ownerId: string;
  signal?: AbortSignal;
  commitGuard: () => void;
}): Promise<string> {
  return withWorktreeSourceTopology(params, (guard) =>
    ensureEmptySource({ ...params, signal: guard.signal, commitGuard: guard.commitGuard }),
  );
}

async function ensureEmptySource(
  params: Parameters<typeof ensureEmptyWorktreeSource>[0],
): Promise<string> {
  const { env, commitGuard } = params;
  const context = captureWorktreeRunEndContext(env);
  const sourceDirectory = sourceParent(context.environment);
  // Isolate each session's Git metadata and configuration from other tasks.
  const gitOptions = sourceGitOptions(params);
  params.signal?.throwIfAborted();
  commitGuard();
  await fs.mkdir(sourceDirectory, { recursive: true, mode: 0o700 });
  const ownerRoot = path.join(await fs.realpath(sourceDirectory), sourceName(params.ownerId));
  const sourceRoot = path.join(ownerRoot, "workspace");
  if (!(await worktreePathExists(sourceRoot))) {
    await assertWorktreeSourceUnexposed(env, [ownerRoot, sourceRoot]);
    const retained =
      (await readPendingWorktrees(context.environment)).some(
        ({ record }) => path.relative(sourceRoot, record.repoRoot) === "",
      ) ||
      (await readRegistryWorktrees(context.environment, {}, context)).some(
        (record) => path.relative(sourceRoot, record.repoRoot) === "",
      );
    context.admission.assertCurrent();
    commitGuard();
    if (retained) {
      throw new Error(
        `Empty workspace source is missing: ${sourceRoot}. Restore its original Git metadata before starting this workspace; existing session history and snapshots depend on it.`,
      );
    }
    await fs.mkdir(ownerRoot, { recursive: true, mode: 0o700 });
    if (!(await fs.lstat(ownerRoot)).isDirectory()) {
      throw new Error(`Empty workspace source parent is not a directory: ${ownerRoot}`);
    }
    commitGuard();
    const temporary = await fs.mkdtemp(path.join(ownerRoot, ".empty-"));
    try {
      await requireGit(
        temporary,
        ["init", "--quiet", "--template=", "--object-format=sha1", "-b", "main"],
        gitOptions,
      );
      await requireGit(temporary, ["hash-object", "-w", "-t", "tree", "--stdin"], {
        ...gitOptions,
        input: "",
      });
      await requireGit(temporary, ["hash-object", "-w", "-t", "commit", "--stdin"], {
        ...gitOptions,
        input: INITIAL_COMMIT,
      });
      await requireGit(temporary, ["update-ref", "refs/heads/main", INITIAL_COMMIT_ID], gitOptions);
      await validateSource(temporary, gitOptions);
      commitGuard();
      await fs.rename(temporary, sourceRoot);
    } finally {
      await fs.rm(temporary, { recursive: true, force: true });
      await fs.rmdir(ownerRoot).catch(() => undefined);
    }
    return sourceRoot;
  }

  try {
    const source = await findWorktreeSource(env, sourceRoot);
    if (source && source.exposedAt === undefined) {
      await withOwnedWorktreeSource({ ...params, source }, ({ guard }) =>
        validateSource(
          source.storagePath,
          sourceGitOptions({ ...params, signal: guard.signal, commitGuard: guard.commitGuard }),
        ),
      );
    }
  } catch (cause) {
    params.signal?.throwIfAborted();
    commitGuard();
    throw new Error(
      `Empty workspace source is unavailable or modified: ${sourceRoot}. Restore its original Git metadata and keep existing session files; OpenClaw will not recreate it over existing data.`,
      { cause },
    );
  }
  commitGuard();
  return sourceRoot;
}

/** Serialize source deletion with creation without retaining global allocation custody. */
export async function removeUnusedEmptyWorktreeSource(params: {
  env: NodeJS.ProcessEnv;
  record: Pick<ManagedWorktreeRecord, "repoRoot" | "ownerKind" | "ownerId"> & { id?: string };
  signal?: AbortSignal;
  commitGuard: () => void;
}): Promise<void> {
  if (params.record.ownerKind !== "session" || !params.record.ownerId) {
    return;
  }
  // Creation holds source before checkout custody; retirement must not wait in reverse order.
  return withWorktreeMutationLease(
    { ...params, id: `empty-source:${params.record.ownerId}`, waitBudget: { remainingMs: 0 } },
    (guard) => removeUnusedSource({ ...params, ...guard }),
  );
}

async function removeUnusedSource(
  params: Parameters<typeof removeUnusedEmptyWorktreeSource>[0],
): Promise<void> {
  const { env, record, commitGuard } = params;
  const context = captureWorktreeRunEndContext(env);
  const sourceDirectory = sourceParent(context.environment);
  if (
    record.ownerKind !== "session" ||
    !record.ownerId ||
    !(await worktreePathExists(sourceDirectory))
  ) {
    return;
  }
  const ownerRoot = path.join(await fs.realpath(sourceDirectory), sourceName(record.ownerId));
  const expected = path.join(ownerRoot, "workspace");
  if (path.relative(expected, record.repoRoot) !== "" || !(await worktreePathExists(expected))) {
    return;
  }
  if (
    (await readPendingWorktrees(context.environment)).some(
      ({ record: pending }) => path.relative(expected, pending.repoRoot) === "",
    )
  ) {
    return;
  }
  const records = await readRegistryWorktrees(context.environment, {}, context);
  context.admission.assertCurrent();
  params.signal?.throwIfAborted();
  commitGuard();
  const otherRecords = records.filter(
    (other) => other.id !== record.id && path.relative(expected, other.repoRoot) === "",
  );
  if (otherRecords.length > 0) {
    if (
      record.id &&
      !otherRecords.some(
        (other) => other.ownerKind === "session" && other.ownerId === record.ownerId,
      )
    ) {
      throw new Error(`Empty workspace source still has retained worktrees; preserved ${expected}`);
    }
    return;
  }
  const ownerDirectory = await fs.lstat(ownerRoot);
  const empty = await hasEmptySourceLayout(expected);
  if (!ownerDirectory.isDirectory() || !empty) {
    throw new Error(`Empty workspace source contains unexpected files; preserved ${expected}`);
  }
  const source = await findWorktreeSource(env, expected);
  if (!source || source.exposedAt !== undefined) {
    return;
  }
  await withOwnedWorktreeSource({ ...params, source }, async ({ guard }) => {
    const worktrees = await listGitWorktrees(source.storagePath, {
      signal: guard.signal,
      beforeRun: guard.commitGuard,
    });
    if (worktrees.length !== 1 || path.relative(expected, worktrees[0]!.path) !== "") {
      throw new Error(`Empty workspace source still has linked worktrees; preserved ${expected}`);
    }
    guard.commitGuard();
    await fs.rm(expected, { recursive: true });
    guard.commitGuard();
    await fs.rmdir(ownerRoot).catch(() => undefined);
  });
}
