import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDiagnosticProcessEnv } from "./process-env.ts";
import {
  readWindowsProcessStartTimeSync,
  WINDOWS_PROCESS_START_TIMEOUT_MS,
} from "./windows-process-start.ts";

let identity: typeof import("@openclaw/proc-safe/identity") | undefined;

/** The handoff build alone owns this loader beside its staged native package. */
export function loadFreeBsdProcessIdentityNative(): typeof import("@openclaw/proc-safe/identity") {
  // SAFETY: This adds only an optional unknown field; every defined value is rejected.
  if ((process as NodeJS.Process & { resourcesPath?: unknown }).resourcesPath !== undefined) {
    throw new Error("Managed handoff cannot use an external FreeBSD native resource path");
  }
  if (identity) {
    return identity;
  }
  const entry = fileURLToPath(
    new URL("./node_modules/@openclaw/proc-safe/dist/identity.js", import.meta.url),
  );
  const require = createRequire(entry);
  const platformName = `@openclaw/proc-safe-freebsd-${process.arch}`;
  const nativeEntry = path.resolve(
    path.dirname(entry),
    "../..",
    `proc-safe-freebsd-${process.arch}`,
    "proc-safe-native.node",
  );
  // A missing private addon must never fall through to an ancestor or NODE_PATH.
  if (
    require.resolve(platformName) !== nativeEntry ||
    fs.realpathSync(nativeEntry) !== nativeEntry
  ) {
    throw new Error("Managed handoff cannot use an external FreeBSD native runtime");
  }
  // SAFETY: Staging validates this public entry and its private platform addon.
  return (identity = require(entry) as typeof import("@openclaw/proc-safe/identity"));
}

/** A short-lived reader releases the staged DLL before the helper cleans up. */
export function readStagedWindowsProcessBirth(
  pid: number,
  env: NodeJS.ProcessEnv,
): number | "dead" | null {
  const deadline = performance.now() + WINDOWS_PROCESS_START_TIMEOUT_MS;
  const addon = fileURLToPath(new URL("./proc-safe-native.node", import.meta.url));
  try {
    if (fs.realpathSync(addon) === addon) {
      const remainingMs = Math.ceil(deadline - performance.now());
      if (remainingMs <= 0) {
        return null;
      }
      const result = spawnSync(
        process.execPath,
        [
          ...(process.versions.bun ? ["--no-install"] : []),
          "-e",
          'const p = require(process.argv[1]).readProcessIdentity(Number(process.argv[2])); process.stdout.write(p && !p.exited ? String(Math.floor(p.startTimeMicros / 1000)) : "dead")',
          addon,
          String(pid),
        ],
        {
          env: resolveDiagnosticProcessEnv(env, "win32"),
          encoding: "utf8",
          timeout: remainingMs,
          windowsHide: true,
        },
      );
      if (result.status === 0 && !result.error) {
        if (result.stdout === "dead") {
          return "dead";
        }
        const start = Number(result.stdout);
        if (Number.isSafeInteger(start) && start > 0) {
          return start;
        }
      }
    }
  } catch {
    // A stage without native support retains its deadline-bounded command fallback.
  }
  return readWindowsProcessStartTimeSync(pid, Math.max(0, deadline - performance.now()), env);
}
