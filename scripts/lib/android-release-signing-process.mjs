import { execFileSync } from "node:child_process";

function resolveTimeoutMs(key, fallbackMs) {
  if (!process.env.OPENCLAW_TIMEOUTS) {
    return fallbackMs;
  }
  try {
    const values = JSON.parse(process.env.OPENCLAW_TIMEOUTS);
    const value =
      values && typeof values === "object" && !Array.isArray(values) && Object.hasOwn(values, key)
        ? values[key]
        : undefined;
    return Number.isSafeInteger(value) && value > 0 && value <= 2_147_000_000 ? value : fallbackMs;
  } catch {
    return fallbackMs;
  }
}

export function runAndroidSigningCommandSync(command, args, options = {}) {
  const timeoutMs =
    options.timeoutMs ?? resolveTimeoutMs("release.android-signing-command", 120_000);
  try {
    return execFileSync(command, args, {
      cwd: options.cwd,
      encoding: options.encoding,
      env: options.env,
      killSignal: "SIGKILL",
      stdio: options.stdio,
      timeout: timeoutMs,
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ETIMEDOUT") {
      throw new Error(
        `Android release signing command timed out after ${timeoutMs}ms: ${command}`,
        { cause: error },
      );
    }
    throw error;
  }
}
