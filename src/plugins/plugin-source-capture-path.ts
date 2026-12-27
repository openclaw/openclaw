import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { sha256HexPrefixCore } from "../infra/crypto-digest.js";
import { tryReadDiskSpace } from "../infra/disk-space.js";
import { ignoreMissingPath } from "../infra/errno.js";
import {
  resolveIdentityPathViaExistingAncestor,
  resolveIdentityPathViaExistingAncestorSync,
} from "../infra/path-existence.js";
import { isPathInside, normalizeWindowsPathPreservingCase } from "../infra/path-guards.js";
import { createPluginSourceValidationError } from "./plugin-instance-error.js";
import type { PluginSourceCaptureStorage } from "./plugin-instance-invocation.types.js";

export const PLUGIN_SOURCE_CAPTURE_PREFIX = "openclaw-plugin-build-";
const compactBuildPrefix = "b";
// Win32 realpath preserves the spelling of pre-existing state directories.
const stateInstance = String.raw`[tT][mM][pP][/\\][pP][gG][/\\][0-9a-z]{25}`;
const tempInstance = String.raw`openclaw-plugin-captures-[0-9a-f]{32}-[a-zA-Z0-9]{6}`;
const compactPreparationPath = String.raw`[/\\](?:${stateInstance}|${tempInstance})[/\\]captures[/\\]p[a-zA-Z0-9]{6}`;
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

export function resolvePluginGenerationDirectory(stateDir: string): string {
  return path.join(stateDir, "tmp", "pg");
}

// Compact preparation and durable native admissions write to distinct state-owned
// namespaces. Compare physical source paths to these outputs so a redirected
// sibling cannot exempt unrelated package inputs from inspection.
export function createPluginPreparationOutputSelector(
  managedRoot: string | undefined,
  storage: PluginSourceCaptureStorage,
  platform = process.platform,
) {
  const roots = new Set(managedRoot ? [managedRoot] : []);
  let ordinary =
    managedRoot &&
    platform === "win32" &&
    storage.placement === "state" &&
    path.basename(managedRoot).toLowerCase() === "pg"
      ? resolvePluginSourceCapturesDirectory(path.dirname(path.dirname(managedRoot)))
      : undefined;
  return (sourceDirectory: string) => {
    // A package outside state cannot walk this sibling. Its ACL must not gate
    // an unrelated JS package or discovery of a dependency elsewhere.
    if (ordinary && managedRoot && isPathInside(sourceDirectory, ordinary)) {
      const physicalState = fs.realpathSync.native(storage.stateDir);
      if (path.relative(resolvePluginGenerationDirectory(physicalState), managedRoot) === "") {
        const entry = fs.lstatSync(ordinary, { throwIfNoEntry: false });
        if (!entry || entry.isDirectory()) {
          roots.add(ordinary);
        }
      }
      ordinary = undefined;
    }
    return roots;
  };
}

export async function managedPluginCaptureRoots(
  stateDir: string,
  platform = process.platform,
  onFailure = (error: unknown) =>
    process.emitWarning(`Plugin generation cleanup deferred: ${String(error)}`),
): Promise<
  Array<{
    directory: string;
    admits?: (name: string) => boolean;
  }>
> {
  const ordinary = { directory: resolvePluginSourceCapturesDirectory(stateDir) };
  if (platform !== "win32") {
    return [ordinary];
  }
  const directory = resolvePluginGenerationDirectory(stateDir);
  try {
    const physical = await fsPromises.realpath(directory).catch(ignoreMissingPath);
    if (
      physical &&
      path.relative(
        resolvePluginGenerationDirectory(await fsPromises.realpath(stateDir)),
        physical,
      ) === ""
    ) {
      return [ordinary, { directory: physical, admits: (name) => /^[0-9a-z]{25}$/u.test(name) }];
    }
  } catch (error) {
    onFailure(error);
  }
  return [ordinary];
}

export function createPluginGenerationParent(stateDir: string): string {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  let physical = fs.realpathSync.native(stateDir);
  // Keep generation storage and its reclaimer beneath the selected physical state root.
  for (const name of ["tmp", "pg"]) {
    const directory = path.join(physical, name);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    physical = fs.realpathSync.native(directory);
    if (path.relative(directory, physical) !== "") {
      throw createPluginSourceValidationError(
        "Plugin generation storage must resolve inside the Gateway state directory.",
      );
    }
  }
  return physical;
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
