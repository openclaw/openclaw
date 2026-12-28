import fs from "node:fs";
import path from "node:path";
import { sha256HexPrefixCore } from "../infra/crypto-digest.js";
import { tryReadDiskSpace } from "../infra/disk-space.js";
import {
  resolveIdentityPathViaExistingAncestor,
  resolveIdentityPathViaExistingAncestorSync,
} from "../infra/path-existence.js";
import { normalizeWindowsPathPreservingCase } from "../infra/path-guards.js";
import { createPluginSourceValidationError } from "./plugin-instance-error.js";

export const PLUGIN_SOURCE_CAPTURE_PREFIX = "openclaw-plugin-build-";
const compactBuildPrefix = "b";
// Win32 realpath preserves the spelling of pre-existing state directories.
const stateParent = String.raw`tmp[/\\]plugin-captures`.replace(
  /[a-z]/gu,
  (letter) => `[${letter}${letter.toUpperCase()}]`,
);
const stateInstance = String.raw`${stateParent}[/\\][0-9a-z]{25}`;
const compactStateInstance = new RegExp(String.raw`[/\\]${stateInstance}$`, "u");
const tempInstance = String.raw`openclaw-plugin-captures-[0-9a-f]{32}-[a-zA-Z0-9]{6}`;
const compactPreparationPath = String.raw`[/\\](?:${stateInstance}[/\\]c|${tempInstance}[/\\]captures)[/\\]p[a-zA-Z0-9]{6}`;
const compactPreparationDirectory = new RegExp(`${compactPreparationPath}$`, "u");
const compactBuildPath = String.raw`${compactPreparationPath}[/\\]${compactBuildPrefix}[a-zA-Z0-9]{6}`;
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
  directory: string,
  purpose?: "module-preparation",
  platform = process.platform,
): string {
  return purpose === "module-preparation" &&
    platform === "win32" &&
    compactPreparationDirectory.test(directory)
    ? compactBuildPrefix
    : PLUGIN_SOURCE_CAPTURE_PREFIX;
}

export const PLUGIN_SOURCE_SNAPSHOT_PREFIX = "snapshot-v1-";
export const PLUGIN_SOURCE_SNAPSHOT_STAGING_PREFIX = `${PLUGIN_SOURCE_SNAPSHOT_PREFIX}staging-`;

export function resolvePluginSourceCapturesDirectory(stateDir: string): string {
  return path.join(stateDir, "tmp", "plugin-captures");
}

// Token and directory identity govern reclamation. The spelling only selects
// the contents directory within the already admitted generation.
export function resolvePluginCaptureContentsDirectory(root: string): string {
  return path.join(root, compactStateInstance.test(root) ? "c" : "captures");
}

export function compactPluginGenerationId(uuid: string): string {
  // Keep every UUID bit in an alphabet that is unique on case-insensitive volumes.
  return BigInt("0x" + uuid.replaceAll("-", ""))
    .toString(36)
    .padStart(25, "0");
}

export function resolvePluginSourceCaptureFallbackPrefix(stateDir: string): string {
  const identity = resolveIdentityPathViaExistingAncestorSync(stateDir);
  return `openclaw-plugin-captures-${sha256HexPrefixCore(identity, 32)}-`;
}

export async function resolvePluginSourceCaptureFallbackPrefixAsync(
  stateDir: string,
): Promise<string> {
  const identity = await resolveIdentityPathViaExistingAncestor(stateDir);
  return `openclaw-plugin-captures-${sha256HexPrefixCore(identity, 32)}-`;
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
