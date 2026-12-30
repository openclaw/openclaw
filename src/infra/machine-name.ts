import os from "node:os";
import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { runExec } from "../process/exec.js";

let cachedPromise: Promise<string> | null = null;

async function tryScutil(key: "ComputerName" | "LocalHostName") {
  try {
    const { stdout } = await runExec("/usr/sbin/scutil", ["--get", key], {
      logOutput: false,
      timeoutMs: resolveTimeoutMs("infra.machine-name.try-scutil", 1000),
    });
    return normalizeNullableString(stdout);
  } catch {
    return null;
  }
}

function fallbackHostName() {
  const trimmed = normalizeNullableString(os.hostname()) ?? "";
  return trimmed.replace(/\.local$/i, "") || "openclaw";
}

export async function getMachineDisplayName(): Promise<string> {
  if (cachedPromise) {
    return cachedPromise;
  }
  cachedPromise = (async () => {
    if (process.env.VITEST || process.env.NODE_ENV === "test") {
      return fallbackHostName();
    }
    if (process.platform === "darwin") {
      return (
        (await tryScutil("ComputerName")) ??
        (await tryScutil("LocalHostName")) ??
        fallbackHostName()
      );
    }
    return fallbackHostName();
  })();
  return cachedPromise;
}
