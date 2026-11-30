import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readArchiveEntry } from "openclaw/plugin-sdk/archive";
import { sha256File } from "openclaw/plugin-sdk/file-access-runtime";
import { resolveManagedResourceStateDir } from "openclaw/plugin-sdk/state-paths";
import { FoundryLocalError } from "./protocol.js";
import {
  FOUNDRY_LOCAL_SDK_VERSION,
  PINNED_PACKAGES,
  SDK_PREBUILDS,
  type PinnedPackage,
  type RuntimeArch,
} from "./runtime-assets.js";

const MARKER = "openclaw-runtime.json";
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

export type RuntimeInstallProgress = (status: {
  label: string;
  downloadedBytes: number;
  totalBytes: number;
}) => void;

export function resolveRuntimeDir(arch: RuntimeArch): string {
  return path.join(
    resolveManagedResourceStateDir(),
    "tools",
    "foundry-local",
    `sdk-${FOUNDRY_LOCAL_SDK_VERSION}-win32-${arch}`,
  );
}

export function resolveDataDir(): string {
  return path.join(resolveManagedResourceStateDir(), "models", "foundry-local");
}

/** Locates the installed SDK's native prebuilds without loading its addon. */
export function resolveSdkPrebuildDir(arch: RuntimeArch): string {
  let entry: string;
  try {
    entry = fileURLToPath(import.meta.resolve("foundry-local-sdk"));
  } catch {
    throw new FoundryLocalError("dependency-unavailable");
  }
  return path.join(path.dirname(entry), "..", "prebuilds", `win32-${arch}`);
}

function expectedFiles(arch: RuntimeArch): Array<{ name: string; size: number }> {
  return [
    ...PINNED_PACKAGES.flatMap((pkg) =>
      pkg.entries[arch].map((entry) => ({
        name: path.posix.basename(entry.path),
        size: entry.size,
      })),
    ),
    ...SDK_PREBUILDS[arch].map(({ name, size }) => ({ name, size })),
  ];
}

/** Trusts the published marker and file sizes; hashes were verified before publication. */
export async function isRuntimeInstalled(runtimeDir: string, arch: RuntimeArch): Promise<boolean> {
  try {
    const marker = JSON.parse(await fs.readFile(path.join(runtimeDir, MARKER), "utf8")) as {
      sdkVersion?: unknown;
      arch?: unknown;
    };
    if (marker.sdkVersion !== FOUNDRY_LOCAL_SDK_VERSION || marker.arch !== arch) {
      return false;
    }
    for (const file of expectedFiles(arch)) {
      const stat = await fs.lstat(path.join(runtimeDir, file.name));
      if (!stat.isFile() || stat.size !== file.size) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function downloadPinnedPackage(
  pkg: PinnedPackage,
  destination: string,
  signal: AbortSignal | undefined,
  onProgress: RuntimeInstallProgress | undefined,
): Promise<void> {
  // Defer the SSRF barrel to download time, matching other managed-runtime installers.
  const { fetchWithSsrFGuard } = await import("openclaw/plugin-sdk/ssrf-runtime");
  const { response, release } = await fetchWithSsrFGuard({
    url: pkg.url,
    signal,
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
    requireHttps: true,
    auditContext: "foundry-local-runtime-download",
  });
  try {
    if (!response.ok || !response.body) {
      throw new Error(`${pkg.id} download failed: HTTP ${response.status}`);
    }
    const handle = await fs.open(destination, "wx", 0o600);
    const hash = createHash("sha512");
    let downloadedBytes = 0;
    try {
      for await (const value of response.body.values({ preventCancel: true })) {
        const chunk = Buffer.from(value);
        downloadedBytes += chunk.byteLength;
        if (downloadedBytes > pkg.size) {
          throw new Error(`${pkg.id} is larger than its pinned ${pkg.size} bytes`);
        }
        await handle.writeFile(chunk);
        hash.update(chunk);
        onProgress?.({ label: pkg.id, downloadedBytes, totalBytes: pkg.size });
      }
    } finally {
      await handle.close();
    }
    if (downloadedBytes !== pkg.size) {
      throw new Error(`${pkg.id} size mismatch: expected ${pkg.size}, got ${downloadedBytes}`);
    }
    if (hash.digest("base64") !== pkg.sha512) {
      throw new Error(`${pkg.id} SHA-512 does not match the pinned NuGet package hash`);
    }
  } finally {
    await release();
  }
}

/**
 * Installs the pinned ORT/GenAI runtime beside the SDK's own native library. Callers must
 * obtain explicit consent first; this never downloads models.
 */
export async function installFoundryRuntime(params: {
  arch: RuntimeArch;
  sdkPrebuildDir: string;
  runtimeDir: string;
  signal?: AbortSignal;
  onProgress?: RuntimeInstallProgress;
}): Promise<void> {
  const { arch, runtimeDir, signal } = params;
  if (await isRuntimeInstalled(runtimeDir, arch)) {
    return;
  }
  for (const file of SDK_PREBUILDS[arch]) {
    const source = path.join(params.sdkPrebuildDir, file.name);
    const stat = await fs.lstat(source).catch(() => undefined);
    if (
      !stat?.isFile() ||
      stat.size !== file.size ||
      (await sha256File(source)).digest !== file.sha256
    ) {
      throw new FoundryLocalError(
        "dependency-unavailable",
        `${file.name} does not match foundry-local-sdk ${FOUNDRY_LOCAL_SDK_VERSION}`,
      );
    }
  }
  const parent = path.dirname(runtimeDir);
  await fs.mkdir(parent, { recursive: true });
  const staging = path.join(parent, `.staging-${randomUUID()}`);
  await fs.mkdir(staging);
  try {
    for (const pkg of PINNED_PACKAGES) {
      signal?.throwIfAborted();
      const archive = path.join(staging, `${randomUUID()}.nupkg`);
      await downloadPinnedPackage(pkg, archive, signal, params.onProgress);
      for (const entry of pkg.entries[arch]) {
        // Entry paths come from the pinned table, never from archive listings.
        const bytes = await readArchiveEntry(archive, entry.path, {
          maxBytes: entry.size,
          kind: "zip",
        });
        if (bytes.byteLength !== entry.size) {
          throw new Error(`${pkg.id} entry ${entry.path} has an unexpected size`);
        }
        await fs.writeFile(path.join(staging, path.posix.basename(entry.path)), bytes, {
          flag: "wx",
        });
      }
      await fs.rm(archive, { force: true });
    }
    for (const file of SDK_PREBUILDS[arch]) {
      await fs.copyFile(
        path.join(params.sdkPrebuildDir, file.name),
        path.join(staging, file.name),
        fs.constants.COPYFILE_EXCL,
      );
    }
    await fs.writeFile(
      path.join(staging, MARKER),
      `${JSON.stringify({ sdkVersion: FOUNDRY_LOCAL_SDK_VERSION, arch })}\n`,
      { flag: "wx" },
    );
    signal?.throwIfAborted();
    await publishRuntime({ staging, runtimeDir, arch, signal });
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Mirrors the managed-binary publication lock. A complete runtime is immutable: a live worker
 * may have its DLLs loaded, so the first complete publisher wins and later installers discard
 * their staging. A damaged directory is moved aside before publication and restored on failure.
 */
async function publishRuntime(params: {
  staging: string;
  runtimeDir: string;
  arch: RuntimeArch;
  signal?: AbortSignal;
}): Promise<void> {
  const { staging, runtimeDir, arch, signal } = params;
  const { withFileLock } = await import("openclaw/plugin-sdk/file-lock");
  await withFileLock(
    `${runtimeDir}.publication`,
    {
      retries: { retries: 100, factor: 1, minTimeout: 100, maxTimeout: 100 },
      stale: 120_000,
      staleRecovery: "remove-if-definitely-stale",
    },
    async () => {
      signal?.throwIfAborted();
      if (await isRuntimeInstalled(runtimeDir, arch)) {
        return;
      }
      const existing = await fs.lstat(runtimeDir).catch(() => undefined);
      const recovery = existing ? `${runtimeDir}.recovery-${randomUUID()}` : undefined;
      if (recovery) {
        try {
          await fs.rename(runtimeDir, recovery);
        } catch (error) {
          throw new FoundryLocalError(
            "runtime",
            `cannot repair ${runtimeDir} because it is in use or locked; stop OpenClaw processes using Foundry Local and retry`,
            { cause: error },
          );
        }
      }
      try {
        await fs.rename(staging, runtimeDir);
      } catch (error) {
        if (!recovery) {
          throw error;
        }
        const restored = await fs.rename(recovery, runtimeDir).then(
          () => true,
          () => false,
        );
        throw new FoundryLocalError(
          "runtime",
          restored
            ? "runtime publication failed; the previous directory was left in place"
            : `runtime publication failed; the previous directory is preserved at ${recovery}`,
          { cause: error },
        );
      }
      if (recovery) {
        await fs.rm(recovery, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  );
}
