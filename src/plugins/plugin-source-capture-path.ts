import fs from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { readOwnerAndDacl } from "@openclaw/fs-safe/permissions";
import { sha256HexPrefixCore } from "../infra/crypto-digest.js";
import { tryReadDiskSpace } from "../infra/disk-space.js";
import {
  resolveIdentityPathViaExistingAncestor,
  resolveIdentityPathViaExistingAncestorSync,
} from "../infra/path-existence.js";
import { isPathStrictlyInside, normalizeWindowsPathPreservingCase } from "../infra/path-guards.js";
import { assertTrustedWindowsStagingAcl } from "../infra/windows-staging-acl.js";
import { createPluginSourceValidationError } from "./plugin-instance-error.js";

export const PLUGIN_SOURCE_CAPTURE_PREFIX = "openclaw-plugin-build-";
const compactBuildPrefix = "ocb-";
const compactBuildPath = String.raw`[/\\]captures[/\\]p-[a-zA-Z0-9]{6}[/\\]${compactBuildPrefix}[a-zA-Z0-9]{6}`;
const compactBuildDirectory = new RegExp(String.raw`${compactBuildPath}(?:[/\\]|$)`, "u");

// JSX loading and process diagnostics recognize the scoped leaf. A bare short name must
// never authorize cleanup of an unrelated legacy directory.
export const PLUGIN_SOURCE_BUILD_JSX_PATH = new RegExp(
  String.raw`(?:${PLUGIN_SOURCE_CAPTURE_PREFIX}[^/\\]+|${compactBuildPath})[/\\].*\.[cm]?[jt]sx$`,
  "u",
);

export function isCompactPluginSourceBuildPath(filename: string): boolean {
  return compactBuildDirectory.test(filename);
}

export function pluginSourceBuildDirectoryPrefix(
  purpose?: "module-preparation",
  platform = process.platform,
): string {
  return purpose === "module-preparation" && platform === "win32"
    ? compactBuildPrefix
    : PLUGIN_SOURCE_CAPTURE_PREFIX;
}

export const PLUGIN_SOURCE_SNAPSHOT_PREFIX = "snapshot-v1-";
export const PLUGIN_SOURCE_SNAPSHOT_STAGING_PREFIX = `${PLUGIN_SOURCE_SNAPSHOT_PREFIX}staging-`;

export function resolvePluginSourceCapturesDirectory(stateDir: string): string {
  return path.join(stateDir, "tmp", "plugin-captures");
}

function fallbackPrefixes(identity: string, platform: NodeJS.Platform): [string, ...string[]] {
  const stateKey = sha256HexPrefixCore(identity, 32);
  const standard = `openclaw-plugin-captures-${stateKey}-`;
  return platform === "win32" ? [standard, `ocpc-${stateKey}-`] : [standard];
}

export function resolvePluginSourceCaptureFallbackPrefixes(
  stateDir: string,
  platform = process.platform,
): [string, ...string[]] {
  return fallbackPrefixes(resolveIdentityPathViaExistingAncestorSync(stateDir), platform);
}

export function resolvePluginSourceCaptureFallbackPrefix(stateDir: string): string {
  return resolvePluginSourceCaptureFallbackPrefixes(stateDir)[0];
}

export async function resolvePluginSourceCaptureFallbackPrefixesAsync(
  stateDir: string,
): Promise<[string, ...string[]]> {
  return fallbackPrefixes(await resolveIdentityPathViaExistingAncestor(stateDir), process.platform);
}

export function resolveAccountPluginPreparationTempRoot(
  directory: string,
  accountHome = () => userInfo().homedir,
  inspect = readOwnerAndDacl,
): string | undefined {
  try {
    const candidate = fs.realpathSync.native(directory);
    const profile = fs.realpathSync.native(accountHome());
    if (!isPathStrictlyInside(profile, candidate)) {
      return undefined;
    }
    // A canonical profile descendant can still carry a shared DACL. Require private
    // inherited access at the destination and protect the path back to its account root.
    let current = candidate;
    while (isPathStrictlyInside(profile, current)) {
      assertTrustedWindowsStagingAcl(current, current === candidate, inspect(current));
      current = path.dirname(current);
    }
    assertTrustedWindowsStagingAcl(profile, false, inspect(profile));
    return candidate;
  } catch {
    return undefined;
  }
}

// Both placements receive the same package tree. Win32 tools may apply MAX_PATH to an
// ordinary image path; select the root giving every entry the most room. mkdtemp appends six.
export function prefersTemporaryPluginPreparationRoot(
  managedInstance: string,
  temporaryPrefix: string,
): boolean {
  return (
    normalizeWindowsPathPreservingCase(temporaryPrefix).length + 6 <
    normalizeWindowsPathPreservingCase(managedInstance).length
  );
}

export function isLegacyPluginSourceCaptureName(name: string): boolean {
  return (
    name.startsWith(PLUGIN_SOURCE_CAPTURE_PREFIX) || name.startsWith("openclaw-model-catalog-")
  );
}

export function assertPluginSourceCaptureDiskSpace(target: string): void {
  const disk = tryReadDiskSpace(target);
  if (disk && disk.availableBytes < 512 * 1024 * 1024) {
    throw createPluginSourceValidationError(
      `Plugin source capture refused: ${disk.availableBytes} bytes available at ${disk.checkedPath}; at least 512 MiB required. Free space on this volume and retry the plugin load.`,
    );
  }
}

export function mkdtempPluginCaptureSync(prefix: string): string {
  assertPluginSourceCaptureDiskSpace(path.dirname(prefix));
  if (process.platform !== "win32") {
    return fs.mkdtempSync(prefix);
  }
  return normalizeWindowsPathPreservingCase(
    fs.mkdtempSync(path.win32.toNamespacedPath(path.win32.resolve(prefix))),
  );
}
