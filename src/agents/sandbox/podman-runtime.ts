import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  isLinkLocalIpAddress,
  isLoopbackIpAddress,
  isUnspecifiedIpAddress,
  normalizeIpAddress,
} from "@openclaw/net-policy/ip";
import { parseHostForAddressChecks } from "../../../packages/gateway-client/src/client-address-utils.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { isContainerEnvironment } from "../../infra/container-environment.js";
import { safeNetworkInterfaces } from "../../infra/network-interfaces.js";
import { isPathInside } from "../../infra/path-guards.js";
import { resolveSshConfig } from "../../infra/ssh-config.js";
import { splitSandboxBindSpec } from "./bind-spec.js";
import {
  execContainer,
  PODMAN_SANDBOX_ENGINE,
  type SandboxContainerEngine,
  type SandboxContainerEngineTarget,
} from "./container-engine.js";
import type { ReadOnlyWorkspaceSkillMount } from "./fs-bridge.types.js";
import { hashTextSha256 } from "./hash.js";
import { resolveSandboxHostPathViaExistingAncestor } from "./host-paths.js";
import { mountTargetCoversPodmanInit, PODMAN_INIT_PATH } from "./podman-init-mount.js";
import type { SandboxConfig, SandboxDockerConfig, SandboxWorkspaceAccess } from "./types.js";

const SANDBOX_ENGINE_PROBE_TIMEOUT_MS = 30_000;
const PODMAN_SSH_CLASSIFICATION_TIMEOUT_MS = 1_000;
const PODMAN_KEEP_ID_MAPPING_MIN_VERSION = [4, 3] as const;
const PODMAN_GPUS_MIN_VERSION = [5, 0] as const;

export type PodmanSandboxRuntimeInfo = {
  machine: boolean;
  rootless: boolean;
  target: SandboxContainerEngineTarget;
  version: string;
};

function hashPodmanTarget(kind: "machine" | "socket", ...parts: string[]): string {
  return `${kind}:${hashTextSha256(parts.join("\0")).slice(0, 32)}`;
}

function invalidPodmanConfig(message: string): Error {
  return Object.assign(new Error(message), { code: "INVALID_CONFIG" });
}

const UNSUPPORTED_PODMAN_CONNECTION =
  "Podman sandboxing supports a local Podman engine or Podman Machine, but the active Podman connection is remote or could not be identified. Use the SSH sandbox backend for a remote host.";

export class UnsupportedPodmanRemoteConnectionError extends Error {
  readonly code = "INVALID_CONFIG";

  constructor() {
    super(UNSUPPORTED_PODMAN_CONNECTION);
    this.name = "UnsupportedPodmanRemoteConnectionError";
  }
}

function resolvePodmanKeepIdMode(user: string | undefined): string {
  const normalized = user?.trim();
  if (!normalized) {
    return "keep-id";
  }
  const match = /^(\d+)(?::(\d+))?$/u.exec(normalized);
  if (!match) {
    throw invalidPodmanConfig(
      `Rootless Podman sandbox user "${normalized}" must be a numeric UID or UID:GID so keep-id can preserve bind-mount ownership.`,
    );
  }
  const uid = match[1] ?? "";
  const gid = match[2];
  const normalizedUid = BigInt(uid).toString();
  const normalizedGid = gid === undefined ? undefined : BigInt(gid).toString();
  if (normalizedUid === "0" || normalizedGid === "0") {
    throw invalidPodmanConfig(
      `Rootless Podman sandbox user "${normalized}" cannot use UID or GID 0 while preserving workspace bind ownership. Bake root-required setup into the image or use rootful Podman.`,
    );
  }
  return normalizedGid
    ? `keep-id:uid=${normalizedUid},gid=${normalizedGid}`
    : `keep-id:uid=${normalizedUid}`;
}

function assertPodmanVersionAtLeast(
  version: string,
  minimum: readonly [major: number, minor: number],
  feature: string,
): void {
  const match = /^(\d+)\.(\d+)/u.exec(version.trim());
  const actualMajor = match ? Number(match[1]) : Number.NaN;
  const actualMinor = match ? Number(match[2]) : Number.NaN;
  if (actualMajor > minimum[0] || (actualMajor === minimum[0] && actualMinor >= minimum[1])) {
    return;
  }
  throw invalidPodmanConfig(
    `${feature} requires Podman ${minimum.join(".")} or newer, but the active engine reports "${version || "unknown"}". Upgrade Podman or choose another sandbox backend.`,
  );
}

async function probePodman(args: string[]) {
  const signal = AbortSignal.timeout(SANDBOX_ENGINE_PROBE_TIMEOUT_MS);
  try {
    return await execContainer(PODMAN_SANDBOX_ENGINE, args, { allowFailure: true, signal });
  } catch (error) {
    if (!signal.aborted) {
      throw error;
    }
    throw new Error(
      `Podman did not answer \`podman ${args[0]}\` within ${SANDBOX_ENGINE_PROBE_TIMEOUT_MS / 1000}s. Check that Podman is responsive on the Gateway host (for example, \`podman info\`), then retry.`,
      { cause: error },
    );
  }
}

async function isSameHostPodmanEndpoint(
  hostname: string,
  timeoutMs = SANDBOX_ENGINE_PROBE_TIMEOUT_MS,
): Promise<boolean | undefined> {
  if (parseHostForAddressChecks(hostname)?.isLocalhost) {
    return true;
  }
  const interfaces = safeNetworkInterfaces();
  if (!interfaces) {
    return undefined;
  }
  let addresses: string[];
  try {
    addresses = isIP(hostname)
      ? [hostname]
      : (
          await racePromiseWithAbortSignal(
            lookup(hostname, { all: true }),
            AbortSignal.timeout(timeoutMs),
          )
        ).map((entry) => entry.address);
  } catch {
    return undefined;
  }
  if (addresses.length === 0) {
    return undefined;
  }
  const local = new Set(
    Object.values(interfaces).flatMap((entries) =>
      (entries ?? []).map((entry) => normalizeIpAddress(entry.address)),
    ),
  );
  for (const address of addresses) {
    const normalized = normalizeIpAddress(address);
    if (!normalized) {
      return undefined;
    }
    if (
      local.has(normalized) ||
      isLoopbackIpAddress(normalized) ||
      isUnspecifiedIpAddress(normalized) ||
      isLinkLocalIpAddress(normalized)
    ) {
      return true;
    }
  }
  return isContainerEnvironment() ? undefined : false;
}

async function isPodmanMachineConnection(params: {
  selectedName: string;
  uri: string;
  identity: string;
}): Promise<boolean | undefined> {
  let uri: URL;
  try {
    uri = new URL(params.uri);
  } catch {
    return undefined;
  }
  const hostname = uri.hostname.replace(/^\[|\]$/gu, "");
  if (!["ssh:", "tcp:", "http:", "https:"].includes(uri.protocol) || !hostname) {
    return undefined;
  }
  const machineHost =
    parseHostForAddressChecks(hostname)?.isLocalhost || isLoopbackIpAddress(hostname);
  if (uri.protocol === "ssh:" && !machineHost) {
    try {
      if (
        process.platform === "win32" ||
        path.resolve(os.homedir()) !== path.resolve(os.userInfo().homedir)
      ) {
        return undefined;
      }
    } catch {
      return undefined;
    }
    const ssh = await resolveSshConfig(
      {
        host: hostname,
        user: uri.username ? decodeURIComponent(uri.username) : undefined,
        port: Number(uri.port || 22),
      },
      {
        identity: params.identity,
        explicitPort: Boolean(uri.port),
        timeoutMs: PODMAN_SSH_CLASSIFICATION_TIMEOUT_MS,
      },
    );
    if (
      !ssh?.host ||
      (await isSameHostPodmanEndpoint(ssh.host, PODMAN_SSH_CLASSIFICATION_TIMEOUT_MS)) !== false
    ) {
      return undefined;
    }
    return (await isSameHostPodmanEndpoint(hostname, PODMAN_SSH_CLASSIFICATION_TIMEOUT_MS)) ===
      false
      ? false
      : undefined;
  }
  const sameHost = await isSameHostPodmanEndpoint(hostname);
  if (sameHost !== true) {
    return sameHost === false ? false : undefined;
  }
  if (uri.protocol !== "ssh:" || !machineHost || !uri.port || !uri.username) {
    return undefined;
  }
  const result = await probePodman(["machine", "list", "--format", "json"]);
  if (result.code !== 0) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  const selectedIdentity = params.identity ? path.resolve(params.identity) : "";
  const matchesMachine = parsed.some((entry) => {
    if (typeof entry !== "object" || entry === null) {
      return false;
    }
    const machine = entry as Record<string, unknown>;
    const machineName = typeof machine.Name === "string" ? machine.Name : "";
    const nameMatches =
      !params.selectedName ||
      params.selectedName === machineName ||
      params.selectedName === `${machineName}-root`;
    const machinePort =
      typeof machine.Port === "string" || typeof machine.Port === "number"
        ? String(machine.Port)
        : "";
    const portMatches = machinePort === uri.port;
    const connectionUser = decodeURIComponent(uri.username);
    const rootConnection = params.selectedName === `${machineName}-root`;
    const userMatches =
      typeof machine.RemoteUsername === "string" &&
      (connectionUser === machine.RemoteUsername || (rootConnection && connectionUser === "root"));
    const machineIdentity =
      typeof machine.IdentityPath === "string" && machine.IdentityPath
        ? path.resolve(machine.IdentityPath)
        : "";
    const identityMatches =
      !selectedIdentity || !machineIdentity || selectedIdentity === machineIdentity;
    return machine.Running === true && nameMatches && portMatches && userMatches && identityMatches;
  });
  return matchesMachine ? true : undefined;
}

async function assertSupportedPodmanConnection(remoteSocketPath: string): Promise<{
  machine: boolean;
  target: SandboxContainerEngineTarget;
}> {
  const result = await probePodman(["system", "connection", "list", "--format", "json"]);
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
    throw new Error(`Failed to inspect the active Podman connection: ${detail}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error("Podman returned invalid connection metadata", { cause: error });
  }
  const connections = Array.isArray(parsed)
    ? parsed.filter(
        (entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null,
      )
    : [];
  const configuredUri = process.env.CONTAINER_HOST;
  const configuredName = process.env.CONTAINER_CONNECTION;
  let useConfiguredHost = Boolean(configuredUri);
  if (configuredUri !== undefined && configuredName) {
    const client = await probePodman(["--version"]);
    const version = /^podman(?:-remote)?(?:\.exe)? version (\d+)\.(\d+)\.\d+(?:[-+]\S+)?$/u.exec(
      client.stdout.trim(),
    );
    if (client.code !== 0 || !version) {
      throw invalidPodmanConfig(
        "Cannot determine Podman client connection precedence. Unset either CONTAINER_HOST or CONTAINER_CONNECTION, or repair `podman --version`, before using Podman sandboxing.",
      );
    }
    const major = Number(version[1]);
    useConfiguredHost = major < 4 || (major === 4 && Number(version[2]) < 8);
  }
  let selected: Record<string, unknown> | undefined;
  if (useConfiguredHost) {
    selected = connections.find((entry) => entry.URI === configuredUri);
  } else if (configuredName) {
    selected = connections.find((entry) => entry.Name === configuredName);
  } else {
    selected = connections.find((entry) => entry.Default === true);
  }
  const selectedUri =
    (useConfiguredHost ? configuredUri : typeof selected?.URI === "string" ? selected.URI : "") ||
    (remoteSocketPath ? `unix://${remoteSocketPath}` : "");
  const unsupportedRemoteError = () => invalidPodmanConfig(UNSUPPORTED_PODMAN_CONNECTION);
  if (!useConfiguredHost && configuredName && !selected) {
    throw unsupportedRemoteError();
  }
  if (!selectedUri) {
    throw unsupportedRemoteError();
  }
  if (selectedUri && !selectedUri.startsWith("unix://")) {
    const identity = useConfiguredHost
      ? process.env.CONTAINER_SSHKEY || ""
      : typeof selected?.Identity === "string"
        ? selected.Identity
        : "";
    const machine = await isPodmanMachineConnection({
      selectedName: typeof selected?.Name === "string" ? selected.Name : "",
      uri: selectedUri,
      identity,
    });
    if (machine) {
      return {
        machine: true,
        target: {
          key: hashPodmanTarget("machine", selectedUri, identity),
          globalArgs: ["--url", selectedUri, ...(identity ? ["--identity", identity] : [])],
        },
      };
    }
    throw machine === false
      ? new UnsupportedPodmanRemoteConnectionError()
      : unsupportedRemoteError();
  }
  return {
    machine: false,
    target: {
      key: hashPodmanTarget("socket", selectedUri),
      globalArgs: ["--url", selectedUri],
    },
  };
}

let processRuntimeInfo: Promise<PodmanSandboxRuntimeInfo> | undefined;

export function resolvePodmanSandboxRuntimeInfo(): Promise<PodmanSandboxRuntimeInfo> {
  return (processRuntimeInfo ??= probePodmanSandboxRuntimeInfo().catch((error: unknown) => {
    processRuntimeInfo = undefined;
    throw error;
  }));
}

async function probePodmanSandboxRuntimeInfo(): Promise<PodmanSandboxRuntimeInfo> {
  let selectedConnection: Awaited<ReturnType<typeof assertSupportedPodmanConnection>> | undefined;
  if (process.env.CONTAINER_HOST || process.env.CONTAINER_CONNECTION) {
    try {
      selectedConnection = await assertSupportedPodmanConnection("");
    } catch (error) {
      if (error instanceof UnsupportedPodmanRemoteConnectionError) {
        throw error;
      }
    }
  }
  const result = await probePodman([
    "info",
    "--format",
    "{{.Host.Security.Rootless}}\t{{.Host.ServiceIsRemote}}\t{{.Host.RemoteSocket.Path}}\t{{.Version.Version}}",
  ]);
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
    throw new Error(`Failed to inspect Podman user namespace mode: ${detail}`);
  }
  const [rootless = "", serviceIsRemote = "", remoteSocketPath = "", version = ""] = result.stdout
    .trim()
    .split("\t", 4);
  let machine = false;
  let target: SandboxContainerEngineTarget = { key: "local", globalArgs: [] };
  if (serviceIsRemote === "true") {
    ({ machine, target } =
      selectedConnection ?? (await assertSupportedPodmanConnection(remoteSocketPath)));
  }
  return { machine, rootless: rootless === "true", target, version };
}

export async function validateSandboxContainerEngineTarget(
  engine: SandboxContainerEngine,
  expectedTarget?: SandboxContainerEngineTarget,
): Promise<void> {
  if (engine.id === "docker" && expectedTarget) {
    const { assertDockerPersistentTargetCurrent, dockerPersistentTargetFromEngineTarget } =
      await import("./docker-persistent-target.js");
    await assertDockerPersistentTargetCurrent(
      dockerPersistentTargetFromEngineTarget(expectedTarget),
      AbortSignal.timeout(30_000),
    );
  }
  if (engine.id === "podman") {
    const runtimeInfo = await resolvePodmanSandboxRuntimeInfo();
    assertPodmanSandboxTarget(expectedTarget, runtimeInfo.target);
  }
}

export function assertPodmanSandboxTarget(
  expectedTarget: SandboxContainerEngineTarget | undefined,
  actualTarget: SandboxContainerEngineTarget,
): void {
  if (
    expectedTarget &&
    (actualTarget.key !== expectedTarget.key ||
      actualTarget.globalArgs.length !== expectedTarget.globalArgs.length ||
      actualTarget.globalArgs.some((arg, index) => arg !== expectedTarget.globalArgs[index]))
  ) {
    throw invalidPodmanConfig(
      "The active Podman connection changed after this sandbox runtime was created. Restore the original Podman target before inspecting, executing, or removing the runtime.",
    );
  }
}

export function bindPodmanSandboxEngine(
  target: SandboxContainerEngineTarget,
): SandboxContainerEngine {
  return {
    ...PODMAN_SANDBOX_ENGINE,
    globalArgs: target.globalArgs.length ? target.globalArgs : ["--remote=false"],
  };
}

function assertPodmanMachineBindSourcesSupported(params: {
  cfg: SandboxDockerConfig;
  workspaceDir: string;
  workspaceAccess: SandboxWorkspaceAccess;
  agentWorkspaceDir: string;
  readOnlyWorkspaceSkillMounts: readonly ReadOnlyWorkspaceSkillMount[];
}): void {
  const hostHome = resolveSandboxHostPathViaExistingAncestor(path.resolve(os.homedir()));
  const sources = new Set<string>([params.workspaceDir]);
  if (params.workspaceAccess !== "none" && params.workspaceDir !== params.agentWorkspaceDir) {
    sources.add(params.agentWorkspaceDir);
  }
  for (const mount of params.readOnlyWorkspaceSkillMounts) {
    sources.add(mount.hostPath);
  }
  for (const bind of params.cfg.binds ?? []) {
    const source = splitSandboxBindSpec(bind)?.host;
    if (source) {
      sources.add(source);
    }
  }

  for (const source of sources) {
    const canonicalSource = resolveSandboxHostPathViaExistingAncestor(path.resolve(source));
    if (isPathInside(hostHome, canonicalSource)) {
      continue;
    }
    throw invalidPodmanConfig(
      `Podman Machine sandbox bind source "${source}" is outside the default host home share "${os.homedir()}". Move the workspace or bind under the host home directory, or use Docker or the SSH sandbox backend.`,
    );
  }
}

export function resolvePodmanSandboxCreatePolicy(params: {
  cfg: SandboxDockerConfig;
  dockerTmpfsSource: SandboxConfig["dockerTmpfsSource"];
  workspaceDir: string;
  workspaceAccess: SandboxWorkspaceAccess;
  agentWorkspaceDir: string;
  readOnlyWorkspaceSkillMounts: readonly ReadOnlyWorkspaceSkillMount[];
  runtimeInfo: PodmanSandboxRuntimeInfo;
}): {
  cfg: SandboxDockerConfig;
  extraCreateArgs: string[];
} {
  let cfg =
    params.dockerTmpfsSource === "default"
      ? {
          ...params.cfg,
          tmpfs: params.cfg.tmpfs.filter((entry) => entry !== "/run"),
        }
      : params.cfg;
  const hasInitMountConflict =
    mountTargetCoversPodmanInit(params.cfg.workdir) ||
    cfg.tmpfs.some((entry) => mountTargetCoversPodmanInit(entry.split(":", 1)[0] || "")) ||
    params.cfg.binds?.some((bind) => {
      const target = splitSandboxBindSpec(bind)?.container;
      return target ? mountTargetCoversPodmanInit(target) : false;
    }) === true;
  if (hasInitMountConflict) {
    throw invalidPodmanConfig(
      `Podman sandbox configuration would cover Podman's init path at ${PODMAN_INIT_PATH}. Remove the conflicting tmpfs or bind mount so orphaned sandbox processes can be reaped.`,
    );
  }
  if (params.runtimeInfo.machine) {
    assertPodmanMachineBindSourcesSupported(params);
  }
  if (params.cfg.gpus?.trim()) {
    assertPodmanVersionAtLeast(
      params.runtimeInfo.version,
      PODMAN_GPUS_MIN_VERSION,
      "Podman sandbox GPU passthrough",
    );
  }

  const extraCreateArgs = ["--http-proxy=false"];
  if (params.cfg.readOnlyRoot) {
    extraCreateArgs.push("--read-only-tmpfs=true");
    const mounted = new Set(
      [
        cfg.workdir,
        ...cfg.tmpfs.map((entry) => entry.split(":", 1)[0]!),
        ...(cfg.binds ?? []).map((entry) => splitSandboxBindSpec(entry)?.container ?? ""),
        ...params.readOnlyWorkspaceSkillMounts.map((mount) => mount.containerPath),
      ].map((target) => path.posix.normalize(target)),
    );
    cfg = {
      ...cfg,
      tmpfs: [
        ...cfg.tmpfs,
        ...["/tmp", "/var/tmp", "/run"].filter((target) => !mounted.has(target)),
      ],
    };
  }
  if (params.runtimeInfo.rootless) {
    if (params.cfg.user?.trim()) {
      assertPodmanVersionAtLeast(
        params.runtimeInfo.version,
        PODMAN_KEEP_ID_MAPPING_MIN_VERSION,
        "Rootless Podman sandbox user mapping",
      );
    }
    extraCreateArgs.push("--userns", resolvePodmanKeepIdMode(params.cfg.user));
  }
  return { cfg, extraCreateArgs };
}

export function resolvePodmanSandboxConfigHash(params: {
  genericConfigHash: string;
  configuredUser: boolean;
  dockerTmpfsSource: SandboxConfig["dockerTmpfsSource"];
}): string {
  const userMode = params.configuredUser ? "configured-user" : "keep-id";
  return `${params.genericConfigHash}:podman-runtime-v9:${userMode}:${params.dockerTmpfsSource}`;
}

export function resolvePodmanSandboxContainerPrefix(containerPrefix: string): string {
  return `${containerPrefix}podman-`;
}
