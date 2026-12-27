import path from "node:path";
import {
  GUEST_FILESYSTEM_CREATE_EXISTS_EXIT_CODE,
  GUEST_FILESYSTEM_READ_NOT_FOUND_EXIT_CODE,
} from "@openclaw/fs-safe/guest";
import { parseDirectoryEntries, type DirectoryEntry } from "../../infra/directory-entries.js";
import { FsSafeError } from "../../infra/fs-safe.js";
import { assertNotOpenClawIdKey, omitOpenClawIdKeys } from "../openclaw-id-key-path.js";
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
import { SANDBOX_FILE_IDENTITY } from "./file-mutation-identity.js";
import {
  buildPinnedMutationArgs,
  PINNED_MUTATION_ACTION_LABELS,
  SANDBOX_PINNED_MUTATION_PYTHON_SHELL_LITERAL,
  SANDBOX_PINNED_READ_PYTHON_SHELL_LITERAL,
  SANDBOX_PINNED_READ_TOO_LARGE_EXIT_CODE,
} from "./fs-bridge-mutation-helper.js";
import { createWritableRenameTargetResolver } from "./fs-bridge-rename-targets.js";
import {
  hasMultipleHardlinks,
  parseSandboxStatMtimeMs,
  parseSandboxStatSize,
} from "./fs-bridge-stat-parse.js";
import type {
  AdmittedDirectoryEntry,
  CopySourceAdmission,
  SandboxFsBridge,
  SandboxFsStat,
  SandboxResolvedPath,
} from "./fs-bridge.types.js";
import { isPathInsideContainerRoot, relativePathEscapesContainerRoot } from "./path-utils.js";
import {
  resolveRemoteCanonicalPath,
  type RemoteCanonicalPath,
} from "./remote-fs-bridge-canonical-path.js";
import {
  buildRemoteProtectedSkillRoots,
  resolveRemoteMountByContainerPath,
  resolveRemoteMountByLocalPath,
  normalizeContainerPath,
  type RemoteMountInfo,
  toPosixRelative,
} from "./remote-fs-bridge-paths.js";
import {
  authorizedRemotePinnedPath,
  resolveRemotePinnedCanonicalFrame,
  type RemotePinnedTarget,
} from "./remote-fs-bridge-pinned-frame.js";
import { resolveReadOnlyWorkspaceSkillMounts } from "./workspace-mounts.js";

type ResolvedRemotePath = SandboxResolvedPath & {
  writable: boolean;
  mountRootPath: string;
};

type RemotePathIdentityResult =
  | { kind: "identity"; value: string }
  | { kind: "missing" }
  | { kind: "error" };

export type RemoteShellSandboxHandle = {
  remoteWorkspaceDir: string;
  remoteAgentWorkspaceDir: string;
  runRemoteShellScript(params: SandboxBackendCommandParams): Promise<SandboxBackendCommandResult>;
};

export function createRemoteShellSandboxFsBridge(params: {
  sandbox: SandboxFsBridgeContext;
  runtime: RemoteShellSandboxHandle;
}): SandboxFsBridge {
  return new RemoteShellSandboxFsBridge(params.sandbox, params.runtime);
}

class RemoteShellSandboxFsBridge implements SandboxFsBridge {
  private readonly resolveRenameTargets = createWritableRenameTargetResolver(
    (target) => this.resolveTarget(target),
    (target, action) => this.ensureWritable(target, action),
  );

  readonly copySourceAdmission: CopySourceAdmission = {
    resolvePolicyPaths: async (params) => await this.resolveCopySourcePolicyPaths(params),
    readDirectory: async (params) => await this.readAdmittedDirectoryEntries(params),
  };

  constructor(
    private readonly sandbox: SandboxFsBridgeContext,
    private readonly runtime: RemoteShellSandboxHandle,
  ) {}

  resolvePath(params: { filePath: string; cwd?: string }): SandboxResolvedPath {
    const target = this.resolveTarget(params);
    return {
      relativePath: target.relativePath,
      containerPath: target.containerPath,
    };
  }

  get pathMappings(): NonNullable<SandboxFsBridge["pathMappings"]> {
    const mounts = this.getMounts();
    return [...new Set(mounts.map((mount) => mount.containerRoot))].map((containerRoot) => ({
      hostRoot: resolveRemoteMountByContainerPath(mounts, containerRoot)!.localRoot,
      containerRoot,
    }));
  }

  async [SANDBOX_FILE_IDENTITY](params: {
    filePath: string;
    cwd?: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const target = this.resolveTarget(params);
    const { canonicalPath } = await this.resolveCanonicalPath({
      containerPath: target.containerPath,
      mountRootPath: target.mountRootPath,
      action: "identify files",
      signal: params.signal,
    });
    return canonicalPath;
  }

  private async resolveCopySourcePolicyPaths(params: {
    filePath: string;
    cwd?: string;
    signal?: AbortSignal;
  }): Promise<[string, ...string[]]> {
    const target = this.resolveTarget(params);
    if (await this.remotePathIsDirectory(target.containerPath, params.signal)) {
      const canonical = await this.resolveCanonicalPath({
        containerPath: target.containerPath,
        mountRootPath: target.mountRootPath,
        action: "authorize file reads",
        signal: params.signal,
      });
      if (!resolveRemoteMountByContainerPath(this.getMounts(), canonical.logicalPath)) {
        throw new Error(
          `Sandbox path escapes allowed mounts; cannot authorize file reads: ${target.containerPath}`,
        );
      }
      return await this.resolveCanonicalPolicyPaths(
        canonical.canonicalPath,
        canonical.logicalPath,
        target.containerPath,
        params.signal,
      );
    }
    const { parentCanonical, basename, policyPath } = await this.resolveCanonicalCopyParent(
      target,
      "authorize file reads",
      params.signal,
    );
    return await this.resolveCanonicalPolicyPaths(
      parentCanonical.canonicalPath,
      policyPath,
      target.containerPath,
      params.signal,
      basename,
    );
  }

  private async resolveCanonicalPolicyPaths(
    canonicalDirectoryPath: string,
    selectedPolicyPath: string,
    copySourcePath: string,
    signal?: AbortSignal,
    leafBasename?: string,
  ): Promise<[string, ...string[]]> {
    const paths: [string, ...string[]] = [selectedPolicyPath];
    const mounts = this.getMounts();
    const policyDirectory = leafBasename
      ? path.posix.dirname(selectedPolicyPath)
      : selectedPolicyPath;
    const selectedMount = resolveRemoteMountByContainerPath(mounts, policyDirectory);
    if (!selectedMount) {
      throw new Error("remote mount lookup failed");
    }
    const selectedRelativeDirectory = path.posix.relative(
      selectedMount.containerRoot,
      policyDirectory,
    );
    const segments = selectedRelativeDirectory.split("/").filter(Boolean);
    const prefixes: string[] = [];
    const prefixPaths: string[] = [];
    for (let index = 0; index <= segments.length; index += 1) {
      const prefix = segments.slice(0, index).join("/");
      prefixes.push(prefix);
      prefixPaths.push(
        prefix ? path.posix.join(selectedMount.containerRoot, prefix) : selectedMount.containerRoot,
      );
    }
    const results = await this.resolveRemotePathIdentities(
      [...prefixPaths, ...mounts.map((mount) => mount.containerRoot)],
      copySourcePath,
      signal,
    );
    const prefixIdentities = new Map<string, string>();
    let existingPrefixCount = 0;
    let firstMissingIndex: number | undefined;
    for (const [index, prefix] of prefixes.entries()) {
      const result = results[index]!;
      if (result.kind === "error") {
        throw new Error(`remote mount identity lookup failed for copy source ${copySourcePath}`);
      }
      if (result.kind === "identity" && firstMissingIndex === undefined) {
        prefixIdentities.set(result.value, prefix);
        existingPrefixCount = index + 1;
      } else if (result.kind === "missing" && firstMissingIndex === undefined) {
        firstMissingIndex = index;
      }
    }
    if (existingPrefixCount === 0) {
      throw new Error(`remote mount identity lookup failed for copy source ${copySourcePath}`);
    }
    const anchorPrefix = prefixes[existingPrefixCount - 1]!;
    const missingDirectorySegments =
      firstMissingIndex === undefined ? [] : segments.slice(existingPrefixCount - 1);
    const anchorPolicyDirectory = anchorPrefix
      ? path.posix.join(selectedMount.containerRoot, anchorPrefix)
      : selectedMount.containerRoot;
    const anchorCanonicalDirectoryPath =
      missingDirectorySegments.length > 0
        ? (
            await this.resolveCanonicalPath({
              containerPath: anchorPolicyDirectory,
              mountRootPath: selectedMount.containerRoot,
              action: "authorize file reads",
              signal,
            })
          ).canonicalPath
        : canonicalDirectoryPath;
    const mountIdentities = new Map<string, RemotePathIdentityResult>();
    for (const [index, mount] of mounts.entries()) {
      mountIdentities.set(mount.containerRoot, results[prefixPaths.length + index]!);
    }
    const candidates: Array<{
      basePolicyPath: string;
      candidateCanonicalPath: string;
    }> = [];
    for (const mount of mounts) {
      const mountIdentity = mountIdentities.get(mount.containerRoot);
      if (mountIdentity?.kind === "error") {
        throw new Error(`remote mount identity lookup failed for copy source ${copySourcePath}`);
      }
      if (mountIdentity?.kind === "missing") {
        continue;
      }
      const canonicalRoot = await this.resolveCanonicalPath({
        containerPath: mount.containerRoot,
        mountRootPath: mount.containerRoot,
        action: "authorize file reads",
        signal,
      });
      const relative = path.posix.relative(
        canonicalRoot.canonicalPath,
        anchorCanonicalDirectoryPath,
      );
      let basePolicyPath = relativePathEscapesContainerRoot(relative)
        ? undefined
        : relative === ""
          ? mount.containerRoot
          : path.posix.join(mount.containerRoot, relative);
      if (!basePolicyPath) {
        const matchedPrefix =
          mountIdentity?.kind === "identity"
            ? prefixIdentities.get(mountIdentity.value)
            : undefined;
        if (matchedPrefix === undefined) {
          continue;
        }
        const remainder = path.posix.relative(matchedPrefix || ".", anchorPrefix || ".");
        basePolicyPath =
          remainder === "." ? mount.containerRoot : path.posix.join(mount.containerRoot, remainder);
      }
      if (!basePolicyPath || !isPathInsideContainerRoot(mount.containerRoot, basePolicyPath)) {
        continue;
      }
      const candidateCanonical = await this.resolveCanonicalPath({
        containerPath: basePolicyPath,
        mountRootPath: mount.containerRoot,
        action: "authorize file reads",
        signal,
      });
      candidates.push({
        basePolicyPath,
        candidateCanonicalPath: candidateCanonical.canonicalPath,
      });
    }
    const identityCandidates = candidates.filter(
      (candidate) => candidate.candidateCanonicalPath !== anchorCanonicalDirectoryPath,
    );
    let sourceIdentity: string | undefined;
    const candidateIdentityByPath = new Map<string, RemotePathIdentityResult>();
    if (identityCandidates.length > 0) {
      const uniqueCandidatePaths = [
        ...new Set(identityCandidates.map((candidate) => candidate.basePolicyPath)),
      ];
      const identityResults = await this.resolveRemotePathIdentities(
        [anchorCanonicalDirectoryPath, ...uniqueCandidatePaths],
        copySourcePath,
        signal,
      );
      const sourceResult = identityResults[0]!;
      if (sourceResult.kind !== "identity") {
        throw new Error(`remote mount identity lookup failed for copy source ${copySourcePath}`);
      }
      sourceIdentity = sourceResult.value;
      for (const [index, candidatePath] of uniqueCandidatePaths.entries()) {
        candidateIdentityByPath.set(candidatePath, identityResults[index + 1]!);
      }
    }
    const policyCandidates: Array<{
      policyPath: string;
      accepted: boolean;
      shadowCheck?: { sourcePrefixPath: string; effectiveMountRootPath: string };
    }> = [];
    for (const candidate of candidates) {
      if (candidate.candidateCanonicalPath !== anchorCanonicalDirectoryPath) {
        const candidateIdentity = candidateIdentityByPath.get(candidate.basePolicyPath)!;
        if (candidateIdentity.kind === "error") {
          throw new Error(`remote mount identity lookup failed for copy source ${copySourcePath}`);
        }
        if (candidateIdentity.kind !== "identity" || candidateIdentity.value !== sourceIdentity) {
          continue;
        }
      }
      const { basePolicyPath } = candidate;
      const policySegments = [...missingDirectorySegments, ...(leafBasename ? [leafBasename] : [])];
      const policyPath =
        policySegments.length > 0
          ? path.posix.join(basePolicyPath, ...policySegments)
          : basePolicyPath;
      const effectiveMount = resolveRemoteMountByContainerPath(mounts, policyPath);
      if (!effectiveMount) {
        continue;
      }
      if (isPathInsideContainerRoot(effectiveMount.containerRoot, basePolicyPath)) {
        policyCandidates.push({ policyPath, accepted: true });
        continue;
      }
      if (!isPathInsideContainerRoot(basePolicyPath, effectiveMount.containerRoot)) {
        continue;
      }
      const consumedRelative = path.posix.relative(basePolicyPath, effectiveMount.containerRoot);
      if (relativePathEscapesContainerRoot(consumedRelative)) {
        continue;
      }
      const consumedSegments = consumedRelative.split("/").filter(Boolean);
      if (consumedSegments.length > policySegments.length) {
        continue;
      }
      if (consumedSegments.some((segment, index) => segment !== policySegments[index])) {
        continue;
      }
      const remainingSegments = policySegments.slice(consumedSegments.length);
      const effectiveRelative = path.posix.relative(effectiveMount.containerRoot, policyPath);
      const normalizedEffectiveRelative = effectiveRelative === "." ? "" : effectiveRelative;
      if (normalizedEffectiveRelative !== remainingSegments.join("/")) {
        continue;
      }
      const sourcePrefixPath =
        consumedSegments.length > 0
          ? path.posix.join(anchorPolicyDirectory, ...consumedSegments)
          : anchorPolicyDirectory;
      policyCandidates.push({
        policyPath,
        accepted: false,
        shadowCheck: {
          sourcePrefixPath,
          effectiveMountRootPath: effectiveMount.containerRoot,
        },
      });
    }
    const shadowIndices = policyCandidates.flatMap((candidate, index) =>
      candidate.shadowCheck ? [index] : [],
    );
    if (shadowIndices.length > 0) {
      const shadowCheckPaths = shadowIndices.flatMap((index) => {
        const check = policyCandidates[index]!.shadowCheck!;
        return [check.sourcePrefixPath, check.effectiveMountRootPath];
      });
      const shadowResults = await this.resolveRemotePathIdentities(
        shadowCheckPaths,
        copySourcePath,
        signal,
      );
      for (const [pairIndex, candidateIndex] of shadowIndices.entries()) {
        const sourceResult = shadowResults[pairIndex * 2]!;
        const mountResult = shadowResults[pairIndex * 2 + 1]!;
        if (sourceResult.kind === "error" || mountResult.kind === "error") {
          throw new Error(`remote mount identity lookup failed for copy source ${copySourcePath}`);
        }
        if (
          sourceResult.kind === "identity" &&
          mountResult.kind === "identity" &&
          sourceResult.value === mountResult.value
        ) {
          policyCandidates[candidateIndex]!.accepted = true;
        }
      }
    }
    for (const candidate of policyCandidates) {
      if (candidate.accepted && !paths.includes(candidate.policyPath)) {
        paths.push(candidate.policyPath);
      }
    }
    return paths;
  }

  async readFile(params: Parameters<SandboxFsBridge["readFile"]>[0]): Promise<Buffer> {
    return (await this.readFileWithSource(params)).data;
  }

  async readFileWithSource(
    params: Parameters<SandboxFsBridge["readFile"]>[0],
  ): ReturnType<NonNullable<SandboxFsBridge["readFileWithSource"]>> {
    if (
      params.maxBytes !== undefined &&
      (!Number.isSafeInteger(params.maxBytes) || params.maxBytes < 0)
    ) {
      throw new RangeError("Sandbox file read limit must be a non-negative safe integer.");
    }
    const target = this.resolveTarget(params);
    const relativePath = path.posix.relative(target.mountRootPath, target.containerPath);
    if (
      relativePath === "" ||
      relativePath === "." ||
      relativePathEscapesContainerRoot(relativePath)
    ) {
      throw new Error(`Invalid sandbox entry target: ${target.containerPath}`);
    }
    let pinned: RemotePinnedTarget;
    if (params.expectedPolicyPath !== undefined) {
      pinned = await this.resolveAdmittedSourcePin(
        target,
        params.expectedPolicyPath,
        "read files",
        params.signal,
      );
    } else {
      pinned = await this.resolvePinnedTarget(target, "read files", params.signal);
    }
    const result = await this.runMutation({
      args: buildPinnedMutationArgs({
        kind: "read",
        pinned,
        maxBytes: params.maxBytes,
      }),
      signal: params.signal,
      allowFailure: true,
    });
    if (result.code === GUEST_FILESYSTEM_READ_NOT_FOUND_EXIT_CODE) {
      throw Object.assign(new Error(`Sandbox file not found: ${target.containerPath}`), {
        code: "ENOENT",
      });
    }
    if (result.code === SANDBOX_PINNED_READ_TOO_LARGE_EXIT_CODE) {
      throw new FsSafeError("too-large", "Sandbox file exceeds the bounded read limit.");
    }
    if (result.code !== 0) {
      throw new Error(
        `Sandbox read failed (${result.code}): ${result.stderr.toString("utf8").trim()}`,
      );
    }
    const logicalPath = path.posix.join(
      target.mountRootPath,
      pinned.relativeParentPath,
      pinned.basename,
    );
    const source = resolveRemoteMountByContainerPath(this.getMounts(), logicalPath);
    return {
      data: result.stdout,
      canonicalPath: path.posix.join(
        pinned.mountRootPath,
        pinned.relativeParentPath,
        pinned.basename,
      ),
      ...(source?.source === "workspace"
        ? { workspaceRelativePath: path.posix.relative(source.containerRoot, logicalPath) }
        : {}),
    };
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
    const target = this.resolveTarget(params);
    let pinned: RemotePinnedTarget;
    if (params.expectedPolicyPath !== undefined) {
      const canonical = await this.resolveCanonicalPath({
        containerPath: target.containerPath,
        mountRootPath: target.mountRootPath,
        action: "list directories",
        signal: params.signal,
      });
      if (canonical.logicalPath !== normalizeContainerPath(params.expectedPolicyPath)) {
        throw new Error(`Sandbox directory changed after authorization: ${target.containerPath}`);
      }
      if (!resolveRemoteMountByContainerPath(this.getMounts(), canonical.logicalPath)) {
        throw new Error(
          `Sandbox path escapes allowed mounts; cannot list directories: ${target.containerPath}`,
        );
      }
      const relativeToMountRoot = path.posix.relative(target.mountRootPath, target.containerPath);
      if (relativeToMountRoot !== "" && relativeToMountRoot !== ".") {
        const { policyPath } = await this.resolveCanonicalCopyParent(
          target,
          "list directories",
          params.signal,
        );
        if (policyPath !== normalizeContainerPath(params.expectedPolicyPath)) {
          const trailingSlash =
            target.containerPath.length > 1 && target.containerPath.endsWith("/");
          const symlinkProbe = trailingSlash
            ? target.containerPath.replace(/\/+$/u, "") || "/"
            : target.containerPath;
          const finalSymlink = await this.remotePathIsSymbolicLink(symlinkProbe, params.signal);
          if (!finalSymlink) {
            throw new Error(
              `Sandbox directory changed after authorization: ${target.containerPath}`,
            );
          }
          if (!trailingSlash) {
            return [];
          }
        }
      }
      if (params.requireComplete === true) {
        const listingPin = await this.resolvePinnedTarget(
          target,
          "list directories",
          params.signal,
          {
            directory: true,
            pinnedPath: canonical.canonicalPath,
          },
        );
        const entries = await this.listAdmittedDirectoryWithDescriptor(
          listingPin.mountRootPath,
          listingPin.relativeParentPath,
          canonical.canonicalPath,
          params.filePath,
          params.signal,
        );
        const visibleEntries = omitOpenClawIdKeys(
          path.posix.join(listingPin.mountRootPath, listingPin.relativeParentPath),
          entries,
        );
        if (visibleEntries.length !== entries.length) {
          throw new Error(
            `Cannot copy sandbox directory completely: protected entries are omitted: ${target.containerPath}`,
          );
        }
        return visibleEntries;
      }
      pinned = await this.resolvePinnedTarget(target, "list directories", params.signal, {
        directory: true,
        pinnedPath: canonical.canonicalPath,
      });
    } else {
      pinned = await this.resolvePinnedTarget(target, "list directories", params.signal, {
        directory: true,
      });
    }
    const result = await this.runMutation({
      args: buildPinnedMutationArgs({
        kind: "readdir",
        pinned: { mountRootPath: pinned.mountRootPath, relativePath: pinned.relativeParentPath },
      }),
      signal: params.signal,
    });
    const entries = parseDirectoryEntries(result.stdout.toString("utf8"));
    const visibleEntries = omitOpenClawIdKeys(
      path.posix.join(pinned.mountRootPath, pinned.relativeParentPath),
      entries,
    );
    return visibleEntries;
  }

  private async listAdmittedDirectoryWithDescriptor(
    mountRootPath: string,
    relativeParentPath: string,
    expectedPath: string,
    displayPath: string,
    signal?: AbortSignal,
  ): Promise<AdmittedDirectoryEntry[]> {
    const result = await this.runtime.runRemoteShellScript({
      script: buildAdmittedDirectoryShellScript(ADMITTED_DIRECTORY_PYTHON),
      args: [mountRootPath, relativeParentPath, expectedPath],
      signal,
      allowFailure: true,
    });
    if (result.code !== 0) {
      throw new Error(admittedDirectoryListingErrorMessage(result.code, displayPath));
    }
    return parseAdmittedDirectoryOutput(result.stdout.toString("utf8"));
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

  async copyFile(params: Parameters<NonNullable<SandboxFsBridge["copyFile"]>>[0]): Promise<void> {
    const source = this.resolveTarget({ filePath: params.sourcePath, cwd: params.cwd });
    const destination = this.resolveTarget({
      filePath: params.destinationPath,
      cwd: params.cwd,
    });
    await this.ensureRemoteWritable(destination, "copy files", params.signal);
    await this.assertNoHardlinkedFile({
      containerPath: destination.containerPath,
      signal: params.signal,
    });
    const sourcePinned =
      params.expectedPolicyPath !== undefined
        ? await this.resolveAdmittedSourcePin(
            source,
            params.expectedPolicyPath,
            "copy files",
            params.signal,
          )
        : await this.resolvePinnedTarget(source, "copy files", params.signal);
    const destinationPinned = await this.resolvePinnedTarget(
      destination,
      "copy files",
      params.signal,
      {
        pinnedPath: params.pinnedPath,
        requireWritable: true,
      },
    );
    await this.runMutation({
      args: buildPinnedMutationArgs({
        kind: "copy",
        source: sourcePinned,
        destination: destinationPinned,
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
        `Sandbox create failed for ${containerPath}: ${result.stderr.toString("utf8").trim()}`,
      );
    }
    return "created";
  }

  private async writeFileContents(
    params: Parameters<SandboxFsBridge["writeFile"]>[0],
    kind: "write" | "create",
  ) {
    const action = PINNED_MUTATION_ACTION_LABELS[kind];
    const target = this.resolveTarget(params);
    await this.ensureRemoteWritable(target, action, params.signal);
    const pinned = await this.resolvePinnedTarget(target, action, params.signal, {
      pinnedPath: params.pinnedPath,
      requireWritable: true,
    });
    if (kind === "write") {
      await this.assertNoHardlinkedFile({
        containerPath: target.containerPath,
        signal: params.signal,
      });
    }
    const buffer = Buffer.isBuffer(params.data)
      ? params.data
      : Buffer.from(params.data, params.encoding ?? "utf8");
    const result = await this.runMutation({
      args: buildPinnedMutationArgs({
        kind,
        pinned,
        mkdir: params.mkdir !== false,
      }),
      stdin: buffer,
      allowFailure: kind === "create" ? true : undefined,
      signal: params.signal,
    });
    return { result, containerPath: target.containerPath };
  }

  async mkdirp(params: Parameters<SandboxFsBridge["mkdirp"]>[0]): Promise<void> {
    const target = this.resolveTarget(params);
    await this.ensureRemoteWritable(target, "create directories", params.signal);
    const relativePath = path.posix.relative(target.mountRootPath, target.containerPath);
    if (relativePathEscapesContainerRoot(relativePath)) {
      throw new Error(
        `Sandbox path escapes allowed mounts; cannot create directories: ${target.containerPath}`,
      );
    }
    if (relativePath === "" || relativePath === ".") {
      return;
    }
    const pinned = await this.resolvePinnedTarget(target, "create directories", params.signal, {
      pinnedPath: params.pinnedPath,
      requireWritable: true,
      directory: true,
    });
    await this.runMutation({
      args: buildPinnedMutationArgs({
        kind: "mkdirp",
        pinned: { mountRootPath: pinned.mountRootPath, relativePath: pinned.relativeParentPath },
      }),
      signal: params.signal,
    });
  }

  async remove(params: Parameters<SandboxFsBridge["remove"]>[0]): Promise<void> {
    const target = this.resolveTarget(params);
    await this.ensureRemoteWritable(target, "remove files", params.signal, params.recursive);
    const exists = await this.remotePathExists(target.containerPath, params.signal);
    if (!exists) {
      if (params.force === false) {
        throw new Error(`Sandbox path not found; cannot remove files: ${target.containerPath}`);
      }
      return;
    }
    const pinned = await this.resolvePinnedTarget(target, "remove files", params.signal, {
      pinnedPath: params.pinnedPath,
      requireWritable: true,
      includeDescendants: params.recursive,
    });
    await this.runMutation({
      args: buildPinnedMutationArgs({
        kind: "remove",
        pinned,
        recursive: params.recursive,
        force: params.force,
      }),
      signal: params.signal,
      allowFailure: params.force !== false,
    });
  }

  async rename(params: Parameters<SandboxFsBridge["rename"]>[0]): Promise<void> {
    const { from, to } = this.resolveRenameTargets(params);
    await this.ensureRemoteWritable(from, "rename files", params.signal, true);
    await this.ensureRemoteWritable(to, "rename files", params.signal, true);
    const fromPinned = await this.resolvePinnedTarget(from, "rename files", params.signal, {
      requireWritable: true,
      includeDescendants: true,
    });
    const toPinned = await this.resolvePinnedTarget(to, "rename files", params.signal, {
      requireWritable: true,
      includeDescendants: true,
    });
    await this.runMutation({
      args: buildPinnedMutationArgs({
        kind: "rename",
        source: fromPinned,
        destination: toPinned,
      }),
      signal: params.signal,
    });
  }

  async stat(params: Parameters<SandboxFsBridge["stat"]>[0]): Promise<SandboxFsStat | null> {
    const target = this.resolveTarget(params);
    const exists = await this.remotePathExists(target.containerPath, params.signal);
    if (!exists) {
      return null;
    }
    const { canonicalPath } = await this.resolveCanonicalPath({
      containerPath: target.containerPath,
      mountRootPath: target.mountRootPath,
      action: "stat files",
      signal: params.signal,
    });
    await this.assertNoHardlinkedFile({
      containerPath: canonicalPath,
      signal: params.signal,
    });
    const result = await this.runtime.runRemoteShellScript({
      script: 'set -eu\nLC_ALL=C stat -c "%F|%s|%y" -- "$1"',
      args: [canonicalPath],
      signal: params.signal,
    });
    const output = result.stdout.toString("utf8").trim();
    const [kindRaw = "", sizeRaw = "0", mtimeRaw = "0"] = output.split("|");
    return {
      type: kindRaw === "directory" ? "directory" : kindRaw === "regular file" ? "file" : "other",
      size: parseSandboxStatSize(sizeRaw),
      mtimeMs: parseSandboxStatMtimeMs(mtimeRaw),
    };
  }

  private getMounts(): RemoteMountInfo[] {
    const workspaceRoot = path.resolve(this.sandbox.workspaceDir);
    const agentRoot = path.resolve(this.sandbox.agentWorkspaceDir);
    const workspaceContainerRoot = normalizeContainerPath(this.runtime.remoteWorkspaceDir);
    const agentContainerRoot = normalizeContainerPath(this.runtime.remoteAgentWorkspaceDir);
    const hasAgentMount = this.sandbox.workspaceAccess !== "none" && agentRoot !== workspaceRoot;
    const mounts: RemoteMountInfo[] = [
      {
        localRoot: workspaceRoot,
        containerRoot: workspaceContainerRoot,
        writable: this.sandbox.workspaceAccess !== "ro",
        source: "workspace",
      },
    ];
    if (hasAgentMount) {
      mounts.push({
        localRoot: agentRoot,
        containerRoot: agentContainerRoot,
        writable: this.sandbox.workspaceAccess === "rw",
        source: "agent",
      });
    }
    for (const workdir of [
      workspaceContainerRoot,
      ...(hasAgentMount ? [agentContainerRoot] : []),
    ]) {
      mounts.push(
        ...resolveReadOnlyWorkspaceSkillMounts({ ...this.sandbox, workdir }).map(
          (mount): RemoteMountInfo => ({
            localRoot: mount.hostPath,
            containerRoot: mount.containerPath,
            writable: false,
            source: "protectedSkill",
          }),
        ),
      );
    }
    for (const resource of this.sandbox.readOnlyResourceMounts ?? []) {
      mounts.push({
        localRoot: resource.hostPath,
        containerRoot: resource.containerPath,
        writable: false,
        source: "protectedSkill",
      });
    }
    return mounts;
  }

  private resolveTarget(params: { filePath: string; cwd?: string }): ResolvedRemotePath {
    const workspaceRoot = path.resolve(this.sandbox.workspaceDir);
    const mounts = this.getMounts();
    const input = params.filePath.trim();
    const inputPosix = input.replace(/\\/g, "/");
    const maybeContainerMount = path.posix.isAbsolute(inputPosix)
      ? resolveRemoteMountByContainerPath(mounts, normalizeContainerPath(inputPosix))
      : null;
    if (maybeContainerMount) {
      return this.toResolvedPath({
        mount: maybeContainerMount,
        containerPath: normalizeContainerPath(inputPosix),
      });
    }

    const hostCwd = params.cwd ? path.resolve(params.cwd) : workspaceRoot;
    const hostCandidate = path.isAbsolute(input)
      ? path.resolve(input)
      : path.resolve(hostCwd, input);
    const hostMount = resolveRemoteMountByLocalPath(mounts, hostCandidate);
    if (hostMount) {
      const relative = toPosixRelative(hostMount.localRoot, hostCandidate);
      return this.toResolvedPath({
        mount: hostMount,
        containerPath: relative
          ? path.posix.join(hostMount.containerRoot, relative)
          : hostMount.containerRoot,
      });
    }

    if (params.cwd) {
      const cwdPosix = params.cwd.replace(/\\/g, "/");
      if (path.posix.isAbsolute(cwdPosix)) {
        const cwdContainer = normalizeContainerPath(cwdPosix);
        const cwdMount = resolveRemoteMountByContainerPath(mounts, cwdContainer);
        if (cwdMount) {
          const containerPath = normalizeContainerPath(
            path.posix.resolve(cwdContainer, inputPosix),
          );
          const targetMount = resolveRemoteMountByContainerPath(mounts, containerPath) ?? cwdMount;
          return this.toResolvedPath({
            mount: targetMount,
            containerPath,
          });
        }
      }
    }

    throw new Error(`Sandbox path escapes allowed mounts; cannot access: ${params.filePath}`);
  }

  private toResolvedPath(params: {
    mount: RemoteMountInfo;
    containerPath: string;
  }): ResolvedRemotePath {
    const relative = path.posix.relative(params.mount.containerRoot, params.containerPath);
    if (relativePathEscapesContainerRoot(relative)) {
      throw new Error(
        `Sandbox path escapes allowed mounts; cannot access: ${params.containerPath}`,
      );
    }
    return {
      relativePath:
        params.mount.source === "workspace" || params.mount.source === "protectedSkill"
          ? relative === "."
            ? ""
            : path.posix.relative(this.runtime.remoteWorkspaceDir, params.containerPath)
          : relative === "."
            ? params.mount.containerRoot
            : `${params.mount.containerRoot}/${relative}`,
      containerPath: params.containerPath,
      writable: params.mount.writable,
      mountRootPath: params.mount.containerRoot,
    };
  }

  private ensureWritable(target: ResolvedRemotePath, action: string) {
    if (this.sandbox.workspaceAccess === "ro" || !target.writable) {
      throw new Error(`Sandbox path is read-only; cannot ${action}: ${target.containerPath}`);
    }
  }

  private async ensureRemoteWritable(
    target: ResolvedRemotePath,
    action: string,
    signal?: AbortSignal,
    includeDescendants = false,
  ): Promise<void> {
    this.ensureWritable(target, action);
    await this.assertRemoteProtectedPathWritable({
      containerPath: target.containerPath,
      action,
      signal,
      includeDescendants,
    });
  }

  private async assertRemoteProtectedPathWritable(params: {
    containerPath: string;
    action: string;
    displayPath?: string;
    signal?: AbortSignal;
    includeDescendants?: boolean;
  }): Promise<void> {
    const roots = new Set([
      ...this.getMounts()
        .filter((mount) => !mount.writable)
        .map((mount) => mount.containerRoot),
      ...buildRemoteProtectedSkillRoots({
        workspaceContainerRoot: normalizeContainerPath(this.runtime.remoteWorkspaceDir),
        agentContainerRoot: normalizeContainerPath(this.runtime.remoteAgentWorkspaceDir),
        includeAgentMount:
          this.sandbox.workspaceAccess !== "none" &&
          path.resolve(this.sandbox.agentWorkspaceDir) !== path.resolve(this.sandbox.workspaceDir),
      }),
    ]);
    for (const root of roots) {
      if (
        (isPathInsideContainerRoot(root, params.containerPath) ||
          (params.includeDescendants && isPathInsideContainerRoot(params.containerPath, root))) &&
        (await this.remotePathExists(root, params.signal))
      ) {
        throw new Error(
          `Sandbox path is read-only; cannot ${params.action}: ${params.displayPath ?? params.containerPath}`,
        );
      }
    }
  }

  private async remotePathExists(containerPath: string, signal?: AbortSignal): Promise<boolean> {
    const result = await this.runtime.runRemoteShellScript({
      script: 'if [ -e "$1" ] || [ -L "$1" ]; then printf "1\\n"; else printf "0\\n"; fi',
      args: [containerPath],
      signal,
    });
    return result.stdout.toString("utf8").trim() === "1";
  }

  private async remotePathIsDirectory(
    containerPath: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const result = await this.runtime.runRemoteShellScript({
      script: 'if [ -d "$1" ]; then printf "1\\n"; else printf "0\\n"; fi',
      args: [containerPath],
      signal,
    });
    return result.stdout.toString("utf8").trim() === "1";
  }

  private async remotePathIsSymbolicLink(
    containerPath: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const result = await this.runtime.runRemoteShellScript({
      script: 'if [ -L "$1" ]; then printf "1\\n"; else printf "0\\n"; fi',
      args: [containerPath],
      signal,
    });
    return result.stdout.toString("utf8").trim() === "1";
  }

  private async resolveCanonicalPath(params: {
    containerPath: string;
    mountRootPath: string;
    action: string;
    signal?: AbortSignal;
  }): Promise<RemoteCanonicalPath> {
    return await resolveRemoteCanonicalPath({
      ...params,
      runRemoteShellScript: (command) => this.runtime.runRemoteShellScript(command),
    });
  }

  private async resolveRemotePathIdentities(
    containerPaths: readonly string[],
    copySourcePath: string,
    signal?: AbortSignal,
  ): Promise<RemotePathIdentityResult[]> {
    if (containerPaths.length === 0) {
      return [];
    }
    const result = await this.runtime.runRemoteShellScript({
      script: [
        'for path in "$@"; do',
        '  if identity=$(LC_ALL=C stat -Lc "%d:%i" -- "$path" 2>&1); then printf "ok %s\\n" "$identity";',
        '  else case "$identity" in *": No such file or directory"|*": Not a directory") printf "missing\\n";; *) printf "error\\n";; esac; fi',
        "done",
      ].join("\n"),
      args: [...containerPaths],
      signal,
    });
    const lines = result.stdout.toString("utf8").split("\n");
    if (lines.at(-1) === "") {
      lines.pop();
    }
    if (lines.length !== containerPaths.length) {
      throw new Error(`remote mount identity lookup failed for copy source ${copySourcePath}`);
    }
    return lines.map((line): RemotePathIdentityResult => {
      if (line === "missing") {
        return { kind: "missing" };
      }
      if (line === "error") {
        return { kind: "error" };
      }
      if (line.startsWith("ok ")) {
        const value = line.slice(3).trim();
        if (value) {
          return { kind: "identity", value };
        }
      }
      throw new Error(`remote mount identity lookup failed for copy source ${copySourcePath}`);
    });
  }

  private async assertNoHardlinkedFile(params: {
    containerPath: string;
    signal?: AbortSignal;
  }): Promise<void> {
    const result = await this.runtime.runRemoteShellScript({
      script: [
        'if [ ! -e "$1" ] && [ ! -L "$1" ]; then exit 0; fi',
        'stats=$(LC_ALL=C stat -c "%F|%h" -- "$1")',
        'printf "%s\\n" "$stats"',
      ].join("\n"),
      args: [params.containerPath],
      signal: params.signal,
      allowFailure: true,
    });
    const output = result.stdout.toString("utf8").trim();
    if (!output) {
      return;
    }
    const [kind = "", linksRaw = "1"] = output.split("|");
    if (kind === "regular file" && hasMultipleHardlinks(linksRaw)) {
      throw new Error(
        `Hardlinked path is not allowed under sandbox mount root: ${params.containerPath}`,
      );
    }
  }

  async resolvePinnedMutationTarget(
    params: Parameters<NonNullable<SandboxFsBridge["resolvePinnedMutationTarget"]>>[0],
  ): Promise<{ policyPath: string; pinnedPath: string }> {
    const target = this.resolveTarget(params);
    const action = PINNED_MUTATION_ACTION_LABELS[params.action];
    const { canonicalPath, logicalPath } = await this.resolveCanonicalPath({
      containerPath: normalizeContainerPath(
        params.action === "mkdir" ? target.containerPath : path.posix.dirname(target.containerPath),
      ),
      mountRootPath: target.mountRootPath,
      action,
      signal: params.signal,
    });
    if (!resolveRemoteMountByContainerPath(this.getMounts(), logicalPath)) {
      throw new Error(
        `Sandbox path escapes allowed mounts; cannot ${action}: ${target.containerPath}`,
      );
    }
    if (params.action === "mkdir") {
      return { policyPath: logicalPath, pinnedPath: canonicalPath };
    }
    const basename = path.posix.basename(target.containerPath);
    return {
      policyPath: normalizeContainerPath(path.posix.join(logicalPath, basename)),
      pinnedPath: normalizeContainerPath(path.posix.join(canonicalPath, basename)),
    };
  }

  private async resolvePinnedTarget(
    target: ResolvedRemotePath,
    action: string,
    signal: AbortSignal | undefined,
    options: {
      requireWritable?: boolean;
      directory?: boolean;
      includeDescendants?: boolean;
      pinnedPath?: string;
    } = {},
  ): Promise<RemotePinnedTarget> {
    const { pinnedPath, ...pinOptions } = options;
    const params = {
      containerPath: target.containerPath,
      mountRootPath: target.mountRootPath,
      action,
      signal,
      ...pinOptions,
      pinnedCanonicalPath: authorizedRemotePinnedPath(
        pinnedPath,
        target.containerPath,
        action,
        options,
      ),
    };
    const mounts = this.getMounts();
    const basename = params.directory ? "" : path.posix.basename(params.containerPath);
    if (!params.directory && (!basename || basename === "." || basename === "/")) {
      throw new Error(`Invalid sandbox entry target: ${params.containerPath}`);
    }
    const { canonicalPath, canonicalMountRoot, logicalPath } =
      params.pinnedCanonicalPath !== undefined
        ? await resolveRemotePinnedCanonicalFrame({
            pinnedPath: params.pinnedCanonicalPath,
            directory: params.directory === true,
            mountRootPath: params.mountRootPath,
            action: params.action,
            signal: params.signal,
            runRemoteShellScript: (command) => this.runtime.runRemoteShellScript(command),
          })
        : await this.resolveCanonicalPath({
            containerPath: normalizeContainerPath(
              params.directory ? params.containerPath : path.posix.dirname(params.containerPath),
            ),
            mountRootPath: params.mountRootPath,
            action: params.action,
            signal: params.signal,
          });
    const mount = resolveRemoteMountByContainerPath(mounts, logicalPath);
    if (!mount) {
      throw new Error(
        `Sandbox path escapes allowed mounts; cannot ${params.action}: ${params.containerPath}`,
      );
    }
    assertNotOpenClawIdKey(path.posix.join(canonicalPath, basename));
    if (params.requireWritable && !mount.writable) {
      throw new Error(
        `Sandbox path is read-only; cannot ${params.action}: ${params.containerPath}`,
      );
    }
    if (params.requireWritable) {
      await this.assertRemoteProtectedPathWritable({
        containerPath: path.posix.join(logicalPath, basename),
        action: params.action,
        displayPath: params.containerPath,
        signal: params.signal,
        includeDescendants: params.includeDescendants,
      });
    }
    const relativeParentPath = path.posix.relative(canonicalMountRoot, canonicalPath);
    if (relativePathEscapesContainerRoot(relativeParentPath)) {
      throw new Error(
        `Sandbox path escapes allowed mounts; cannot ${params.action}: ${params.containerPath}`,
      );
    }
    return {
      mountRootPath: canonicalMountRoot,
      relativeParentPath: relativeParentPath === "." ? "" : relativeParentPath,
      basename,
    };
  }

  private async resolveAdmittedSourcePin(
    target: ResolvedRemotePath,
    expectedPolicyPath: string,
    action: string,
    signal?: AbortSignal,
  ): Promise<RemotePinnedTarget> {
    const { parentCanonical, basename, policyPath } = await this.resolveCanonicalCopyParent(
      target,
      action,
      signal,
    );
    if (policyPath !== normalizeContainerPath(expectedPolicyPath)) {
      throw new Error(`Sandbox file changed after authorization: ${target.containerPath}`);
    }
    const relativeParentPath = path.posix.relative(
      parentCanonical.canonicalMountRoot,
      parentCanonical.canonicalPath,
    );
    if (relativePathEscapesContainerRoot(relativeParentPath)) {
      throw new Error(
        `Sandbox path escapes allowed mounts; cannot ${action}: ${target.containerPath}`,
      );
    }
    assertNotOpenClawIdKey(path.posix.join(parentCanonical.canonicalPath, basename));
    return {
      mountRootPath: parentCanonical.canonicalMountRoot,
      relativeParentPath: relativeParentPath === "." ? "" : relativeParentPath,
      basename,
    };
  }

  private async resolveCanonicalCopyParent(
    target: ResolvedRemotePath,
    action: string,
    signal?: AbortSignal,
  ): Promise<{
    parentCanonical: RemoteCanonicalPath;
    basename: string;
    policyPath: string;
  }> {
    const basename = path.posix.basename(target.containerPath);
    if (!basename || basename === "." || basename === "/") {
      throw new Error(`Invalid sandbox entry target: ${target.containerPath}`);
    }
    const parentCanonical = await this.resolveCanonicalPath({
      containerPath: normalizeContainerPath(path.posix.dirname(target.containerPath)),
      mountRootPath: target.mountRootPath,
      action,
      signal,
    });
    if (!resolveRemoteMountByContainerPath(this.getMounts(), parentCanonical.logicalPath)) {
      throw new Error(
        `Sandbox path escapes allowed mounts; cannot ${action}: ${target.containerPath}`,
      );
    }
    const policyPath = normalizeContainerPath(
      path.posix.join(parentCanonical.logicalPath, basename),
    );
    if (!resolveRemoteMountByContainerPath(this.getMounts(), policyPath)) {
      throw new Error(
        `Sandbox path escapes allowed mounts; cannot ${action}: ${target.containerPath}`,
      );
    }
    return { parentCanonical, basename, policyPath };
  }

  private async runMutation(params: {
    args: string[];
    stdin?: Buffer | string;
    signal?: AbortSignal;
    allowFailure?: boolean;
  }): Promise<SandboxBackendCommandResult> {
    const pythonScript =
      params.args[0] === "read"
        ? SANDBOX_PINNED_READ_PYTHON_SHELL_LITERAL
        : SANDBOX_PINNED_MUTATION_PYTHON_SHELL_LITERAL;
    return await this.runtime.runRemoteShellScript({
      script: ["set -eu", `python_script=${pythonScript}`, 'python3 -c "$python_script" "$@"'].join(
        "\n",
      ),
      ...params,
    });
  }
}
