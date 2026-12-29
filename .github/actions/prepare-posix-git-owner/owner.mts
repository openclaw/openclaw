import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { runManagedCommand, signalExitCode } from "../../../scripts/lib/managed-child-process.mts";

const slash = Buffer.from("/");
const lockSuffix = Buffer.from(".lock");
const checkoutAdmission =
  "--checkout-git requires a Git subcommand and exclusive access to standalone, physical Git metadata. Use plain --git for shared or redirected metadata.";

function collectLocks(directory: Buffer, locks: Map<string, Buffer | undefined>) {
  for (const entry of readdirSync(directory, { encoding: "buffer", withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      throw new Error("Git metadata contains a symbolic link");
    }
    const path = Buffer.concat([directory, slash, entry.name]);
    if (entry.name.subarray(-lockSuffix.length).equals(lockSuffix)) {
      locks.set(path.toString("hex"), entry.isFile() ? path : undefined);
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
  const locks = new Map<string, Buffer | undefined>();
  collectLocks(Buffer.from(directory), locks);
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
  console.error(checkoutAdmission);
  process.exitCode = 125;
} else {
  let cancellationCode: number | undefined;
  let before: ReturnType<typeof checkoutLocks> | undefined;
  try {
    before = checkout ? checkoutLocks() : undefined;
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
      // The caller owns the checkout through settlement. Git's lock names carry no writer identity.
      const after = checkoutLocks();
      if (after.dev !== before.dev || after.ino !== before.ino) {
        throw new Error("Checkout Git metadata was replaced");
      }
      for (const [key, path] of after.locks) {
        if (path && !before.locks.has(key)) {
          unlinkSync(path);
        }
      }
    }
    process.exitCode = status;
  } catch {
    // Git arguments and nested error details can contain credentials.
    if (checkout) {
      console.error(
        before ? "Could not start Git or verify checkout-lock cleanup." : checkoutAdmission,
      );
    } else {
      console.error("Could not start Git or complete its process-tree cleanup cleanly.");
    }
    process.exitCode = 125;
  }
}
