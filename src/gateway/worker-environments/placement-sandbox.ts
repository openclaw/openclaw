import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SandboxBackendHandle } from "../../agents/sandbox/backend-handle.types.js";
import { resolveSandboxConfigForAgent } from "../../agents/sandbox/config.js";
import { createSandboxFsBridge } from "../../agents/sandbox/fs-bridge.js";
import { createPreprovisionedSshSandboxBackend } from "../../agents/sandbox/ssh-backend.js";
import type { SandboxConfig, SandboxContext } from "../../agents/sandbox/types.js";
import { resolveSessionSkillResourceMounts } from "../../agents/session-placement-skill-resources.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { DEVICE_FOLDER_MANIFEST_REF } from "../../worker/device-folder.js";
import { workerInferencePlacement } from "./inference-placement.js";
import { createNodeSandboxBackend } from "./node-sandbox-backend.js";
import type { WorkerSessionPlacementRecord } from "./placement-record.js";
import { isWorkerEnvironmentAttachedTo } from "./placement-target.js";
import type { WorkerEnvironmentService } from "./service.js";
import { resolveWorkerSshSandboxSettings } from "./ssh.js";

type ActivePlacement = Extract<WorkerSessionPlacementRecord, { state: "active" }>;

type PlacementSandboxEnvironmentService = Pick<WorkerEnvironmentService, "get"> &
  Partial<Pick<WorkerEnvironmentService, "resolveSshIdentity" | "openNodeSandboxProcess">>;

type PlacementSandbox = SandboxContext & {
  placementExecutionMode: ActivePlacement["executionMode"];
} & (
    | {
        backendId: "node";
        backend?: SandboxBackendHandle;
        placementNodeId: string;
        placementDeviceFolder?: true;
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

export async function createPlacementSandbox(params: {
  config?: OpenClawConfig;
  environments: PlacementSandboxEnvironmentService;
  workspaceDir: string;
  placement: ActivePlacement;
  nativeTools?: true;
  assertCurrent?: () => void;
}): Promise<PlacementSandbox> {
  const { placement } = params;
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
    placement.executionMode,
    environment.environmentId,
    environment.ownerEpoch,
    placement.generation,
  ].join(":");
  const base = resolveSandboxConfigForAgent(params.config, placement.agentId);
  const { binds: _ignoredBinds, ...docker } = base.docker;
  const common = {
    enabled: true,
    placement: true as const,
    placementExecutionMode: placement.executionMode,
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
    // A native placement only carries exec and file I/O to the device; the
    // Gateway still owns the turn, so it offers the same tools as a local chat.
    tools: params.nativeTools ? {} : base.tools,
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
  const withFsBridge = (sandbox: PlacementSandbox & { backend: SandboxBackendHandle }) => {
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
    if (!params.nativeTools) {
      assertCurrentEnvironment();
      return nodePlacement;
    }
    if (workerInferencePlacement(environment) === "worker") {
      throw new Error(
        params.config?.cloudWorkers?.requiredProfile === environment.profileId
          ? `This session was placed with worker-local inference, which OpenClaw sessions no longer support. After an operator switches required profile "${environment.profileId}" to Gateway inference, stop the cloud device from the placement chip and send your message again.`
          : "This session was placed with worker-local inference, which OpenClaw sessions no longer support. Stop the cloud device from the placement chip, then dispatch the session to another cloud device or run it on the Gateway.",
      );
    }
    if (!path.posix.isAbsolute(remoteWorkspaceDir)) {
      throw new Error("OpenClaw sessions on a device need a POSIX managed workspace");
    }
    const assertRuntimeCurrent = () => {
      params.assertCurrent?.();
      assertCurrentEnvironment();
    };
    assertRuntimeCurrent();
    const openNodeSandboxProcess = params.environments.openNodeSandboxProcess;
    if (!openNodeSandboxProcess) {
      throw new Error("Device node sandbox transport is unavailable");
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
    return withFsBridge({
      ...nodePlacement,
      backend,
      ...(placement.workspaceBaseManifestRef === DEVICE_FOLDER_MANIFEST_REF
        ? { placementDeviceFolder: true as const }
        : {}),
    });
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
