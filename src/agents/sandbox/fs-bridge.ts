import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { GUEST_FILESYSTEM_CREATE_EXISTS_EXIT_CODE } from "@openclaw/fs-safe/guest";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { readFileDescriptorBounded } from "../../infra/boundary-file-read.js";
import { parseDirectoryEntries, type DirectoryEntry } from "../../infra/directory-entries.js";
import { isMissingPathError } from "../../infra/errors.js";
import {
  withRestrictedShellRemoval,
  withRestrictedShellWrite,
} from "../../state/restricted-shell-write.js";
import { assertNotOpenClawIdKey, omitOpenClawIdKeys } from "../openclaw-id-key-path.js";
import { bindMountedWriter } from "../workspace-write-scope.js";
import {
  ADMITTED_DIRECTORY_PYTHON,
  admittedDirectoryListingErrorMessage,
  buildAdmittedDirectoryShellScript,
  parseAdmittedDirectoryOutput,
} from "./admitted-directory-listing.js";
import type {
  SandboxBackendCommandParams,
  SandboxBackendCommandResult,
  SandboxFsBridgeContext,
} from "./backend-handle.types.js";
import type { PinnedDockerBind } from "./docker-mount-source.js";
import { SANDBOX_FILE_IDENTITY } from "./file-mutation-identity.js";
import {
  buildPinnedMutationPlan,
  formatSandboxHelperStderr,
  PINNED_MUTATION_ACTION_LABELS,
  type SandboxFsCommandPlan,
} from "./fs-bridge-mutation-helper.js";
import {
  closeSandboxFileDescriptor,
  SandboxFsPathGuard,
  type PinnedSandboxEntry,
} from "./fs-bridge-path-safety.js";
import { parseSandboxStatMtimeMs, parseSandboxStatSize } from "./fs-bridge-stat-parse.js";
import type {
  AdmittedDirectoryEntry,
  CopySourceAdmission,
  SandboxFsBridge,
  SandboxFsStat,
  SandboxResolvedPath,
} from "./fs-bridge.types.js";
import {
  buildSandboxFsMounts,
  resolveSandboxFsMount,
  resolveSandboxFsPathWithMounts,
  type SandboxResolvedFsPath,
} from "./fs-paths.js";
import { isPathInsideContainerRoot, normalizeContainerPathCore } from "./path-utils.js";
import { resolveSandboxTmpfsMounts } from "./workspace-mounts.js";

export type { SandboxFsBridge, SandboxFsStat, SandboxResolvedPath } from "./fs-bridge.types.js";

const readFileAsync = promisify(fs.readFile);

type MountedSandboxFsBridgeContext = SandboxFsBridgeContext & {
  backend: NonNullable<SandboxFsBridgeContext["backend"]>;
};

type CheckedCommand = SandboxFsCommandPlan & { signal?: AbortSignal };
type RunGuardedMutation = (
  command: SandboxBackendCommandParams,
  assertMutation: () => void,
) => Promise<SandboxBackendCommandResult>;

export function createSandboxFsBridge(params: {
  runGuardedMutation?: RunGuardedMutation;
  sandbox: MountedSandboxFsBridgeContext;
  containerOnlyMounts?: readonly string[];
  pinnedBinds?: readonly PinnedDockerBind[];
  assertCurrent?: () => void;
}): SandboxFsBridge {
  return new SandboxFsBridgeImpl(
    params.sandbox,
    params.containerOnlyMounts,
    params.assertCurrent,
    params.pinnedBinds,
    params.runGuardedMutation,
  );
}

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
  private readonly runGuardedMutation?: RunGuardedMutation;
  private readonly mounts: ReturnType<typeof buildSandboxFsMounts>;
  private readonly writeRoots = new Map<string, string[]>();
  private readonly pathGuard: SandboxFsPathGuard;
  private readonly containerOnlyMounts: readonly string[];

  readonly copySourceAdmission: CopySourceAdmission = {
    resolvePolicyPaths: async (params) =>
      await this.pathGuard.resolveReadPolicyPaths(this.resolveResolvedPath(params), params.signal),
    readDirectory: async (params) => await this.readAdmittedDirectoryEntries(params),
  };

  constructor(
    sandbox: MountedSandboxFsBridgeContext,
    containerOnlyMounts?: readonly string[],
    assertCurrent?: () => void,
    pinnedBinds?: readonly PinnedDockerBind[],
    runGuardedMutation?: RunGuardedMutation,
  ) {
    this.sandbox = sandbox;
    this.runGuardedMutation = runGuardedMutation;
    this.mounts = sandbox.fsPreparation?.mounts ?? buildSandboxFsMounts(sandbox);
    this.containerOnlyMounts =
      containerOnlyMounts ??
      resolveSandboxTmpfsMounts(sandbox.docker.tmpfs).map((mount) => mount.containerPath);
    const mountsByContainer = this.mounts.toSorted(
      (a, b) => b.containerRoot.length - a.containerRoot.length,
    );
    this.pathGuard = new SandboxFsPathGuard({
      mountsByContainer,
      containerOnlyMounts: this.containerOnlyMounts,
      assertCurrent,
      runCommand: (script, options) => sandbox.backend.runShellCommand({ script, ...options }),
    });
    for (const mount of mountsByContainer) {
      const views = pinnedBinds
        ?.filter((bind) => bind.destination === mount.containerRoot)
        .flatMap((bind) => bind.file ?? []);
      this.writeRoots.set(mount.containerRoot, views?.length ? views : [mount.hostRoot]);
    }
    bindMountedWriter(this, (file, workspaceOnly) => {
      for (const mount of mountsByContainer) {
        if (
          !mount.writable ||
          (workspaceOnly &&
            !isPathInsideContainerRoot(sandbox.containerWorkdir, mount.containerRoot))
        ) {
          continue;
        }
        for (const view of this.writeRoots.get(mount.containerRoot) ?? []) {
          try {
            const root = fs.realpathSync.native(view);
            const relative = path.relative(root, file);
            if (!relative || relative.startsWith("../") || relative === "..") {
              continue;
            }
            const target = path.posix.join(mount.containerRoot, relative);
            if (
              resolveSandboxFsMount(mountsByContainer, target, this.containerOnlyMounts, {
                containerOnlyAsUnmapped: true,
              }) === mount
            ) {
              assertCurrent?.();
              return true;
            }
          } catch {
            continue;
          }
        }
      }
      return false;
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
    return await this.readDirectoryInternal(params);
  }

  private async readDirectoryInternal(params: {
    filePath: string;
    cwd?: string;
    signal?: AbortSignal;
    expectedPolicyPath?: string;
    requireComplete?: boolean;
  }): Promise<DirectoryEntry[]> {
    const resolvedPath = this.resolveResolvedPath(params);
    let target: SandboxResolvedFsPath;
    let canonicalHostPath: string;
    if (params.expectedPolicyPath !== undefined) {
      const resolved = await this.pathGuard.resolveReadPolicyTarget(resolvedPath, params.signal);
      if (
        normalizeContainerPathCore(resolved.policyPath) !==
        normalizeContainerPathCore(params.expectedPolicyPath)
      ) {
        throw new Error(
          `Sandbox directory changed after authorization: ${resolvedPath.containerPath}`,
        );
      }
      target = resolved.target;
      canonicalHostPath = resolved.canonicalHostPath;
    } else {
      const resolved = await this.pathGuard.resolveCanonicalReadTarget(
        resolvedPath,
        "list directories",
        params.signal,
      );
      target = resolved.target;
      canonicalHostPath = resolved.canonicalHostPath;
    }
    if (params.requireComplete === true) {
      const pinnedDirectory = this.pathGuard.resolvePinnedDirectoryEntry(
        target,
        "list directories",
      );
      const listingResult = await this.sandbox.backend.runShellCommand({
        script: buildAdmittedDirectoryShellScript(ADMITTED_DIRECTORY_PYTHON),
        args: [pinnedDirectory.mountRootPath, pinnedDirectory.relativePath, target.containerPath],
        allowFailure: true,
        signal: params.signal,
      });
      if (listingResult.code !== 0) {
        throw new Error(admittedDirectoryListingErrorMessage(listingResult.code, params.filePath));
      }
      const entries = parseAdmittedDirectoryOutput(
        listingResult.stdout.toString("utf8"),
        params.filePath,
      );
      const visibleEntries = omitOpenClawIdKeys(canonicalHostPath, entries);
      if (visibleEntries.length !== entries.length) {
        throw new Error(
          `Cannot copy sandbox directory completely: protected entries are omitted: ${target.containerPath}`,
        );
      }
      return visibleEntries;
    }
    const result = await this.runCheckedCommand({
      ...buildPinnedMutationPlan({
        kind: "readdir",
        target,
        pinned: this.pathGuard.resolvePinnedDirectoryEntry(target, "list directories"),
      }),
      signal: params.signal,
    });
    const entries = parseDirectoryEntries(result.stdout.toString("utf8"));
    const visibleEntries = omitOpenClawIdKeys(canonicalHostPath, entries);
    return visibleEntries;
  }

  private async readAdmittedDirectoryEntries(params: {
    filePath: string;
    cwd?: string;
    expectedPolicyPath: string;
    signal?: AbortSignal;
  }): Promise<AdmittedDirectoryEntry[]> {
    const entries = await this.readDirectoryInternal({
      filePath: params.filePath,
      cwd: params.cwd,
      expectedPolicyPath: params.expectedPolicyPath,
      requireComplete: true,
      signal: params.signal,
    });
    return entries.map((entry) => ({
      name: entry.name,
      isDirectory: entry.isDirectory,
      isFile: entry.isFile ?? !entry.isDirectory,
    }));
  }

  private withMutation(
    pin: PinnedSandboxEntry,
    contents: Buffer | undefined | null,
    plan: CheckedCommand,
  ) {
    const roots = this.writeRoots.get(pin.mountRootPath);
    if (!roots?.length) {
      throw new Error("Cannot identify sandbox file destination");
    }
    const checks: (() => void)[] = [];
    let execute = () => this.runCheckedCommand(plan, checks);
    for (const root of new Set(roots)) {
      const file = path.join(root, pin.relativeParentPath, pin.basename);
      const next = execute;
      execute =
        contents === null
          ? () => withRestrictedShellRemoval(file, next)
          : () =>
              withRestrictedShellWrite(file, contents, (guard) => {
                if (guard) {
                  checks.push(guard.assertCurrent);
                }
                return next();
              });
    }
    return execute();
  }

  async copyFile(params: Parameters<NonNullable<SandboxFsBridge["copyFile"]>>[0]): Promise<void> {
    const source = this.resolveResolvedPath({ filePath: params.sourcePath, cwd: params.cwd });
    const destination = this.resolveResolvedPath({
      filePath: params.destinationPath,
      cwd: params.cwd,
    });
    this.ensureWriteAccess(destination, "copy files");
    const expectedPolicyPath = params.expectedPolicyPath;
    const resolvedSource =
      expectedPolicyPath === undefined
        ? undefined
        : await this.pathGuard.resolveReadPolicyTarget(source, params.signal);
    if (
      resolvedSource &&
      expectedPolicyPath !== undefined &&
      normalizeContainerPathCore(resolvedSource.policyPath) !==
        normalizeContainerPathCore(expectedPolicyPath)
    ) {
      throw new Error(`Sandbox file changed after authorization: ${source.containerPath}`);
    }
    if (resolvedSource) {
      const sourceStat = await this.stat({
        filePath: params.sourcePath,
        cwd: params.cwd,
        signal: params.signal,
      });
      if (!sourceStat || sourceStat.type !== "file") {
        throw new Error(`Cannot copy unsupported filesystem entry: ${source.containerPath}`);
      }
    }
    const copySource = resolvedSource?.target ?? source;
    const sourcePinned = resolvedSource
      ? this.pathGuard.resolvePinnedEntry(copySource, "copy files")
      : await this.pathGuard.resolveAnchoredPinnedEntry(source, "copy files", params.signal);
    const pinned = await this.resolveMutationPin(
      destination,
      params.pinnedPath,
      "copy files",
      params.signal,
    );
    await this.withMutation(pinned, undefined, {
      ...buildPinnedMutationPlan({
        kind: "copy",
        sourceTarget: copySource,
        destinationTarget: destination,
        source: sourcePinned,
        destination: pinned,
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
        `sandbox create failed for ${containerPath}: ${formatSandboxHelperStderr(result.stderr)}`,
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
    const plan = {
      ...buildPinnedMutationPlan({
        kind,
        target,
        pinned,
        mkdir: params.mkdir !== false,
      }),
      allowFailure: kind === "create" ? true : undefined,
      stdin: buffer,
      signal: params.signal,
    };
    const result =
      kind === "write"
        ? await this.withMutation(pinned, buffer, plan)
        : await this.runCheckedCommand(plan);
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
    const pinned = this.pathGuard.resolvePinnedEntry(
      params.pinnedPath === undefined
        ? target
        : this.authorizedPinnedTarget(target, params.pinnedPath, "remove files"),
      "remove files",
    );
    await this.withMutation(pinned, null, {
      ...buildPinnedMutationPlan({
        kind: "remove",
        target,
        pinned,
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
    const destination = this.pathGuard.resolvePinnedEntry(to, "rename files");
    await this.withMutation(destination, undefined, {
      ...buildPinnedMutationPlan({
        kind: "rename",
        sourceTarget: from,
        destinationTarget: to,
        source: this.pathGuard.resolvePinnedEntry(from, "rename files"),
        destination,
      }),
      signal: params.signal,
    });
  }

  async statCopySource(
    params: Parameters<SandboxFsBridge["stat"]>[0],
  ): Promise<SandboxFsStat | null> {
    const stat = await this.stat({
      filePath: params.filePath,
      cwd: params.cwd,
      signal: params.signal,
    });
    if (stat?.type === "other") {
      if (params.expectedPolicyPath !== undefined) {
        const canonical = await this.stat(params);
        if (canonical?.type === "file") {
          return { ...canonical, type: "other" };
        }
      }
      throw new Error(
        `Cannot copy unsupported filesystem entry: ${this.resolveResolvedPath(params).containerPath}`,
      );
    }
    return stat;
  }

  async stat(params: Parameters<SandboxFsBridge["stat"]>[0]): Promise<SandboxFsStat | null> {
    const target = this.resolveResolvedPath(params);
    if (
      params.expectedPolicyPath !== undefined ||
      (await this.pathGuard.isLinkFree(target.containerPath, params.signal))
    ) {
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
      checks: [{ target: resolved.target, options: { action: "stat files" } }],
      script: 'set -eu\ncd -- "$1"\nLC_ALL=C stat -c "%F|%s|%y" -- "$2"',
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
    plan: CheckedCommand,
    checks?: readonly (() => void)[],
  ): Promise<SandboxBackendCommandResult> {
    await this.pathGuard.assertPathChecks(plan.checks, plan.signal);
    const command = {
      script: plan.script,
      args: plan.args,
      stdin: plan.stdin,
      allowFailure: plan.allowFailure,
      signal: plan.signal,
    };
    if (checks?.length) {
      const assertMutation = () => {
        for (const check of checks) {
          check();
        }
      };
      if (this.runGuardedMutation) {
        return await this.runGuardedMutation(command, assertMutation);
      }
      assertMutation();
    }
    return await this.sandbox.backend.runShellCommand(command);
  }

  private ensureWriteAccess(target: SandboxResolvedFsPath, action: string) {
    if (this.sandbox.workspaceAccess === "ro" || !target.writable) {
      throw new Error(`Sandbox path is read-only; cannot ${action}: ${target.containerPath}`);
    }
  }

  private resolveResolvedPath(params: { filePath: string; cwd?: string }): SandboxResolvedFsPath {
    const target = resolveSandboxFsPathWithMounts(this.pathInput(params));
    assertNotOpenClawIdKey(target.hostPath);
    return target;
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
