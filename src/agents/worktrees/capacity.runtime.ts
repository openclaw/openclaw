import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isMissingPathError } from "../../infra/errors.js";
import { createGitCommandError } from "../../infra/git-exec.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { rawPathStat } from "./git-path-inventory.js";
import type { GitWorktreeOperations } from "./git-worktree-operations.js";
import { requireGit, runGitBuffered } from "./git.js";
import {
  hydrateCommitObjects,
  missingCommitObjects,
  missingObjectsError,
} from "./object-hydration.js";

async function resolveCommit(repoRoot: string, ref: string): Promise<string> {
  return await requireGit(repoRoot, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${ref === "-" ? "@{-1}" : ref}^{commit}`,
  ]);
}

function allocatedBlobBytes(size: string): number {
  const value = Number(size);
  if (!size || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      "Cannot estimate worktree checkout size; inspect the repository objects and retry.",
    );
  }
  return Math.max(4096, Math.ceil(value / 4096) * 4096);
}

function invalidTreeSizeInventory(): never {
  throw new Error(
    "Cannot estimate worktree checkout size from the Git tree inventory; inspect the repository objects and retry.",
  );
}

function parseLegacyTreeObjectSizes(output: Buffer): string[] {
  if (output.length === 0) {
    return [];
  }
  if (output.at(-1) !== 0) {
    return invalidTreeSizeInventory();
  }
  const sizes: string[] = [];
  for (let start = 0; start < output.length;) {
    const end = output.indexOf(0, start);
    if (end <= start) {
      return invalidTreeSizeInventory();
    }
    const entry = output.subarray(start, end);
    const separator = entry.indexOf(9);
    const header = separator < 0 ? "" : entry.subarray(0, separator).toString("utf8");
    const match = /^[0-7]{6} (?:blob|commit) [a-f0-9]{40}(?:[a-f0-9]{24})? +([0-9]+|-)$/u.exec(
      header,
    );
    if (!match) {
      return invalidTreeSizeInventory();
    }
    sizes.push(match[1]!);
    start = end + 1;
  }
  return sizes;
}

async function readCommitObjectSizes(repoRoot: string, commit: string): Promise<string[]> {
  const options = { env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" } };
  const formatted = await runGitBuffered(
    repoRoot,
    ["ls-tree", "-r", "--format=%(objectsize)", commit, "--"],
    options,
  );
  if (formatted.termination === "exit" && formatted.code === 0) {
    return formatted.stdout.toString("utf8").split("\n");
  }
  if (formatted.termination !== "exit" || formatted.code !== 129) {
    throw createGitCommandError("git ls-tree", formatted);
  }
  const legacy = await runGitBuffered(
    repoRoot,
    ["ls-tree", "-r", "-l", "-z", commit, "--"],
    options,
  );
  if (legacy.termination !== "exit" || legacy.code !== 0) {
    throw createGitCommandError("git ls-tree -r -l -z", legacy);
  }
  return parseLegacyTreeObjectSizes(legacy.stdout);
}

// This projection belongs to the Git worker and disappears when that worker
// idles out or the Gateway closes it. Default bases reuse hydration by immutable commit;
// explicit refs without a preparation key still recheck object availability.
type CheckoutSize = {
  bytes: number;
  transition?: { base: string; changedBytes: number; requiresFullCheckout: boolean };
};
type CheckoutSizeFact = CheckoutSize & {
  repositoryKey: string;
  commit: string;
  preparationKey?: string;
};
const checkoutSizeFacts = new Map<string, CheckoutSizeFact>();
const MAX_CHECKOUT_SIZE_FACTS = 32;

async function commitObjectBytes(
  repoRoot: string,
  commit: string,
  replacementRefBase: string | undefined,
  preparationKey?: string,
): Promise<CheckoutSize> {
  const replacements =
    replacementRefBase === undefined
      ? undefined
      : await requireGit(repoRoot, [
          "for-each-ref",
          "--format=%(refname)",
          "--",
          replacementRefBase,
        ]);
  let cacheKey: string | undefined;
  let repositoryKey: string | undefined;
  let cached: CheckoutSizeFact | undefined;
  let previous: CheckoutSizeFact | undefined;
  if (replacements === "") {
    const canonicalRoot = await fs.realpath(repoRoot);
    const identity = await fs.stat(canonicalRoot);
    repositoryKey = JSON.stringify([canonicalRoot, identity.dev, identity.ino]);
    cacheKey = JSON.stringify([canonicalRoot, identity.dev, identity.ino, commit]);
    cached = checkoutSizeFacts.get(cacheKey);
    if (cached && preparationKey && cached.preparationKey === preparationKey) {
      return cached;
    }
    if (!cached) {
      for (const fact of checkoutSizeFacts.values()) {
        if (fact.repositoryKey === repositoryKey) {
          previous = fact;
        }
      }
    }
  }

  let hydrated = Boolean(cached || previous);
  if (hydrated) {
    await hydrateCommitObjects(repoRoot, commit);
  }
  if (cached && cacheKey) {
    const refreshed = { ...cached, preparationKey };
    checkoutSizeFacts.set(cacheKey, refreshed);
    return refreshed;
  }

  // A complete size scan already proves local object availability. Only missing
  // objects justify one hydration retry; cached and incremental totals need the census.
  for (;;) {
    try {
      let size = previous ? await advanceCheckoutSize(repoRoot, previous, commit) : undefined;
      if (!size) {
        const sizes = await readCommitObjectSizes(repoRoot, commit);
        let bytes = 0;
        for (const value of sizes) {
          if (value && value !== "-") {
            bytes += allocatedBlobBytes(value);
          }
        }
        size = { bytes };
      }
      if (cacheKey && repositoryKey) {
        checkoutSizeFacts.set(cacheKey, { ...size, repositoryKey, commit, preparationKey });
        pruneMapToMaxSize(checkoutSizeFacts, MAX_CHECKOUT_SIZE_FACTS);
      }
      return size;
    } catch (error) {
      const remaining = await missingCommitObjects(repoRoot, commit);
      if (remaining.length === 0) {
        throw error;
      }
      if (hydrated) {
        throw missingObjectsError(commit, remaining.length);
      }
      hydrated = true;
      await hydrateCommitObjects(repoRoot, commit, remaining);
    }
  }
}

export async function estimateCheckoutObjectBytes(
  repoRoot: string,
  ref: string,
  replacementRefBase?: string,
  preparationKey?: string,
): Promise<number> {
  const commit = await resolveCommit(repoRoot, ref);
  return (await commitObjectBytes(repoRoot, commit, replacementRefBase, preparationKey)).bytes;
}

export async function estimateCheckoutTransitionBytes(
  repoRoot: string,
  baseRef: string,
  targetRef: string,
  replacementRefBase?: string,
): Promise<GitWorktreeOperations["worktree.checkout-transition-size"]["output"]> {
  const base = await resolveCommit(repoRoot, baseRef);
  const target = await resolveCommit(repoRoot, targetRef);
  // Template validation can need blobs that the target deletes. Hydrate both
  // histories, while sharing identical commits within this admitted operation.
  if (target !== base) {
    await hydrateCommitObjects(repoRoot, base);
  }
  const targetSize = await commitObjectBytes(repoRoot, target, replacementRefBase);
  const targetBytes = targetSize.bytes;
  if (target === base) {
    return { targetBytes, changedBytes: 0, requiresFullCheckout: false };
  }
  const prepared = targetSize.transition;
  if (prepared?.base === base) {
    return {
      targetBytes,
      changedBytes: prepared.requiresFullCheckout ? targetBytes : prepared.changedBytes,
      requiresFullCheckout: prepared.requiresFullCheckout,
    };
  }
  const diff = await readCheckoutDiff(repoRoot, base, target);
  if (diff.termination === "output-limit") {
    // A large diff cannot justify a partial allocation estimate or rule out
    // attribute changes. Keep the buffer bounded and materialize the full target.
    return { targetBytes, changedBytes: targetBytes, requiresFullCheckout: true };
  }
  if (diff.termination !== "exit" || diff.code !== 0) {
    throw createGitCommandError("git diff-tree", diff);
  }
  const { after, checkoutAttributesChanged } = parseCheckoutDiff(diff.stdout);
  // read-tree does not rewrite unchanged paths when attributes change.
  if (checkoutAttributesChanged) {
    return { targetBytes, changedBytes: targetBytes, requiresFullCheckout: true };
  }
  const sizes = await readCheckoutBlobSizes(repoRoot, after);
  if (!sizes) {
    throw new Error(
      "Cannot estimate worktree overlay size; inspect the repository diff and retry.",
    );
  }
  return {
    targetBytes,
    changedBytes: sizes.reduce((bytes, size) => bytes + size, 0),
    requiresFullCheckout: false,
  };
}

function readCheckoutDiff(repoRoot: string, base: string, target: string) {
  return runGitBuffered(
    repoRoot,
    [
      "diff-tree",
      "--no-commit-id",
      "--raw",
      "-z",
      "--no-renames",
      "--no-abbrev",
      "-r",
      base,
      target,
      "--",
    ],
    { env: { GIT_NO_LAZY_FETCH: "1" } },
  );
}

function parseCheckoutDiff(output: Buffer) {
  const changes = output.toString("utf8").split("\0");
  if (changes.at(-1) !== "" || changes.length % 2 !== 1) {
    throw new Error(
      "Cannot estimate worktree overlay size; inspect the repository diff and retry.",
    );
  }
  const before: string[] = [];
  const after: string[] = [];
  let checkoutAttributesChanged = false;
  for (let offset = 0; offset < changes.length - 1; offset += 2) {
    // Count every changed path, even when multiple paths share a blob.
    const metadata = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]+) ([a-f0-9]+) [AMDT]$/u.exec(
      changes[offset]!,
    );
    if (!metadata || changes[offset + 1] === undefined) {
      throw new Error(
        "Cannot estimate worktree overlay size; inspect the repository diff and retry.",
      );
    }
    const changedPath = changes[offset + 1]!;
    checkoutAttributesChanged ||=
      changedPath === ".gitattributes" || changedPath.endsWith("/.gitattributes");
    if (metadata[1] !== "000000" && metadata[1] !== "160000") {
      before.push(metadata[3]!);
    }
    if (metadata[2] !== "000000" && metadata[2] !== "160000") {
      after.push(metadata[4]!);
    }
  }
  return { before, after, checkoutAttributesChanged };
}

async function readCheckoutBlobSizes(repoRoot: string, blobs: string[]) {
  if (blobs.length === 0) {
    return [];
  }
  const result = await runGitBuffered(
    repoRoot,
    ["cat-file", "--batch-check=%(objecttype) %(objectsize)"],
    {
      input: Buffer.from(`${blobs.join("\n")}\n`),
      env: { GIT_NO_LAZY_FETCH: "1" },
    },
  );
  if (unavailableCheckoutSize(result)) {
    return undefined;
  }
  if (result.termination !== "exit" || result.code !== 0) {
    throw createGitCommandError("git cat-file", result);
  }
  const sizes = result.stdout.toString("utf8").trimEnd().split("\n");
  if (sizes.length !== blobs.length || sizes.some((size) => !size.startsWith("blob "))) {
    return undefined;
  }
  return sizes.map((size) => allocatedBlobBytes(size.slice(5)));
}

function unavailableCheckoutSize(result: Awaited<ReturnType<typeof runGitBuffered>>) {
  return (
    result.termination === "output-limit" || (result.termination === "exit" && result.code === 128)
  );
}

async function advanceCheckoutSize(
  repoRoot: string,
  previous: CheckoutSizeFact,
  commit: string,
): Promise<CheckoutSize | undefined> {
  // The worker retains totals, not old objects. Collected history falls back to
  // sizing the hydrated target; it must never fetch history just to reuse a total.
  const diff = await readCheckoutDiff(repoRoot, previous.commit, commit);
  if (unavailableCheckoutSize(diff)) {
    return undefined;
  }
  if (diff.termination !== "exit" || diff.code !== 0) {
    throw createGitCommandError("git diff-tree", diff);
  }
  const { before, after, checkoutAttributesChanged } = parseCheckoutDiff(diff.stdout);
  const sizes = await readCheckoutBlobSizes(repoRoot, [...before, ...after]);
  if (!sizes) {
    return undefined;
  }
  let bytes = previous.bytes;
  let changedBytes = 0;
  for (const [index, size] of sizes.entries()) {
    if (index < before.length) {
      bytes -= size;
    } else {
      bytes += size;
      changedBytes += size;
    }
  }
  return {
    bytes,
    transition: {
      base: previous.commit,
      changedBytes,
      requiresFullCheckout: checkoutAttributesChanged,
    },
  };
}

/** Measure without following links; unreadable trees must never be counted as empty. */
export async function measureDirectoryTreeBytes(root: string): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isMissingPathError(error)) {
      return 0;
    }
    throw error;
  }
  let total = 0;
  for (const entry of entries) {
    if (entry.name === ".git") {
      continue;
    }
    const child = path.join(root, entry.name);
    if (entry.isDirectory()) {
      total += await measureDirectoryTreeBytes(child);
    } else {
      total += (await rawPathStat(child))?.size ?? 0;
    }
  }
  return total;
}
