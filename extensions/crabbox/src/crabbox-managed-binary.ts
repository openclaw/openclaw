import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { root } from "openclaw/plugin-sdk/file-access-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { lstatIfExists } from "openclaw/plugin-sdk/path-existence-runtime";
import type { SpawnResult } from "openclaw/plugin-sdk/process-runtime";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { runCrabboxProcess } from "./crabbox-process.js";
import type { CrabboxCommandRunner } from "./crabbox-worker-command.js";

export const CRABBOX_MIN_VERSION = "0.85.1";
const RELEASE_URL = `https://github.com/openclaw/crabbox/releases/download/v${CRABBOX_MIN_VERSION}`;
const RELEASE_HOSTS = ["github.com", "release-assets.githubusercontent.com"];
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
type TimeoutConfig = Parameters<typeof resolveTimeoutMs>[2];

export type CrabboxBinary = {
  binary: string;
  version: string;
  rejected?: string;
};

type CrabboxVersionProbe =
  | { status: "supported"; version: string }
  | { status: "outdated"; version: string }
  | { status: "indeterminate"; reason: string };

function isCrabboxVersionAtLeast(version: string, minimum: string): boolean {
  const [currentMatch, minimumMatch] = [version, minimum].map((value) =>
    /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.exec(value),
  );
  if (!currentMatch || !minimumMatch) {
    return false;
  }
  const current = currentMatch.slice(1, 4).map(Number);
  const floor = minimumMatch.slice(1, 4).map(Number);
  if ([...current, ...floor].some((part) => !Number.isSafeInteger(part))) {
    return false;
  }
  const difference = current.findIndex((part, index) => part !== floor[index]);
  return difference === -1 ? !currentMatch[4] : current[difference]! > floor[difference]!;
}

export async function probeCrabboxVersion(
  binary: string,
  runCommand: CrabboxCommandRunner = runCrabboxProcess,
  signal?: AbortSignal,
  cfg?: TimeoutConfig,
): Promise<CrabboxVersionProbe> {
  signal?.throwIfAborted();
  const timeoutMs = resolveTimeoutMs("plugin.crabbox.binary.version", 30_000, cfg);
  let result: SpawnResult;
  try {
    result = await runCommand([binary, "--version"], {
      killProcessTree: true,
      maxOutputBytes: 64 * 1024,
      timeoutMs,
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    signal?.throwIfAborted();
    const { crabboxExecutionError } = await import("./crabbox-worker-command.js");
    signal?.throwIfAborted();
    return {
      status: "indeterminate",
      reason: crabboxExecutionError("version command", error).message,
    };
  }
  signal?.throwIfAborted();
  if (result.termination !== "exit" || result.code !== 0 || result.outputLimitExceeded) {
    return {
      status: "indeterminate",
      reason: result.outputLimitExceeded
        ? "version output exceeded 64 KiB"
        : result.termination === "timeout"
          ? `version command timed out after ${timeoutMs} ms`
          : `version command failed (${result.termination}, code ${result.code ?? "unknown"})`,
    };
  }
  const match =
    /(?:^|\s)v?((\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:\s|$)/u.exec(
      `${result.stdout}\n${result.stderr}`,
    );
  if (!match) {
    return { status: "indeterminate", reason: "version output was not recognized" };
  }
  const current = [Number(match[2]), Number(match[3]), Number(match[4])];
  if (current.some((part) => !Number.isSafeInteger(part))) {
    return { status: "indeterminate", reason: "version output was not recognized" };
  }
  const supported = isCrabboxVersionAtLeast(match[1]!, CRABBOX_MIN_VERSION);
  return { status: supported ? "supported" : "outdated", version: match[1]! };
}

function releaseTarget() {
  const platform = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  if (!["darwin", "linux", "windows"].includes(platform) || !["amd64", "arm64"].includes(arch)) {
    throw new Error(`Crabbox has no managed release for ${process.platform}/${process.arch}`);
  }
  const extension = platform === "windows" ? "zip" : "tar.gz";
  return {
    directory: `${platform}-${arch}`,
    executable: platform === "windows" ? "crabbox.exe" : "crabbox",
    asset: `crabbox_${CRABBOX_MIN_VERSION}_${platform}_${arch}.${extension}`,
    tar: extension === "tar.gz",
  };
}

export function resolveManagedCrabboxBinaryPath(env: NodeJS.ProcessEnv = process.env): string {
  const target = releaseTarget();
  return path.join(
    resolveStateDir(env),
    "tools",
    "crabbox",
    CRABBOX_MIN_VERSION,
    target.directory,
    target.executable,
  );
}

async function checksumHttpError(response: Response, finalUrl: string): Promise<Error> {
  const { sanitizeCrabboxNotice } = await import("./crabbox-worker-command.js");
  const fields = [`HTTP ${response.status}`];
  const host = URL.parse(finalUrl)?.hostname;
  if (host && RELEASE_HOSTS.includes(host)) {
    fields.push(`host=${host}`);
  }
  const requestId = response.headers.get("x-github-request-id");
  if (requestId && /^(?:[A-Fa-f0-9]{1,8}:){4}[A-Fa-f0-9]{8}$/u.test(requestId)) {
    fields.push(`requestId=${requestId}`);
  }
  for (const [header, label] of [
    ["retry-after", "retryAfter"],
    ["x-ratelimit-remaining", "remaining"],
    ["x-ratelimit-reset", "reset"],
  ] as const) {
    const value = response.headers.get(header);
    if (value && /^\d{1,10}$/u.test(value)) {
      fields.push(`${label}=${value}`);
    }
  }
  return new Error(
    sanitizeCrabboxNotice(
      `Crabbox release download failed for checksums.txt (${fields.join(" ")})`,
    ),
  );
}

async function downloadReleaseFile(
  destination: Awaited<ReturnType<typeof root>>,
  name: string,
  maxBytes: number,
  signal: AbortSignal,
  cfg?: TimeoutConfig,
) {
  const [{ buildTimeoutAbortSignal }, { fetchWithSsrFGuard }] = await Promise.all([
    import("openclaw/plugin-sdk/extension-shared"),
    import("openclaw/plugin-sdk/ssrf-runtime"),
  ]);
  signal.throwIfAborted();
  const deadline = buildTimeoutAbortSignal({
    timeoutMs: resolveTimeoutMs("plugin.crabbox.binary.download", 10 * 60_000, cfg),
    signal,
    operation: "crabbox-release-download",
  });
  const { response, finalUrl, release, refreshTimeout } = await fetchWithSsrFGuard({
    url: `${RELEASE_URL}/${name}`,
    requireHttps: true,
    timeoutMs: resolveTimeoutMs("plugin.crabbox.binary.download-idle", 30_000, cfg),
    signal: deadline.signal,
    policy: { hostnameAllowlist: RELEASE_HOSTS },
    auditContext: "crabbox-managed-release",
  }).catch((error: unknown) => {
    deadline.cleanup();
    throw error;
  });
  try {
    if (!response.ok) {
      if (name === "checksums.txt") {
        throw await checksumHttpError(response, finalUrl);
      }
      throw new Error(`Crabbox release download failed for ${name} (HTTP ${response.status})`);
    }
    if (Number(response.headers.get("content-length")) > maxBytes) {
      throw new Error(`Crabbox release file ${name} exceeds ${maxBytes} bytes`);
    }
    if (!response.body) {
      throw new Error(`Crabbox release file ${name} has no response body`);
    }
    const body = response.body;
    const mode = 0o600 & ~process.umask();
    await destination.create(
      name,
      (async function* () {
        for await (const chunk of body.values({ preventCancel: true })) {
          deadline.signal?.throwIfAborted();
          if (chunk.byteLength > 0) {
            refreshTimeout?.();
            yield chunk;
          }
        }
      })(),
      { maxBytes, signal: deadline.signal, mode, durable: false, mkdir: false },
    );
  } finally {
    deadline.cleanup();
    await response.body?.cancel().catch(() => undefined);
    await release();
  }
}

async function probeInstallation(
  binary: string,
  runCommand: CrabboxCommandRunner,
  signal: AbortSignal | undefined,
  cfg?: TimeoutConfig,
): Promise<CrabboxBinary | undefined> {
  const stat = await lstatIfExists(binary, "ENOENT");
  if (!stat?.isFile()) {
    return undefined;
  }
  const result = await probeCrabboxVersion(binary, runCommand, signal, cfg);
  return result.status === "supported" ? { binary, version: result.version } : undefined;
}

export async function findManagedCrabboxBinary(
  params: {
    env?: NodeJS.ProcessEnv;
    runCommand?: CrabboxCommandRunner;
    signal?: AbortSignal;
    cfg?: TimeoutConfig;
  } = {},
): Promise<CrabboxBinary | undefined> {
  const runCommand =
    params.runCommand ??
    ((argv, options) => runCrabboxProcess(argv, { ...options, baseEnv: params.env }));
  const binary = resolveManagedCrabboxBinaryPath(params.env);
  if (await inspectInstallationDirectory(path.dirname(binary))) {
    return probeInstallation(binary, runCommand, params.signal, params.cfg);
  }
  return undefined;
}

async function inspectInstallationDirectory(destination: string) {
  const stat = await lstatIfExists(destination, "ENOENT");
  if (!stat) {
    return undefined;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Managed Crabbox destination must be a regular directory: ${destination}`);
  }
  return stat;
}

async function installManagedBinary(
  binary: string,
  runCommand: CrabboxCommandRunner,
  signal: AbortSignal,
  cfg?: TimeoutConfig,
): Promise<CrabboxBinary> {
  const destination = path.dirname(binary);
  await inspectInstallationDirectory(destination);
  const parent = path.dirname(destination);
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const staging = await fs.mkdtemp(path.join(parent, ".install-"));
  try {
    const { root, sha256File } = await import("openclaw/plugin-sdk/file-access-runtime");
    const stagingRoot = await root(staging);
    const target = releaseTarget();
    await downloadReleaseFile(stagingRoot, "checksums.txt", 64 * 1024, signal, cfg);
    const checksums = await stagingRoot.readText("checksums.txt", { maxBytes: 64 * 1024 });
    const hashes = checksums.split(/\r?\n/u).flatMap((line) => {
      const match = /^([a-fA-F0-9]{64})\s+\*?(\S+)\s*$/u.exec(line);
      return match?.[2] === target.asset ? [match[1]!.toLowerCase()] : [];
    });
    if (hashes.length !== 1) {
      throw new Error(
        `Crabbox release checksums must contain exactly one entry for ${target.asset}`,
      );
    }
    await downloadReleaseFile(stagingRoot, target.asset, MAX_ARCHIVE_BYTES, signal, cfg);
    const archivePath = path.join(staging, target.asset);
    if (
      (await sha256File(archivePath, { maxBytes: MAX_ARCHIVE_BYTES, signal })).digest !== hashes[0]
    ) {
      throw new Error(`Crabbox release checksum mismatch for ${target.asset}`);
    }
    const { extractArchive } = await import("openclaw/plugin-sdk/archive");
    signal.throwIfAborted();
    const payload = path.join(staging, "distribution");
    await fs.mkdir(payload, { mode: 0o700 });
    await extractArchive({
      archivePath,
      destDir: payload,
      kind: target.tar ? "tar" : "zip",
      tarGzip: target.tar,
      timeoutMs: 0,
      limits: {
        maxArchiveBytes: MAX_ARCHIVE_BYTES,
        maxEntries: 128,
        maxExtractedBytes: 512 * 1024 * 1024,
        maxEntryBytes: 256 * 1024 * 1024,
      },
      entryFilter: (entry) =>
        entry.kind === "file" || entry.kind === "directory" ? "extract" : "skip",
      onFiltered: "reject-archive",
    });
    const stagedBinary = path.join(payload, target.executable);
    const staged = await probeInstallation(stagedBinary, runCommand, signal, cfg);
    if (!staged) {
      throw new Error(`Downloaded Crabbox executable does not satisfy ${CRABBOX_MIN_VERSION}`);
    }
    const version = staged.version;
    async function publishInstallation(): Promise<CrabboxBinary> {
      const { withFileLock } = await import("openclaw/plugin-sdk/file-lock");
      signal.throwIfAborted();
      const publicationWaitMs = resolveTimeoutMs(
        "plugin.crabbox.binary.publication-lock",
        10_000,
        cfg,
      );
      const retryMs = Math.min(100, publicationWaitMs);
      return withFileLock(
        `${destination}.publication`,
        {
          retries: {
            retries: Math.ceil(publicationWaitMs / retryMs),
            factor: 1,
            minTimeout: retryMs,
            maxTimeout: retryMs,
          },
          stale: 120_000,
          staleRecovery: "remove-if-definitely-stale",
        },
        async () => {
          signal.throwIfAborted();
          const existing = await inspectInstallationDirectory(destination);
          const installed = existing
            ? await probeInstallation(binary, runCommand, signal, cfg)
            : undefined;
          if (installed) {
            return installed;
          }
          signal.throwIfAborted();
          const recovery = existing ? `${destination}.recovery-${randomUUID()}` : undefined;
          if (recovery) {
            await fs.rename(destination, recovery);
          }
          try {
            signal.throwIfAborted();
            await fs.rename(payload, destination);
            return { binary, version };
          } catch (error) {
            if (recovery) {
              throw new Error(
                `Crabbox publication failed; previous installation is preserved at ${recovery}`,
                { cause: error },
              );
            }
            throw error;
          }
        },
      );
    }
    return await publishInstallation();
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

function describeRejectedProbe(
  probe: Exclude<CrabboxVersionProbe, { status: "supported" }>,
): string {
  if (probe.status === "outdated") {
    return `probe status "outdated": version ${probe.version} is older than the required ${CRABBOX_MIN_VERSION}`;
  }
  const reason = probe.reason.length > 200 ? `${probe.reason.slice(0, 200)}…` : probe.reason;
  return `probe status "indeterminate": ${reason}`;
}

type Acquisition = {
  promise: Promise<CrabboxBinary>;
  controller: AbortController;
  waiters: number;
};
const acquisitions = new Map<string, Acquisition>();

export async function ensureManagedCrabboxBinary(
  params: {
    binary?: string;
    fallbackBinary?: string;
    cwd?: string;
    runCommand?: CrabboxCommandRunner;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    cfg?: TimeoutConfig;
  } = {},
): Promise<CrabboxBinary> {
  const { signal } = params;
  const runCommand: CrabboxCommandRunner =
    params.runCommand ??
    ((argv, options) =>
      runCrabboxProcess(argv, { ...options, baseEnv: params.env, cwd: params.cwd }));
  const candidate = params.binary ?? "crabbox";
  const binary = resolveManagedCrabboxBinaryPath(params.env);
  if (path.resolve(params.cwd ?? ".", candidate) === binary) {
    await inspectInstallationDirectory(path.dirname(binary));
  }
  const preferred = await probeCrabboxVersion(candidate, runCommand, signal, params.cfg);
  if (preferred.status === "supported") {
    return { binary: candidate, version: preferred.version };
  }
  const report = (
    selected: CrabboxBinary,
    source: "managed" | "current deployed" = "managed",
  ): CrabboxBinary => ({
    ...selected,
    rejected: `Crabbox configured binary "${candidate}" was not used (${describeRejectedProbe(preferred)}); using ${source} binary "${selected.binary}" (${selected.version}) instead.`,
  });
  const fallback = params.fallbackBinary;
  if (fallback && fallback !== candidate && path.resolve(params.cwd ?? ".", fallback) !== binary) {
    const deployed = await probeCrabboxVersion(fallback, runCommand, signal, params.cfg);
    if (deployed.status === "supported") {
      return report({ binary: fallback, version: deployed.version }, "current deployed");
    }
  }
  const cached = await findManagedCrabboxBinary({
    env: params.env,
    runCommand,
    signal,
    cfg: params.cfg,
  });
  if (cached) {
    return report(cached);
  }
  const { toErrorObject } = await import("openclaw/plugin-sdk/error-runtime");
  signal?.throwIfAborted();
  let acquisition = acquisitions.get(binary);
  if (acquisition?.controller.signal.aborted) {
    await acquisition.promise.catch(() => undefined);
    signal?.throwIfAborted();
    acquisition = acquisitions.get(binary);
  }
  if (!acquisition) {
    const controller = new AbortController();
    acquisition = {
      controller,
      waiters: 0,
      promise: installManagedBinary(binary, runCommand, controller.signal, params.cfg),
    };
    acquisitions.set(binary, acquisition);
    const owned = acquisition;
    void acquisition.promise
      .finally(() => {
        if (acquisitions.get(binary) === owned) {
          acquisitions.delete(binary);
        }
      })
      .catch(() => undefined);
  }
  const shared = acquisition;
  shared.waiters += 1;
  let waiting = true;
  const leave = () => {
    if (waiting) {
      waiting = false;
      shared.waiters -= 1;
      if (shared.waiters === 0) {
        shared.controller.abort();
      }
    }
  };
  let abandon: () => void = () => {};
  const abandoned = new Promise<never>((_resolve, reject) => {
    abandon = () => {
      leave();
      if (shared.waiters > 0) {
        reject(toErrorObject(signal?.reason, "Crabbox acquisition aborted"));
      }
    };
  });
  signal?.addEventListener("abort", abandon, { once: true });
  if (signal?.aborted) {
    abandon();
  }
  try {
    const resolved = await Promise.race([shared.promise, abandoned]);
    signal?.throwIfAborted();
    return report(resolved);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abandon);
    leave();
  }
}
