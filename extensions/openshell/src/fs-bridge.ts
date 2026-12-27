import fsPromises from "node:fs/promises";
import path from "node:path";
import {
  assertNoSymlinkParents,
  isPathInside,
  root as fsRoot,
} from "openclaw/plugin-sdk/file-access-runtime";
import { lstatIfExists } from "openclaw/plugin-sdk/path-existence-runtime";
import type {
  DirectoryEntry,
  SandboxFsBridge,
  SandboxFsStat,
  SandboxResolvedPath,
} from "openclaw/plugin-sdk/sandbox";
import {
  createWritableRenameTargetResolver,
  resolveReadOnlyWorkspaceSkillMounts,
} from "openclaw/plugin-sdk/sandbox";
import { extractErrorCode, FsSafeError } from "openclaw/plugin-sdk/security-runtime";
import type { OpenShellFsBridgeContext, OpenShellMirrorBackend } from "./backend.types.js";
import {
  containsMirrorHostOnlyPath,
  isMirrorHostOnlyChild,
  isMirrorHostOnlyNamePath,
  isMirrorHostOnlyPath,
  MIRROR_ALIAS_LOOKUP_INCONCLUSIVE,
} from "./mirror.js";
import {
  isOpenShellRemotePathInside,
  resolveOpenShellWorkspaceRoot,
  type OpenShellWorkspaceRoot,
} from "./workspace-roots.js";

type ResolvedMountPath = SandboxResolvedPath & {
  hostPath: string;
  mountHostRoot: string;
  mirrorDepthOffset: number;
  owner: "workspace" | "agent";
  writable: boolean;
};

const MIRROR_HOST_ONLY_PREFIX = "Sandbox path is host-only in OpenShell mirror mode; cannot ";

export class OpenShellFsBridge implements SandboxFsBridge {
  private readonly resolveRenameTargets = createWritableRenameTargetResolver(
    (target) => this.resolveTarget(target),
    (target, action) => this.ensureWritable(target, action, true),
  );

  constructor(
    private readonly sandbox: OpenShellFsBridgeContext,
    private readonly backend: OpenShellMirrorBackend,
  ) {}

  resolvePath(params: { filePath: string; cwd?: string }): SandboxResolvedPath {
    const target = this.resolveTarget(params);
    return {
      hostPath: target.hostPath,
      relativePath: target.relativePath,
      containerPath: target.containerPath,
    };
  }

  async readFile(params: Parameters<SandboxFsBridge["readFile"]>[0]): Promise<Buffer> {
    const target = this.resolveTarget(params);
    const hostPath = target.hostPath;
    this.assertNotMirrorHostOnlyName(target, "read files");
    try {
      await assertLocalPathSafety({
        target,
        allowFinalSymlinkForUnlink: false,
      });
    } catch (err) {
      throw toSandboxReadError(err, target.containerPath, true);
    }
    try {
      await this.assertNotMirrorExcluded(target, "read files");
    } catch (err) {
      if (isMirrorHostOnlyError(err)) {
        throw err;
      }
      throw toSandboxReadError(err, target.containerPath);
    }
    try {
      const root = await fsRoot(target.mountHostRoot);
      return (
        await root.read(relativeToRoot(target, hostPath), {
          hardlinks: "reject",
          maxBytes: params.maxBytes ?? Infinity,
        })
      ).buffer;
    } catch (err) {
      throw toSandboxReadError(err, target.containerPath);
    }
  }

  async readDirectory(
    params: Parameters<NonNullable<SandboxFsBridge["readDirectory"]>>[0],
  ): Promise<DirectoryEntry[]> {
    const target = this.resolveTarget(params);
    this.assertNotMirrorHostOnlyName(target, "list directories");
    try {
      await assertLocalPathSafety({
        target,
        allowFinalSymlinkForUnlink: false,
      });
      await this.assertNotMirrorExcluded(target, "list directories");
    } catch (err) {
      if (isMirrorHostOnlyError(err)) {
        throw err;
      }
      throw toSandboxMutationError(err, "list directories", target.containerPath);
    }
    const hostPath = target.hostPath;
    const root = await fsRoot(target.mountHostRoot);
    const entries: DirectoryEntry[] = [];
    const baseParts = this.mirrorHostRelativeParts(target);
    for await (const { name, isDirectory } of root.entries(relativeToRoot(target, hostPath), {
      order: "sorted",
    })) {
      const childDepth = target.mirrorDepthOffset + baseParts.length;
      if (await isMirrorHostOnlyChild(hostPath, name, childDepth).catch(() => true)) {
        continue;
      }
      entries.push({ name, isDirectory });
    }
    return entries;
  }

  async writeFile(params: Parameters<SandboxFsBridge["writeFile"]>[0]): Promise<void> {
    await this.writeLocalFile(params, "write");
  }

  async createFileExclusive(
    params: Parameters<NonNullable<SandboxFsBridge["createFileExclusive"]>>[0],
  ): Promise<"created" | "exists"> {
    return this.writeLocalFile(params, "create");
  }

  private async writeLocalFile(
    params: Parameters<SandboxFsBridge["writeFile"]>[0],
    method: "write" | "create",
  ): Promise<"created" | "exists"> {
    const target = this.resolveTarget(params);
    const hostPath = target.hostPath;
    const action = method === "create" ? "create files" : "write files";
    this.ensureWritable(target, action);
    this.assertNotMirrorHostOnlyName(target, action);
    try {
      await assertLocalPathSafety({
        target,
        allowFinalSymlinkForUnlink: false,
      });
    } catch (err) {
      throw toSandboxMutationError(err, action, target.containerPath);
    }
    await this.assertNotMirrorExcluded(target, action, false, true);
    const buffer = Buffer.isBuffer(params.data)
      ? params.data
      : Buffer.from(params.data, params.encoding ?? "utf8");
    const root = await fsRoot(target.mountHostRoot);
    try {
      await root[method](relativeToRoot(target, hostPath), buffer, {
        mkdir: method === "create" ? params.mkdir !== false : params.mkdir,
        mutationSymlinks: "reject",
      });
    } catch (error) {
      if (method === "create" && error instanceof FsSafeError && error.code === "already-exists") {
        return "exists";
      }
      throw toSandboxMutationError(error, action, target.containerPath);
    }
    await this.backend.syncLocalPathToRemote(hostPath, target.containerPath, {
      localRoot: target.mountHostRoot,
      depthOffset: target.mirrorDepthOffset,
    });
    return "created";
  }

  async mkdirp(params: { filePath: string; cwd?: string; signal?: AbortSignal }): Promise<void> {
    const target = this.resolveTarget(params);
    this.ensureWritable(target, "create directories");
    this.assertNotMirrorHostOnlyName(target, "create directories");
    try {
      await assertLocalPathSafety({
        target,
        allowFinalSymlinkForUnlink: false,
      });
    } catch (err) {
      throw toSandboxMutationError(err, "create directories", target.containerPath);
    }
    await this.assertNotMirrorExcluded(target, "create directories", false, true);
    await this.backend.mkdirpRemotePath(target.containerPath, params.signal);
    const relativePath = relativeToRoot(target, target.hostPath);
    if (relativePath) {
      await (await fsRoot(target.mountHostRoot)).mkdir(relativePath);
    }
  }

  async remove(params: Parameters<SandboxFsBridge["remove"]>[0]): Promise<void> {
    const target = this.resolveTarget(params);
    this.ensureWritable(target, "remove files", params.recursive);
    this.assertNotMirrorHostOnlyName(target, "remove files");
    try {
      await assertLocalPathSafety({
        target,
        allowFinalSymlinkForUnlink: true,
      });
    } catch (err) {
      throw toSandboxMutationError(err, "remove files", target.containerPath);
    }
    await this.assertNotMirrorExcluded(target, "remove files", params.recursive === true);
    await this.backend.removeRemotePath(target.containerPath, {
      recursive: params.recursive ?? false,
      signal: params.signal,
      ignoreMissing: params.force !== false,
    });
    await removeLocalRootPath({
      force: params.force,
      recursive: params.recursive,
      target,
    });
  }

  async rename(params: Parameters<SandboxFsBridge["rename"]>[0]): Promise<void> {
    const { from, to } = this.resolveRenameTargets(params);
    this.assertNotMirrorHostOnlyName(from, "rename files");
    this.assertNotMirrorHostOnlyName(to, "rename files");
    try {
      await assertLocalPathSafety({
        target: from,
        allowFinalSymlinkForUnlink: true,
      });
    } catch (err) {
      throw toSandboxMutationError(err, "rename files", from.containerPath);
    }
    try {
      await assertLocalPathSafety({
        target: to,
        allowFinalSymlinkForUnlink: false,
      });
    } catch (err) {
      throw toSandboxMutationError(err, "rename files", to.containerPath);
    }
    await this.assertNotMirrorExcluded(from, "rename files", true);
    await this.assertNotMirrorExcluded(to, "rename files", true, true);
    await assertRenameSupported(from, to);
    await this.backend.renameRemotePath(from.containerPath, to.containerPath, params.signal);
    const root = await fsRoot(from.mountHostRoot);
    const fromRelativePath = relativeToRoot(from, from.hostPath);
    const toRelativePath = relativeToRoot(to, to.hostPath);
    const parentPath = path.dirname(toRelativePath);
    if (parentPath !== "." && parentPath !== "") {
      await root.mkdir(parentPath);
    }
    await root.move(fromRelativePath, toRelativePath, { overwrite: true });
  }

  async stat(params: Parameters<SandboxFsBridge["stat"]>[0]): Promise<SandboxFsStat | null> {
    const target = this.resolveTarget(params);
    const hostPath = target.hostPath;
    this.assertNotMirrorHostOnlyName(target, "inspect files");
    try {
      await assertLocalPathSafety({
        target,
        allowFinalSymlinkForUnlink: false,
      });
    } catch (err) {
      if (isOptionalReadAbsentError(err)) {
        return null;
      }
      throw toSandboxMutationError(err, "inspect files", target.containerPath);
    }
    await this.assertNotMirrorExcluded(target, "inspect files");
    const stats = await lstatIfExists(hostPath, "ENOENT_OR_ENOTDIR");
    if (!stats) {
      return null;
    }
    return {
      type: stats.isDirectory() ? "directory" : stats.isFile() ? "file" : "other",
      size: stats.size,
      mtimeMs: stats.mtimeMs,
    };
  }

  private mirrorHostRelativeParts(target: ResolvedMountPath): string[] {
    const relative = path.relative(target.mountHostRoot, target.hostPath);
    return relative ? relative.split(path.sep) : [];
  }

  private assertNotMirrorHostOnlyName(target: ResolvedMountPath, action: string): void {
    const parts = this.mirrorHostRelativeParts(target);
    if (isMirrorHostOnlyNamePath(parts, target.mirrorDepthOffset)) {
      throw new Error(`${MIRROR_HOST_ONLY_PREFIX}${action}: ${target.containerPath}`);
    }
  }

  private async assertNotMirrorExcluded(
    target: ResolvedMountPath,
    action: string,
    includeDescendants = false,
    refuseAmbiguousAlias = false,
  ): Promise<void> {
    const parts = this.mirrorHostRelativeParts(target);
    try {
      if (
        (await isMirrorHostOnlyPath(
          target.mountHostRoot,
          parts,
          target.mirrorDepthOffset,
          refuseAmbiguousAlias,
        )) ||
        (includeDescendants &&
          (await containsMirrorHostOnlyPath(target.mountHostRoot, parts, target.mirrorDepthOffset)))
      ) {
        throw new Error(`${MIRROR_HOST_ONLY_PREFIX}${action}: ${target.containerPath}`);
      }
    } catch (error) {
      if (isMirrorHostOnlyError(error)) {
        throw error;
      }
      if (
        hasNativeFsPath(error) ||
        (error instanceof Error && error.message === MIRROR_ALIAS_LOOKUP_INCONCLUSIVE)
      ) {
        throw toSandboxMutationError(error, action, target.containerPath);
      }
      throw error;
    }
  }

  private ensureWritable(target: ResolvedMountPath, action: string, includeDescendants = false) {
    if (
      this.sandbox.workspaceAccess === "ro" ||
      !target.writable ||
      (includeDescendants &&
        this.readOnlyMounts().some((mount) =>
          isOpenShellRemotePathInside(target.containerPath, mount.containerPath),
        ))
    ) {
      throw new Error(`Sandbox path is read-only; cannot ${action}: ${target.containerPath}`);
    }
  }

  private readOnlyMounts() {
    const workdirs = [this.sandbox.containerWorkdir];
    if (
      this.sandbox.workspaceAccess !== "none" &&
      path.resolve(this.sandbox.workspaceDir) !== path.resolve(this.sandbox.agentWorkspaceDir)
    ) {
      workdirs.push(this.backend.remoteAgentWorkspaceDir || "/agent");
    }
    return [
      ...workdirs.flatMap((workdir) =>
        resolveReadOnlyWorkspaceSkillMounts({ ...this.sandbox, workdir }),
      ),
      ...(this.sandbox.readOnlyResourceMounts ?? []),
    ];
  }

  private containerMounts() {
    const workspaceRoot = path.resolve(this.sandbox.workspaceDir);
    const agentRoot = path.resolve(this.sandbox.agentWorkspaceDir);
    const hasAgentMount = this.sandbox.workspaceAccess !== "none" && workspaceRoot !== agentRoot;
    const agentContainerRoot = (this.backend.remoteAgentWorkspaceDir || "/agent").replace(
      /\\/g,
      "/",
    );
    const workspaceContainerRoot = this.sandbox.containerWorkdir.replace(/\\/g, "/");
    const containerMounts: OpenShellWorkspaceRoot<{
      hostRoot: string;
      writable: boolean;
    }>[] = [
      {
        remote: workspaceContainerRoot,
        owner: "workspace",
        value: {
          hostRoot: workspaceRoot,
          writable: this.sandbox.workspaceAccess !== "ro",
        },
      },
      ...(hasAgentMount
        ? [
            {
              remote: agentContainerRoot,
              owner: "agent" as const,
              value: {
                hostRoot: agentRoot,
                writable: this.sandbox.workspaceAccess === "rw",
              },
            },
          ]
        : []),
    ];
    containerMounts.unshift(
      ...this.readOnlyMounts().map((mount) => ({
        remote: mount.containerPath,
        owner:
          resolveOpenShellWorkspaceRoot(containerMounts, mount.containerPath)?.owner ?? "workspace",
        value: { hostRoot: path.resolve(mount.hostPath), writable: false },
      })),
    );
    return containerMounts;
  }

  get pathMappings(): NonNullable<SandboxFsBridge["pathMappings"]> {
    return this.containerMounts()
      .toSorted((a, b) => Number(a.owner === "agent") - Number(b.owner === "agent"))
      .map((mount) => ({ hostRoot: mount.value.hostRoot, containerRoot: mount.remote }));
  }

  private resolveTarget(params: { filePath: string; cwd?: string }): ResolvedMountPath {
    const workspaceRoot = path.resolve(this.sandbox.workspaceDir);
    const workspaceContainerRoot = this.sandbox.containerWorkdir.replace(/\\/g, "/");
    const agentContainerRoot = (this.backend.remoteAgentWorkspaceDir || "/agent").replace(
      /\\/g,
      "/",
    );
    const input = params.filePath;

    const containerMounts = this.containerMounts();
    const resolveContainerTarget = (containerPath: string): ResolvedMountPath | undefined => {
      const containerMount = resolveOpenShellWorkspaceRoot(containerMounts, containerPath);
      if (!containerMount) {
        return undefined;
      }
      const relative = path.posix.relative(containerMount.remote, containerPath) || "";
      const hostPath = relative
        ? path.resolve(containerMount.value.hostRoot, ...relative.split("/"))
        : containerMount.value.hostRoot;
      if (!isPathInside(containerMount.value.hostRoot, hostPath)) {
        throw new Error(`Sandbox path escapes allowed mounts; cannot access: ${input}`);
      }
      return {
        hostPath,
        relativePath:
          containerMount.owner === "agent"
            ? relative
              ? containerMount.remote + "/" + relative
              : containerMount.remote
            : path.posix.relative(workspaceContainerRoot, containerPath),
        containerPath: relative
          ? path.posix.join(containerMount.remote, relative)
          : containerMount.remote,
        mirrorDepthOffset: mirrorDepthOffsetForMount(
          containerMount.remote,
          containerMount.owner === "agent" ? agentContainerRoot : workspaceContainerRoot,
        ),
        mountHostRoot: containerMount.value.hostRoot,
        owner: containerMount.owner,
        writable: containerMount.value.writable,
      };
    };
    const containerCwd = params.cwd?.replace(/\\/g, "/");
    const cwdMount = containerCwd
      ? resolveOpenShellWorkspaceRoot(containerMounts, containerCwd)
      : undefined;
    const containerInput = path.posix.isAbsolute(input)
      ? input
      : cwdMount || !params.cwd
        ? path.posix.resolve(containerCwd ?? workspaceContainerRoot, input)
        : undefined;
    if (containerInput) {
      const target = resolveContainerTarget(containerInput);
      if (target) {
        return target;
      }
      if (
        cwdMount ||
        containerMounts.some(
          (mount) => input === mount.remote || input.startsWith(`${mount.remote}/`),
        )
      ) {
        throw new Error(`Sandbox path escapes allowed mounts; cannot access: ${input}`);
      }
    }

    const cwd = params.cwd ? path.resolve(params.cwd) : workspaceRoot;
    const hostPath = path.isAbsolute(input) ? path.resolve(input) : path.resolve(cwd, input);

    for (const mount of containerMounts) {
      if (isPathInside(mount.value.hostRoot, hostPath)) {
        const relative = path
          .relative(mount.value.hostRoot, hostPath)
          .split(path.sep)
          .join(path.posix.sep);
        const target = resolveContainerTarget(path.posix.join(mount.remote, relative));
        if (!target) {
          throw new Error(`Sandbox path escapes allowed mounts; cannot access: ${input}`);
        }
        return target;
      }
    }

    throw new Error(`Path escapes sandbox root (${workspaceRoot}): ${params.filePath}`);
  }
}

async function removeLocalRootPath(params: {
  target: ResolvedMountPath;
  recursive?: boolean;
  force?: boolean;
}): Promise<void> {
  const root = await fsRoot(params.target.mountHostRoot);
  const relativePath = relativeToRoot(params.target, params.target.hostPath);
  try {
    if (params.force === false) {
      await fsPromises.lstat(params.target.hostPath);
    }
    const targets =
      params.recursive && !relativePath
        ? (await root.list("")).map((name) =>
            relativeToRoot(params.target, path.join(params.target.hostPath, name)),
          )
        : [relativePath];
    for (const target of targets) {
      await root.remove(target, {
        force: params.force !== false,
        ...(params.recursive
          ? { recursive: true, order: "sorted" as const, maxEntries: Infinity, maxDepth: Infinity }
          : {}),
      });
    }
  } catch (err) {
    if (params.force !== false && isNotFoundError(err)) {
      return;
    }
    throw err;
  }
}

function relativeToRoot(target: ResolvedMountPath, hostPath: string): string {
  const relativePath = path.relative(target.mountHostRoot, hostPath);
  return relativePath ? `.${path.sep}${relativePath}` : "";
}

async function assertRenameSupported(
  from: ResolvedMountPath,
  to: ResolvedMountPath,
): Promise<void> {
  let stats: Awaited<ReturnType<typeof fsPromises.lstat>>;
  try {
    stats = await fsPromises.lstat(from.hostPath);
  } catch (err) {
    throw toSandboxMutationError(err, "rename files", from.containerPath);
  }
  if (stats.isSymbolicLink()) {
    throw new Error("Sandbox symlink rename sources are not supported by the local mirror bridge");
  }
  if (stats.isFile() && stats.nlink > 1) {
    throw new Error(
      "Sandbox hardlinked rename sources are not supported by the local mirror bridge",
    );
  }
  if (from.mountHostRoot !== to.mountHostRoot) {
    throw new Error("OpenShell cross-root mirror renames require pinned fs-safe support");
  }
  let destinationParentStats: Awaited<ReturnType<typeof fsPromises.lstat>>;
  try {
    destinationParentStats = await nearestExistingDirectoryStats({
      root: from.mountHostRoot,
      targetPath: path.dirname(to.hostPath),
      displayPath: path.posix.dirname(to.containerPath),
    });
  } catch (err) {
    if (hasNativeFsPath(err)) {
      throw toSandboxMutationError(err, "rename files", to.containerPath);
    }
    throw err;
  }
  if (stats.dev !== destinationParentStats.dev) {
    throw new Error("OpenShell cross-device mirror renames require pinned fs-safe support");
  }
}

async function nearestExistingDirectoryStats(params: {
  root: string;
  targetPath: string;
  displayPath: string;
}): Promise<Awaited<ReturnType<typeof fsPromises.lstat>>> {
  const rootPath = path.resolve(params.root);
  let cursor = path.resolve(params.targetPath);
  while (isPathInside(rootPath, cursor)) {
    const stats = await lstatIfExists(cursor, "ENOENT");
    if (stats) {
      if (!stats.isDirectory()) {
        throw new Error(
          `Sandbox rename destination parent is not a directory: ${params.displayPath}`,
        );
      }
      return stats;
    }
    const next = path.dirname(cursor);
    if (next === cursor) {
      break;
    }
    cursor = next;
  }
  return await fsPromises.lstat(rootPath);
}

function isNotFoundError(err: unknown): boolean {
  return (
    (err instanceof FsSafeError && err.code === "not-found") || extractErrorCode(err) === "ENOENT"
  );
}

function isMirrorHostOnlyError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(MIRROR_HOST_ONLY_PREFIX);
}

function mirrorRefusalReason(error: unknown): string {
  if (error instanceof FsSafeError) {
    return error.code;
  }
  const code = extractErrorCode(error);
  if (code) {
    return code;
  }
  if (error instanceof Error && /symlink/iu.test(error.message)) {
    return "symlink";
  }
  if (error instanceof Error && error.message === MIRROR_ALIAS_LOOKUP_INCONCLUSIVE) {
    return "ambiguous";
  }
  return "error";
}

function safeFsSafeDiagnostic(error: unknown): string | undefined {
  if (!(error instanceof FsSafeError)) {
    return undefined;
  }
  if (/[\\/]/u.test(error.message)) {
    return undefined;
  }
  return error.message;
}

function toSandboxMutationError(error: unknown, action: string, containerPath: string): Error {
  const reason = mirrorRefusalReason(error);
  const diagnostic =
    error instanceof Error && error.message === MIRROR_ALIAS_LOOKUP_INCONCLUSIVE
      ? error.message
      : safeFsSafeDiagnostic(error);
  const detail = diagnostic ? `${reason}: ${diagnostic}` : reason;
  return Object.assign(
    new Error(`Sandbox boundary checks failed; cannot ${action}: ${containerPath} (${detail})`, {
      cause: toSanitizedCause(error, containerPath, detail),
    }),
    { code: reason },
  );
}

function toSanitizedCause(error: unknown, containerPath: string, reason: string): Error {
  const message = `Sandbox path refusal: ${containerPath} (${reason})`;
  if (error instanceof FsSafeError) {
    return new FsSafeError(error.code, safeFsSafeDiagnostic(error) ?? message);
  }
  const code = extractErrorCode(error);
  return code ? Object.assign(new Error(message), { code }) : new Error(message);
}

function toSandboxReadError(error: unknown, containerPath: string, normalizeAbsent = false): Error {
  const reason = mirrorRefusalReason(error);
  const cause =
    normalizeAbsent && isOptionalReadAbsentError(error)
      ? new FsSafeError("not-found", "file not found")
      : toSanitizedCause(error, containerPath, reason);
  return new Error(`Sandbox boundary checks failed; cannot read files: ${containerPath}`, {
    cause,
  });
}

function isOptionalReadAbsentError(error: unknown): boolean {
  const code = error instanceof FsSafeError ? error.code : extractErrorCode(error);
  return code === "not-file" || code === "not-found" || code === "ENOTDIR";
}

function hasNativeFsPath(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const pathValue: unknown = Reflect.get(error, "path");
  return typeof pathValue === "string" && pathValue.length > 0;
}

function mirrorDepthOffsetForMount(mountRemote: string, ownerRoot: string): number {
  const relative = path.posix.relative(
    path.posix.resolve(ownerRoot),
    path.posix.resolve(mountRemote),
  );
  if (
    !relative ||
    relative === "." ||
    relative === ".." ||
    relative.startsWith("../") ||
    path.posix.isAbsolute(relative)
  ) {
    return 0;
  }
  return relative.split("/").filter(Boolean).length;
}

async function assertLocalPathSafety(params: {
  target: ResolvedMountPath;
  allowFinalSymlinkForUnlink: boolean;
}): Promise<void> {
  const { hostPath, mountHostRoot } = params.target;
  const unlinkSymlink =
    params.allowFinalSymlinkForUnlink &&
    hostPath !== mountHostRoot &&
    (await lstatIfExists(hostPath, "ENOENT"))?.isSymbolicLink();
  await assertNoSymlinkParents({
    rootDir: mountHostRoot,
    targetPath: unlinkSymlink ? path.dirname(hostPath) : hostPath,
    messagePrefix: `Sandbox boundary checks failed: ${params.target.containerPath}`,
  });
}
