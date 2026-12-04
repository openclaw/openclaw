import fs from "node:fs/promises";
import path from "node:path";
import {
  assertGlobalUpdateOwner,
  ensureGitCheckout,
  resolveGitInstallDir,
} from "../cli/update-cli/shared.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { withInstallWorkspace } from "../infra/install-source-utils.js";
import type { DevUpdateTarget } from "../infra/update-dev-target.js";
import { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import { describeUnsupportedGit } from "../infra/update-runner-git-commands.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import { VERSION } from "../version.js";
import { checkUpdateInstallationSlot } from "./installation-identity.js";
import { captureServingRelease } from "./serving-release.js";
import { resolvePrefix, type Trial } from "./store.js";
import { gitTargetSupportsReleaseUpdates, isForwardDevSwitch, resolveTarget } from "./target.js";

/** Both installers consume the chosen revision, never a second resolution of a moving branch. */
export async function resolveFirstDevSwitch(params: {
  runningRoot: string;
  devTarget?: DevUpdateTarget;
  trial: Trial | null;
  timeoutMs: number;
}) {
  const deadline = Date.now() + params.timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  await checkUpdateInstallationSlot(params.runningRoot);
  const serving = await captureServingRelease({
    runningRoot: params.runningRoot,
    runningVersion: VERSION,
    prefix: resolvePrefix(),
    trial: params.trial,
    env: process.env,
  });
  const dir = resolveGitInstallDir();
  await assertGlobalUpdateOwner({ root: dir, installKind: "git", timeoutMs: remaining() });
  const unsupported = await describeUnsupportedGit(runCommandWithTimeout, {
    cwd: params.runningRoot,
    timeoutMs: remaining(),
  });
  if (unsupported) {
    throw new UpdatePreMutationError("git-version-unsupported", unsupported);
  }
  const checkout = await ensureGitCheckout({ dir, timeoutMs: remaining() });
  if (checkout.step && checkout.step.exitCode !== 0) {
    throw new UpdatePreMutationError(
      "git-clone-failed",
      checkout.step.stderrTail ||
        "Could not clone the OpenClaw checkout. The current version is still running.",
    );
  }
  const target = await withInstallWorkspace("openclaw-dev-target-", async (staging) => {
    try {
      const selected = await resolveTarget({
        kind: "git",
        checkout: checkout.checkoutDir,
        channel: "dev",
        devTarget: params.devTarget,
        staging,
        onReplaySkipped: async (message) => defaultRuntime.error(message),
        timeoutMs: remaining(),
      });
      if (selected.kind !== "git") {
        throw new Error("Expected a Git update target.");
      }
      return { ...selected, replayedRoot: undefined };
    } finally {
      // A replay creates a private commit. Keep its SHA, not its temporary worktree.
      const worktree = path.join(staging, "openclaw");
      if (await fs.stat(worktree).catch(ignoreMissingPath)) {
        const removed = await runCommandWithTimeout(
          ["git", "-C", checkout.checkoutDir, "worktree", "remove", "--force", "--force", worktree],
          { timeoutMs: 30_000, killProcessTree: true },
        );
        if (removed.code !== 0 || removed.killed || removed.signal) {
          defaultRuntime.error(
            `Warning: could not remove the temporary Git worktree ${worktree}: ${removed.stderr.trim()}`,
          );
        }
      }
    }
  });
  const forward =
    (await isForwardDevSwitch(target, serving, remaining())) &&
    (await gitTargetSupportsReleaseUpdates(target.checkout, target.sha, remaining()));
  return { target, serving, forward };
}
