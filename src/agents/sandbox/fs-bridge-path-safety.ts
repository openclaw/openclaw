import fs from "node:fs";
import path from "node:path";
import type { PathAliasPolicy } from "@openclaw/fs-safe/advanced";
import { openRootFile, type RootFileOpenResult } from "../../infra/boundary-file-read.js";
import { isMissingPathError } from "../../infra/errno.js";
import { FsSafeError } from "../../infra/fs-safe.js";
import { resolveIdentityPathViaExistingAncestor } from "../../infra/path-existence.js";
import { isPathInside } from "../../infra/path-guards.js";
import { assertNotOpenClawIdKey } from "../openclaw-id-key-path.js";
import { enterListingDirectory } from "./directory-listing.js";
import type { SandboxFsMount } from "./fs-bridge.types.js";
import { resolveSandboxFsMount, type SandboxResolvedFsPath } from "./fs-paths.js";
import {
  getSandboxHostPathPolicyKey,
  normalizeSandboxHostPath,
  resolveSandboxHostPathViaExistingAncestor,
} from "./host-paths.js";
import {
  isPathInsideContainerRoot,
  normalizeContainerPathCore,
  relativePathEscapesContainerRoot,
} from "./path-utils.js";

type BoundaryAllowedType = "file" | "directory" | "file-or-directory";

export function closeSandboxFileDescriptor(fd: number): Promise<void> {
  return new Promise((resolve, reject) => {
    fs.close(fd, (error) => (error ? reject(error) : resolve()));
  });
}

function sandboxBoundaryError(action: string, containerPath: string, error: unknown): Error {
  if (error instanceof Error && !(error instanceof FsSafeError && error.code === "not-file")) {
    return error;
  }
  return new Error(`Sandbox boundary checks failed; cannot ${action}: ${containerPath}`, {
    cause: error,
  });
}

type PathSafetyOptions = {
  action: string;
  signal?: AbortSignal;
  aliasPolicy?: PathAliasPolicy;
  requireWritable?: boolean | "subtree";
  allowedType?: BoundaryAllowedType;
};

export type PathSafetyCheck = {
  target: SandboxResolvedFsPath;
  options: PathSafetyOptions;
};

export type PinnedSandboxEntry = {
  mountRootPath: string;
  relativeParentPath: string;
  basename: string;
};

export type AnchoredSandboxEntry = {
  canonicalParentPath: string;
  basename: string;
};

export type PinnedSandboxDirectoryEntry = {
  mountRootPath: string;
  relativePath: string;
};

type RunCommand = (
  script: string,
  options?: {
    args?: string[];
    signal?: AbortSignal;
  },
) => Promise<{ stdout: Buffer }>;

export class SandboxFsPathGuard {
  private readonly mountsByContainer: Array<SandboxFsMount & { canonicalHostRoot: string }>;
  private readonly runCommand: RunCommand;
  private readonly containerOnlyMounts: readonly string[];
  private readonly assertCurrent: (() => void) | undefined;

  constructor(params: {
    mountsByContainer: SandboxFsMount[];
    containerOnlyMounts?: readonly string[];
    assertCurrent?: () => void;
    runCommand: RunCommand;
  }) {
    this.mountsByContainer = params.mountsByContainer.map((mount) => ({
      hostRoot: mount.hostRoot,
      containerRoot: mount.containerRoot,
      writable: mount.writable,
      source: mount.source,
      canonicalHostRoot:
        mount.canonicalHostRoot ?? resolveSandboxHostPathViaExistingAncestor(mount.hostRoot),
    }));
    this.runCommand = params.runCommand;
    this.assertCurrent = params.assertCurrent;
    this.containerOnlyMounts = params.containerOnlyMounts ?? [];
  }

  async assertPathChecks(checks: PathSafetyCheck[], signal?: AbortSignal): Promise<void> {
    for (const check of checks) {
      await this.assertPathSafety(check.target, { ...check.options, signal });
    }
  }

  async assertPathSafety(target: SandboxResolvedFsPath, options: PathSafetyOptions) {
    const allowedType =
      options.allowedType === "file-or-directory"
        ? (await this.pathIsExistingDirectory(target.hostPath))
          ? "directory"
          : "file"
        : options.allowedType;
    const guarded = await this.openBoundaryWithinRequiredMount(target, options.action, {
      aliasPolicy: options.aliasPolicy,
      allowedType,
      signal: options.signal,
    });
    await this.assertGuardedPathSafety(target, { ...options, allowedType }, guarded);
  }

  async openReadableFile(
    target: SandboxResolvedFsPath,
    signal?: AbortSignal,
    expectedPolicyPath?: string,
    allowedType?: BoundaryAllowedType,
  ): Promise<RootFileOpenResult & { ok: true; containerPath: string }> {
    const resolved = await this.resolveCanonicalReadTarget(target, "read files", signal);
    const opened = await this.openBoundaryWithinRequiredMount(resolved.target, "read files", {
      signal,
      allowedType:
        allowedType === "file-or-directory"
          ? (await this.pathIsExistingDirectory(resolved.target.hostPath))
            ? "directory"
            : "file"
          : allowedType,
    });
    if (!opened.ok) {
      throw sandboxBoundaryError("read files", target.containerPath, opened.error);
    }
    try {
      this.assertExpectedPolicyPath(resolved.target, opened.path, expectedPolicyPath);
      if (
        getSandboxHostPathPolicyKey(resolved.canonicalHostPath) !==
        getSandboxHostPathPolicyKey(opened.path)
      ) {
        throw new Error(
          `Sandbox path is hidden by another mount: ${target.containerPath}. Use the mounted container path directly.`,
        );
      }
    } catch (error) {
      await closeSandboxFileDescriptor(opened.fd);
      throw error;
    }
    return { ...opened, containerPath: resolved.target.containerPath };
  }

  // Custom mounted guests need only shell built-ins for existing directories.
  private async resolveGuestDirectory(containerPath: string, signal?: AbortSignal) {
    const result = await this.runCommand(`${enterListingDirectory}\npwd -P`, {
      args: [containerPath],
      signal,
    });
    const physical = result.stdout.toString("utf8").replace(/\n$/, "");
    if (!physical.startsWith("/") || !Buffer.from(physical + "\n").equals(result.stdout)) {
      throw new Error("Cannot verify sandbox directory identity");
    }
    return normalizeContainerPathCore(physical);
  }

  private async resolveCanonicalEndpoint(
    containerPath: string,
    options?: { identity?: boolean; signal?: AbortSignal; directory?: boolean },
  ) {
    const canonicalPath = options?.directory
      ? await this.resolveGuestDirectory(containerPath, options.signal)
      : await this.resolveCanonicalContainerPath({
          containerPath,
          allowFinalSymlinkForUnlink: false,
          resolveIdentity: options?.identity,
          signal: options?.signal,
        });
    const mount = resolveSandboxFsMount(
      this.mountsByContainer,
      canonicalPath,
      this.containerOnlyMounts,
      {
        containerOnlyAsUnmapped: options?.identity,
      },
    );
    const relative = mount
      ? path.posix.relative(mount.containerRoot, canonicalPath).split("/")
      : [];
    return {
      containerPath: canonicalPath,
      mount,
      hostPath: mount ? path.resolve(mount.hostRoot, ...relative) : undefined,
      canonicalHostPath: mount ? path.resolve(mount.canonicalHostRoot, ...relative) : undefined,
    };
  }

  async resolveFileIdentity(target: SandboxResolvedFsPath, signal?: AbortSignal): Promise<string> {
    const resolved = await this.resolveCanonicalEndpoint(target.containerPath, {
      identity: true,
      signal,
    });
    return resolved.canonicalHostPath ?? `container:${resolved.containerPath}`;
  }

  async resolveReadPolicyTarget(
    target: SandboxResolvedFsPath,
    signal?: AbortSignal,
  ): Promise<{
    policyPath: string;
    target: SandboxResolvedFsPath;
    canonicalHostPath: string;
  }> {
    const resolved = await this.resolveCanonicalReadTarget(target, "authorize file reads", signal);
    return {
      policyPath: this.policyPathForCanonicalHostIdentity(
        resolved.target,
        await resolveIdentityPathViaExistingAncestor(resolved.canonicalHostPath),
      ),
      target: resolved.target,
      canonicalHostPath: resolved.canonicalHostPath,
    };
  }

  async resolveReadPolicyPath(
    target: SandboxResolvedFsPath,
    signal?: AbortSignal,
  ): Promise<string> {
    return (await this.resolveReadPolicyTarget(target, signal)).policyPath;
  }

  async resolveReadPolicyPaths(
    target: SandboxResolvedFsPath,
    signal?: AbortSignal,
  ): Promise<[string, ...string[]]> {
    return (await this.resolveReadPolicyPathsWithTarget(target, signal)).policyPaths;
  }

  async resolveReadPolicyPathsWithTarget(
    target: SandboxResolvedFsPath,
    signal?: AbortSignal,
    directory = false,
  ) {
    const resolved = await this.resolveCanonicalReadTarget(
      target,
      "authorize file reads",
      signal,
      directory,
    );
    const observedPath = await resolveIdentityPathViaExistingAncestor(resolved.canonicalHostPath);
    const first = this.policyPathForCanonicalHostIdentity(resolved.target, observedPath);
    const canonicalHostPath = normalizeSandboxHostPath(observedPath);
    const paths: [string, ...string[]] = [first];
    const requestedMount = this.resolveMountByContainerPath(resolved.target.containerPath);
    const selectedMount =
      requestedMount && isPathInside(requestedMount.canonicalHostRoot, canonicalHostPath)
        ? requestedMount
        : this.mountsByContainer
            .toSorted((a, b) => b.canonicalHostRoot.length - a.canonicalHostRoot.length)
            .find((mount) => isPathInside(mount.canonicalHostRoot, canonicalHostPath));
    if (!selectedMount) {
      throw new Error(
        `Sandbox path escapes allowed mounts; cannot authorize file reads: ${target.containerPath}`,
      );
    }
    const directSourceIdentity = await this.resolveHostPathIdentity(
      canonicalHostPath,
      target.containerPath,
      true,
    );
    let anchorHostPath = canonicalHostPath;
    const trailingSegments: string[] = [];
    if (!directSourceIdentity) {
      let currentPath = canonicalHostPath;
      while (true) {
        const parentPath = path.dirname(currentPath);
        if (parentPath === currentPath) {
          throw new Error(
            `Sandbox host path identity lookup failed for copy source ${target.containerPath}`,
          );
        }
        trailingSegments.unshift(path.basename(currentPath));
        currentPath = parentPath;
        if (await this.resolveHostPathIdentity(currentPath, target.containerPath, true)) {
          break;
        }
      }
      anchorHostPath = currentPath;
    }
    if (!isPathInside(selectedMount.canonicalHostRoot, anchorHostPath)) {
      throw new Error(
        `Sandbox host path identity lookup failed for copy source ${target.containerPath}`,
      );
    }
    const prefixIdentities = new Map<string, string>();
    let sourceIdentity: string | undefined;
    let currentAncestorPath = anchorHostPath;
    while (true) {
      const identity = await this.resolveHostPathIdentity(
        currentAncestorPath,
        target.containerPath,
      );
      if (!identity) {
        throw new Error(
          `Sandbox host path identity lookup failed for copy source ${target.containerPath}`,
        );
      }
      prefixIdentities.set(identity, currentAncestorPath);
      sourceIdentity ??= identity;
      const parentPath = path.dirname(currentAncestorPath);
      if (parentPath === currentAncestorPath) {
        break;
      }
      currentAncestorPath = parentPath;
    }
    for (const mount of this.mountsByContainer) {
      let mountIdentity: string | null;
      try {
        mountIdentity = await this.resolveHostPathIdentity(
          mount.hostRoot,
          target.containerPath,
          true,
        );
      } catch (error) {
        if (this.mountMayNameSource(mount, target, canonicalHostPath)) {
          throw error;
        }
        continue;
      }
      if (!mountIdentity) {
        continue;
      }
      const matchedAncestorPath = prefixIdentities.get(mountIdentity);
      if (matchedAncestorPath === undefined) {
        continue;
      }
      const remainder = path.relative(matchedAncestorPath, anchorHostPath);
      const anchorPolicyPath = normalizeContainerPathCore(
        remainder === "."
          ? mount.containerRoot
          : remainder
            ? path.posix.join(mount.containerRoot, ...remainder.split(path.sep))
            : mount.containerRoot,
      );
      const policyPath = normalizeContainerPathCore(
        trailingSegments.length > 0
          ? path.posix.join(anchorPolicyPath, ...trailingSegments)
          : anchorPolicyPath,
      );
      const effectiveMount = this.resolveMountByContainerPath(policyPath);
      if (
        !effectiveMount ||
        !isPathInsideContainerRoot(effectiveMount.containerRoot, anchorPolicyPath)
      ) {
        continue;
      }
      const effectiveRelative = path.posix.relative(effectiveMount.containerRoot, policyPath);
      if (relativePathEscapesContainerRoot(effectiveRelative)) {
        continue;
      }
      const effectiveAnchorRelative = path.posix.relative(
        effectiveMount.containerRoot,
        anchorPolicyPath,
      );
      if (relativePathEscapesContainerRoot(effectiveAnchorRelative)) {
        continue;
      }
      const normalizedEffectiveRelative = effectiveRelative === "." ? "" : effectiveRelative;
      const expectedEffectiveRelative =
        trailingSegments.length > 0
          ? path.posix.join(effectiveAnchorRelative, ...trailingSegments)
          : effectiveAnchorRelative === "."
            ? ""
            : effectiveAnchorRelative;
      if (normalizedEffectiveRelative !== expectedEffectiveRelative) {
        continue;
      }
      const effectiveRelativeSegments = normalizedEffectiveRelative
        ? normalizedEffectiveRelative.split("/")
        : [];
      const effectiveHostPath = path.resolve(effectiveMount.hostRoot, ...effectiveRelativeSegments);
      const effectiveAnchorHostPath = path.resolve(
        effectiveMount.hostRoot,
        ...(effectiveAnchorRelative && effectiveAnchorRelative !== "."
          ? effectiveAnchorRelative.split("/")
          : []),
      );
      const effectiveCanonicalHostPath = normalizeSandboxHostPath(
        await resolveIdentityPathViaExistingAncestor(effectiveHostPath),
      );
      if (
        getSandboxHostPathPolicyKey(effectiveCanonicalHostPath) !==
        getSandboxHostPathPolicyKey(canonicalHostPath)
      ) {
        const effectiveIdentity = await this.resolveHostPathIdentity(
          effectiveAnchorHostPath,
          target.containerPath,
          true,
        );
        if (!effectiveIdentity || effectiveIdentity !== sourceIdentity) {
          continue;
        }
      }
      if (!paths.includes(policyPath)) {
        paths.push(policyPath);
      }
    }
    return { ...resolved, policyPaths: paths };
  }

  private mountMayNameSource(
    mount: SandboxFsMount & { canonicalHostRoot: string },
    target: SandboxResolvedFsPath,
    canonicalHostPath: string,
  ): boolean {
    return (
      isPathInside(mount.canonicalHostRoot, canonicalHostPath) ||
      isPathInside(mount.hostRoot, canonicalHostPath) ||
      isPathInsideContainerRoot(mount.containerRoot, target.containerPath)
    );
  }

  private async resolveHostPathIdentity(
    hostPath: string,
    containerPath: string,
    allowMissing = false,
  ): Promise<string | null> {
    try {
      const stat = await fs.promises.stat(hostPath, { bigint: true });
      return `${stat.dev}:${stat.ino}`;
    } catch (error) {
      if (allowMissing && isMissingPathError(error)) {
        return null;
      }
      throw new Error(`Sandbox host path identity lookup failed for copy source ${containerPath}`, {
        cause: error,
      });
    }
  }

  private policyPathForCanonicalHostIdentity(
    target: SandboxResolvedFsPath,
    observedPath: string,
  ): string {
    const canonicalHostPath = normalizeSandboxHostPath(observedPath);
    const requestedMount = this.resolveMountByContainerPath(target.containerPath);
    const selected =
      requestedMount && isPathInside(requestedMount.canonicalHostRoot, canonicalHostPath)
        ? requestedMount
        : this.mountsByContainer
            .toSorted((a, b) => b.canonicalHostRoot.length - a.canonicalHostRoot.length)
            .find((mount) => isPathInside(mount.canonicalHostRoot, canonicalHostPath));
    if (!selected) {
      throw new Error(`Sandbox path escapes allowed mounts: ${target.containerPath}`);
    }
    const relativeHost = path.relative(selected.canonicalHostRoot, canonicalHostPath);
    return normalizeContainerPathCore(
      relativeHost
        ? path.posix.join(selected.containerRoot, ...relativeHost.split(path.sep))
        : selected.containerRoot,
    );
  }

  async resolveCanonicalReadTarget(
    target: SandboxResolvedFsPath,
    action: string,
    signal?: AbortSignal,
    directory = false,
  ) {
    const resolved = await this.resolveCanonicalEndpoint(target.containerPath, {
      signal,
      directory,
    });
    if (!resolved.mount || !resolved.hostPath || !resolved.canonicalHostPath) {
      throw new Error(
        `Sandbox path escapes allowed mounts; cannot ${action}: ${resolved.containerPath}`,
      );
    }
    assertNotOpenClawIdKey(resolved.canonicalHostPath);
    return {
      target: {
        ...target,
        containerPath: resolved.containerPath,
        hostPath: resolved.hostPath,
        writable: resolved.mount.writable,
      },
      canonicalHostPath: resolved.canonicalHostPath,
    };
  }

  private resolveRequiredMount(containerPath: string, action: string) {
    const lexicalMount = this.resolveMountByContainerPath(containerPath);
    if (!lexicalMount) {
      throw new Error(`Sandbox path escapes allowed mounts; cannot ${action}: ${containerPath}`);
    }
    return lexicalMount;
  }

  private async assertGuardedPathSafety(
    target: SandboxResolvedFsPath,
    options: PathSafetyOptions,
    guarded: RootFileOpenResult,
  ) {
    if (!guarded.ok) {
      if (guarded.reason !== "path") {
        const canFallbackToDirectoryStat =
          guarded.reason === "io" &&
          options.allowedType === "directory" &&
          (await this.pathIsExistingDirectory(target.hostPath));
        if (!canFallbackToDirectoryStat) {
          throw sandboxBoundaryError(options.action, target.containerPath, guarded.error);
        }
      }
    } else {
      await closeSandboxFileDescriptor(guarded.fd);
    }

    const canonicalContainerPath = await this.resolveCanonicalContainerPath({
      containerPath: target.containerPath,
      allowFinalSymlinkForUnlink: options.aliasPolicy?.allowFinalSymlinkForUnlink === true,
      signal: options.signal,
    });
    const canonicalMount = this.resolveRequiredMount(canonicalContainerPath, options.action);
    assertNotOpenClawIdKey(
      path.resolve(
        canonicalMount.canonicalHostRoot,
        path.posix.relative(canonicalMount.containerRoot, canonicalContainerPath),
      ),
    );
    if (
      options.requireWritable === "subtree" &&
      this.containerOnlyMounts.some((mask) =>
        isPathInsideContainerRoot(canonicalContainerPath, mask),
      )
    ) {
      throw new Error(
        `Sandbox subtree contains a container-only mount; cannot ${options.action}: ${target.containerPath}. Use exec to access this mount.`,
      );
    }
    if (
      options.requireWritable &&
      (!canonicalMount.writable ||
        (options.requireWritable === "subtree" &&
          this.mountsByContainer.some(
            (mount) =>
              !mount.writable &&
              isPathInsideContainerRoot(canonicalContainerPath, mount.containerRoot),
          )))
    ) {
      throw new Error(
        `Sandbox path is read-only; cannot ${options.action}: ${target.containerPath}`,
      );
    }
  }

  private async openBoundaryWithinRequiredMount(
    target: SandboxResolvedFsPath,
    action: string,
    options?: {
      aliasPolicy?: PathAliasPolicy;
      allowedType?: "file" | "directory";
      signal?: AbortSignal;
    },
  ): Promise<RootFileOpenResult> {
    const lexicalMount = this.resolveRequiredMount(target.containerPath, action);
    options?.signal?.throwIfAborted();
    const opened = await openRootFile({
      absolutePath: target.hostPath,
      rootPath: lexicalMount.hostRoot,
      boundaryLabel: "sandbox mount root",
      rejectSymlinks: false,
      aliasPolicy: options?.aliasPolicy,
      allowedType: options?.allowedType,
    });
    if (options?.signal?.aborted) {
      if (opened.ok) {
        await closeSandboxFileDescriptor(opened.fd);
      }
      options.signal.throwIfAborted();
    }
    return opened;
  }

  resolvePinnedEntry(target: SandboxResolvedFsPath, action: string): PinnedSandboxEntry {
    const basename = path.posix.basename(target.containerPath);
    if (!basename || basename === "." || basename === "/") {
      throw new Error(`Invalid sandbox entry target: ${target.containerPath}`);
    }
    const parentPath = normalizeContainerPathCore(path.posix.dirname(target.containerPath));
    const { mountRootPath, relativePath } = this.resolvePinnedDirectory(
      parentPath,
      action,
      target.containerPath,
    );
    return { mountRootPath, relativeParentPath: relativePath, basename };
  }

  async resolveAnchoredSandboxEntry(
    target: SandboxResolvedFsPath,
    action: string,
    signal?: AbortSignal,
  ): Promise<AnchoredSandboxEntry> {
    const basename = path.posix.basename(target.containerPath);
    if (!basename || basename === "." || basename === "/") {
      throw new Error(`Invalid sandbox entry target: ${target.containerPath}`);
    }
    const parentPath = normalizeContainerPathCore(path.posix.dirname(target.containerPath));
    const canonicalParentPath = await this.resolveCanonicalContainerPath({
      containerPath: parentPath,
      allowFinalSymlinkForUnlink: false,
      signal,
    });
    this.resolveRequiredMount(canonicalParentPath, action);
    return {
      canonicalParentPath,
      basename,
    };
  }

  async resolveAnchoredPinnedEntry(
    target: SandboxResolvedFsPath,
    action: string,
    signal?: AbortSignal,
  ): Promise<PinnedSandboxEntry> {
    const anchoredTarget = await this.resolveAnchoredSandboxEntry(target, action, signal);
    const { mountRootPath, relativePath } = this.resolvePinnedDirectory(
      anchoredTarget.canonicalParentPath,
      action,
      target.containerPath,
    );
    return { mountRootPath, relativeParentPath: relativePath, basename: anchoredTarget.basename };
  }

  async resolveCanonicalMutationTarget(
    target: SandboxResolvedFsPath,
    action: string,
    options?: { directory?: boolean; signal?: AbortSignal },
  ): Promise<string> {
    if (options?.directory) {
      const canonicalPath = await this.resolveCanonicalContainerPath({
        containerPath: target.containerPath,
        allowFinalSymlinkForUnlink: false,
        signal: options?.signal,
      });
      this.resolveRequiredMount(canonicalPath, action);
      return canonicalPath;
    }
    const anchoredTarget = await this.resolveAnchoredSandboxEntry(target, action, options?.signal);
    this.resolveRequiredMount(anchoredTarget.canonicalParentPath, action);
    return anchoredTarget.canonicalParentPath === "/"
      ? `/${anchoredTarget.basename}`
      : `${anchoredTarget.canonicalParentPath}/${anchoredTarget.basename}`;
  }

  resolvePinnedDirectoryEntry(
    target: SandboxResolvedFsPath,
    action: string,
  ): PinnedSandboxDirectoryEntry {
    return this.resolvePinnedDirectory(target.containerPath, action);
  }

  private resolvePinnedDirectory(
    containerPath: string,
    action: string,
    displayPath = containerPath,
  ): PinnedSandboxDirectoryEntry {
    const mount = this.resolveRequiredMount(containerPath, action);
    const relativePath = path.posix.relative(mount.containerRoot, containerPath);
    if (relativePathEscapesContainerRoot(relativePath)) {
      throw new Error(`Sandbox path escapes allowed mounts; cannot ${action}: ${displayPath}`);
    }
    return {
      mountRootPath: mount.containerRoot,
      relativePath: relativePath === "." ? "" : relativePath,
    };
  }

  private async pathIsExistingDirectory(hostPath: string): Promise<boolean> {
    try {
      return (await fs.promises.stat(hostPath)).isDirectory();
    } catch {
      return false;
    }
  }

  private assertExpectedPolicyPath(
    target: SandboxResolvedFsPath,
    observedPolicyPath: string,
    expectedPolicyPath: string | undefined,
  ): void {
    if (
      expectedPolicyPath !== undefined &&
      this.policyPathForCanonicalHostIdentity(target, observedPolicyPath) !==
        normalizeContainerPathCore(expectedPolicyPath)
    ) {
      throw new Error(`Sandbox file changed after authorization: ${target.containerPath}`);
    }
  }

  private resolveMountByContainerPath(containerPath: string) {
    const normalized = normalizeContainerPathCore(containerPath);
    return resolveSandboxFsMount(this.mountsByContainer, normalized, this.containerOnlyMounts);
  }

  async isLinkFree(containerPath: string, signal?: AbortSignal): Promise<boolean> {
    if (!this.assertCurrent || process.platform === "win32") {
      return false;
    }
    signal?.throwIfAborted();
    this.assertCurrent();
    const target = normalizeContainerPathCore(containerPath);
    const outermost = this.mountsByContainer
      .filter((mount) => isPathInsideContainerRoot(mount.containerRoot, target))
      .toSorted((a, b) => a.containerRoot.length - b.containerRoot.length)[0];
    if (!outermost || /[\r\n]/u.test(target)) {
      return false;
    }
    let current = normalizeContainerPathCore(outermost.containerRoot);
    const remaining = path.posix.relative(current, target).split("/").filter(Boolean);
    for (;;) {
      const mount = resolveSandboxFsMount(
        this.mountsByContainer,
        current,
        this.containerOnlyMounts,
        { containerOnlyAsUnmapped: true },
      );
      if (!mount) {
        return false;
      }
      let stat: fs.Stats;
      try {
        stat = await fs.promises.lstat(
          path.join(mount.canonicalHostRoot, path.posix.relative(mount.containerRoot, current)),
        );
      } catch (error) {
        return isMissingPathError(error);
      }
      signal?.throwIfAborted();
      this.assertCurrent();
      if (stat.isSymbolicLink()) {
        return false;
      }
      const next = remaining.shift();
      if (next === undefined) {
        return true;
      }
      current = path.posix.join(current, next);
    }
  }

  private async resolveCanonicalContainerPath(params: {
    containerPath: string;
    allowFinalSymlinkForUnlink: boolean;
    resolveIdentity?: boolean;
    signal?: AbortSignal;
  }): Promise<string> {
    if (await this.isLinkFree(params.containerPath, params.signal)) {
      return normalizeContainerPathCore(params.containerPath);
    }
    const script = [
      "set -eu",
      'target="$1"',
      'allow_final="$2"',
      'identity="$3"',
      'suffix=""',
      "read_canonical() {",
      '  canonical=$(readlink -n -f -- "$cursor" && printf .) || return',
      "  canonical=${canonical%.}",
      "}",
      'probe="$target"',
      'if [ "$allow_final" = "1" ] && [ -L "$target" ]; then probe=${target%/*}; probe=${probe:-/}; fi',
      'cursor="$probe"',
      'while [ ! -e "$cursor" ] && [ ! -L "$cursor" ]; do',
      "  parent=${cursor%/*}; parent=${parent:-/}",
      '  if [ "$parent" = "$cursor" ]; then break; fi',
      "  base=${cursor##*/}",
      '  suffix="/$base$suffix"',
      '  cursor="$parent"',
      "done",
      'if [ "$identity" = "1" ]; then',
      "  while ! read_canonical; do",
      "    parent=${cursor%/*}; parent=${parent:-/}",
      '    if [ "$parent" = "$cursor" ]; then canonical="$target"; suffix=""; break; fi',
      "    base=${cursor##*/}",
      '    suffix="/$base$suffix"',
      '    cursor="$parent"',
      "  done",
      "else",
      "  read_canonical",
      "fi",
      'printf "%s%s\\n" "$canonical" "$suffix"',
    ].join("\n");
    const result = await this.runCommand(script, {
      args: [
        params.containerPath,
        params.allowFinalSymlinkForUnlink ? "1" : "0",
        params.resolveIdentity ? "1" : "0",
      ],
      signal: params.signal,
    });
    const canonical = result.stdout.toString("utf8").replace(/\n$/, "");
    if (!canonical.startsWith("/")) {
      throw new Error(`Failed to resolve sandbox path: ${params.containerPath}`);
    }
    return normalizeContainerPathCore(canonical);
  }
}
