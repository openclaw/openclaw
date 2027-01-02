import fsSync from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import {
  assertNoSymlinkParents,
  isPathInside,
  root as fsRoot,
} from "openclaw/plugin-sdk/file-access-runtime";
import { hasNodeErrorCode, lstatIfExists } from "openclaw/plugin-sdk/path-existence-runtime";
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
import type {
  OpenShellFsBridgeContext,
  OpenShellMirrorBackend,
  OpenShellSkillsWorkspacePublication,
} from "./backend.types.js";
import {
  isMirrorPublishedPath,
  statMirrorWorkspaceRoot,
  listMirrorAdmittedDirectory,
  mirrorExcludedNames,
  mirrorPublicationExcludes,
  containsMirrorHostOnlyPath,
  inspectMirrorHostOnlyPath,
  isMirrorHostOnlyChild,
  MIRROR_ALIAS_LOOKUP_INCONCLUSIVE,
  type MirrorPathInspection,
} from "./mirror.js";
import {
  isOpenShellRemotePathInside,
  openShellPublicationPlan,
  resolveOpenShellWorkspaceRoot,
  resolveRemoteMaterializedSkillsWorkspaceDir,
  workspaceShadowPaths,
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

type CopySourceAdmissionContract = NonNullable<SandboxFsBridge["copySourceAdmission"]>;

type MirrorPolicyRoot = OpenShellWorkspaceRoot<{
  hostRoot: string;
  writable: boolean;
  canonicalHostRoot: string;
}>;

type MirrorPublicationRoot = OpenShellWorkspaceRoot<string> & {
  hostBacked: boolean;
};

function normalizeMirrorContainerPath(value: string): string {
  const normalized = path.posix.normalize(value);
  if (normalized === ".") {
    return "/";
  }
  return normalized.startsWith("/") ? normalized : `/${normalized}`;
}

async function canonicalMirrorHostPath(targetPath: string): Promise<string> {
  const fallback = path.resolve(targetPath);
  const suffix: string[] = [];
  let current = fallback;
  while (true) {
    try {
      const real = await fsPromises.realpath(current);
      return path.resolve(suffix.length > 0 ? path.join(real, ...suffix.toReversed()) : real);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return fallback;
      }
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

async function probeMirrorHostIdentity(
  hostPath: string,
): Promise<{ kind: "ok"; identity: string } | { kind: "missing" } | { kind: "error" }> {
  try {
    const stats = await fsPromises.stat(hostPath, { bigint: true });
    return { kind: "ok", identity: `${stats.dev}:${stats.ino}` };
  } catch (error) {
    if (hasNodeErrorCode(error, "ENOENT") || hasNodeErrorCode(error, "ENOTDIR")) {
      return { kind: "missing" };
    }
    return { kind: "error" };
  }
}

export class OpenShellFsBridge implements SandboxFsBridge {
  private readonly resolveRenameTargets = createWritableRenameTargetResolver(
    (target) => this.resolveTarget(target),
    (target, action) => this.ensureWritable(target, action, true),
  );
  private readonly admittedPolicyViews = new WeakMap<
    readonly string[],
    OpenShellSkillsWorkspacePublication | undefined
  >();

  private readonly copyInventories = new WeakMap<object, ReadonlySet<string>>();
  private readonly recursiveInventories = new WeakMap<readonly string[], ReadonlySet<string>>();
  readonly copySourceAdmission: CopySourceAdmissionContract = {
    resolvePolicyPaths: async (params) => {
      const paths = await this.resolveCopySourcePolicyPaths(params);
      const inventory = this.backend.skillsWorkspacePublicationAvailableEntries?.();
      if (
        params.recursive &&
        inventory &&
        this.mirrorSkillsPublicationAffectsPath(this.resolveTarget(params).containerPath)
      ) {
        if (this.mirrorSkillsWorkspacePublicationState() === "incomplete") {
          this.recursiveInventories.set(paths, inventory);
        }
        if (params.copyScope) {
          this.copyInventories.set(params.copyScope, inventory);
          this.copyInventories.set(paths, inventory);
        }
      }
      return paths;
    },
    readDirectory: (params) => this.readAdmittedDirectory(params),
  };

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

  private mirrorIdentityError(containerPath: string): Error {
    return new Error(
      `Sandbox copy stopped because the sandbox could not verify source access. Select a readable source or ask the operator to check mirror permissions: ${containerPath}`,
    );
  }

  private expandMirrorPolicyMounts(
    mounts: ReturnType<OpenShellFsBridge["containerMounts"]>,
  ): Promise<MirrorPolicyRoot[]> {
    return Promise.all(
      mounts.map(async (mount) => ({
        remote: mount.remote,
        owner: mount.owner,
        value: {
          ...mount.value,
          canonicalHostRoot: await canonicalMirrorHostPath(mount.value.hostRoot),
        },
      })),
    );
  }

  private mirrorPolicyMounts(
    containerMounts: OpenShellWorkspaceRoot<{ hostRoot: string; writable: boolean }>[],
  ): OpenShellWorkspaceRoot<{ hostRoot: string; writable: boolean }>[] {
    const publishedMounts = this.mirrorPublishRoots()
      .filter((root) => root.hostBacked)
      .map((root) => ({
        remote: root.remote,
        owner: root.owner,
        value: {
          hostRoot: path.resolve(root.value),
          writable:
            root.owner === "workspace"
              ? this.sandbox.workspaceAccess !== "ro"
              : this.sandbox.workspaceAccess === "rw",
        },
      }));
    return [
      ...containerMounts,
      ...publishedMounts.filter(
        (published) =>
          !containerMounts.some(
            (mount) =>
              mount.remote === published.remote &&
              path.resolve(mount.value.hostRoot) === path.resolve(published.value.hostRoot),
          ),
      ),
    ];
  }

  private mirrorMountMayNameSource(
    mount: MirrorPolicyRoot,
    target: ResolvedMountPath,
    canonicalHostPath: string,
  ): boolean {
    return (
      isPathInside(mount.value.canonicalHostRoot, canonicalHostPath) ||
      isPathInside(mount.value.hostRoot, canonicalHostPath) ||
      isOpenShellRemotePathInside(mount.remote, target.containerPath)
    );
  }

  private resolveCopySourceTarget(params: { filePath: string; cwd?: string }): ResolvedMountPath {
    const target = this.resolveTarget(params);
    const publishedRoot = this.mirrorPublishedRootFor(target.containerPath);
    if (publishedRoot) {
      const publishedTarget = this.publishedTargetFor(target, publishedRoot);
      if (publishedTarget) {
        return publishedTarget;
      }
    }
    return target;
  }

  private mirrorCopySourceProbeError(containerPath: string, error: unknown): Error {
    const permissionDenied = hasNodeErrorCode(error, "EACCES") || hasNodeErrorCode(error, "EPERM");
    const notFound = hasNodeErrorCode(error, "ENOENT") || hasNodeErrorCode(error, "ENOTDIR");
    const reason = permissionDenied
      ? "permission denied"
      : notFound
        ? "file not found"
        : "filesystem error";
    return new Error(
      `Sandbox copy source probe failed (${reason}): cannot stat ${containerPath}. Select a readable source or ask the operator to check mirror permissions.`,
      { cause: error },
    );
  }

  private finalizeCopySourcePolicyPaths(params: {
    containerPath: string;
    policyPaths: [string, ...string[]];
    expectedPolicyPaths?: readonly string[];
    publicationState?: OpenShellSkillsWorkspacePublication;
  }): [string, ...string[]] {
    const admitted = params.expectedPolicyPaths;
    if (admitted !== undefined) {
      const hasAdmitted = this.admittedPolicyViews.has(admitted);
      const admittedState = this.admittedPolicyViews.get(admitted);
      if (
        !hasAdmitted ||
        admittedState !== params.publicationState ||
        admitted.length !== params.policyPaths.length ||
        admitted.some((admittedPath, index) => admittedPath !== params.policyPaths[index])
      ) {
        throw new Error(`Sandbox copy source changed after authorization: ${params.containerPath}`);
      }
      return params.policyPaths;
    }
    this.admittedPolicyViews.set(params.policyPaths, params.publicationState);
    return params.policyPaths;
  }

  async resolveCopySourcePolicyPaths(
    params: Parameters<CopySourceAdmissionContract["resolvePolicyPaths"]>[0] & {
      expectedPolicyPath?: string;
      expectedPolicyPaths?: readonly string[];
    },
  ): Promise<[string, ...string[]]> {
    const rawTarget = this.resolveTarget(params);
    const scope = params.expectedPolicyPaths ?? params.copyScope;
    const snapshot = scope && this.copyInventories.get(scope);
    if (
      this.mirrorSkillsPublicationAffectsPath(rawTarget.containerPath) &&
      (!snapshot || snapshot !== this.backend.skillsWorkspacePublicationAvailableEntries?.())
    ) {
      await this.backend.resolveLegacySkillsWorkspacePublication?.(
        params.signal,
        params.expectedPolicyPath === undefined || params.expectedPolicyPaths !== undefined,
      );
    }
    const target = this.resolveCopySourceTarget(params);
    const publicationState = this.mirrorSkillsPublicationAffectsPath(rawTarget.containerPath)
      ? this.mirrorSkillsWorkspacePublicationState()
      : undefined;
    const admittedInventory =
      params.expectedPolicyPaths && this.recursiveInventories.get(params.expectedPolicyPaths);
    if (admittedInventory) {
      const current = this.mirrorSkillsWorkspaceAvailableEntries();
      if (
        !current ||
        current.size !== admittedInventory.size ||
        (current !== admittedInventory && [...current].some((key) => !admittedInventory.has(key)))
      ) {
        throw new Error(`Sandbox copy source changed after authorization: ${target.containerPath}`);
      }
    }
    if (
      this.mirrorSkillsPublicationIncompleteFor(
        target.containerPath,
        params.recursive || Boolean(admittedInventory),
      )
    ) {
      throw this.mirrorSkillsPublicationIncompleteError(target.containerPath);
    }
    if (
      publicationState !== undefined &&
      isOpenShellRemotePathInside(
        this.mirrorMaterializedSkillsRemotePath(),
        target.containerPath,
      ) &&
      !this.mirrorSkillsPublicationHostBacked()
    ) {
      return this.finalizeCopySourcePolicyPaths({
        containerPath: rawTarget.containerPath,
        policyPaths: [normalizeMirrorContainerPath(target.containerPath)],
        expectedPolicyPaths: params.expectedPolicyPaths,
        publicationState,
      });
    }
    const containerMounts = this.containerMounts();
    const policyRoots = await this.expandMirrorPolicyMounts(
      this.mirrorPolicyMounts(containerMounts),
    );
    const targetMount = policyRoots.find(
      (mount) =>
        mount.value.hostRoot === target.mountHostRoot &&
        isOpenShellRemotePathInside(mount.remote, target.containerPath),
    );
    const requestedRoot = resolveOpenShellWorkspaceRoot(containerMounts, target.containerPath);
    const requestedMount =
      targetMount ??
      policyRoots.find(
        (mount) =>
          mount.remote === requestedRoot?.remote &&
          mount.value.hostRoot === requestedRoot?.value.hostRoot &&
          mount.owner === requestedRoot?.owner,
      );
    if (
      this.hasNestedPublishedRoot(target.containerPath) &&
      !(await this.mirrorHostDirectoryExists(target.mountHostRoot, target.hostPath).catch(() => {
        throw this.mirrorIdentityError(target.containerPath);
      }))
    ) {
      return this.finalizeCopySourcePolicyPaths({
        containerPath: rawTarget.containerPath,
        policyPaths: [normalizeMirrorContainerPath(target.containerPath)],
        expectedPolicyPaths: params.expectedPolicyPaths,
        publicationState,
      });
    }
    const canonicalHostPath = await canonicalMirrorHostPath(target.hostPath);
    const selectedMount =
      requestedMount && isPathInside(requestedMount.value.canonicalHostRoot, canonicalHostPath)
        ? requestedMount
        : policyRoots
            .toSorted((a, b) => b.value.canonicalHostRoot.length - a.value.canonicalHostRoot.length)
            .find((mount) => isPathInside(mount.value.canonicalHostRoot, canonicalHostPath));
    if (!selectedMount) {
      throw new Error(
        `Sandbox path escapes allowed mounts; cannot authorize file reads: ${target.containerPath}`,
      );
    }
    const relativeHost = path.relative(selectedMount.value.canonicalHostRoot, canonicalHostPath);
    const first = normalizeMirrorContainerPath(
      relativeHost
        ? path.posix.join(selectedMount.remote, ...relativeHost.split(path.sep))
        : selectedMount.remote,
    );
    const paths: [string, ...string[]] = [first];
    const directStatus = await probeMirrorHostIdentity(canonicalHostPath);
    if (directStatus.kind === "error") {
      throw this.mirrorIdentityError(target.containerPath);
    }
    let anchorHostPath = canonicalHostPath;
    const trailingSegments: string[] = [];
    if (directStatus.kind === "missing") {
      let currentPath = canonicalHostPath;
      while (true) {
        const parentPath = path.dirname(currentPath);
        if (parentPath === currentPath) {
          throw this.mirrorIdentityError(target.containerPath);
        }
        trailingSegments.unshift(path.basename(currentPath));
        currentPath = parentPath;
        const status = await probeMirrorHostIdentity(currentPath);
        if (status.kind === "error") {
          throw this.mirrorIdentityError(target.containerPath);
        }
        if (status.kind === "ok") {
          break;
        }
      }
      anchorHostPath = currentPath;
    }
    if (!isPathInside(selectedMount.value.canonicalHostRoot, anchorHostPath)) {
      throw this.mirrorIdentityError(target.containerPath);
    }
    const prefixIdentities = new Map<string, string>();
    let sourceIdentity: string | undefined;
    let currentAncestorPath = anchorHostPath;
    while (true) {
      const status = await probeMirrorHostIdentity(currentAncestorPath);
      if (status.kind !== "ok") {
        throw this.mirrorIdentityError(target.containerPath);
      }
      prefixIdentities.set(status.identity, currentAncestorPath);
      sourceIdentity ??= status.identity;
      const parentPath = path.dirname(currentAncestorPath);
      if (parentPath === currentAncestorPath) {
        break;
      }
      currentAncestorPath = parentPath;
    }
    for (const mount of policyRoots) {
      const mountStatus = await probeMirrorHostIdentity(mount.value.hostRoot);
      if (mountStatus.kind === "error") {
        if (this.mirrorMountMayNameSource(mount, target, canonicalHostPath)) {
          throw this.mirrorIdentityError(target.containerPath);
        }
        continue;
      }
      if (mountStatus.kind === "missing") {
        continue;
      }
      const matchedAncestorPath = prefixIdentities.get(mountStatus.identity);
      if (matchedAncestorPath === undefined) {
        continue;
      }
      const remainder = path.relative(matchedAncestorPath, anchorHostPath);
      const anchorPolicyPath = normalizeMirrorContainerPath(
        remainder === "."
          ? mount.remote
          : remainder
            ? path.posix.join(mount.remote, ...remainder.split(path.sep))
            : mount.remote,
      );
      const policyPath = normalizeMirrorContainerPath(
        trailingSegments.length > 0
          ? path.posix.join(anchorPolicyPath, ...trailingSegments)
          : anchorPolicyPath,
      );
      const effectiveMount = this.resolveMirrorPublishedEffectiveMount(policyRoots, policyPath);
      if (
        !effectiveMount ||
        !isOpenShellRemotePathInside(effectiveMount.remote, anchorPolicyPath)
      ) {
        continue;
      }
      const effectiveRelative = path.posix.relative(effectiveMount.remote, policyPath);
      const effectiveAnchorRelative = path.posix.relative(effectiveMount.remote, anchorPolicyPath);
      if (
        effectiveRelative === ".." ||
        effectiveRelative.startsWith("../") ||
        path.posix.isAbsolute(effectiveRelative) ||
        effectiveAnchorRelative === ".." ||
        effectiveAnchorRelative.startsWith("../") ||
        path.posix.isAbsolute(effectiveAnchorRelative)
      ) {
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
      const effectiveHostPath = path.resolve(
        effectiveMount.value.hostRoot,
        ...effectiveRelativeSegments,
      );
      const effectiveAnchorHostPath = path.resolve(
        effectiveMount.value.hostRoot,
        ...(effectiveAnchorRelative && effectiveAnchorRelative !== "."
          ? effectiveAnchorRelative.split("/")
          : []),
      );
      const effectiveCanonicalHostPath = await canonicalMirrorHostPath(effectiveHostPath);
      if (effectiveCanonicalHostPath !== canonicalHostPath) {
        const effectiveStatus = await probeMirrorHostIdentity(effectiveAnchorHostPath);
        if (effectiveStatus.kind === "error") {
          throw this.mirrorIdentityError(target.containerPath);
        }
        if (effectiveStatus.kind !== "ok" || effectiveStatus.identity !== sourceIdentity) {
          continue;
        }
      }
      if (!paths.includes(policyPath)) {
        paths.push(policyPath);
      }
    }
    return this.finalizeCopySourcePolicyPaths({
      containerPath: rawTarget.containerPath,
      policyPaths: paths,
      expectedPolicyPaths: params.expectedPolicyPaths,
      publicationState,
    });
  }

  private resolveMirrorPublishedEffectiveMount(
    policyRoots: readonly MirrorPolicyRoot[],
    containerPath: string,
  ): MirrorPolicyRoot | undefined {
    const matches = policyRoots.filter((mount) =>
      isOpenShellRemotePathInside(mount.remote, containerPath),
    );
    if (matches.length === 0) {
      return undefined;
    }
    const depth = (remote: string) => remote.split("/").filter(Boolean).length;
    const maxDepth = Math.max(...matches.map((mount) => depth(mount.remote)));
    const deepest = matches.filter((mount) => depth(mount.remote) === maxDepth);
    const winner = deepest.at(-1);
    if (winner?.owner === "agent") {
      return (
        deepest.find((mount) => mount.owner === "workspace" && mount.remote === winner.remote) ??
        winner
      );
    }
    return winner;
  }

  private mirrorSkillsWorkspacePublicationState(): OpenShellSkillsWorkspacePublication {
    const published = this.backend.skillsWorkspacePublication?.();
    if (published !== undefined) {
      return published;
    }
    if (this.backend.skillsWorkspacePublication) {
      return "incomplete";
    }
    if (!this.sandbox.skillsWorkspaceDir) {
      return "absent";
    }
    try {
      const stats = fsSync.lstatSync(this.sandbox.skillsWorkspaceDir);
      return stats.isDirectory() && !stats.isSymbolicLink() ? "uploaded" : "empty";
    } catch {
      return "empty";
    }
  }

  private mirrorSkillsWorkspaceAvailableEntries(): ReadonlySet<string> | undefined {
    if (this.mirrorSkillsWorkspacePublicationState() !== "incomplete") {
      return undefined;
    }
    return this.backend.skillsWorkspacePublicationAvailableEntries?.();
  }

  private mirrorSkillsPublicationHostBacked(): boolean {
    return (
      this.mirrorSkillsWorkspacePublicationState() === "uploaded" ||
      (this.mirrorSkillsWorkspacePublicationState() === "incomplete" &&
        this.mirrorSkillsWorkspaceAvailableEntries() !== undefined)
    );
  }

  private mirrorMaterializedSkillsRemotePath(): string {
    return normalizeMirrorContainerPath(
      resolveRemoteMaterializedSkillsWorkspaceDir(
        this.sandbox.containerWorkdir.replace(/\\/g, "/"),
      ),
    );
  }

  private mirrorSkillsPublicationAffectsPath(containerPath: string): boolean {
    if (this.sandbox.workspaceAccess !== "rw" || !this.sandbox.skillsWorkspaceDir) {
      return false;
    }
    const skillsRemote = this.mirrorMaterializedSkillsRemotePath();
    return (
      isOpenShellRemotePathInside(containerPath, skillsRemote) ||
      isOpenShellRemotePathInside(skillsRemote, containerPath)
    );
  }

  private mirrorSkillsPublicationIncompleteFor(containerPath: string, recursive = false): boolean {
    if (this.sandbox.workspaceAccess !== "rw" || !this.sandbox.skillsWorkspaceDir) {
      return false;
    }
    const skillsRemote = this.mirrorMaterializedSkillsRemotePath();
    if (!isOpenShellRemotePathInside(skillsRemote, containerPath)) {
      return false;
    }
    if (this.mirrorSkillsWorkspacePublicationState() !== "incomplete") {
      return false;
    }
    const availableEntries = this.mirrorSkillsWorkspaceAvailableEntries();
    if (availableEntries === undefined) {
      return true;
    }
    const relative = path.posix.relative(skillsRemote, containerPath);
    if (recursive && availableEntries.has(`d:${relative}`)) {
      return false;
    }
    return !availableEntries.has(`f:${relative}`);
  }

  private mirrorSkillsPublicationIncompleteError(containerPath: string): Error {
    return new Error(
      `Sandbox copy stopped because mirror skills publication is incomplete; wait for mirror recovery or retry sync: ${containerPath}`,
    );
  }

  private mirrorCopyPlan() {
    const plan =
      this.backend.publicationPlan ??
      openShellPublicationPlan({
        workspaceDir: this.sandbox.workspaceDir,
        agentWorkspaceDir: this.sandbox.agentWorkspaceDir,
        workspaceAccess: this.sandbox.workspaceAccess,
        skillsWorkspaceDir: this.sandbox.skillsWorkspaceDir,
        remoteWorkspaceDir: this.sandbox.containerWorkdir.replace(/\\/g, "/"),
        remoteAgentWorkspaceDir: (this.backend.remoteAgentWorkspaceDir || "/agent").replace(
          /\\/g,
          "/",
        ),
      });
    const primary = plan.workspaces.find((root) => root.owner === "workspace");
    const primaryOnly =
      primary !== undefined &&
      plan.workspaces.some(
        (root) =>
          root.owner === "agent" &&
          normalizeMirrorContainerPath(root.remote) ===
            normalizeMirrorContainerPath(primary.remote),
      );
    return {
      plan,
      primaryOnly,
      tiedRoot: primaryOnly ? normalizeMirrorContainerPath(primary.remote) : undefined,
    };
  }

  private mirrorPublishRoots(): MirrorPublicationRoot[] {
    const { plan, primaryOnly } = this.mirrorCopyPlan();
    const orderedRoots: MirrorPublicationRoot[] = plan.workspaces
      .filter((root) => !primaryOnly || root.owner !== "agent")
      .map((root) => ({
        remote: normalizeMirrorContainerPath(root.remote),
        owner: root.owner,
        value: path.resolve(root.local),
        hostBacked: true,
      }));
    if (plan.skills) {
      const skillsPublication = this.mirrorSkillsWorkspacePublicationState();
      if (skillsPublication !== "absent") {
        orderedRoots.push({
          remote: normalizeMirrorContainerPath(plan.skills.remote),
          owner: plan.skills.owner,
          value: path.resolve(plan.skills.local),
          hostBacked:
            skillsPublication === "uploaded" ||
            (skillsPublication === "incomplete" &&
              this.mirrorSkillsWorkspaceAvailableEntries() !== undefined),
        });
      }
    }
    return orderedRoots;
  }

  private mirrorShadowPathsForRoot(hostRoot: string): string[] {
    const roots = this.mirrorPublishRoots();
    const normalizedHostRoot = path.resolve(hostRoot);
    const index = roots.findIndex((root) => path.resolve(root.value) === normalizedHostRoot);
    if (index < 0) {
      return [];
    }
    const root = roots[index]!;
    const laterRoots = roots.slice(index + 1).map((later) => ({ remote: later.remote }));
    if (
      index === roots.length - 1 &&
      this.sandbox.workspaceAccess === "rw" &&
      this.sandbox.skillsWorkspaceDir &&
      path.resolve(this.sandbox.skillsWorkspaceDir) === normalizedHostRoot
    ) {
      return laterRoots
        .filter(({ remote }) => isOpenShellRemotePathInside(root.remote, remote))
        .map(({ remote }) => path.posix.relative(root.remote, remote))
        .filter(Boolean);
    }
    return workspaceShadowPaths(root.remote, laterRoots);
  }

  private mirrorPublicationRootFor(containerPath: string):
    | {
        remote: string;
        owner: "workspace" | "agent";
        hostRoot: string;
        writable: boolean;
        hostBacked: boolean;
      }
    | undefined {
    const publishedRoot = this.mirrorPublishRoots()
      .toReversed()
      .find((root) => isOpenShellRemotePathInside(root.remote, containerPath));
    if (!publishedRoot) {
      return undefined;
    }
    return {
      remote: publishedRoot.remote,
      owner: publishedRoot.owner,
      hostRoot: path.resolve(publishedRoot.value),
      writable:
        publishedRoot.owner === "workspace"
          ? this.sandbox.workspaceAccess !== "ro"
          : this.sandbox.workspaceAccess === "rw",
      hostBacked: publishedRoot.hostBacked,
    };
  }

  private mirrorClearOnlyPublicationRootFor(containerPath: string) {
    const publishedRoot = this.mirrorPublicationRootFor(containerPath);
    return publishedRoot && !publishedRoot.hostBacked ? publishedRoot : undefined;
  }

  publishedDirectoryRules(filePath: string) {
    const { containerPath } = this.resolveTarget({ filePath });
    const root = this.mirrorPublicationRootFor(containerPath);
    const relative = root ? path.posix.relative(root.remote, containerPath) : "";
    const preserveNames = this.mirrorPublishRoots().flatMap(({ remote }) => {
      if (remote === containerPath || !isOpenShellRemotePathInside(containerPath, remote)) {
        return [];
      }
      return path.posix.relative(containerPath, remote).split("/").slice(0, 1);
    });
    return {
      excludedNames: mirrorExcludedNames(relative),
      trimNames: relative === "",
      preserveNames,
    };
  }

  async eligiblePublishedEntries<T extends { name: string }>(
    filePath: string,
    entries: T[],
  ): Promise<T[]> {
    const { containerPath } = this.resolveTarget({ filePath });
    const root = this.mirrorPublicationRootFor(containerPath);
    if (!root) {
      return entries;
    }
    const excluded = mirrorPublicationExcludes(
      root.hostRoot,
      path.posix.relative(root.remote, containerPath),
    );
    const { preserveNames } = this.publishedDirectoryRules(filePath);
    const visible: T[] = [];
    for (const entry of entries) {
      if (preserveNames.includes(entry.name) || !(await excluded(entry.name))) {
        visible.push(entry);
      }
    }
    return visible;
  }

  usesPublishedDirectory(filePath: string): boolean {
    const { containerPath } = this.resolveTarget({ filePath });
    const root = this.mirrorPublishedRootFor(containerPath);
    if (root && root.remote === this.mirrorCopyPlan().tiedRoot) {
      return false;
    }
    return Boolean(root || this.mirrorClearOnlyPublicationRootFor(containerPath));
  }

  private mirrorPublishedRootFor(containerPath: string):
    | {
        remote: string;
        owner: "workspace" | "agent";
        hostRoot: string;
        writable: boolean;
      }
    | undefined {
    const currentRoot = resolveOpenShellWorkspaceRoot(this.containerMounts(), containerPath);
    if (!currentRoot) {
      return undefined;
    }
    const readOnlyMounts = this.readOnlyMounts();
    const isDirectToolMount = readOnlyMounts.some(
      (mount) =>
        normalizeMirrorContainerPath(mount.containerPath) === currentRoot.remote &&
        path.resolve(mount.hostPath) === path.resolve(currentRoot.value.hostRoot),
    );
    const publishedRoot = this.mirrorPublicationRootFor(containerPath);
    if (!publishedRoot?.hostBacked) {
      return undefined;
    }
    if (
      isDirectToolMount &&
      !isPathInside(publishedRoot.hostRoot, path.resolve(currentRoot.value.hostRoot))
    ) {
      return undefined;
    }
    return {
      remote: publishedRoot.remote,
      owner: publishedRoot.owner,
      hostRoot: publishedRoot.hostRoot,
      writable: publishedRoot.writable,
    };
  }

  private publishedTargetFor(
    target: ResolvedMountPath,
    publishedRoot: { remote: string; hostRoot: string; writable: boolean },
  ): ResolvedMountPath | undefined {
    const relative = path.posix.relative(publishedRoot.remote, target.containerPath);
    if (relative === ".." || relative.startsWith("../") || path.posix.isAbsolute(relative)) {
      return undefined;
    }
    return {
      ...target,
      hostPath: relative
        ? path.resolve(publishedRoot.hostRoot, ...relative.split("/"))
        : publishedRoot.hostRoot,
      mountHostRoot: publishedRoot.hostRoot,
      writable: publishedRoot.writable,
    };
  }

  private hasNestedPublishedRoot(containerPath: string): boolean {
    return this.mirrorPublishRoots().some(
      (mount) =>
        mount.remote !== containerPath && isOpenShellRemotePathInside(containerPath, mount.remote),
    );
  }

  private async mirrorHostDirectoryExists(
    rootDir: string,
    directoryPath: string,
  ): Promise<boolean> {
    const relative = path.relative(rootDir, directoryPath);
    if (relative === "") {
      return (await statMirrorWorkspaceRoot(rootDir))?.isDirectory() === true;
    }
    const segments = relative.split(path.sep).filter(Boolean);
    let currentPath = rootDir;
    for (const [index, segment] of segments.entries()) {
      currentPath = path.join(currentPath, segment);
      const stats = await lstatIfExists(currentPath, "ENOENT");
      if (!stats || stats.isSymbolicLink()) {
        return false;
      }
      if (index === segments.length - 1) {
        return stats.isDirectory();
      }
      if (!stats.isDirectory()) {
        return false;
      }
    }
    return false;
  }

  async readAdmittedDirectory(
    params: Parameters<CopySourceAdmissionContract["readDirectory"]>[0],
  ): Promise<Awaited<ReturnType<CopySourceAdmissionContract["readDirectory"]>>> {
    const target = this.resolveTarget(params);
    const policyPaths = await this.resolveCopySourcePolicyPaths(params);
    const expectedPolicyPath = normalizeMirrorContainerPath(params.expectedPolicyPath);
    if (!policyPaths.includes(expectedPolicyPath)) {
      throw new Error(`Sandbox directory changed after authorization: ${target.containerPath}`);
    }
    const inventory =
      params.expectedPolicyPaths && this.recursiveInventories.get(params.expectedPolicyPaths);
    if (this.mirrorSkillsPublicationIncompleteFor(target.containerPath, Boolean(inventory))) {
      throw this.mirrorSkillsPublicationIncompleteError(target.containerPath);
    }
    const clearOnlyRoot = this.mirrorClearOnlyPublicationRootFor(target.containerPath);
    if (clearOnlyRoot) {
      if (target.containerPath === clearOnlyRoot.remote) {
        return [];
      }
      throw new Error(
        `Sandbox copy listing failed (file not found): cannot list ${target.containerPath}. Select a readable source or ask the operator to check mirror directory permissions.`,
      );
    }
    const containerMounts = this.containerMounts();
    const currentRoot = resolveOpenShellWorkspaceRoot(containerMounts, target.containerPath);
    const publishedRoot = this.mirrorPublishedRootFor(target.containerPath);
    let listingRemote: string;
    let listingHostRoot: string;
    if (publishedRoot) {
      listingRemote = publishedRoot.remote;
      listingHostRoot = publishedRoot.hostRoot;
    } else if (currentRoot) {
      listingRemote = currentRoot.remote;
      listingHostRoot = currentRoot.value.hostRoot;
    } else {
      throw new Error(
        `Sandbox copy listing failed (filesystem error): cannot list ${target.containerPath}. Select a readable source or ask the operator to check mirror directory permissions.`,
      );
    }
    if (!publishedRoot && !(await this.directCopySourceVisible(target))) {
      throw new Error(
        `Sandbox copy listing failed (file not found): cannot list ${target.containerPath}. Select a readable source or ask the operator to check mirror directory permissions.`,
      );
    }
    const relativeDir = path.posix.relative(listingRemote, target.containerPath);
    const rootDirectory = relativeDir === "" || relativeDir === ".";
    const directoryPath =
      relativeDir && relativeDir !== "."
        ? path.resolve(listingHostRoot, ...relativeDir.split("/"))
        : listingHostRoot;
    try {
      const hasNestedPublishedRoot =
        Boolean(publishedRoot) && this.hasNestedPublishedRoot(target.containerPath);
      const shadowPaths = publishedRoot
        ? this.mirrorShadowPathsForRoot(listingHostRoot)
        : undefined;
      const hostDirectoryExists = await this.mirrorHostDirectoryExists(
        listingHostRoot,
        directoryPath,
      );
      let hostDirectoryVisible = false;
      if (hostDirectoryExists) {
        hostDirectoryVisible = publishedRoot
          ? await isMirrorPublishedPath({
              hostRoot: listingHostRoot,
              hostPath: directoryPath,
              shadowPaths,
            })
          : true;
      }
      if (!hostDirectoryVisible && !hasNestedPublishedRoot) {
        throw new Error(
          `Sandbox copy listing failed (file not found): cannot list ${target.containerPath}. Select a readable source or ask the operator to check mirror directory permissions.`,
        );
      }
      const entries = await listMirrorAdmittedDirectory({
        publishedNames: params.publishedNames,
        hostRoot: listingHostRoot,
        relativeDir: rootDirectory ? "" : relativeDir,
        rootDirectory,
        directoryPath,
        directoryRemotePath: target.containerPath,
        publishedRoots: publishedRoot ? this.mirrorPublishRoots().map((mount) => mount.remote) : [],
        shadowPaths,
        hostDirectoryMissing: !hostDirectoryVisible,
        mirrorDepthOffset: publishedRoot ? 0 : target.mirrorDepthOffset,
      });
      const skillsRoot = this.mirrorMaterializedSkillsRemotePath();
      if (!inventory || !isOpenShellRemotePathInside(skillsRoot, target.containerPath)) {
        return entries;
      }
      const relative = path.posix.relative(skillsRoot, target.containerPath);
      const prefix = relative ? relative + "/" : "";
      const visible = entries.filter((entry) => {
        const kind = entry.isDirectory ? "d" : entry.isFile ? "f" : undefined;
        return kind && inventory.has(`${kind}:${prefix}${entry.name}`);
      });
      let expected = 0;
      for (const key of inventory) {
        const name = key.slice(2);
        if (
          name.startsWith(prefix) &&
          name.length > prefix.length &&
          !name.includes("/", prefix.length)
        ) {
          expected++;
        }
      }
      if (visible.length !== expected) {
        throw this.mirrorSkillsPublicationIncompleteError(target.containerPath);
      }
      return visible;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Sandbox copy listing failed")) {
        throw error;
      }
      const permissionDenied =
        hasNodeErrorCode(error, "EACCES") || hasNodeErrorCode(error, "EPERM");
      throw new Error(
        `Sandbox copy listing failed (${permissionDenied ? "permission denied" : "filesystem error"}): cannot list ${target.containerPath}. Select a readable source or ask the operator to check mirror directory permissions.`,
        { cause: error },
      );
    }
  }

  async readFile(params: Parameters<SandboxFsBridge["readFile"]>[0]): Promise<Buffer> {
    const target = this.resolveTarget(params);
    if (params.expectedPolicyPath !== undefined) {
      const expectedPolicyPath = normalizeMirrorContainerPath(params.expectedPolicyPath);
      const policyPaths = await this.resolveCopySourcePolicyPaths(params);
      if (!policyPaths.includes(expectedPolicyPath)) {
        throw new Error(`Sandbox file changed after authorization: ${target.containerPath}`);
      }
      if (this.mirrorSkillsPublicationIncompleteFor(target.containerPath)) {
        throw this.mirrorSkillsPublicationIncompleteError(target.containerPath);
      }
    } else {
      let inspection: MirrorPathInspection;
      try {
        inspection = await this.assertNotMirrorExcluded(target, "read files");
      } catch (err) {
        if (isMirrorHostOnlyError(err)) {
          throw err;
        }
        throw toSandboxReadError(err, target.containerPath);
      }
      if (
        inspection.blockedByNonDirectory === "file" ||
        inspection.blockedByNonDirectory === "other"
      ) {
        throw toSandboxReadError(
          new FsSafeError("not-file", "parent path is not a directory"),
          target.containerPath,
          true,
        );
      }
    }
    try {
      const readTarget =
        params.expectedPolicyPath !== undefined ? this.resolveCopySourceTarget(params) : target;
      if (
        params.expectedPolicyPath !== undefined &&
        this.mirrorClearOnlyPublicationRootFor(readTarget.containerPath)
      ) {
        throw new Error(`Sandbox copy source is not published: ${readTarget.containerPath}`);
      }
      if (
        params.expectedPolicyPath !== undefined &&
        this.mirrorPublishedRootFor(readTarget.containerPath) !== undefined &&
        !this.hasNestedPublishedRoot(readTarget.containerPath) &&
        !(await isMirrorPublishedPath({
          hostRoot: readTarget.mountHostRoot,
          hostPath: readTarget.hostPath,
          shadowPaths: this.mirrorShadowPathsForRoot(readTarget.mountHostRoot),
        }))
      ) {
        throw new Error(`Sandbox copy source is not published: ${readTarget.containerPath}`);
      }
      if (params.expectedPolicyPath !== undefined) {
        await this.assertNotMirrorExcluded(readTarget, "copy files");
      }
      const root = await fsRoot(readTarget.mountHostRoot);
      return (
        await root.read(relativeToRoot(readTarget, readTarget.hostPath), {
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
    params.signal?.throwIfAborted();
    const target = this.resolveTarget(params);
    try {
      await this.assertNotMirrorExcluded(target, "list directories");
    } catch (err) {
      params.signal?.throwIfAborted();
      if (isMirrorHostOnlyError(err)) {
        throw err;
      }
      throw toSandboxMutationError(err, "list directories", target.containerPath);
    }
    const hostPath = target.hostPath;
    const entries: DirectoryEntry[] = [];
    const baseParts = this.mirrorHostRelativeParts(target);
    try {
      params.signal?.throwIfAborted();
      const root = await fsRoot(target.mountHostRoot);
      for await (const { name, isDirectory } of root.entries(relativeToRoot(target, hostPath), {
        order: "sorted",
      })) {
        params.signal?.throwIfAborted();
        const childDepth = target.mirrorDepthOffset + baseParts.length;
        const hidden = await isMirrorHostOnlyChild(hostPath, name, childDepth).catch(() => true);
        params.signal?.throwIfAborted();
        if (hidden) {
          continue;
        }
        entries.push({ name, isDirectory });
      }
    } catch (err) {
      params.signal?.throwIfAborted();
      throw toSandboxMutationError(err, "list directories", target.containerPath);
    }
    params.signal?.throwIfAborted();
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
    await this.assertNotMirrorExcluded(target, action, false, true);
    const buffer = Buffer.isBuffer(params.data)
      ? params.data
      : Buffer.from(params.data, params.encoding ?? "utf8");
    try {
      const root = await fsRoot(target.mountHostRoot);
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
    await this.assertNotMirrorExcluded(target, "create directories", false, true);
    try {
      await assertLocalPathSafety({
        target,
        allowFinalSymlinkForUnlink: false,
      });
    } catch (err) {
      throw toSandboxMutationError(err, "create directories", target.containerPath);
    }
    await this.backend.mkdirpRemotePath(target.containerPath, params.signal);
    const relativePath = relativeToRoot(target, target.hostPath);
    if (relativePath) {
      await (await fsRoot(target.mountHostRoot)).mkdir(relativePath);
    }
  }

  private async resolveRemovalTarget(
    params: Parameters<SandboxFsBridge["remove"]>[0],
  ): Promise<ResolvedMountPath> {
    const target = this.resolveTarget(params);
    this.ensureWritable(target, "remove files", params.recursive);
    await this.assertNotMirrorExcluded(
      target,
      "remove files",
      params.recursive === true,
      false,
      params.signal,
    );
    try {
      await assertLocalPathSafety({
        target,
        allowFinalSymlinkForUnlink: true,
      });
    } catch (err) {
      throw toSandboxMutationError(err, "remove files", target.containerPath);
    }
    params.signal?.throwIfAborted();
    return target;
  }

  async removeTargetExists(params: Parameters<SandboxFsBridge["remove"]>[0]): Promise<boolean> {
    const target = await this.resolveRemovalTarget(params);
    return (await lstatIfExists(target.hostPath)) !== undefined;
  }

  async remove(params: Parameters<SandboxFsBridge["remove"]>[0]): Promise<void> {
    const target = await this.resolveRemovalTarget(params);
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
    await this.assertNotMirrorExcluded(from, "rename files", true, false, params.signal);
    await this.assertNotMirrorExcluded(to, "rename files", true, true, params.signal);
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
      throw toSandboxMutationError(
        err,
        "rename files",
        to.containerPath,
        mirrorRefusalReason(err) === "not-file" || extractErrorCode(err) === "ENOTDIR"
          ? ". The rename destination parent must be a directory. Choose another destination."
          : undefined,
      );
    }
    await assertRenameSupported(from, to);
    params.signal?.throwIfAborted();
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
    await this.assertNotMirrorExcluded(target, "inspect files");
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
    const stats = await lstatIfExists(hostPath, "ENOENT_OR_ENOTDIR");
    if (!stats) {
      return null;
    }
    await assertLocalPathSafety({
      target,
      allowFinalSymlinkForUnlink: false,
    });
    return {
      type: stats.isDirectory() ? "directory" : stats.isFile() ? "file" : "other",
      size: stats.size,
      mtimeMs: stats.mtimeMs,
    };
  }

  async statCopySource(
    params: Parameters<SandboxFsBridge["stat"]>[0],
  ): Promise<SandboxFsStat | null> {
    const rawTarget = this.resolveTarget(params);
    const publicationState = this.mirrorSkillsWorkspacePublicationState();
    if (
      this.mirrorSkillsWorkspaceAvailableEntries() !== undefined &&
      this.mirrorSkillsPublicationIncompleteFor(rawTarget.containerPath, true)
    ) {
      return null;
    }
    let target = this.resolveCopySourceTarget(params);
    let mappedUnsettledSkills = false;
    if (
      this.mirrorSkillsPublicationAffectsPath(rawTarget.containerPath) &&
      publicationState !== "uploaded" &&
      publicationState !== "empty" &&
      publicationState !== "absent"
    ) {
      const publicationRoot = this.mirrorPublicationRootFor(rawTarget.containerPath);
      if (publicationRoot?.remote === this.mirrorMaterializedSkillsRemotePath()) {
        const mapped = this.publishedTargetFor(rawTarget, publicationRoot);
        if (mapped) {
          target = mapped;
          mappedUnsettledSkills = true;
        }
      }
    }
    const clearOnlyRoot = mappedUnsettledSkills
      ? undefined
      : this.mirrorClearOnlyPublicationRootFor(target.containerPath);
    if (clearOnlyRoot) {
      return target.containerPath === clearOnlyRoot.remote
        ? { type: "directory", size: 0, mtimeMs: 0 }
        : null;
    }
    if (this.hasNestedPublishedRoot(target.containerPath)) {
      return { type: "directory", size: 0, mtimeMs: 0 };
    }
    let published: boolean;
    if (this.mirrorPublishedRootFor(target.containerPath) !== undefined) {
      try {
        published = await isMirrorPublishedPath({
          hostRoot: target.mountHostRoot,
          hostPath: target.hostPath,
          shadowPaths: this.mirrorShadowPathsForRoot(target.mountHostRoot),
        });
      } catch (error) {
        throw this.mirrorCopySourceProbeError(target.containerPath, error);
      }
    } else {
      published = await this.directCopySourceVisible(target);
    }
    if (!published) {
      return null;
    }
    let stats: Awaited<ReturnType<typeof lstatIfExists>>;
    try {
      stats =
        target.hostPath === target.mountHostRoot
          ? await statMirrorWorkspaceRoot(target.mountHostRoot)
          : await lstatIfExists(target.hostPath, "ENOENT");
    } catch (error) {
      if (hasNodeErrorCode(error, "ENOENT") || hasNodeErrorCode(error, "ENOTDIR")) {
        return null;
      }
      throw this.mirrorCopySourceProbeError(target.containerPath, error);
    }
    if (!stats) {
      return null;
    }
    return {
      type: stats.isDirectory() ? "directory" : stats.isFile() ? "file" : "other",
      size: stats.size,
      mtimeMs: stats.mtimeMs,
    };
  }

  private async directCopySourceVisible(target: ResolvedMountPath): Promise<boolean> {
    try {
      await assertLocalPathSafety({ target, allowFinalSymlinkForUnlink: false });
      const inspection = await inspectMirrorHostOnlyPath(
        target.mountHostRoot,
        this.mirrorHostRelativeParts(target),
        target.mirrorDepthOffset,
        false,
      );
      return !inspection.hostOnly;
    } catch (error) {
      throw toSandboxMutationError(error, "inspect copy source", target.containerPath);
    }
  }

  private mirrorHostRelativeParts(target: ResolvedMountPath): string[] {
    const relative = path.relative(target.mountHostRoot, target.hostPath);
    return relative ? relative.split(path.sep) : [];
  }

  private async assertNotMirrorExcluded(
    target: ResolvedMountPath,
    action: string,
    includeDescendants = false,
    refuseAmbiguousAlias = false,
    signal?: AbortSignal,
  ): Promise<MirrorPathInspection> {
    const parts = this.mirrorHostRelativeParts(target);
    try {
      const inspection = await inspectMirrorHostOnlyPath(
        target.mountHostRoot,
        parts,
        target.mirrorDepthOffset,
        refuseAmbiguousAlias,
      );
      if (
        inspection.hostOnly ||
        (includeDescendants &&
          (await containsMirrorHostOnlyPath(
            target.mountHostRoot,
            parts,
            target.mirrorDepthOffset,
            signal,
          )))
      ) {
        throw new Error(
          `${MIRROR_HOST_ONLY_PREFIX}${action}: ${target.containerPath}. Choose a mirrored workspace path. For Git inside the sandbox, use a checkout in remote mode.`,
        );
      }
      return inspection;
    } catch (error) {
      if (isMirrorHostOnlyError(error)) {
        throw error;
      }
      if (
        hasNativeFsPath(error) ||
        (error instanceof Error &&
          (error.message === MIRROR_ALIAS_LOOKUP_INCONCLUSIVE ||
            extractErrorCode(error) === "ERR_INVALID_ARG_VALUE" ||
            extractErrorCode(error) === "ERR_INVALID_ARG_TYPE"))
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
    throw toSandboxMutationError(
      err,
      "rename files",
      from.containerPath,
      isNotFoundError(err)
        ? ". The rename source does not exist. Choose an existing mirrored path."
        : undefined,
    );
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

function mirrorPermissionGuidance(error: unknown): string {
  const code = extractErrorCode(error instanceof FsSafeError ? error.cause : error);
  return code === "EACCES" || code === "EPERM"
    ? ". OpenShell lacks permission to inspect or access this path. Choose an accessible mirrored path or ask the workspace owner to check access."
    : "";
}

function toSandboxMutationError(
  error: unknown,
  action: string,
  containerPath: string,
  guidance = mirrorPermissionGuidance(error),
): Error {
  const reason = mirrorRefusalReason(error);
  const diagnostic =
    error instanceof Error && error.message === MIRROR_ALIAS_LOOKUP_INCONCLUSIVE
      ? error.message
      : safeFsSafeDiagnostic(error);
  const detail = diagnostic ? `${reason}: ${diagnostic}` : reason;
  return Object.assign(
    new Error(
      `Sandbox boundary checks failed; cannot ${action}: ${containerPath} (${detail})${guidance}`,
      {
        cause: toSanitizedCause(error, containerPath, detail),
      },
    ),
    { code: reason },
  );
}

function toSanitizedCause(error: unknown, containerPath: string, reason: string): Error {
  const message = `Sandbox path refusal: ${containerPath} (${reason})`;
  if (error instanceof FsSafeError) {
    const diagnostic = safeFsSafeDiagnostic(error);
    const detail =
      diagnostic && !reason.includes(diagnostic) ? `${message}: ${diagnostic}` : message;
    return new FsSafeError(error.code, detail);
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
  return new Error(
    `Sandbox boundary checks failed; cannot read files: ${containerPath}${mirrorPermissionGuidance(error)}`,
    {
      cause,
    },
  );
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
