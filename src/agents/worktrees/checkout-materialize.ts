import fs from "node:fs/promises";
import path from "node:path";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { root as fsRoot } from "../../infra/fs-safe.js";
import {
  GIT_TIMEOUT_MS,
  requireGitCommandOutput,
  type GitCommandOptions,
} from "../../infra/git-exec.js";
import { withWorktreeGitConfig, type WorktreeGitPolicy } from "./checkout-git-config.js";
import type {
  WorktreeFilesystemBackend,
  WorktreeFilesystemOptions,
} from "./filesystem-backend.types.js";
import { splitNullBuffer } from "./git-path-inventory.js";
import { commandError, WORKTREE_CHECKOUT_TIMEOUT_MS, type GitResult } from "./git.js";
import { timeWorktreePreparationPhase } from "./preparation-timing.js";
import type { WorktreeTemplateRecord } from "./template-registry.js";

export async function estimateTemplateCloneBytes(template: {
  sourceIndex: string;
  backend: Pick<WorktreeFilesystemBackend, "estimateCloneBytes">;
}): Promise<number | undefined> {
  const index = await fs.open(template.sourceIndex, "r");
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await index.read(header, 0, header.length, 0);
    const { size } = await index.stat();
    const version = header.readUInt32BE(4);
    const entries = header.readUInt32BE(8);
    if (
      bytesRead !== 12 ||
      header.toString("ascii", 0, 4) !== "DIRC" ||
      version < 2 ||
      version > 4 ||
      entries > Math.floor((size - 12) / 62)
    ) {
      return undefined;
    }
    return template.backend.estimateCloneBytes(entries, size);
  } finally {
    await index.close();
  }
}

export async function advanceManagedWorktreeCheckout(
  params: {
    source: Pick<WorktreeTemplateRecord, "sourceCommit">;
    target: Pick<WorktreeTemplateRecord, "path" | "sourceCommit">;
    backend: Pick<WorktreeFilesystemBackend, "id">;
    git: WorktreeGitPolicy;
    moveHead: boolean;
    checkoutBudget?: Pick<GitCommandOptions, "timeoutMs" | "killGraceMs">;
  },
  options: WorktreeFilesystemOptions,
  checkoutOptions: GitCommandOptions,
): Promise<void> {
  const assertCurrent = composeSessionSourceAssertion([options.commitGuard], (assertSource) => {
    options.signal?.throwIfAborted();
    assertSource();
  });
  const gitOptions = {
    idleIoPriority: options.idleIoPriority,
    signal: options.signal,
    beforeRun: assertCurrent,
    stateOwnerPath: options.workerAuthority?.stateOwnerPath,
    killProcessTree: true,
  };
  const delta =
    params.backend.id === "btrfs" && params.git.sourceOnly
      ? await readRegularFileDelta(params, gitOptions)
      : undefined;
  if (delta?.paths.length) {
    await params.git.require(params.target.path, ["update-index", "-z", "--index-info"], {
      ...checkoutOptions,
      input: delta.entries,
    });
    await params.git.require(
      params.target.path,
      ["checkout-index", "--force", "--index", "-z", "--stdin"],
      { ...checkoutOptions, input: delta.paths },
    );
  } else if (!delta) {
    const materialized = await materializeManagedWorktree(
      {
        destination: params.target.path,
        commit: params.target.sourceCommit,
        preparedGit: params.git,
        executionTimeoutMs: params.checkoutBudget?.timeoutMs,
      },
      checkoutOptions,
    );
    requireGitCommandOutput("git read-tree", materialized);
  }
  if (params.moveHead) {
    await params.git.require(
      params.target.path,
      ["update-ref", "--no-deref", "HEAD", params.target.sourceCommit, params.source.sourceCommit],
      gitOptions,
    );
  }
}

async function readRegularFileDelta(
  {
    source,
    target,
    git,
  }: {
    source: Pick<WorktreeTemplateRecord, "sourceCommit">;
    target: Pick<WorktreeTemplateRecord, "sourceCommit" | "path">;
    git: WorktreeGitPolicy;
  },
  options: GitCommandOptions,
): Promise<{ entries: Buffer; paths: Buffer } | undefined> {
  const diff = await git.worker.buffered(
    target.path,
    [
      "diff-tree",
      "--raw",
      "--no-commit-id",
      "--no-renames",
      "-r",
      "-z",
      source.sourceCommit,
      target.sourceCommit,
    ],
    {
      ...options,
      maxOutputBytes: { stdout: 32_768 },
    },
  );
  if (diff.termination === "output-limit") {
    return undefined;
  }
  if (diff.termination !== "exit" || diff.code !== 0) {
    throw commandError("git diff-tree", diff);
  }
  const fields = splitNullBuffer(diff.stdout);
  if (fields.length % 2 !== 0 || fields.length / 2 > 128) {
    return undefined;
  }
  const entries: Buffer[] = [];
  const paths: Buffer[] = [];
  const separator = Buffer.alloc(1);
  for (let i = 0; i < fields.length; i += 2) {
    const entry = /^:(?:000000|100644|100755) (100(?:644|755)) [a-f0-9]+ ([a-f0-9]+) [AM]$/u.exec(
      fields[i]!.toString("ascii"),
    );
    if (!entry) {
      return undefined;
    }
    const file = fields[i + 1]!;
    entries.push(Buffer.from(`${entry[1]} ${entry[2]}\t`), file, separator);
    paths.push(file, separator);
  }
  return { entries: Buffer.concat(entries), paths: Buffer.concat(paths) };
}

export async function materializeManagedWorktree(
  params: {
    destination: string;
    commit: string;
    sourceOnly?: boolean;
    resetIndexTo?: string;
    removeExisting?: boolean;
    preparedGit?: WorktreeGitPolicy;
    executionTimeoutMs?: number;
  },
  options: GitCommandOptions,
  indexOptions: GitCommandOptions = options,
): Promise<GitResult> {
  const materialize = async (git: WorktreeGitPolicy) => {
    if (params.removeExisting) {
      await git.require(
        params.destination,
        ["rm", "-r", "-q", "--force", "--ignore-unmatch", "--", "."],
        options,
      );
    }
    const { startRun: _startRun, ...lookupOptions } = options;
    const workers = await git.run(params.destination, ["config", "--get", "checkout.workers"], {
      ...lookupOptions,
      input: undefined,
      timeoutMs: resolveTimeoutMs("infra.git-exec.git", GIT_TIMEOUT_MS),
      noOutputTimeoutMs: undefined,
    });
    if (workers.code !== 0 && (workers.code !== 1 || workers.termination !== "exit")) {
      throw commandError("git config checkout.workers", workers);
    }
    const result = await git.run(
      params.destination,
      [
        ...(workers.code === 1 ? ["-c", "checkout.workers=0"] : []),
        "read-tree",
        "--verbose",
        "--reset",
        "--no-recurse-submodules",
        "-u",
        params.commit,
      ],
      {
        ...options,
        env: { ...options.env, GIT_NO_LAZY_FETCH: "1" },
        waitForExit: params.executionTimeoutMs === undefined,
        timeoutMs: params.executionTimeoutMs ?? options.timeoutMs,
        noOutputTimeoutMs:
          params.executionTimeoutMs === undefined
            ? resolveTimeoutMs("agents.worktree-checkout", WORKTREE_CHECKOUT_TIMEOUT_MS)
            : undefined,
      },
    );
    if (result.code === 0 && params.resetIndexTo) {
      await git.require(
        params.destination,
        params.sourceOnly ? ["read-tree", "--reset", params.resetIndexTo] : ["reset", "-q"],
        indexOptions,
      );
    }
    return result;
  };
  return params.preparedGit
    ? await materialize(params.preparedGit)
    : await withWorktreeGitConfig(
        params.destination,
        params.sourceOnly === true,
        indexOptions,
        materialize,
      );
}

export async function prepareClonedWorktreeIndex(
  params: {
    source: string;
    sourceIndex: string;
    destination: string;
    destinationIndex: string;
    apfsCloneCompletedAtMs?: number;
    sourceOnly?: boolean;
    checkoutBudget?: Pick<GitCommandOptions, "timeoutMs" | "killGraceMs">;
    refresh: boolean;
  },
  options: WorktreeFilesystemOptions,
): Promise<void> {
  const assertCurrent = composeSessionSourceAssertion([options.commitGuard], (assertSource) => {
    options.signal?.throwIfAborted();
    assertSource();
  });
  await timeWorktreePreparationPhase("indexCopy", async () => {
    if (params.apfsCloneCompletedAtMs !== undefined) {
      const { copyApfsCloneIndex } = await import("./checkout-apfs.js");
      if (
        await copyApfsCloneIndex(
          params.source,
          params.destination,
          params.sourceIndex,
          params.destinationIndex,
          { ...options, cloneCompletedAtMs: params.apfsCloneCompletedAtMs },
        )
      ) {
        return;
      }
    }
    assertCurrent();
    const sourceIndex = await fs.realpath(params.sourceIndex);
    const [sourceRoot, destinationRoot] = await Promise.all([
      fsRoot(path.dirname(sourceIndex)),
      fsRoot(path.dirname(params.destinationIndex)),
    ]);
    await destinationRoot.copyIn(
      path.basename(params.destinationIndex),
      { root: sourceRoot, relativePath: `./${path.basename(sourceIndex)}` },
      {
        clone: "auto",
        durable: false,
        mkdir: false,
        overwrite: true,
        preserveSourceMode: true,
        sourceHardlinks: "allow",
        signal: options.signal,
        assertBeforeMutation: assertCurrent,
      },
    );
  });
  if (!params.refresh) {
    return;
  }
  const gitOptions = {
    idleIoPriority: options.idleIoPriority,
    signal: options.signal,
    beforeRun: assertCurrent,
    stateOwnerPath: options.workerAuthority?.stateOwnerPath,
    killProcessTree: true,
  };
  await timeWorktreePreparationPhase("indexRefresh", () =>
    withWorktreeGitConfig(params.destination, params.sourceOnly === true, gitOptions, (git) =>
      git.require(params.destination, ["update-index", "--refresh"], {
        ...gitOptions,
        timeoutMs: resolveTimeoutMs("agents.worktree-checkout", WORKTREE_CHECKOUT_TIMEOUT_MS),
        ...params.checkoutBudget,
      }),
    ),
  );
}
