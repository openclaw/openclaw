import { runManagedCommand } from "../../../scripts/lib/managed-child-process.mts";

const [mode, seconds, ...args] = process.argv.slice(2);
const timeoutMs = Number(seconds) * 1_000;
if (
  process.platform === "win32" ||
  mode !== "--git" ||
  !seconds?.trim() ||
  !Number.isFinite(timeoutMs) ||
  timeoutMs < 0 ||
  timeoutMs > 2 ** 31 - 1
) {
  console.error("usage on POSIX: node owner.mts --git <timeout-seconds> [git arguments...]");
  process.exitCode = 125;
} else {
  try {
    // Load the staged lifetime owner even when Node starts without a preload.
    await import("../../../scripts/pr-lib/dependency-lifetime-inherit.cjs");
    process.exitCode = await runManagedCommand({
      bin: "git",
      args: ["-C", process.cwd(), ...args],
      stdio: ["ignore", "inherit", "inherit"],
      requireProcessTreeExit: true,
      timeoutForceKillOnLeaderExit: true,
      timeoutMs: timeoutMs || undefined,
    });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ETIMEDOUT") {
      process.exitCode = 124;
    } else {
      // Git arguments and nested error details can contain credentials.
      console.error("Could not start Git or complete its process-tree cleanup cleanly.");
      process.exitCode = 125;
    }
  }
}
