import fs from "node:fs/promises";
import path from "node:path";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";
import { lstatIfExists } from "../../infra/path-existence.js";
import { isPathInside } from "../../infra/path-guards.js";
import {
  estimateCheckoutObjectBytes,
  estimateCheckoutTransitionBytes,
} from "./capacity.runtime.js";
import {
  classifyWorktreeEvictions,
  prepareWorktreeEvictionRepositories,
  purgeWorktreeCheckout,
  readWorktreeSourceDependencies,
} from "./eviction.runtime.js";
import { readWorktreeCleanupFingerprint } from "./gc-fingerprint.runtime.js";
import {
  checkoutPathFromGitBytes,
  gitPathKey,
  rawPathStat,
  splitNullBuffer,
} from "./git-path-inventory.js";
import type {
  GitWorktreeOperation,
  GitWorktreeOperationResult,
  GitWorktreeOperations,
} from "./git-worktree-operations.js";
import { commandError, requireGitBuffer, runGitBuffered, worktreePathExists } from "./git.js";
import {
  hasSafeParentDirectories,
  hasUnsnapshotableProvisionedFiles,
  normalizeProvisionedRelativePath,
  resolveGitPath,
} from "./provisioned-file-inspection.js";

async function inspectProvisioning(
  sourceRoot: string,
  estimateBytes = true,
): Promise<GitWorktreeOperations["worktree.provisioning-inspection"]["output"]> {
  const includePath = path.join(sourceRoot, ".worktreeinclude");
  if (!(await worktreePathExists(includePath))) {
    return { paths: [], estimatedBytes: 0 };
  }
  if (!(await fs.stat(includePath)).isFile()) {
    throw new Error(".worktreeinclude must resolve to a regular file");
  }
  const included = await requireGitBuffer(sourceRoot, [
    "ls-files",
    "--others",
    "--ignored",
    `--exclude-from=${includePath}`,
    "-z",
  ]);
  if (included.length === 0) {
    return { paths: [], estimatedBytes: 0 };
  }
  const result = await runGitBuffered(sourceRoot, ["check-ignore", "--no-index", "--stdin", "-z"], {
    input: splitNullBuffer(included)
      .map((entry) => `./${entry.toString("utf8")}\0`)
      .join(""),
  });
  if (result.termination !== "exit" || (result.code !== 0 && result.code !== 1)) {
    throw commandError("git check-ignore", result);
  }
  const paths = splitNullBuffer(result.stdout).map((entry) => entry.toString("utf8").slice(2));
  let estimatedBytes = 0;
  for (const relativePath of estimateBytes ? paths : []) {
    const normalized = normalizeProvisionedRelativePath(relativePath);
    if (!normalized || !(await hasSafeParentDirectories(sourceRoot, normalized))) {
      continue;
    }
    const stat = await lstatIfExists(resolveGitPath(sourceRoot, normalized), "ENOENT");
    if (stat?.isFile()) {
      estimatedBytes += Math.max(4096, stat.size);
    }
  }
  return { paths, estimatedBytes };
}

async function checkoutHasLinuxMount(checkoutPath: string): Promise<boolean> {
  if (process.platform !== "linux") {
    return false;
  }
  const checkout = await fs.realpath(checkoutPath);
  const mountInfo = await fs.readFile("/proc/self/mountinfo", "utf8");
  return mountInfo
    .trimEnd()
    .split("\n")
    .some((line) => {
      const mountPath = line.split(" ")[4];
      if (!mountPath?.startsWith("/") || !line.includes(" - ")) {
        throw new Error("Cannot verify worktree mount boundaries: invalid mountinfo");
      }
      return isPathInside(checkout, decodeMountInfoPath(mountPath));
    });
}

async function inspectCleanup(
  input: GitWorktreeOperations["worktree.cleanup-inspection"]["input"],
): Promise<GitWorktreeOperations["worktree.cleanup-inspection"]["output"]> {
  const { inspectNestedRepository } = await import("./snapshot-inventory.js");
  if (input.kind === "nested-repository") {
    return {
      retainedReason: (await inspectNestedRepository(input.checkoutPath))
        ? "nested-repository"
        : undefined,
    };
  }
  if (input.kind === "custody") {
    // Ordinary snapshots exclude dependency paths even when provisioned. A
    // collapsed directory is not proof of custody: retain it, including empty
    // ignored directories/subvolumes, rather than treating its name as disposable.
    const covered = new Set(
      (input.provisionedPaths ?? [])
        .filter((entry) => !/(^|\/)node_modules\//u.test(entry))
        .map((entry) => gitPathKey(Buffer.from(entry))),
    );
    for (const ignored of [true, false]) {
      const paths = splitNullBuffer(
        await requireGitBuffer(input.checkoutPath, [
          "ls-files",
          "--others",
          ...(ignored ? ["--ignored"] : []),
          "--exclude-standard",
          "--directory",
          "-z",
        ]),
      );
      if (paths.some((entry) => !covered.has(gitPathKey(entry)))) {
        return { retainedReason: "ignored-files" };
      }
    }
    // Tracked paths can live inside a nested filesystem without appearing in
    // Git's untracked inventory. Do not let Git recursively delete through it.
    const root = await fs.stat(input.checkoutPath);
    const btrfs =
      process.platform === "linux" && (await fs.statfs(input.checkoutPath)).type === 0x9123683e;
    const directories = new Map<string, Buffer>();
    for (const file of splitNullBuffer(
      await requireGitBuffer(input.checkoutPath, ["ls-files", "-z"]),
    )) {
      for (let end = file.indexOf(47); end !== -1; end = file.indexOf(47, end + 1)) {
        const directory = file.subarray(0, end);
        directories.set(gitPathKey(directory), directory);
      }
    }
    for (const directory of directories.values()) {
      const stat = await rawPathStat(checkoutPathFromGitBytes(input.checkoutPath, directory));
      if (stat?.isDirectory() && (stat.dev !== root.dev || (btrfs && stat.ino === 256))) {
        return { retainedReason: "ignored-files" };
      }
    }
    return {
      retainedReason: (await checkoutHasLinuxMount(input.checkoutPath))
        ? "ignored-files"
        : undefined,
    };
  }
  if (input.kind === "provisioned") {
    return {
      retainedReason: (await hasUnsnapshotableProvisionedFiles(
        input.checkoutPath,
        input.provisionedPaths,
      ))
        ? "provisioned-drift"
        : undefined,
    };
  }
  const status = await requireGitBuffer(input.checkoutPath, ["status", "--porcelain"]);
  const unpushed = await requireGitBuffer(input.checkoutPath, [
    "log",
    "HEAD",
    "--not",
    "--remotes",
    "--oneline",
  ]);
  const drift = await hasUnsnapshotableProvisionedFiles(input.checkoutPath, input.provisionedPaths);
  return {
    retainedReason: status.toString("utf8").trim()
      ? "dirty"
      : unpushed.toString("utf8").trim()
        ? "unpushed"
        : drift
          ? "provisioned-drift"
          : (await inspectNestedRepository(input.checkoutPath))
            ? "nested-repository"
            : undefined,
  };
}

export async function executeGitWorktreeOperation(
  operation: GitWorktreeOperation,
): Promise<GitWorktreeOperationResult> {
  switch (operation.type) {
    case "worktree.eviction-source":
      return readWorktreeSourceDependencies(operation.input);
    case "worktree.eviction-repositories":
      return await prepareWorktreeEvictionRepositories(
        operation.input.repoRoots,
        operation.input.includeHeads,
      );
    case "worktree.eviction-classify":
      return await classifyWorktreeEvictions(operation.input.records);
    case "worktree.eviction-purge":
      return await purgeWorktreeCheckout(operation.input.record, operation.input.live);
    case "worktree.cleanup-fingerprint":
      return await readWorktreeCleanupFingerprint(operation.input.checkoutPath);
    case "worktree.snapshot-verify-exact": {
      const { verifyExactStateSnapshot } = await import("./snapshot-inventory.js");
      return await verifyExactStateSnapshot(operation.input);
    }
    case "worktree.snapshot": {
      const { snapshotWorktree } = await import("./snapshot-inventory.js");
      return await snapshotWorktree(operation.input);
    }
    case "worktree.provisioning-inspection":
      return await inspectProvisioning(operation.input.sourceRoot, operation.input.estimateBytes);
    case "worktree.cleanup-inspection":
      return await inspectCleanup(operation.input);
    case "worktree.git-size":
      return await estimateCheckoutObjectBytes(
        operation.input.repoRoot,
        operation.input.ref,
        operation.input.replacementRefBase,
        operation.input.preparationKey,
      );
    case "worktree.checkout-transition-size":
      return await estimateCheckoutTransitionBytes(
        operation.input.repoRoot,
        operation.input.baseRef,
        operation.input.targetRef,
        operation.input.replacementRefBase,
      );
    default:
      throw new Error("Unknown managed-worktree Git operation");
  }
}
