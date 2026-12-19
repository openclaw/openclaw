import os from "node:os";
import path from "node:path";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { resolveConfigPath, resolveStateDir } from "../../config/paths.js";
import { resolveRequiredHomeDir, resolveRequiredOsHomeDir } from "../../infra/home-dir.js";
import { splitSandboxBindSpec } from "./bind-spec.js";
import { SANDBOX_AGENT_WORKSPACE_MOUNT } from "./constants.js";
import {
  getSandboxHostPathPolicyKey,
  isSandboxHostPathAbsolute,
  normalizeSandboxHostPath,
  resolveSandboxHostPathViaExistingAncestor,
} from "./host-paths.js";
import { formatPodmanNetworkBlockedMessage, getBlockedNetworkModeReason } from "./network-mode.js";
import { mountTargetCoversPodmanInit, PODMAN_INIT_PATH } from "./podman-init-mount.js";
import type { SandboxDockerConfig } from "./types.js";

const ROOT_HOME = "/root";

const BLOCKED_HOST_PATHS = [
  "/etc",
  "/private/etc",
  "/proc",
  "/sys",
  "/dev",
  ROOT_HOME,
  "/boot",
  "/run",
  "/var/run",
  "/private/var/run",
  "/var/run/docker.sock",
  "/private/var/run/docker.sock",
  "/run/docker.sock",
];

const BLOCKED_HOME_SUBPATHS = [
  ".aws",
  ".cargo",
  ".config",
  ".docker",
  ".gnupg",
  ".netrc",
  ".npm",
  ".ssh",
] as const;

const BLOCKED_SECCOMP_PROFILES = new Set(["unconfined"]);
const BLOCKED_APPARMOR_PROFILES = new Set(["unconfined"]);
const RESERVED_CONTAINER_TARGET_PATHS = ["/workspace", SANDBOX_AGENT_WORKSPACE_MOUNT];
let blockedHostPathsCache:
  | {
      key: string;
      paths: string[];
    }
  | undefined;

type BindValidationConfig = Pick<
  SandboxDockerConfig,
  | "binds"
  | "agentBindSource"
  | "dangerouslyAllowExternalBindSources"
  | "dangerouslyAllowReservedContainerTargets"
> & { allowedSourceRoots?: string[] };

type ValidateNetworkModeOptions = {
  backend?: string;
  allowContainerNamespaceJoin?: boolean;
  allowDangerousNetworkMode?: boolean;
};

type BlockedBindSourceReason =
  | { kind: "targets"; blockedPath: string }
  | { kind: "covers"; blockedPath: string }
  | { kind: "non_absolute"; sourcePath: string };

type BlockedBindReason =
  | BlockedBindSourceReason
  | { kind: "podman_init_target" }
  | { kind: "outside_allowed_roots"; sourcePath: string; allowedRoots: string[] }
  | { kind: "reserved_target"; targetPath: string; reservedPath: string };

type ResolvedBindPath = { lexical: string; canonical: string };

type RootHomeBindPolicy = {
  workspaces: ResolvedBindPath[];
  state: ResolvedBindPath;
  config: ResolvedBindPath;
  credentialPaths: string[];
};

function parseBindSourcePath(bind: string): string {
  return splitSandboxBindSpec(bind)?.host ?? bind;
}

function getBlockedBindReason(
  sourceRaw: string,
  rootHomePolicy: RootHomeBindPolicy | undefined,
): BlockedBindSourceReason | null {
  if (!isSandboxHostPathAbsolute(sourceRaw)) {
    return { kind: "non_absolute", sourcePath: sourceRaw };
  }
  const normalized = normalizeSandboxHostPath(sourceRaw);
  let blockedHostPaths = getBlockedHostPaths();
  let canonical: string | undefined;
  if (
    rootHomePolicy &&
    isPathInsidePolicyPath(ROOT_HOME, normalized) &&
    !sourceRaw.split("/").includes("..")
  ) {
    const resolvedSource = resolveSandboxHostPathViaExistingAncestor(normalized);
    canonical = resolvedSource;
    const workspace = rootHomePolicy.workspaces.find(
      ({ lexical, canonical: workspaceCanonical }) =>
        (isPathInsidePolicyPath(lexical, normalized) ||
          isPathInsidePolicyPath(workspaceCanonical, normalized)) &&
        isPathInsidePolicyPath(workspaceCanonical, resolvedSource),
    );
    if (workspace) {
      for (const [view, source] of [
        ["lexical", normalized],
        ["canonical", resolvedSource],
      ] as const) {
        const state = rootHomePolicy.state[view];
        const workspaceRoot = workspace[view];
        const stateSubtree = path.posix.relative(state, workspaceRoot).split("/")[0] ?? "";
        const managedWorkspace =
          isPathInsidePolicyPath(state, workspaceRoot) &&
          (stateSubtree === "workspace" ||
            stateSubtree === "sandboxes" ||
            /^workspace-[a-z0-9][a-z0-9_-]*$/u.test(stateSubtree));
        const blockedPaths = managedWorkspace
          ? [rootHomePolicy.config[view]]
          : [state, rootHomePolicy.config[view]];
        const protectedPath = getBlockedReasonForSourcePath(source, blockedPaths);
        if (protectedPath) {
          return protectedPath;
        }
      }
      blockedHostPaths = [
        ...blockedHostPaths.filter((blocked) => blocked !== ROOT_HOME),
        ...rootHomePolicy.credentialPaths,
      ];
    }
  }
  const directReason = getBlockedReasonForSourcePath(normalized, blockedHostPaths);
  if (directReason) {
    return directReason;
  }

  canonical ??= resolveSandboxHostPathViaExistingAncestor(normalized);
  if (canonical !== normalized) {
    return getBlockedReasonForSourcePath(canonical, blockedHostPaths);
  }

  return null;
}

function getBlockedReasonForSourcePath(
  sourceNormalized: string,
  blockedHostPaths: string[],
): BlockedBindSourceReason | null {
  if (sourceNormalized === "/") {
    return { kind: "covers", blockedPath: "/" };
  }
  for (const blocked of blockedHostPaths) {
    if (isPathInsidePolicyPath(blocked, sourceNormalized)) {
      return { kind: "targets", blockedPath: blocked };
    }
    if (isPathInsidePolicyPath(sourceNormalized, blocked)) {
      return { kind: "covers", blockedPath: blocked };
    }
  }

  return null;
}

function getBlockedHostPaths(): string[] {
  const cacheKey = JSON.stringify({
    home: process.env.HOME,
    openclawHome: process.env.OPENCLAW_HOME,
    osHome: os.homedir(),
    userProfile: process.env.USERPROFILE,
  });
  if (blockedHostPathsCache?.key === cacheKey) {
    return blockedHostPathsCache.paths;
  }
  const blocked = new Set(BLOCKED_HOST_PATHS.map(normalizeSandboxHostPath));
  for (const home of getBlockedHomeRoots()) {
    for (const suffix of BLOCKED_HOME_SUBPATHS) {
      blocked.add(normalizeSandboxHostPath(path.posix.join(home, suffix)));
    }
  }
  blockedHostPathsCache = { key: cacheKey, paths: [...blocked] };
  return blockedHostPathsCache.paths;
}

function getBlockedHomeRoots(): string[] {
  const roots = new Set<string>();
  for (const candidate of [
    process.env.OPENCLAW_HOME,
    process.env.HOME,
    process.env.USERPROFILE,
    resolveRequiredHomeDir(process.env, os.homedir),
    resolveRequiredOsHomeDir(process.env, os.homedir),
  ]) {
    if (!candidate) {
      continue;
    }
    const normalized = normalizeSandboxHostPath(candidate);
    if (normalized !== "/") {
      roots.add(normalized);
    }
    const canonical = resolveSandboxHostPathViaExistingAncestor(normalized);
    if (canonical !== "/") {
      roots.add(canonical);
    }
  }
  return [...roots];
}

function resolveBindPath(raw: string): ResolvedBindPath {
  const lexical = normalizeSandboxHostPath(raw);
  return { lexical, canonical: resolveSandboxHostPathViaExistingAncestor(lexical) };
}

function isPathInsidePolicyPath(root: string, target: string): boolean {
  const rootKey = getSandboxHostPathPolicyKey(root);
  const targetKey = getSandboxHostPathPolicyKey(target);
  if (rootKey === "/") {
    return true;
  }
  const rootPrefix = rootKey.endsWith("/") ? rootKey : `${rootKey}/`;
  return targetKey === rootKey || targetKey.startsWith(rootPrefix);
}

function getOutsideAllowedRootsReason(
  sourceNormalized: string,
  allowedRoots: string[],
): BlockedBindReason | null {
  if (allowedRoots.length === 0) {
    return null;
  }
  for (const root of allowedRoots) {
    if (isPathInsidePolicyPath(root, sourceNormalized)) {
      return null;
    }
  }
  return {
    kind: "outside_allowed_roots",
    sourcePath: sourceNormalized,
    allowedRoots,
  };
}

function getReservedTargetReason(bind: string): BlockedBindReason | null {
  const targetRaw = splitSandboxBindSpec(bind)?.container;
  if (!targetRaw || !targetRaw.startsWith("/")) {
    return null;
  }
  const target = normalizeSandboxHostPath(targetRaw);
  for (const reserved of RESERVED_CONTAINER_TARGET_PATHS) {
    if (isPathInsidePolicyPath(reserved, target)) {
      return {
        kind: "reserved_target",
        targetPath: target,
        reservedPath: reserved,
      };
    }
  }
  return null;
}

function formatBindRefusal(
  bind: string,
  reason: BlockedBindReason,
  dockerConfigPath: string,
  allowedRoots: readonly string[],
): string {
  const prefix = `Sandbox security: bind mount "${bind}"`;
  if (reason.kind === "non_absolute") {
    return (
      `${prefix} uses a non-absolute source path "${reason.sourcePath}". ` +
      "Only absolute POSIX or Windows drive-letter paths are supported for sandbox binds."
    );
  }
  if (reason.kind === "outside_allowed_roots") {
    return (
      `${prefix} source "${reason.sourcePath}" is outside allowed roots (${reason.allowedRoots.join(", ")}). ` +
      `Set ${dockerConfigPath}.dangerouslyAllowExternalBindSources to true only when you fully trust this runtime.`
    );
  }
  if (reason.kind === "podman_init_target") {
    return `${prefix} conflicts with Podman's init path at ${PODMAN_INIT_PATH}. Remove the bind or change its target.`;
  }
  if (reason.kind === "reserved_target") {
    return (
      `${prefix} targets reserved container path "${reason.reservedPath}" ` +
      `(resolved target: "${reason.targetPath}"). This can shadow OpenClaw sandbox mounts. ` +
      `Set ${dockerConfigPath}.dangerouslyAllowReservedContainerTargets to true only when you fully trust this runtime.`
    );
  }
  const verb = reason.kind === "covers" ? "covers" : "targets";
  const workspaceHint = allowedRoots.length
    ? `Use a path inside an allowed workspace (${allowedRoots.join(", ")}).`
    : "Use a project-specific path instead.";
  return (
    `${prefix} ${verb} blocked path "${reason.blockedPath}". ` +
    "Mounting system directories, credential paths, or Docker socket paths into sandbox containers is not allowed. " +
    workspaceHint
  );
}

export function* iterateSandboxBindRefusals(cfg: BindValidationConfig, backend?: string) {
  if (!cfg.binds?.length) {
    return;
  }

  const roots = (cfg.allowedSourceRoots ?? [])
    .filter(isSandboxHostPathAbsolute)
    .map(resolveBindPath);
  const allowedRoots = [
    ...new Set(roots.flatMap(({ lexical, canonical }) => [lexical, canonical])),
  ];
  const rootHomeWorkspaces = roots.filter(({ lexical, canonical }) =>
    [lexical, canonical].every(
      (root) => root !== ROOT_HOME && isPathInsidePolicyPath(ROOT_HOME, root),
    ),
  );
  const stateDir =
    rootHomeWorkspaces.length && resolveRequiredHomeDir() === ROOT_HOME
      ? resolveStateDir()
      : undefined;
  const rootHomePolicy = stateDir
    ? {
        workspaces: rootHomeWorkspaces,
        state: resolveBindPath(stateDir),
        config: resolveBindPath(resolveConfigPath(process.env, stateDir)),
        credentialPaths: getBlockedHomeRoots().flatMap((home) =>
          BLOCKED_HOME_SUBPATHS.map((suffix) =>
            resolveSandboxHostPathViaExistingAncestor(path.posix.join(home, suffix)),
          ),
        ),
      }
    : undefined;
  let workspaceHints: string[] | undefined;
  for (const [index, bind] of cfg.binds.entries()) {
    if (typeof bind !== "string" || !bind.trim()) {
      continue;
    }

    const target = backend === "podman" ? splitSandboxBindSpec(bind)?.container : undefined;
    const sourceRaw = parseBindSourcePath(bind);
    let reason: BlockedBindReason | null = getBlockedBindReason(sourceRaw, rootHomePolicy);
    if (!reason && target && mountTargetCoversPodmanInit(target)) {
      reason = { kind: "podman_init_target" };
    }
    if (!reason && cfg.dangerouslyAllowReservedContainerTargets !== true) {
      reason = getReservedTargetReason(bind);
    }
    if (!reason && cfg.dangerouslyAllowExternalBindSources !== true) {
      const source = normalizeSandboxHostPath(sourceRaw);
      for (const sourcePath of [source, resolveSandboxHostPathViaExistingAncestor(source)]) {
        reason = getOutsideAllowedRootsReason(sourcePath, allowedRoots);
        if (reason) {
          break;
        }
      }
    }
    if (reason) {
      const agentSource = cfg.agentBindSource;
      const usesAgentConfig =
        agentSource &&
        ((agentSource.startIndex !== undefined && index >= agentSource.startIndex) ||
          (reason.kind === "outside_allowed_roots" && agentSource.externalSourcesDisabled) ||
          (reason.kind === "reserved_target" && agentSource.reservedTargetsDisabled));
      const dockerConfigPath = usesAgentConfig
        ? `agents.entries.${agentSource.agentId}.sandbox.docker`
        : "agents.defaults.sandbox.docker";
      if ((reason.kind === "covers" || reason.kind === "targets") && !workspaceHints) {
        workspaceHints = [...new Set(roots.map(({ lexical }) => lexical))].filter(
          (root) => !getBlockedBindReason(root, rootHomePolicy),
        );
      }
      yield {
        bind,
        kind: reason.kind,
        dockerConfigPath,
        message: formatBindRefusal(bind, reason, dockerConfigPath, workspaceHints ?? []),
      };
    }
  }
}

// Engines resolve bind sources again on every start, so restarting a retained container
// repeats the bind check that creating it ran.
export function validateSandboxBindsBeforeRestart(
  containerName: string,
  cfg: BindValidationConfig,
): void {
  for (const refusal of iterateSandboxBindRefusals(cfg)) {
    throw new Error(
      `Sandbox container "${containerName}" was not restarted. ${refusal.message} ` +
        "If a link now sits at that bind source path, put the original directory back at that path and retry.",
    );
  }
}

export function validateNetworkMode(
  network: string | undefined,
  options?: ValidateNetworkModeOptions,
): void {
  const blockedReason = getBlockedNetworkModeReason({
    network,
    backend: options?.backend,
    allowContainerNamespaceJoin: options?.allowContainerNamespaceJoin,
    allowDangerousNetworkMode: options?.allowDangerousNetworkMode,
  });
  if (blockedReason === "host") {
    throw new Error(
      `Sandbox security: network mode "${network}" is blocked. ` +
        'Network "host" mode bypasses container network isolation. ' +
        'Use "bridge" or "none" instead.',
    );
  }

  if (blockedReason === "podman_host_loopback") {
    throw new Error(formatPodmanNetworkBlockedMessage(network));
  }

  if (blockedReason === "container_namespace_join") {
    throw new Error(
      `Sandbox security: network mode "${network}" is blocked by default. ` +
        'Network "container:*" joins another container namespace and bypasses sandbox network isolation. ' +
        "Use a custom bridge network, or set dangerouslyAllowContainerNamespaceJoin=true only when you fully trust this runtime.",
    );
  }
}

function validateSeccompProfile(profile: string | undefined): void {
  if (profile && BLOCKED_SECCOMP_PROFILES.has(normalizeOptionalLowercaseString(profile) ?? "")) {
    throw new Error(
      `Sandbox security: seccomp profile "${profile}" is blocked. ` +
        "Disabling seccomp removes syscall filtering and weakens sandbox isolation. " +
        "Use a custom seccomp profile file or omit this setting.",
    );
  }
}

function validateApparmorProfile(profile: string | undefined): void {
  if (profile && BLOCKED_APPARMOR_PROFILES.has(normalizeOptionalLowercaseString(profile) ?? "")) {
    throw new Error(
      `Sandbox security: apparmor profile "${profile}" is blocked. ` +
        "Disabling AppArmor removes mandatory access controls and weakens sandbox isolation. " +
        "Use a named AppArmor profile or omit this setting.",
    );
  }
}

export function validateSandboxSecurity(
  cfg: {
    network?: string;
    backend?: string;
    seccompProfile?: string;
    apparmorProfile?: string;
    dangerouslyAllowContainerNamespaceJoin?: boolean;
    dangerous_network_mode?: boolean;
  } & BindValidationConfig,
): void {
  for (const refusal of iterateSandboxBindRefusals(cfg)) {
    throw new Error(refusal.message);
  }
  validateNetworkMode(cfg.network, {
    backend: cfg.backend,
    allowContainerNamespaceJoin: cfg.dangerouslyAllowContainerNamespaceJoin === true,
    allowDangerousNetworkMode: cfg.dangerous_network_mode === true,
  });
  validateSeccompProfile(cfg.seccompProfile);
  validateApparmorProfile(cfg.apparmorProfile);
}
