import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import type { PathAliasPolicy } from "@openclaw/fs-safe/advanced";
import { openRootFile, type RootFileOpenResult } from "../../infra/boundary-file-read.js";
import { FsSafeError } from "../../infra/fs-safe.js";
import { resolveIdentityPathViaExistingAncestor } from "../../infra/path-existence.js";
import { isPathInside } from "../../infra/path-guards.js";
import { assertNotOpenClawIdKey } from "../openclaw-id-key-path.js";
import type { AdmittedDirectory, SandboxFsMount } from "./fs-bridge.types.js";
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
import { readSandboxPublicGuidance } from "./public-guidance.js";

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

  constructor(params: {
    mountsByContainer: SandboxFsMount[];
    containerOnlyMounts?: readonly string[];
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

  private async resolveCanonicalEndpoint(
    containerPath: string,
    options?: { identity?: boolean; signal?: AbortSignal },
  ) {
    const canonicalPath = await this.resolveCanonicalContainerPath({
      containerPath,
      allowFinalSymlinkForUnlink: false,
      resolveIdentity: options?.identity,
      signal: options?.signal,
    });
    return this.mapCanonicalEndpoint(canonicalPath, options?.identity);
  }

  private mapCanonicalEndpoint(canonicalPath: string, containerOnlyAsUnmapped?: boolean) {
    const mount = resolveSandboxFsMount(
      this.mountsByContainer,
      canonicalPath,
      this.containerOnlyMounts,
      { containerOnlyAsUnmapped },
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

  async resolveReadPolicyPath(
    target: SandboxResolvedFsPath,
    signal?: AbortSignal,
  ): Promise<string> {
    const resolved = await this.resolveCanonicalReadTarget(target, "authorize file reads", signal);
    return this.policyPathForCanonicalHostIdentity(
      resolved.target,
      await resolveIdentityPathViaExistingAncestor(resolved.canonicalHostPath),
    );
  }

  async resolveDirectoryReadPolicyPath(
    target: SandboxResolvedFsPath,
    signal?: AbortSignal,
  ): Promise<string | AdmittedDirectory | null> {
    const script = [
      'if [ -L "$1" ]; then printf link',
      'elif [ ! -e "$1" ]; then',
      '  diagnostic=$(LC_ALL=C command -p ls -Ld "$1" 2>&1 >/dev/null) || case "$diagnostic" in *"Permission denied") printf denied; exit 0 ;; *"Too many levels of symbolic links"|*"Too many symbolic links encountered") printf loop; exit 0 ;; *"File name too long"|*"Filename too long") printf toolong; exit 0 ;; *"Input/output error") printf ioerror; exit 0 ;; esac',
      "  parent=${1%/*}",
      '  while [ -n "$parent" ] && [ ! -e "$parent" ]; do parent=${parent%/*}; done',
      '  if [ ! -d "${parent:-/}" ]; then printf notdir; exit 0; fi',
      '  if [ -x "${parent:-/}" ]; then printf missing; else printf denied; fi',
      'elif [ ! -d "$1" ]; then printf link',
      'elif [ ! -r "$1" ]; then printf denied',
      'elif cd -P "$1" 2>/dev/null; then pwd -P 2>/dev/null || printf denied',
      "else printf denied",
      "fi",
    ].join("\n");
    const result = await this.runCommand(script, {
      args: [path.posix.resolve(target.containerPath)],
      signal,
    });
    if (!isUtf8(result.stdout)) {
      throw new Error("Invalid UTF-8 directory identity");
    }
    const physical = result.stdout.toString("utf8").replace(/\n$/, "");
    if (physical === "link") {
      return null;
    }
    if (physical === "notdir") {
      throw new Error("Not a directory");
    }
    if (physical === "ioerror") {
      throw new Error("Input/output error");
    }
    if (physical === "toolong") {
      throw new Error("File name too long");
    }
    if (physical === "loop") {
      throw new Error("Too many levels of symbolic links");
    }
    if (physical === "missing") {
      throw new Error("No such file or directory");
    }
    if (!physical.startsWith("/")) {
      throw new Error("Permission denied");
    }
    const resolved = this.mapCanonicalEndpoint(normalizeContainerPathCore(physical), true);
    if (!resolved.canonicalHostPath) {
      const refusal = new Error(
        "Sandbox path escapes allowed mounts; cannot authorize directory reads",
      );
      if (
        this.containerOnlyMounts.some((root) =>
          isPathInsideContainerRoot(root, resolved.containerPath),
        )
      ) {
        throw Object.assign(refusal, { code: "SANDBOX_CONTAINER_ONLY" });
      }
      throw Object.assign(refusal, { code: "SANDBOX_OUTSIDE_ROOT" });
    }
    assertNotOpenClawIdKey(resolved.canonicalHostPath);
    // The guest path is authoritative even if a host bind has been replaced.
    const identity = resolved.canonicalHostPath;
    if (this.mountsByContainer.length === 1) {
      const mount = resolved.mount;
      const host = normalizeSandboxHostPath(await resolveIdentityPathViaExistingAncestor(identity));
      if (mount && host !== identity && isPathInside(mount.canonicalHostRoot, host)) {
        const candidate = path.posix.join(
          mount.containerRoot,
          ...path.relative(mount.canonicalHostRoot, host).split(path.sep),
        );
        if (
          this.mapCanonicalEndpoint(candidate, true).mount === mount &&
          (await this.probeDirectoryNames(physical, [physical, candidate], signal)).get(
            candidate,
          ) === "y"
        ) {
          return { policyPath: candidate, pinnedPath: physical, additionalPolicyPaths: [physical] };
        }
      }
      return physical;
    }
    const paths = new Set<string>();
    for (const mount of this.mountsByContainer) {
      if (!isPathInside(mount.canonicalHostRoot, identity)) {
        continue;
      }
      const relative = path.relative(mount.canonicalHostRoot, identity);
      const candidate = path.posix.join(mount.containerRoot, ...relative.split(path.sep));
      // Nested binds and container-only mounts can hide this host projection.
      if (this.mapCanonicalEndpoint(candidate, true).mount === mount) {
        paths.add(candidate);
      }
    }
    if (paths.size) {
      await this.verifyAttachedDirectoryPaths(identity, paths, physical, signal);
    }
    const policyPath = paths.has(physical) ? physical : paths.values().next().value;
    if (!policyPath) {
      throw Object.assign(
        new Error("Sandbox path escapes allowed mounts; cannot authorize directory reads"),
        { code: "SANDBOX_OUTSIDE_ROOT" },
      );
    }
    paths.delete(policyPath);
    if (paths.size) {
      return { policyPath, pinnedPath: physical, additionalPolicyPaths: [...paths] };
    }
    return policyPath === physical ? policyPath : { policyPath, pinnedPath: physical };
  }

  // A live bind can outlast its host pathname. Compare effective guest
  // projections directly, without using a missing host name as authorization.
  private async verifyAttachedDirectoryPaths(
    identity: string,
    paths: Set<string>,
    physical: string,
    signal?: AbortSignal,
  ) {
    // A host pathname can be replaced while its old bind stays attached.
    // Ask the guest which roots are searchable before projecting descendants.
    const mounts = this.mountsByContainer.filter(
      (mount) => this.mapCanonicalEndpoint(mount.containerRoot, true).mount === mount,
    );
    const direct = [
      ...new Set([
        physical,
        ...mounts.map((mount) => mount.containerRoot),
        // Check configured projections at the endpoint even when an enclosing
        // bind reaches it through a different intermediate directory.
        ...paths,
      ]),
    ];
    const observed = await this.probeDirectoryNames(physical, direct, signal);
    for (const name of paths) {
      if (observed.get(name) === "u") {
        throw new Error("Cannot verify directory identity");
      }
    }
    // Never descend just because a root is searchable. For each possible
    // suffix, a deeper step requires a live match to the target's ancestry.
    const projections = new Set<string>(paths);
    for (let cursor = identity; ; cursor = path.dirname(cursor)) {
      const relative = path.relative(cursor, identity).split(path.sep);
      for (const mount of mounts) {
        const candidate = path.posix.join(mount.containerRoot, ...relative);
        if (this.mapCanonicalEndpoint(candidate, true).mount === mount) {
          projections.add(candidate);
        }
      }
      if (cursor === path.dirname(cursor)) {
        break;
      }
    }
    for (;;) {
      const next = new Set<string>();
      for (const candidate of projections) {
        if (observed.has(candidate)) {
          continue;
        }
        const mount = this.mapCanonicalEndpoint(candidate, true).mount;
        if (!mount) {
          continue;
        }
        let parent = mount.containerRoot;
        for (const part of path.posix.relative(parent, candidate).split("/")) {
          const state = observed.get(parent);
          if (state !== "a" && !(state === "r" && parent === mount.containerRoot)) {
            break;
          }
          parent = path.posix.join(parent, part);
          if (!observed.has(parent)) {
            next.add(parent);
            break;
          }
        }
      }
      if (!next.size) {
        break;
      }
      const extra = await this.probeDirectoryNames(physical, [physical, ...next], signal);
      for (const [candidate, match] of extra) {
        if (match === "u") {
          throw new Error("Cannot verify directory identity");
        }
        observed.set(candidate, match);
      }
    }
    paths.clear();
    for (const [candidate, match] of observed) {
      if (match === "y") {
        paths.add(candidate);
      }
    }
  }

  private async probeDirectoryNames(physical: string, candidates: string[], signal?: AbortSignal) {
    let result;
    try {
      result = await this.runCommand(
        [
          "set -eu",
          'target="$1"; shift',
          '[ -d "$target" ] && [ "$target" -ef "$target" ] || exit 1',
          'for candidate in "$@"; do',
          '  if [ "$candidate" -ef "$target" ]; then printf y',
          '  elif [ -d "$candidate" ] && [ -x "$candidate" ]; then',
          '    cursor="$target"; state=r',
          '    while [ "$cursor" != / ]; do',
          "      cursor=${cursor%/*}; cursor=${cursor:-/}",
          '      if [ "$candidate" -ef "$cursor" ]; then state=a; break; fi',
          "    done",
          '    printf "%s" "$state"',
          '  elif [ -e "$candidate" ]; then printf n',
          "  else",
          "    parent=${candidate%/*}",
          '    while [ -n "$parent" ] && [ ! -e "$parent" ]; do parent=${parent%/*}; done',
          '    [ -f "${parent:-/}" ] || { [ -d "${parent:-/}" ] && [ -x "${parent:-/}" ]; } || { printf u; continue; }',
          "    printf n",
          "  fi",
          "done",
        ].join("\n"),
        { args: [physical, ...candidates], signal },
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (readSandboxPublicGuidance(error)) {
        throw error;
      }
      if (
        error instanceof Error &&
        "sandboxLaunchFailure" in error &&
        error.sandboxLaunchFailure === "SANDBOX_DOCKER_EXECUTE"
      ) {
        throw error;
      }
      if (
        error instanceof Error &&
        "sandboxDaemonFailure" in error &&
        error.sandboxDaemonFailure === "SANDBOX_DOCKER_DAEMON"
      ) {
        throw error;
      }
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "GATEWAY_STATE_OWNER_REQUIRED" ||
          error.code === "SANDBOX_RUNTIME_REMOVING" ||
          (error.code === "INVALID_CONFIG" &&
            "engineId" in error &&
            (error.engineId === "docker" || error.engineId === "podman")))
      ) {
        throw error;
      }
      throw new Error("Cannot verify directory identity", { cause: error });
    }
    const matches = result.stdout.toString("utf8");
    if (matches[0] !== "y" || matches.length !== candidates.length || /[^ynrau]/u.test(matches)) {
      throw new Error("Cannot verify directory identity");
    }

    return new Map(candidates.map((candidate, index) => [candidate, matches.charAt(index)]));
  }

  private policyPathForCanonicalHostIdentity(
    target: SandboxResolvedFsPath,
    observedPath: string,
    displayPath = target.containerPath,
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
      throw new Error(`Sandbox path escapes allowed mounts: ${displayPath}`);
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
  ) {
    const resolved = await this.resolveCanonicalEndpoint(target.containerPath, { signal });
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

  private async resolveCanonicalContainerPath(params: {
    containerPath: string;
    allowFinalSymlinkForUnlink: boolean;
    resolveIdentity?: boolean;
    signal?: AbortSignal;
  }): Promise<string> {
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
