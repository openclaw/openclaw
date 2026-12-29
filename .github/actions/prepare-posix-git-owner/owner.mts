import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { runManagedCommand, signalExitCode } from "../../../scripts/lib/managed-child-process.mts";

function collectLocks(directory: string, locks: Map<string, boolean>) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.name.endsWith(".lock")) {
      locks.set(path, entry.isFile());
    }
    if (entry.isDirectory()) {
      collectLocks(path, locks);
    }
  }
}

function checkoutLocks() {
  const directory = join(process.cwd(), ".git");
  const metadata = lstatSync(directory, { bigint: true });
  if (
    !metadata.isDirectory() ||
    lstatSync(join(directory, "commondir"), { throwIfNoEntry: false }) ||
    lstatSync(join(directory, "worktrees"), { throwIfNoEntry: false })
  ) {
    throw new Error("Git metadata must belong to a standalone checkout");
  }
  const locks = new Map<string, boolean>();
  collectLocks(directory, locks);
  return { dev: metadata.dev, ino: metadata.ino, locks };
}

const [mode, seconds, ...args] = process.argv.slice(2);
const checkout = mode === "--checkout-git";
const timeoutMs = Number(seconds) * 1_000;
if (
  process.platform === "win32" ||
  (!checkout && mode !== "--git") ||
  !seconds?.trim() ||
  !Number.isFinite(timeoutMs) ||
  timeoutMs < 0 ||
  timeoutMs > 2 ** 31 - 1
) {
  console.error(
    "usage on POSIX: node owner.mts <--git|--checkout-git> <timeout-seconds> [git arguments...]",
  );
  process.exitCode = 125;
} else if (
  checkout &&
  (!args[0] ||
    args[0].startsWith("-") ||
    [
      "GIT_DIR",
      "GIT_COMMON_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_NAMESPACE",
      "GIT_OBJECT_DIRECTORY",
    ].some((name) => Object.hasOwn(process.env, name)))
) {
  console.error(
    "--checkout-git requires a subcommand in an exclusive checkout without Git overrides.",
  );
  process.exitCode = 125;
} else {
  let cancellationCode: number | undefined;
  try {
    const before = checkout ? checkoutLocks() : undefined;
    // Load the staged lifetime owner even when Node starts without a preload.
    await import("../../../scripts/pr-lib/dependency-lifetime-inherit.cjs");
    const status = await runManagedCommand({
      bin: "git",
      args: ["-C", process.cwd(), ...args],
      stdio: ["ignore", "inherit", "inherit"],
      requireProcessTreeExit: "terminate-descendants",
      timeoutForceKillOnLeaderExit: true,
      timeoutMs: timeoutMs || undefined,
      onSignal(signal) {
        cancellationCode = signalExitCode(signal);
      },
    }).catch((error: unknown) => {
      if (!(error instanceof Error && "code" in error && error.code === "ETIMEDOUT")) {
        throw error;
      }
      // A cancelled job must not enter timeout fallback after the Git tree settles.
      return cancellationCode ?? 124;
    });
    if (before && status !== 0) {
      const after = checkoutLocks();
      if (after.dev !== before.dev || after.ino !== before.ino) {
        throw new Error("Checkout Git metadata was replaced");
      }
      for (const [path, regular] of after.locks) {
        if (regular && !before.locks.has(path)) {
          unlinkSync(path);
        }
      }
    }
    process.exitCode = status;
  } catch {
    // Git arguments and nested error details can contain credentials.
    console.error(
      checkout
        ? "Could not verify the exclusive Git checkout or clean up after Git."
        : "Could not start Git or complete its process-tree cleanup cleanly.",
    );
    process.exitCode = 125;
  }
}
