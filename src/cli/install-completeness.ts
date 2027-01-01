import type { FsSafeNativeStatus } from "@openclaw/fs-safe/config";
import { expectedCliError } from "./expected-cli-error.js";

// macOS needs fs-safe for private file creation. Probe from the dependency
// owner so a nested repair works and a disabled helper stays disabled.
export async function npxSetupHint(
  moduleUrl: string,
  observed?: FsSafeNativeStatus,
): Promise<string | undefined> {
  if (process.platform !== "darwin" || process.versions.bun) {
    return undefined;
  }
  // npm exec keys the cache by package spec, so upgrading Node can reuse an
  // incomplete copy. Only print npm's key, never interpolate a local path.
  const key = /\/_npx\/([a-f0-9]{16})\/node_modules\/openclaw\/dist\//u.exec(moduleUrl)?.[1];
  if (!key) {
    return undefined;
  }
  let status = observed;
  if (!status) {
    const { getFsSafeNativeStatus } = await import("@openclaw/fs-safe/config");
    status = await getFsSafeNativeStatus({ probe: true });
  }
  if (status.reason !== "package-missing" || !status.packageName) {
    return undefined;
  }
  return [
    `This npx copy of OpenClaw is missing ${status.packageName}, which macOS needs to create private files.`,
    "npm may have cached it under an older Node version or skipped optional packages.",
    "With npm 11.2 or newer, remove just this cached copy.",
    "If you set --cache or npm_config_cache for npx, use the same setting for this command.",
    `  npm cache npx rm ${key}`,
    "Then rerun your original npx command on a supported Node version with optional packages enabled.",
  ].join("\n");
}

export async function assertNpxSetupReady(moduleUrl: string): Promise<void> {
  const hint = await npxSetupHint(moduleUrl);
  if (hint) {
    throw expectedCliError(hint);
  }
}
