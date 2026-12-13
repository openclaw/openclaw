import os from "node:os";
import path from "node:path";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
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
const ROOT_HOME_WORKSPACE = "/root/.openclaw/workspace";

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

function parseBindSourcePath(bind: string): string {
  return splitSandboxBindSpec(bind)?.host ?? bind;
}

export function getBlockedBindReason(
  bind: string,
  allowedRoots?: readonly string[],
): BlockedBindSourceReason | null {
  const sourceRaw = parseBindSourcePath(bind);
  if (!isSandboxHostPathAbsolute(sourceRaw)) {
    return { kind: "non_absolute", sourcePath: sourceRaw };
  }
  const normalized = normalizeSandboxHostPath(sourceRaw);
  let blockedHostPaths = getBlockedHostPaths();
  let canonical: string | undefined;
  if (
    isPathInsidePolicyPath(ROOT_HOME_WORKSPACE, normalized) &&
    !sourceRaw.split("/").includes("..") &&
    resolveRequiredHomeDir() === ROOT_HOME
  ) {
    const resolvedSource = resolveSandboxHostPathViaExistingAncestor(normalized);
    canonical = resolvedSource;
    if (
      isPathInsidePolicyPath(ROOT_HOME_WORKSPACE, resolvedSource) &&
      (allowedRoots === undefined ||
        allowedRoots.some(
          (root) =>
            isPathInsidePolicyPath(root, normalized) &&
            isPathInsidePolicyPath(root, resolvedSource),
        ))
    ) {
      blockedHostPaths = blockedHostPaths.filter((blocked) => blocked !== ROOT_HOME);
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

function normalizeAllowedRoots(roots: string[] | undefined): string[] {
  if (!roots?.length) {
    return [];
  }
  const normalized = roots.filter(isSandboxHostPathAbsolute).map(normalizeSandboxHostPath);
  const expanded = new Set<string>();
  for (const root of normalized) {
    expanded.add(root);
    const real = resolveSandboxHostPathViaExistingAncestor(root);
    if (real !== root) {
      expanded.add(real);
    }
  }
  return [...expanded];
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

  const allowedRoots = normalizeAllowedRoots(cfg.allowedSourceRoots);
  for (const [index, bind] of cfg.binds.entries()) {
    if (!bind.trim()) {
      continue;
    }

    const target = backend === "podman" ? splitSandboxBindSpec(bind)?.container : undefined;
    let reason: BlockedBindReason | null =
      target && mountTargetCoversPodmanInit(target)
        ? { kind: "podman_init_target" }
        : getBlockedBindReason(bind, allowedRoots);
    if (!reason && cfg.dangerouslyAllowReservedContainerTargets !== true) {
      reason = getReservedTargetReason(bind);
    }
    if (!reason && cfg.dangerouslyAllowExternalBindSources !== true) {
      const source = normalizeSandboxHostPath(parseBindSourcePath(bind));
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
      yield {
        bind,
        kind: reason.kind,
        message: formatBindRefusal(bind, reason, dockerConfigPath, allowedRoots),
      };
    }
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
