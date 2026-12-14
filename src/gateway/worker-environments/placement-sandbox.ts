import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SandboxBackendHandle } from "../../agents/sandbox/backend-handle.types.js";
import { resolveSandboxConfigForAgent } from "../../agents/sandbox/config.js";
import { createSandboxFsBridge } from "../../agents/sandbox/fs-bridge.js";
import { createPreprovisionedSshSandboxBackend } from "../../agents/sandbox/ssh-backend.js";
import type { SandboxConfig, SandboxContext } from "../../agents/sandbox/types.js";
import { resolveSessionSkillResourceMounts } from "../../agents/session-placement-skill-resources.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createNodeSandboxBackend } from "./node-sandbox-backend.js";
import type { WorkerSessionPlacementRecord } from "./placement-record.js";
import { isWorkerEnvironmentAttachedTo } from "./placement-target.js";
import type { WorkerEnvironmentService } from "./service.js";
import { resolveWorkerSshSandboxSettings } from "./ssh.js";

type ActiveRemoteExecPlacement = Extract<WorkerSessionPlacementRecord, { state: "active" }>;

type PlacementSandboxEnvironmentService = Pick<WorkerEnvironmentService, "get"> &
  Partial<Pick<WorkerEnvironmentService, "resolveSshIdentity" | "openNodeSandboxProcess">>;

type RemoteExecPlacementSandbox = SandboxContext & {
  placementExecutionMode: "remote-exec";
} & (
    | {
        backendId: "node";
        backend?: SandboxBackendHandle;
        placementNodeId: string;
        placementEnvironmentId: string;
        placementSessionId: string;
        placementOwnerEpoch: number;
      }
    | {
        backendId: "ssh";
        backend: SandboxBackendHandle;
        placementNodeId?: never;
        placementEnvironmentId?: never;
        placementSessionId?: never;
        placementOwnerEpoch?: never;
      }
  );

function requireRemoteWorkspaceDir(value: string, nodeCarrier: boolean): string {
  const windowsPath = nodeCarrier && /^[A-Za-z]:/u.test(value) && value[2] === "\\";
  const remotePath = windowsPath ? path.win32 : path.posix;
  if (
    !remotePath.isAbsolute(value) ||
    remotePath.parse(value).root === value ||
    remotePath.normalize(value) !== value ||
    value.endsWith(remotePath.sep) ||
    (nodeCarrier && (windowsPath ? value.includes("/") : value.includes("\\")))
  ) {
    throw new Error("Remote-exec placement has an invalid managed workspace path");
  }
  return value;
}

export async function createRemoteExecPlacementSandbox(params: {
  config?: OpenClawConfig;
  environments: PlacementSandboxEnvironmentService;
  workspaceDir: string;
  placement: ActiveRemoteExecPlacement;
  assertCurrent?: () => void;
}): Promise<RemoteExecPlacementSandbox> {
  const { placement } = params;
  if (placement.executionMode !== "remote-exec") {
    throw new Error(`Cloud placement ${placement.sessionId} is not a remote-exec placement`);
  }
  const environment = params.environments.get(placement.environmentId);
  if (
    !isWorkerEnvironmentAttachedTo(environment, placement) ||
    environment.environmentId !== placement.environmentId ||
    !environment.leaseId ||
    Boolean(environment.nodeDeviceId) === Boolean(environment.sshEndpoint)
  ) {
    throw new Error(
      `Remote-exec placement ${placement.sessionId} has no matching active node or SSH environment`,
    );
  }

  const assertCurrentEnvironment = () => {
    const current = params.environments.get(environment.environmentId);
    if (
      !isWorkerEnvironmentAttachedTo(current, {
        sessionId: placement.sessionId,
        activeOwnerEpoch: environment.ownerEpoch,
      }) ||
      current.environmentId !== environment.environmentId ||
      current.leaseId !== environment.leaseId ||
      current.nodeDeviceId !== environment.nodeDeviceId ||
      !isDeepStrictEqual(current.sshEndpoint, environment.sshEndpoint)
    ) {
      throw new Error(`Remote-exec placement ${placement.sessionId} lost its exact environment`);
    }
  };
  const remoteWorkspaceDir = requireRemoteWorkspaceDir(
    placement.remoteWorkspaceDir,
    Boolean(environment.nodeDeviceId),
  );
  const runtimeId = [
    "remote-exec",
    environment.environmentId,
    environment.ownerEpoch,
    placement.generation,
  ].join(":");
  const base = resolveSandboxConfigForAgent(params.config, placement.agentId);
  const { binds: _ignoredBinds, ...docker } = base.docker;
  const common = {
    enabled: true,
    placementExecutionMode: "remote-exec" as const,
    sessionKey: placement.sessionKey,
    workspaceDir: params.workspaceDir,
    agentWorkspaceDir: params.workspaceDir,
    workspaceAccess: "rw" as const,
    readOnlyResourceMounts: resolveSessionSkillResourceMounts(),
    runtimeId,
    runtimeLabel: runtimeId,
    containerName: runtimeId,
    containerWorkdir: remoteWorkspaceDir,
    docker,
    tools: base.tools,
    browserAllowHostControl: false,
  };
  const cfg = (backend: "node" | "ssh", ssh: SandboxConfig["ssh"] = base.ssh): SandboxConfig => ({
    ...base,
    mode: "all",
    backend,
    scope: "session",
    workspaceAccess: "rw",
    docker,
    ssh,
    browser: { ...base.browser, enabled: false, allowHostControl: false },
    prune: { idleHours: 0, maxAgeDays: 0 },
  });
  const backendParams = {
    sessionKey: placement.sessionKey,
    scopeKey: placement.sessionKey,
    workspaceDir: params.workspaceDir,
    agentWorkspaceDir: params.workspaceDir,
  };
  const withFsBridge = (
    sandbox: RemoteExecPlacementSandbox & { backend: SandboxBackendHandle },
  ) => {
    sandbox.fsBridge =
      sandbox.backend.createFsBridge?.({ sandbox }) ?? createSandboxFsBridge({ sandbox });
    return sandbox;
  };
  if (environment.nodeDeviceId) {
    const nodeId = environment.nodeDeviceId;
    const nodePlacement = {
      ...common,
      backendId: "node" as const,
      placementNodeId: nodeId,
      placementEnvironmentId: environment.environmentId,
      placementSessionId: placement.sessionId,
      placementOwnerEpoch: environment.ownerEpoch,
    };
    if (!path.posix.isAbsolute(remoteWorkspaceDir)) {
      assertCurrentEnvironment();
      return nodePlacement;
    }
    const assertRuntimeCurrent = () => {
      params.assertCurrent?.();
      assertCurrentEnvironment();
    };
    assertRuntimeCurrent();
    const openNodeSandboxProcess = params.environments.openNodeSandboxProcess;
    if (!openNodeSandboxProcess) {
      throw new Error("Remote-exec node sandbox transport is unavailable");
    }
    const binding = {
      environmentId: environment.environmentId,
      ownerEpoch: environment.ownerEpoch,
      sessionId: placement.sessionId,
      sessionKey: placement.sessionKey,
      workspaceDir: remoteWorkspaceDir,
    };
    const backend = await createNodeSandboxBackend(
      { ...backendParams, cfg: cfg("node"), assertRuntimeCurrent },
      {
        nodeId,
        runtimeId,
        remoteWorkspaceDir,
        open: (request) => openNodeSandboxProcess(binding, request),
      },
    );
    return withFsBridge({ ...nodePlacement, backend });
  }
  const sshEndpoint = environment.sshEndpoint;
  const resolveSshIdentity = params.environments.resolveSshIdentity;
  if (!sshEndpoint || !resolveSshIdentity) {
    throw new Error("Remote-exec SSH sandbox identity resolver is unavailable");
  }
  const identity = await resolveSshIdentity(environment.environmentId);
  assertCurrentEnvironment();
  const ssh = resolveWorkerSshSandboxSettings({ ssh: sshEndpoint, identity });
  const backend = await createPreprovisionedSshSandboxBackend(
    {
      ...backendParams,
      cfg: cfg("ssh", {
        ...base.ssh,
        ...ssh,
        workspaceRoot: path.posix.dirname(remoteWorkspaceDir),
      }),
    },
    { runtimeId, remoteWorkspaceDir },
  );
  assertCurrentEnvironment();
  return withFsBridge({ ...common, backendId: "ssh", backend });
}
