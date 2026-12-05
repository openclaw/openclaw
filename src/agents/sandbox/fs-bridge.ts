import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { GUEST_FILESYSTEM_CREATE_EXISTS_EXIT_CODE } from "@openclaw/fs-safe/guest";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { readFileDescriptorBounded } from "../../infra/boundary-file-read.js";
import { parseDirectoryEntries, type DirectoryEntry } from "../../infra/directory-entries.js";
import { isMissingPathError } from "../../infra/errors.js";
import type {
  SandboxBackendCommandResult,
  SandboxFsBridgeContext,
} from "./backend-handle.types.js";
import { SANDBOX_FILE_IDENTITY } from "./file-mutation-identity.js";
import {
  buildPinnedMutationPlan,
  PINNED_MUTATION_ACTION_LABELS,
  type SandboxFsCommandPlan,
} from "./fs-bridge-mutation-helper.js";
import {
  closeSandboxFileDescriptor,
  SandboxFsPathGuard,
  type PinnedSandboxEntry,
} from "./fs-bridge-path-safety.js";
import { parseSandboxStatMtimeMs, parseSandboxStatSize } from "./fs-bridge-stat-parse.js";
import type { SandboxFsBridge, SandboxFsStat, SandboxResolvedPath } from "./fs-bridge.types.js";
import {
  buildSandboxFsMounts,
  resolveSandboxFsMount,
  resolveSandboxFsPathWithMounts,
  type SandboxResolvedFsPath,
} from "./fs-paths.js";
import { normalizeContainerPathCore } from "./path-utils.js";
import { resolveSandboxTmpfsMounts } from "./workspace-mounts.js";

export type { SandboxFsBridge, SandboxFsStat, SandboxResolvedPath } from "./fs-bridge.types.js";

const readFileAsync = promisify(fs.readFile);

type MountedSandboxFsBridgeContext = SandboxFsBridgeContext & {
  backend: NonNullable<SandboxFsBridgeContext["backend"]>;
};

export function createSandboxFsBridge(params: {
  sandbox: MountedSandboxFsBridgeContext;
  containerOnlyMounts?: readonly string[];
}): SandboxFsBridge {
  return new SandboxFsBridgeImpl(params.sandbox, params.containerOnlyMounts);
}

/** Reference preparation uses the mounted bridge owner without expanding the SDK contract. */
export async function resolveSandboxReferencePath(
  bridge: SandboxFsBridge,
  params: Parameters<SandboxFsBridge["resolvePath"]>[0],
): Promise<SandboxResolvedPath> {
  return bridge instanceof SandboxFsBridgeImpl
    ? bridge.resolvePathInWorker(params)
    : bridge.resolvePath(params);
}

class SandboxFsBridgeImpl implements SandboxFsBridge {
  private readonly sandbox: MountedSandboxFsBridgeContext;
  private readonly mounts: ReturnType<typeof buildSandboxFsMounts>;
  private readonly pathGuard: SandboxFsPathGuard;
  private readonly containerOnlyMounts: readonly string[];

  constructor(sandbox: MountedSandboxFsBridgeContext, containerOnlyMounts?: readonly string[]) {
    this.sandbox = sandbox;
    this.mounts = sandbox.fsPreparation?.mounts ?? buildSandboxFsMounts(sandbox);
    this.containerOnlyMounts =
      containerOnlyMounts ??
      resolveSandboxTmpfsMounts(sandbox.docker.tmpfs).map((mount) => mount.containerPath);
    const mountsByContainer = this.mounts.toSorted(
      (a, b) => b.containerRoot.length - a.containerRoot.length,
    );
    // Longest mount first keeps nested agent/skill mounts from being claimed by
    // the broader workspace root during symlink and mutation safety checks.
    this.pathGuard = new SandboxFsPathGuard({
      mountsByContainer,
      containerOnlyMounts: this.containerOnlyMounts,
      runCommand: (script, options) => sandbox.backend.runShellCommand({ script, ...options }),
    });
  }

  resolvePath(params: { filePath: string; cwd?: string }): SandboxResolvedPath {
    const target = this.resolveResolvedPath(params);
    return {
      hostPath: target.hostPath,
      relativePath: target.relativePath,
      containerPath: target.containerPath,
    };
  }

  async resolvePathInWorker(
    params: Parameters<SandboxFsBridge["resolvePath"]>[0],
  ): Promise<SandboxResolvedPath> {
    const input = this.pathInput(params);
    const { prepareSandboxFsPath } = await import("../../skills/runtime/refresh.js");
    return prepareSandboxFsPath(input);
  }

  get pathMappings(): NonNullable<SandboxFsBridge["pathMappings"]> {
    return this.mounts;
  }

  async [SANDBOX_FILE_IDENTITY](params: {
    filePath: string;
    cwd?: string;
    signal?: AbortSignal;
  }): Promise<string> {
    return this.pathGuard.resolveFileIdentity(this.resolveResolvedPath(params), params.signal);
  }

  async resolveReadPolicyPath(
    params: Parameters<NonNullable<SandboxFsBridge["resolveReadPolicyPath"]>>[0],
  ): Promise<string> {
    return await this.pathGuard.resolveReadPolicyPath(
      this.resolveResolvedPath(params),
      params.signal,
    );
  }

  async resolvePinnedMutationTarget(
    params: Parameters<NonNullable<SandboxFsBridge["resolvePinnedMutationTarget"]>>[0],
  ): Promise<{ policyPath: string; pinnedPath: string }> {
    const target = this.resolveResolvedPath(params);
    // The container namespace is both the policy namespace and the runtime
    // namespace for mounted sandboxes, so the two views agree here.
    const canonicalPath = await this.pathGuard.resolveCanonicalMutationTarget(
      target,
      PINNED_MUTATION_ACTION_LABELS[params.action],
      { directory: params.action === "mkdir", signal: params.signal },
    );
    return { policyPath: canonicalPath, pinnedPath: canonicalPath };
  }

  async readFile(params: Parameters<SandboxFsBridge["readFile"]>[0]): Promise<Buffer> {
    return (await this.readFileWithSource(params)).data;
  }

  async readFileWithSource(
    params: Parameters<SandboxFsBridge["readFile"]>[0],
  ): ReturnType<NonNullable<SandboxFsBridge["readFileWithSource"]>> {
    const target = this.resolveResolvedPath(params);
    return this.readPinnedFile(target, params.maxBytes, params.signal, params.expectedPolicyPath);
  }

  async readDirectory(
    params: Parameters<NonNullable<SandboxFsBridge["readDirectory"]>>[0],
  ): Promise<DirectoryEntry[]> {
    const target = this.resolveResolvedPath(params);
    const result = await this.runCheckedCommand({
      ...buildPinnedMutationPlan({
        kind: "readdir",
        target,
        pinned: await this.pathGuard.resolveAnchoredPinnedDirectoryEntry(
          target,
          "list directories",
          params.signal,
        ),
      }),
      signal: params.signal,
    });
    return parseDirectoryEntries(result.stdout.toString("utf8"));
  }

  async copyFile(params: Parameters<NonNullable<SandboxFsBridge["copyFile"]>>[0]): Promise<void> {
    const source = this.resolveResolvedPath({ filePath: params.sourcePath, cwd: params.cwd });
    const destination = this.resolveResolvedPath({
      filePath: params.destinationPath,
      cwd: params.cwd,
    });
    this.ensureWriteAccess(destination, "copy files");
    await this.runCheckedCommand({
      ...buildPinnedMutationPlan({
        kind: "copy",
        sourceTarget: source,
        destinationTarget: destination,
        source: await this.pathGuard.resolveAnchoredPinnedEntry(
          source,
          "copy files",
          params.signal,
        ),
        destination: await this.resolveMutationPin(
          destination,
          params.pinnedPath,
          "copy files",
          params.signal,
        ),
        mkdir: params.mkdir !== false,
      }),
      signal: params.signal,
    });
  }

  async writeFile(params: Parameters<SandboxFsBridge["writeFile"]>[0]): Promise<void> {
    await this.writeFileContents(params, "write");
  }

  async createFileExclusive(
    params: Parameters<NonNullable<SandboxFsBridge["createFileExclusive"]>>[0],
  ): Promise<"created" | "exists"> {
    const { result, containerPath } = await this.writeFileContents(params, "create");
    if (result.code === GUEST_FILESYSTEM_CREATE_EXISTS_EXIT_CODE) {
      return "exists";
    }
    if (result.code !== 0) {
      throw new Error(
        `sandbox create failed for ${containerPath}: ${result.stderr.toString("utf8").trim()}`,
      );
    }
    return "created";
  }

  private async writeFileContents(
    params: Parameters<SandboxFsBridge["writeFile"]>[0],
    kind: "write" | "create",
  ) {
    const action = PINNED_MUTATION_ACTION_LABELS[kind];
    const target = this.resolveResolvedPath(params);
    this.ensureWriteAccess(target, action);
    await this.pathGuard.assertPathSafety(target, {
      action,
      requireWritable: true,
      signal: params.signal,
    });
    const buffer = Buffer.isBuffer(params.data)
      ? params.data
      : Buffer.from(params.data, params.encoding ?? "utf8");
    const pinned = await this.resolveMutationPin(target, params.pinnedPath, action, params.signal);
    const result = await this.runCheckedCommand({
      ...buildPinnedMutationPlan({
        kind,
        target,
        pinned,
        mkdir: params.mkdir !== false,
      }),
      allowFailure: kind === "create" ? true : undefined,
      stdin: buffer,
      signal: params.signal,
    });
    return { result, containerPath: target.containerPath };
  }

  async mkdirp(params: Parameters<SandboxFsBridge["mkdirp"]>[0]): Promise<void> {
    const target = this.resolveResolvedPath(params);
    this.ensureWriteAccess(target, "create directories");
    await this.runCheckedCommand({
      ...buildPinnedMutationPlan({
        kind: "mkdirp",
        target,
        pinned: this.pathGuard.resolvePinnedDirectoryEntry(
          params.pinnedPath === undefined
            ? target
            : this.authorizedPinnedTarget(target, params.pinnedPath, "create directories", {
                directory: true,
              }),
          "create directories",
        ),
      }),
      signal: params.signal,
    });
  }

  async remove(params: Parameters<SandboxFsBridge["remove"]>[0]): Promise<void> {
    const target = this.resolveResolvedPath(params);
    this.ensureWriteAccess(target, "remove files");
    await this.runCheckedCommand({
      ...buildPinnedMutationPlan({
        kind: "remove",
        target,
        pinned: this.pathGuard.resolvePinnedEntry(
          params.pinnedPath === undefined
            ? target
            : this.authorizedPinnedTarget(target, params.pinnedPath, "remove files"),
          "remove files",
        ),
        recursive: params.recursive,
        force: params.force,
      }),
      signal: params.signal,
    });
  }

  async rename(params: Parameters<SandboxFsBridge["rename"]>[0]): Promise<void> {
    const from = this.resolveResolvedPath({ filePath: params.from, cwd: params.cwd });
    const to = this.resolveResolvedPath({ filePath: params.to, cwd: params.cwd });
    this.ensureWriteAccess(from, "rename files");
    this.ensureWriteAccess(to, "rename files");
    await this.runCheckedCommand({
      ...buildPinnedMutationPlan({
        kind: "rename",
        sourceTarget: from,
        destinationTarget: to,
        source: this.pathGuard.resolvePinnedEntry(from, "rename files"),
        destination: this.pathGuard.resolvePinnedEntry(to, "rename files"),
      }),
      signal: params.signal,
    });
  }

  async stat(params: Parameters<SandboxFsBridge["stat"]>[0]): Promise<SandboxFsStat | null> {
    const target = this.resolveResolvedPath(params);
    if (params.expectedPolicyPath !== undefined) {
      let opened;
      try {
        opened = await this.pathGuard.openReadableFile(
          target,
          params.signal,
          params.expectedPolicyPath,
          "file-or-directory",
        );
      } catch (error) {
        if (isMissingPathError(error)) {
          return null;
        }
        throw error;
      }
      try {
        return {
          type: opened.stat.isDirectory() ? "directory" : "file",
          size: parseSandboxStatSize(String(opened.stat.size)),
          mtimeMs: Math.trunc(opened.stat.mtimeMs),
        };
      } finally {
        await closeSandboxFileDescriptor(opened.fd);
      }
    }
    const resolved = await this.pathGuard.resolveCanonicalReadTarget(
      target,
      "stat files",
      params.signal,
    );
    const anchoredTarget = await this.pathGuard.resolveAnchoredSandboxEntry(
      target,
      "stat files",
      params.signal,
    );
    const result = await this.runCheckedCommand({
      // Keep stat's original parent/basename metadata semantics, while its
      // boundary check validates the container-visible backing rather than a hidden host alias.
      //
      // Stat the parent directory itself before `cd`-ing into it: `cd`'s own failure text is
      // shell-dependent (dash says "can't cd to <dir>" for a missing parent, with no "No such
      // file or directory", unlike bash) and would otherwise surface as an uncategorized thrown
      // error instead of the same missing-path null this function already returns when the
      // basename itself is missing. This keeps exactly one place that classifies "missing" vs.
      // a real failure (such as permission denied, which `cd` still reports and this still throws).
      checks: [{ target: resolved.target, options: { action: "stat files" } }],
      script:
        'set -eu\nLC_ALL=C stat -c "%F" -- "$1" >/dev/null\ncd -- "$1"\nLC_ALL=C stat -c "%F|%s|%y" -- "$2"',
      args: [anchoredTarget.canonicalParentPath, anchoredTarget.basename],
      allowFailure: true,
      signal: params.signal,
    });
    if (result.code !== 0) {
      const stderr = result.stderr.toString("utf8");
      if (stderr.includes("No such file or directory")) {
        return null;
      }
      const message = stderr.trim() || `stat failed with code ${result.code}`;
      throw new Error(`stat failed for ${target.containerPath}: ${message}`);
    }
    const text = result.stdout.toString("utf8").trim();
    const [typeRaw, sizeRaw, mtimeRaw] = text.split("|");
    return {
      type: coerceStatType(typeRaw),
      size: parseSandboxStatSize(sizeRaw),
      mtimeMs: parseSandboxStatMtimeMs(mtimeRaw),
    };
  }

  private async readPinnedFile(
    target: SandboxResolvedFsPath,
    maxBytes?: number,
    signal?: AbortSignal,
    expectedPolicyPath?: string,
  ): ReturnType<NonNullable<SandboxFsBridge["readFileWithSource"]>> {
    const opened = await this.pathGuard.openReadableFile(target, signal, expectedPolicyPath);
    try {
      signal?.throwIfAborted();
      let data: Buffer;
      if (maxBytes === undefined) {
        const readOptions = {
          signal,
          encoding: null,
        } satisfies fs.ReadFileOptionsWithBufferEncoding;
        data = await readFileAsync(opened.fd, readOptions);
      } else {
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
          throw new RangeError("maxBytes must be a non-negative safe integer");
        }
        const initialStat = fs.fstatSync(opened.fd);
        if (!initialStat.isFile()) {
          throw new Error(`Sandbox read requires a regular file: ${target.containerPath}`);
        }
        if (initialStat.size > maxBytes) {
          throw new RangeError(`File exceeds ${maxBytes} bytes`);
        }
        // Read and recheck the same guarded descriptor so path swaps and file
        // growth cannot bypass the byte limit or allocate an unbounded buffer.
        // fs-safe's bounded descriptor API has no signal; retain exclusion until
        // that read actually settles, then stop before returning its bytes.
        data = await readFileDescriptorBounded(opened.fd, maxBytes);
        signal?.throwIfAborted();
        const finalStat = fs.fstatSync(opened.fd);
        if (!finalStat.isFile() || finalStat.size > maxBytes) {
          throw new RangeError(`File exceeds ${maxBytes} bytes`);
        }
      }
      const source = resolveSandboxFsMount(
        this.mounts,
        opened.containerPath,
        this.containerOnlyMounts,
      );
      return {
        data,
        canonicalPath: opened.containerPath,
        ...(source?.source === "workspace"
          ? {
              workspaceRelativePath: path.posix.relative(
                source.containerRoot,
                opened.containerPath,
              ),
            }
          : {}),
      };
    } finally {
      await closeSandboxFileDescriptor(opened.fd);
    }
  }

  private async runCheckedCommand(
    plan: SandboxFsCommandPlan & { signal?: AbortSignal },
  ): Promise<SandboxBackendCommandResult> {
    await this.pathGuard.assertPathChecks(plan.checks, plan.signal);
    return await this.sandbox.backend.runShellCommand({
      script: plan.script,
      args: plan.args,
      stdin: plan.stdin,
      allowFailure: plan.allowFailure,
      signal: plan.signal,
    });
  }

  private ensureWriteAccess(target: SandboxResolvedFsPath, action: string) {
    if (this.sandbox.workspaceAccess === "ro" || !target.writable) {
      throw new Error(`Sandbox path is read-only; cannot ${action}: ${target.containerPath}`);
    }
  }

  private resolveResolvedPath(params: { filePath: string; cwd?: string }): SandboxResolvedFsPath {
    return resolveSandboxFsPathWithMounts(this.pathInput(params));
  }

  private pathInput(params: { filePath: string; cwd?: string }) {
    return {
      filePath: params.filePath,
      cwd: params.cwd ?? this.sandbox.workspaceDir,
      defaultWorkspaceRoot: this.sandbox.workspaceDir,
      defaultContainerRoot: this.sandbox.containerWorkdir,
      mounts: this.mounts,
      containerOnlyMounts: this.containerOnlyMounts,
    };
  }

  /**
   * Pins a mutation for a destination the caller already authorized via
   * resolvePinnedMutationTarget. The canonical path is pinned lexically so no
   * sandbox-writable path component is resolved again after authorization;
   * the no-follow pinned walk then fails closed on any post-authorization
   * swap instead of redirecting the mutation.
   */
  private async resolveMutationPin(
    target: SandboxResolvedFsPath,
    pinnedPath: string | undefined,
    action: string,
    signal?: AbortSignal,
  ): Promise<PinnedSandboxEntry> {
    if (pinnedPath === undefined) {
      return await this.pathGuard.resolveAnchoredPinnedEntry(target, action, signal);
    }
    return this.pathGuard.resolvePinnedEntry(
      this.authorizedPinnedTarget(target, pinnedPath, action),
      action,
    );
  }

  private authorizedPinnedTarget(
    target: SandboxResolvedFsPath,
    pinnedPath: string,
    action: string,
    options?: { directory?: boolean },
  ): SandboxResolvedFsPath {
    const canonicalPath = normalizeContainerPathCore(pinnedPath);
    // File-backed pins must preserve the requested basename so the mutation
    // lands on the authorized entry. Directory pins authorize the full
    // directory, which an existing alias may rename.
    if (
      !options?.directory &&
      path.posix.basename(canonicalPath) !== path.posix.basename(target.containerPath)
    ) {
      throw new Error(
        `Pinned sandbox destination does not match the requested path; cannot ${action}: ${target.containerPath}`,
      );
    }
    return { ...target, containerPath: canonicalPath };
  }
}

function coerceStatType(typeRaw?: string): "file" | "directory" | "other" {
  const normalized = normalizeOptionalLowercaseString(typeRaw) ?? "";
  if (normalized.includes("directory")) {
    return "directory";
  }
  if (normalized.includes("file")) {
    return "file";
  }
  return "other";
}
