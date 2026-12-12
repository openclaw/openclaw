import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { bindCommandStdinFile } from "../process/command-stdin-file.js";
import {
  hasCommandProcessCleanupError,
  readCommandProcessFailure,
} from "../process/exec-result.js";
import { isAbortError } from "./abort-signal.js";
import { tryReadDiskSpace } from "./disk-space.js";
import { ignoreMissingPath } from "./errno.js";
import { openLocalFileSafely, type OpenResult } from "./fs-safe.js";
import { assertCompleteGitCommand } from "./update-git-metadata.js";
import { isFailedUpdateStep } from "./update-run-step.js";
import { reportUpdateStepCompletion, runStep } from "./update-runner-command.js";
import { resolveGitNoLazyFetchArgs } from "./update-runner-git-commands.js";
import { classifyPartialCloneGitFailure } from "./update-runner-git-target.js";
import type { RunStepOptions } from "./update-runner-types.js";
import type { UpdateStepResult } from "./update-step-result.js";

const LARGE_CANDIDATE_PACK_WARNING_BYTES = 256 * 1024 * 1024;
const MAX_TRANSFER_INPUT_BYTES = 256 * 1024 * 1024;

export type GitCandidateTransferKeep = { hash: string; message: string };

function reportStep(step: RunStepOptions, result: UpdateStepResult, cleanup = false) {
  step.results?.push(result);
  return reportUpdateStepCompletion(step.progress, {
    ...result,
    index: cleanup ? 0 : step.stepIndex,
    total: cleanup ? 0 : step.totalSteps,
  });
}

async function recordStagingFailure(
  step: RunStepOptions,
  name: string,
  command: string,
  message: string,
  durationMs = 0,
): Promise<undefined> {
  const failure: UpdateStepResult = {
    name,
    command,
    cwd: step.cwd,
    durationMs,
    exitCode: 1,
    stderrTail: message,
  };
  await reportStep(step, failure);
  return undefined;
}

/** Prepare a self-contained pack before admission can stop the serving gateway. */
export async function prepareGitCandidateTransfer(params: {
  candidateSha: string;
  beforeSha: string | null;
  installedRoot: string;
  installedRunCommand: RunStepOptions["runCommand"];
  upstreamRef?: string;
  additionalObjectRoots?: readonly string[];
  step: RunStepOptions;
  probeTimeoutMs: number;
}) {
  const { candidateSha, beforeSha, installedRoot, installedRunCommand, upstreamRef, step } = params;
  const runGit = async (
    name: string,
    args: string[],
    input?: string,
    root = step.cwd,
    budget: { timeoutMs?: number } = { timeoutMs: params.probeTimeoutMs },
  ) => {
    let stdout = "";
    const result = await runStep({
      ...step,
      timeoutMs: budget.timeoutMs,
      name,
      cwd: root,
      argv: ["git", "-C", root, ...args],
      runCommand: async (argv, options) => {
        // Transfer inputs must never be silently truncated by diagnostic capture.
        const rawCommandResult = await step.runCommand(argv, {
          ...options,
          input,
          maxOutputBytes: { stdout: MAX_TRANSFER_INPUT_BYTES },
          terminateOnOutputLimit: true,
        });
        const commandResult = await classifyPartialCloneGitFailure({
          result: rawCommandResult,
          root: installedRoot,
          runCommand: installedRunCommand,
          timeoutMs: params.probeTimeoutMs,
        });
        stdout = commandResult.stdout;
        // Object inventories are transfer input, not operator diagnostics.
        return args.includes("rev-list") || args.includes("cat-file")
          ? { ...commandResult, stdout: "" }
          : commandResult;
      },
    });
    // A process may exit zero after handling the output-limit termination signal.
    // Its captured object list is still incomplete and must never be admitted.
    return !isFailedUpdateStep(result) && !result.signal ? stdout.trim() : undefined;
  };
  const upstreamSha = upstreamRef
    ? await runGit("git-pin-update-upstream", ["rev-parse", upstreamRef])
    : undefined;
  if (upstreamRef && !upstreamSha) {
    return undefined;
  }
  // New history must be complete before importing a non-promisor pack. The
  // retained boundary excludes old promises; only the private source hydrates.
  const objects = await runGit(
    "git-update-history",
    [
      "rev-list",
      "--objects",
      "--no-object-names",
      candidateSha,
      ...(upstreamSha ? [upstreamSha] : []),
      ...(beforeSha ? [`^${beforeSha}`] : []),
      ...(params.additionalObjectRoots?.length ? ["--stdin"] : []),
    ],
    params.additionalObjectRoots?.length
      ? `${params.additionalObjectRoots.join("\n")}\n`
      : undefined,
  );
  // An older/divergent target may reuse blobs omitted from the installed partial
  // clone. Include its entire tree separately, even when no new commits exist.
  const tree = await runGit("git-update-tree", [
    "rev-list",
    "--objects",
    "--no-object-names",
    `${candidateSha}^{tree}`,
  ]);
  if (objects === undefined || tree === undefined) {
    return undefined;
  }
  const retained = new Set<string>();
  // Capability probing is read-only. Older Git safely transfers the full
  // candidate instead of risking a lazy fetch while checking installed objects.
  const noLazyFetchArgs = beforeSha
    ? await resolveGitNoLazyFetchArgs(step.runCommand, {
        cwd: installedRoot,
        timeoutMs: params.probeTimeoutMs,
      })
    : [];
  if (noLazyFetchArgs.length) {
    const beforeTree = await runGit("git-retained-tree", [
      "rev-list",
      "--objects",
      "--no-object-names",
      `${beforeSha}^{tree}`,
    ]);
    if (beforeTree === undefined) {
      return undefined;
    }
    const local = await runGit(
      "git-retained-object-availability",
      [...noLazyFetchArgs, "cat-file", "--batch-check=%(objectname) %(objecttype)"],
      `${beforeTree}\n`,
      installedRoot,
    );
    if (local === undefined) {
      return undefined;
    }
    const invalidInventory = () =>
      recordStagingFailure(
        { ...step, cwd: installedRoot },
        "git-retained-object-inventory",
        "verify retained Git object availability",
        "Incomplete retained Git object availability inventory",
      );
    const pending = new Set(beforeTree.split("\n"));
    for (const line of local.split("\n")) {
      const [oid, type, ...extra] = line.split(" ");
      if (
        !oid ||
        !type ||
        extra.length ||
        !pending.delete(oid) ||
        !["blob", "tree", "missing"].includes(type)
      ) {
        return await invalidInventory();
      }
      if (type !== "missing") {
        retained.add(oid);
      }
    }
    if (pending.size) {
      return await invalidInventory();
    }
  }
  // Only physically available retained-HEAD objects are safe to borrow. Objects
  // left unreferenced by an earlier failed update can disappear during repack.
  const input = [
    ...new Set([
      ...`${objects}\n${tree}`.split("\n").filter(Boolean),
      // Preserve direct annotated objects without hydrating nonselected historical trees.
      ...(params.additionalObjectRoots ?? []),
    ]),
  ]
    .filter((oid) => !retained.has(oid))
    .map((oid) => `${oid}\n`)
    .join("");
  const prefix = path.join(step.cwd, "update-candidate");
  // Explicit objects and file output produce a non-thin pack: no excluded delta
  // base can trigger a lazy network fetch when the installed Git imports it.
  // A configured packSizeLimit also needs clearing to guarantee a single pack.
  const hash = await runGit(
    "git-pack-update",
    ["-c", "pack.packSizeLimit=0", "pack-objects", "--max-pack-size=0", prefix],
    input,
    step.cwd,
    { timeoutMs: step.timeoutMs },
  );
  if (!hash) {
    return undefined;
  }
  await using stagedPack = new AsyncDisposableStack();
  let pack: OpenResult;
  const packPath = `${prefix}-${hash}.pack`;
  const readStarted = Date.now();
  let requiredBytes: number;
  try {
    // Pin the staged file before admission; Git reads this descriptor directly
    // instead of retaining and copying the entire pack through JavaScript.
    pack = stagedPack.use(await openLocalFileSafely({ filePath: packPath }));
    requiredBytes = pack.stat.size + (await fs.stat(`${prefix}-${hash}.idx`)).size;
  } catch (error) {
    return await recordStagingFailure(
      step,
      "git-update-pack-read",
      `read update pack ${packPath}`,
      `Cannot stage the Git update pack: ${String(error)}`,
      Date.now() - readStarted,
    );
  }
  const objectDirectory = await runGit(
    "git update object directory",
    ["rev-parse", "--path-format=absolute", "--git-path", "objects"],
    undefined,
    installedRoot,
  );
  if (!objectDirectory) {
    return undefined;
  }
  // Objects must live on this volume; the state snapshot allocator still owns
  // choosing among temporary volumes for the separate rollback snapshot.
  const capacity = tryReadDiskSpace(objectDirectory);
  if (capacity && capacity.availableBytes < requiredBytes) {
    const reason = "snapshot-capacity-insufficient" as const;
    const message = `${reason}: Git update pack and index need ${requiredBytes} bytes in ${objectDirectory}; ${capacity.availableBytes} bytes available. Free space on this volume and retry; the installed checkout is unchanged.`;
    await recordStagingFailure(
      step,
      "git update pack capacity",
      "measure Git update pack capacity",
      message,
      Date.now() - readStarted,
    );
    return { status: "error" as const, reason, message };
  }
  const warnings: string[] = [];
  if (pack.stat.size > LARGE_CANDIDATE_PACK_WARNING_BYTES) {
    warnings.push(
      `Large Git update pack: ${pack.stat.size} bytes; importing from disk without buffering it in memory.`,
    );
  }
  if (!capacity) {
    warnings.push("Git object-volume free space could not be measured; continuing the update.");
  }
  const measured: UpdateStepResult = {
    name: "git update pack capacity",
    command: "measure Git update pack capacity",
    cwd: installedRoot,
    durationMs: Date.now() - readStarted,
    exitCode: 0,
    stdoutTail: `Git update pack and index: ${requiredBytes} bytes; ${capacity ? `${capacity.availableBytes} bytes available` : "free space unknown"} in ${objectDirectory}.`,
    ...(warnings.length ? { warnings } : {}),
  };
  await reportStep(step, measured);
  const keepMessage = `openclaw-update-${randomUUID()}`;
  const retainedPack = stagedPack.move();
  return {
    status: "ok" as const,
    keep: { hash, message: keepMessage },
    [Symbol.asyncDispose]: () => retainedPack[Symbol.asyncDispose](),
    async importInto(target: RunStepOptions): Promise<boolean> {
      const imported = await runStep({
        ...target,
        // Repack may run before checkout makes the candidate reachable. Keep its
        // pack until activation/rollback finishes, including source publication.
        argv: ["git", "-C", target.cwd, "index-pack", "--stdin", `--keep=${keepMessage}`],
        runCommand: (argv, options) =>
          target.runCommand(argv, { ...options, stdinFile: bindCommandStdinFile(pack) }),
      });
      if (isFailedUpdateStep(imported)) {
        return false;
      }
      if (!upstreamRef || !upstreamSha) {
        return true;
      }
      const tracked = await runStep({
        ...target,
        name: "git-import-admitted-upstream",
        argv: ["git", "-C", target.cwd, "update-ref", upstreamRef, upstreamSha],
      });
      return !isFailedUpdateStep(tracked);
    },
    cleanup: (target: RunStepOptions) =>
      releaseGitCandidateTransferKeep({
        keep: { hash, message: keepMessage },
        target,
        probeTimeoutMs: params.probeTimeoutMs,
      }),
  };
}

/** The imported pack outlives private inspection until its admitted refs are published. */
export async function releaseGitCandidateTransferKeep(params: {
  keep: GitCandidateTransferKeep;
  target: RunStepOptions;
  probeTimeoutMs: number;
}): Promise<void> {
  const { keep, target } = params;
  try {
    // Resolve at cleanup time: publication may have moved the installed repo.
    const location = await target.runCommand(
      [
        "git",
        "-C",
        target.cwd,
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        `objects/pack/pack-${keep.hash}.keep`,
      ],
      { cwd: target.cwd, timeoutMs: params.probeTimeoutMs },
    );
    assertCompleteGitCommand(location);
    if (location.code !== 0) {
      throw new Error("Cannot locate the retained Git update pack");
    }
    const keepPath = location.stdout.trim();
    const message = await fs.readFile(keepPath, "utf8").catch(ignoreMissingPath);
    // index-pack never overwrites an existing keep file. Do not remove one
    // created by another updater or operator, even for an identical pack.
    if (message === `${keep.message}\n`) {
      await fs.unlink(keepPath);
    }
  } catch (error) {
    if (
      hasCommandProcessCleanupError(error) ||
      isAbortError(error) ||
      readCommandProcessFailure(error)?.termination === "signal"
    ) {
      throw error;
    }
    const warning: UpdateStepResult = {
      name: "git-update-pack-cleanup",
      command: "release retained Git update pack",
      cwd: target.cwd,
      durationMs: 0,
      exitCode: 1,
      stderrTail: String(error),
      advisory: {
        kind: "recoverable-maintenance",
        message: `Git update pack could not be removed: ${String(error)}`,
      },
    };
    await reportStep(target, warning, true);
  }
}
