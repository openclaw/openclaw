import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WORKER_EXECUTION_CONTEXT_PROTOCOL_FEATURE } from "../../../packages/gateway-protocol/src/schema/worker-admission.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { createAbortError } from "../../infra/abort-signal.js";
import { NODE_RUNNER_UPDATE_REQUIRED_ISSUE } from "../../infra/node-runner-inventory.js";
import type { OpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { useStateDatabaseTempDirs } from "../../test-utils/state-database-temp-dirs.js";
import { VERSION } from "../../version.js";
import type { NodeWorkerSupervisorNodeProof } from "../node-registry-private.js";
import { resolveDevicePlacementEligibility } from "./device-placement-eligibility.js";
import { bindDeviceWorkerAvailability } from "./device-provider.js";
import { createNodeWorkerBundleTestNode } from "./node-worker-bundle.test-support.js";
import type { PlacementStore } from "./placement-dispatch-test-fixtures.js";
import { REQUEST } from "./placement-dispatch-test-fixtures.js";
import { createHarness } from "./placement-dispatch-test-harness.js";
import { createWorkerSessionPlacementStore } from "./placement-store.js";
import { placementSource } from "./placement-suite.test-support.js";
import type { WorkerDevicePlacementRequirement } from "./service-contract.js";
import { WorkerTunnelOwnerDisconnectedError } from "./tunnel-contract.js";

const runtimeNodeCommandPolicy = vi.hoisted(() => ({
  commands: { allow: ["codex.exec-server.stdio.v1"] } as {
    allow?: string[];
    deny?: string[];
  },
}));

vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return {
    ...actual,
    getRuntimeConfig: () => ({
      ...actual.getRuntimeConfig(),
      gateway: { nodes: { commands: runtimeNodeCommandPolicy.commands } },
    }),
  };
});

const tempDirs = useStateDatabaseTempDirs();
const CODEX_COMMAND = "codex.exec-server.stdio.v1";
const OPENCLAW_DEVICE_REQUIREMENT = {
  requiredNodeCommands: [],
  consumesWorkerSlot: false,
  sandboxExec: true,
} as const;
const CODEX_DEVICE_REQUIREMENT = {
  requiredNodeCommands: [CODEX_COMMAND],
  consumesWorkerSlot: false,
};
const OPENCLAW_REQUEST = {
  ...REQUEST,
  executionMode: "remote-exec" as const,
  devicePlacement: OPENCLAW_DEVICE_REQUIREMENT,
};

function deviceProof(
  available = 2,
  commands = ["system.run", CODEX_COMMAND],
  sandbox: { sandboxExec?: 1; sandboxExecIsolation?: "filesystem" | "container" } = {
    sandboxExec: 1,
  },
): NodeWorkerSupervisorNodeProof {
  return createNodeWorkerBundleTestNode({
    nodeId: "device-1",
    connId: "conn-device-1",
    pairingIdentity: "identity-device-1",
    pairingGeneration: "generation-device-1",
    workerHost: {
      capacity: { total: 2, available },
      capturedExecPolicy: true,
      promptContext: 1,
      ...sandbox,
    },
    commands,
  });
}

function prepareCloudNodeDispatch(
  harness: Awaited<ReturnType<typeof createHarness>>,
  devicePlacement: WorkerDevicePlacementRequirement = CODEX_DEVICE_REQUIREMENT,
) {
  const cloudNodeIdentity = {
    providerId: "generic-cloud-node",
    profileId: "multi-mode-cloud",
    nodeDeviceId: "device-1",
    sshEndpoint: null,
    sharedHost: false,
  };
  const ready = { ...harness.ready, ...cloudNodeIdentity };
  const attached = { ...harness.attached, ...cloudNodeIdentity };
  let isAttached = false;
  Object.assign(harness.environments, {
    requiresNodeEnrollment: (profileId: string) => profileId === ready.profileId,
  });
  vi.mocked(harness.environments.createWithRequest).mockResolvedValue(ready);
  vi.mocked(harness.environments.get).mockImplementation((environmentId) =>
    environmentId === ready.environmentId ? (isAttached ? attached : ready) : undefined,
  );
  const attachSession = vi.mocked(harness.environments.attachSession).getMockImplementation();
  vi.mocked(harness.environments.attachSession).mockImplementation(async (params) => {
    if (!attachSession) {
      throw new Error("cloud node dispatch fixture has no session attachment owner");
    }
    const credential = await attachSession(params);
    isAttached = true;
    return credential;
  });
  return {
    ...REQUEST,
    profileId: ready.profileId,
    executionMode: "remote-exec" as const,
    devicePlacement,
  };
}

function preparePairedDeviceDispatch(harness: Awaited<ReturnType<typeof createHarness>>) {
  const nodeEnvironment = {
    ...harness.ready,
    providerId: "device",
    profileId: "device:device-1",
    profileSnapshot: { install: "bundle", settings: { device: "device-1" } },
    nodeDeviceId: "device-1",
    sshEndpoint: null,
    sharedHost: true,
    bootstrapReceipt: {
      bundleHash: "a".repeat(64),
      openclawVersion: VERSION,
      protocolFeatures: [] as string[],
      installKind: "bundle",
    },
  } as const;
  vi.mocked(harness.environments.createWithRequest).mockResolvedValue(nodeEnvironment);
  vi.mocked(harness.environments.get).mockImplementation((environmentId) => {
    if (environmentId !== nodeEnvironment.environmentId) {
      return undefined;
    }
    return vi.mocked(harness.environments.attachSession).mock.calls.length > 0
      ? {
          ...harness.attached,
          bootstrapReceipt: nodeEnvironment.bootstrapReceipt,
          providerId: "device",
          profileId: "device:device-1",
          nodeDeviceId: "device-1",
          sshEndpoint: null,
          sharedHost: true,
        }
      : nodeEnvironment;
  });
  return {
    ...REQUEST,
    executionMode: "remote-exec" as const,
    profileId: "device:device-1",
    deviceId: "device-1",
    devicePlacement: CODEX_DEVICE_REQUIREMENT,
    inheritedProfile: {
      providerId: "device",
      profileSnapshot: { install: "bundle" as const, settings: { device: "device-1" } },
    },
  };
}

describe("device worker placement dispatch", () => {
  let root: string;
  let database: OpenClawStateDatabase;
  let placementStore: PlacementStore;

  beforeEach(() => {
    runtimeNodeCommandPolicy.commands = { allow: [CODEX_COMMAND] };
    setRuntimeConfigSnapshot({});
    root = tempDirs.make("openclaw-device-dispatch-");
    database = openOpenClawStateDatabase({ env: { OPENCLAW_STATE_DIR: root } });
    placementStore = createWorkerSessionPlacementStore({ database, now: () => 1_000 });
  });

  afterEach(() => {
    clearRuntimeConfigSnapshot();
  });

  it.each([true, false])(
    "resolves a required named device before repository admission (paired=%s)",
    async (paired) => {
      const profile = { provider: "device", settings: { device: "device-1", inference: "worker" } };
      setRuntimeConfigSnapshot({
        cloudWorkers: {
          requiredProfile: "dedicated-native",
          profiles: { "dedicated-native": profile },
        },
      });
      const harness = await createHarness(database, placementStore, {
        resolveWorkspace: async () => ({
          kind: "repository",
          repository: {
            workspaceId: "repository-1",
            agentId: REQUEST.agentId,
            sessionKey: REQUEST.sessionKey,
            url: "https://github.com/acme/public.git",
            requestedRef: null,
            runSetupScript: false,
            baseCommit: null,
            baseManifestHash: null,
            branch: "session-1",
            checkpointRef: null,
            manifestHash: null,
            revision: 1,
            createdAtMs: 1,
            updatedAtMs: 1,
          },
        }),
      });
      bindDeviceWorkerAvailability(harness.environments, async () =>
        paired
          ? { available: true, node: deviceProof() }
          : { available: false, unavailableReason: "unpaired" },
      );
      vi.mocked(harness.environments.createWithRequest).mockRejectedValue(
        new Error("allocation boundary reached"),
      );
      await expect(
        harness.service.dispatch({ ...OPENCLAW_REQUEST, profileId: "dedicated-native" }),
      ).rejects.toThrow(paired ? "allocation boundary reached" : "not a paired node host");
      if (paired) {
        expect(harness.environments.createWithRequest).toHaveBeenCalledWith(
          expect.objectContaining({
            profileId: "dedicated-native",
            inheritedProfile: {
              providerId: "device",
              profileSnapshot: { install: "bundle", settings: profile.settings },
            },
          }),
        );
      } else {
        expect(harness.environments.createWithRequest).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["removed", "changed"])(
    "revokes a named device profile %s while dispatch awaits the workspace",
    async (change) => {
      setRuntimeConfigSnapshot({
        cloudWorkers: {
          requiredProfile: "dedicated-native",
          profiles: {
            "dedicated-native": { provider: "device", settings: { device: "device-1" } },
          },
        },
      });
      const harness = await createHarness(database, placementStore, {
        resolveWorkspace: async () => {
          setRuntimeConfigSnapshot({
            cloudWorkers: {
              requiredProfile: "dedicated-native",
              profiles: change === "removed" ? {} : { "dedicated-native": { provider: "fake" } },
            },
          });
          return { kind: "local", path: root };
        },
      });
      bindDeviceWorkerAvailability(harness.environments, async () => ({
        available: true,
        node: deviceProof(),
      }));
      await expect(
        harness.service.dispatch({ ...OPENCLAW_REQUEST, profileId: "dedicated-native" }),
      ).rejects.toMatchObject({
        code: change === "removed" ? "profile_not_found" : "invalid_profile",
      });
      expect(harness.environments.createWithRequest).not.toHaveBeenCalled();
      expect(harness.environments.startTunnel).not.toHaveBeenCalled();
    },
  );

  it("records an unavailable device dispatch as a durable failed placement", async () => {
    const harness = await createHarness(database, placementStore);
    bindDeviceWorkerAvailability(harness.environments, async () => ({
      available: false,
      issue: NODE_RUNNER_UPDATE_REQUIRED_ISSUE,
    }));
    const states: string[] = [];
    const request = {
      ...OPENCLAW_REQUEST,
      profileId: "device:offline-device",
      deviceId: "offline-device",
      inheritedProfile: {
        providerId: "device",
        profileSnapshot: {
          install: "bundle" as const,
          settings: { device: "offline-device" },
        },
      },
    };

    await expect(
      harness.service.dispatch(request, (placement) => states.push(placement.state)),
    ).rejects.toThrow(
      "device worker node offline-device requires an update before it can host sessions; stop the node, run openclaw update, then start the node again. If the update succeeds but the device is still refused, this Gateway may need a newer release than the device's update channel offers",
    );

    expect(states).toEqual(["requested", "failed"]);
    expect(harness.environments.createWithRequest).not.toHaveBeenCalled();
    expect(
      await createWorkerSessionPlacementStore({ database }).getAsync(REQUEST.sessionId),
    ).toMatchObject({
      state: "failed",
      environmentId: null,
      recoveryError: expect.stringContaining("run openclaw update"),
      terminalReason: expect.stringContaining("run openclaw update, then start the node again"),
      terminalAtMs: 1_000,
    });
  });

  it("keeps a stopped chat's device while it is offline and redispatches once it is back", async () => {
    const harness = await createHarness(database, placementStore);
    let connected = false;
    bindDeviceWorkerAvailability(harness.environments, async () =>
      connected
        ? { available: true, node: deviceProof() }
        : { available: false, unavailableReason: "disconnected" },
    );
    const draining = await harness.placements.seedDraining(2);
    if (draining.state !== "draining") {
      throw new Error("expected draining worker placement");
    }
    const { sessionId, environmentId, activeOwnerEpoch: ownerEpoch } = draining;
    const reconciling = await placementStore.startReconcile({
      sessionId,
      environmentId,
      ownerEpoch,
      expectedGeneration: draining.generation,
    });
    const stopped = await placementStore.transition({
      sessionId,
      from: "reconciling",
      to: "reclaimed",
      expectedGeneration: reconciling.generation,
    });
    const request = {
      ...OPENCLAW_REQUEST,
      profileId: "device:device-1",
      deviceId: "device-1",
      inheritedProfile: {
        providerId: "device",
        profileSnapshot: { install: "bundle" as const, settings: { device: "device-1" } },
      },
      expectedPlacement: stopped,
    };

    const failure = await harness.service.dispatch(request).catch((error: unknown) => error);
    expect(await placementStore.getAsync(sessionId)).toEqual(stopped);
    expect(failure).toMatchObject({
      message: expect.stringContaining("is not connected"),
      offline: true,
    });

    connected = true;
    vi.mocked(harness.environments.createWithRequest).mockRejectedValue(
      new Error("allocation boundary reached"),
    );
    await expect(harness.service.dispatch(request)).rejects.toThrow("allocation boundary reached");
  });

  it("syncs paired-device remote-exec without launching an OpenClaw worker child", async () => {
    const harness = await createHarness(database, placementStore);
    const node = deviceProof(0);
    delete node.workerHost.capturedExecPolicy;
    bindDeviceWorkerAvailability(harness.environments, async () => ({
      available: true,
      node,
    }));
    const request = preparePairedDeviceDispatch(harness);

    await expect(harness.service.dispatch(request)).resolves.toMatchObject({
      state: "active",
      executionMode: "remote-exec",
      remoteWorkspaceDir: "/worker/workspace",
    });

    expect(harness.environments.createWithRequest).toHaveBeenCalledWith({
      profileId: request.profileId,
      idempotencyKey: expect.stringMatching(/^session-dispatch:/u),
      executionMode: "remote-exec",
      projectPath: "/gateway/workspace",
      beforeProvision: expect.any(Function),
      inheritedProfile: request.inheritedProfile,
    });
    const workspaceTunnel = await vi.mocked(harness.environments.startTunnel).mock.results[0]
      ?.value;
    expect(workspaceTunnel?.syncWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: request.sessionId,
        source: { kind: "local", path: "/gateway/workspace" },
        generation: expect.any(Number),
      }),
    );
  });

  it.each([
    { outcome: "copies again once the device is back", state: "active", copies: 2, waits: 1 },
    { outcome: "keeps a failure on a connected device", state: "failed", copies: 1, waits: 0 },
    { outcome: "refuses a device paired again", state: "failed", copies: 1, waits: 1 },
    { outcome: "refuses a device no longer paired", state: "failed", copies: 1, waits: 0 },
    { outcome: "stops waiting when cancelled", state: "failed", copies: 1, waits: 1 },
    { outcome: "stops waiting when the turn is stopped", state: "failed", copies: 1, waits: 1 },
  ] as const)("$outcome after an interrupted workspace copy", async (scenario) => {
    let node: NodeWorkerSupervisorNodeProof | undefined = deviceProof();
    const controller = new AbortController();
    const cancellation =
      scenario.outcome === "stops waiting when cancelled"
        ? new Error("setup cancelled")
        : scenario.outcome === "stops waiting when the turn is stopped"
          ? createAgentRunDirectAbortError("user-stop")
          : undefined;
    const waitForDevice = vi.fn(async () => {
      expect(harness.placements.current()).toMatchObject({ state: "syncing" });
      if (cancellation) {
        vi.mocked(harness.environments.stopTunnel).mockRejectedValue(
          new WorkerTunnelOwnerDisconnectedError("device is offline"),
        );
        controller.abort(cancellation);
        throw createAbortError("Operation aborted", { cause: cancellation });
      }
      node = {
        ...deviceProof(),
        connId: "conn-device-2",
        ...(scenario.outcome === "refuses a device paired again"
          ? { pairingGeneration: "generation-device-2" }
          : {}),
      };
    });
    const harness = await createHarness(database, placementStore, {
      isCurrentNodePlacement: (proof) => proof.connId === node?.connId,
      waitForDevice,
    });
    bindDeviceWorkerAvailability(harness.environments, async () =>
      node
        ? { available: true, node }
        : {
            available: false,
            unavailableReason:
              scenario.outcome === "refuses a device no longer paired"
                ? "unpaired"
                : "disconnected",
          },
    );
    const request = preparePairedDeviceDispatch(harness);
    const startTunnel = vi.mocked(harness.environments.startTunnel).getMockImplementation()!;
    let copies = 0;
    vi.mocked(harness.environments.startTunnel).mockImplementation(async (tunnelRequest) => {
      const tunnel = await startTunnel(tunnelRequest);
      const { syncWorkspace } = tunnel;
      return Object.assign(tunnel, {
        syncWorkspace: async (syncRequest: Parameters<typeof syncWorkspace>[0]) => {
          copies += 1;
          if (copies === 1) {
            if (scenario.outcome !== "keeps a failure on a connected device") {
              node = undefined;
            }
            throw new Error("copy interrupted");
          }
          return await syncWorkspace(syncRequest);
        },
      });
    });

    const [result] = await Promise.allSettled([
      harness.service.dispatch(request, undefined, undefined, controller.signal),
    ]);

    expect(harness.placements.current()).toMatchObject({ state: scenario.state });
    if (scenario.state === "failed") {
      expect(result).toMatchObject({
        status: "rejected",
        reason: {
          message:
            scenario.outcome === "stops waiting when cancelled"
              ? "setup cancelled"
              : scenario.outcome === "stops waiting when the turn is stopped"
                ? "Setup was stopped while waiting for the device to reconnect."
                : scenario.outcome === "refuses a device no longer paired"
                  ? expect.stringContaining("is not a paired node host")
                  : "copy interrupted",
        },
      });
    }
    expect(copies).toBe(scenario.copies);
    expect(waitForDevice).toHaveBeenCalledTimes(scenario.waits);
    expect(harness.environments.createWithRequest).toHaveBeenCalledOnce();
    expect(harness.environments.attachSession).toHaveBeenCalledOnce();
  });

  it("fails a move to a device whose copy is interrupted without waiting for it", async () => {
    let node: NodeWorkerSupervisorNodeProof | undefined = deviceProof();
    const waitForDevice = vi.fn(async () => {});
    const harness = await createHarness(database, placementStore, {
      reconcileChanged: false,
      reconcileCommitsManifest: false,
      isCurrentNodePlacement: (proof) => proof.connId === node?.connId,
      waitForDevice,
    });
    bindDeviceWorkerAvailability(harness.environments, async () =>
      node ? { available: true, node } : { available: false, unavailableReason: "disconnected" },
    );
    const active = await harness.service.dispatch(REQUEST);
    preparePairedDeviceDispatch(harness);
    const startTunnel = vi.mocked(harness.environments.startTunnel).getMockImplementation()!;
    vi.mocked(harness.environments.startTunnel).mockImplementation(async (tunnelRequest) =>
      Object.assign(await startTunnel(tunnelRequest), {
        syncWorkspace: async () => {
          node = undefined;
          throw new Error("copy interrupted");
        },
      }),
    );

    await expect(
      harness.service.move({
        ...REQUEST,
        source: placementSource(active),
        target: { kind: "device", deviceId: "device-1" },
      }),
    ).rejects.toThrow("copy interrupted");
    expect(waitForDevice).not.toHaveBeenCalled();
  });

  it("activates non-device node remote-exec without a worker slot or worker child", async () => {
    const harness = await createHarness(database, placementStore);
    const resolveAvailability = vi.fn(async () => ({
      available: true,
      node: deviceProof(0),
    }));
    bindDeviceWorkerAvailability(harness.environments, resolveAvailability);
    const request = prepareCloudNodeDispatch(harness);

    await expect(harness.service.dispatch(request)).resolves.toMatchObject({
      state: "active",
      executionMode: "remote-exec",
      remoteWorkspaceDir: "/worker/workspace",
    });

    expect(resolveAvailability).toHaveBeenCalledWith("device-1");
    expect(harness.environments.createWithRequest).toHaveBeenCalledWith({
      profileId: "multi-mode-cloud",
      idempotencyKey: expect.stringMatching(/^session-dispatch:/u),
      executionMode: "remote-exec",
      projectPath: "/gateway/workspace",
      beforeProvision: expect.any(Function),
      admittedIntent: {
        providerId: harness.ready.providerId,
        profileSnapshot: harness.ready.profileSnapshot,
      },
    });
    const workspaceTunnel = await vi.mocked(harness.environments.startTunnel).mock.results[0]
      ?.value;
    expect(workspaceTunnel?.syncWorkspace).toHaveBeenCalledOnce();
  });

  it("does not require node command approval for an SSH-only remote-exec profile", async () => {
    const harness = await createHarness(database, placementStore);
    runtimeNodeCommandPolicy.commands = { deny: [CODEX_COMMAND] };

    await expect(
      harness.service.dispatch({
        ...REQUEST,
        executionMode: "remote-exec",
        devicePlacement: CODEX_DEVICE_REQUIREMENT,
      }),
    ).resolves.toMatchObject({ state: "active", executionMode: "remote-exec" });

    expect(harness.environments.createWithRequest).toHaveBeenCalledOnce();
  });

  it("rejects a remote-exec-only enrolled node before provider allocation when its command is denied", async () => {
    const harness = await createHarness(database, placementStore);
    const request = prepareCloudNodeDispatch(harness);
    runtimeNodeCommandPolicy.commands = { deny: [CODEX_COMMAND] };
    Object.assign(harness.environments, {
      supportsExecutionMode: (_profileId: string, mode: string) => mode === "remote-exec",
      requiresNodeEnrollment: () => true,
    });

    await expect(harness.service.dispatch(request)).rejects.toThrow(CODEX_COMMAND);

    expect(harness.environments.createWithRequest).not.toHaveBeenCalled();
    expect(harness.environments.attachSession).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "undeclared required node command",
      node: deviceProof(0, ["system.run"]),
      deniedByGateway: false,
      expectedProvisionCalls: 1,
      expectedMessage: "is not advertised by node device-1; enable the plugin or node capability",
    },
    {
      name: "required node command denied by Gateway policy",
      node: deviceProof(0),
      deniedByGateway: true,
      expectedProvisionCalls: 0,
      expectedMessage: "codex.exec-server.stdio.v1",
    },
  ])("rejects a non-device cloud node with an $name before workspace sync", async (scenario) => {
    const harness = await createHarness(database, placementStore);
    bindDeviceWorkerAvailability(harness.environments, async () => ({
      available: true,
      node: scenario.node,
    }));
    if (scenario.deniedByGateway) {
      runtimeNodeCommandPolicy.commands = { deny: [CODEX_COMMAND] };
    }
    const request = prepareCloudNodeDispatch(harness);

    await expect(harness.service.dispatch(request)).rejects.toThrow(scenario.expectedMessage);

    expect(harness.environments.createWithRequest).toHaveBeenCalledTimes(
      scenario.expectedProvisionCalls,
    );
    expect(harness.environments.attachSession).not.toHaveBeenCalled();
    expect(harness.environments.startTunnel).not.toHaveBeenCalled();
    expect(harness.placements.current()).toMatchObject({ state: "failed" });
  });

  it("rejects a non-device cloud node whose current proof names a different node", async () => {
    const harness = await createHarness(database, placementStore);
    bindDeviceWorkerAvailability(harness.environments, async () => ({
      available: true,
      node: { ...deviceProof(), nodeId: "replacement-node" },
    }));
    const request = prepareCloudNodeDispatch(harness);

    await expect(harness.service.dispatch(request)).rejects.toThrow();

    expect(harness.environments.createWithRequest).toHaveBeenCalledOnce();
    expect(harness.environments.attachSession).not.toHaveBeenCalled();
    expect(harness.environments.startTunnel).not.toHaveBeenCalled();
    expect(harness.placements.current()).toMatchObject({ state: "failed" });
  });

  it("fences a non-device cloud node replaced inside the activation barrier", async () => {
    const harness = await createHarness(database, placementStore);
    bindDeviceWorkerAvailability(harness.environments, async () => ({
      available: true,
      node: deviceProof(),
    }));
    const request = prepareCloudNodeDispatch(harness);
    let isStarting = false;

    await expect(
      harness.service.dispatch(
        request,
        (placement) => {
          isStarting = placement.state === "starting";
        },
        () => {
          if (isStarting) {
            vi.mocked(harness.environments.get).mockReturnValue({
              ...harness.attached,
              providerId: "generic-cloud-node",
              profileId: "multi-mode-cloud",
              nodeDeviceId: "replacement-node",
              sshEndpoint: null,
              sharedHost: false,
            });
          }
        },
      ),
    ).rejects.toThrow("exact environment owner");

    expect(harness.environments.startTunnel).toHaveBeenCalledOnce();
    expect(harness.placements.current()).toMatchObject({ state: "failed" });
  });

  it("finishes admitted OpenClaw workspace preparation when another turn fills the node's slots", async () => {
    let available = 1;
    const harness = await createHarness(database, placementStore, {
      isCurrentNodePlacement: (_node, requirement) =>
        !requirement.consumesWorkerSlot || available > 0,
    });
    bindDeviceWorkerAvailability(harness.environments, async () => ({
      available: true,
      node: deviceProof(available),
    }));
    const request = prepareCloudNodeDispatch(harness, OPENCLAW_DEVICE_REQUIREMENT);

    await expect(
      harness.service.dispatch(request, (placement) => {
        if (placement.state === "syncing") {
          available = 0;
        }
      }),
    ).resolves.toMatchObject({ state: "active", executionMode: "remote-exec" });

    expect(harness.log.filter((entry) => entry === "sync")).toHaveLength(1);
    expect(harness.environments.destroy).not.toHaveBeenCalled();
  });

  it.each(["starting", "activation"] as const)(
    "rejects a cloud node re-paired during %s",
    async (stage) => {
      let currentNode = deviceProof(0);
      const rePairNode = () => {
        currentNode = {
          ...currentNode,
          connId: "replacement-connection",
          pairingGeneration: "replacement-generation",
        };
      };
      const harness = await createHarness(database, placementStore, {
        isCurrentNodePlacement: (node) =>
          node.nodeId === currentNode.nodeId &&
          node.connId === currentNode.connId &&
          node.pairingGeneration === currentNode.pairingGeneration,
      });
      bindDeviceWorkerAvailability(harness.environments, async () => ({
        available: true,
        node: currentNode,
      }));
      const request = prepareCloudNodeDispatch(harness);
      let isStarting = false;

      await expect(
        harness.service.dispatch(
          request,
          (placement) => {
            isStarting = placement.state === "starting";
            if (isStarting && stage === "starting") {
              rePairNode();
            }
          },
          stage === "activation"
            ? () => {
                if (isStarting) {
                  rePairNode();
                }
              }
            : undefined,
        ),
      ).rejects.toThrow(stage === "activation" ? "pairing generation" : undefined);

      expect(harness.environments.startTunnel).toHaveBeenCalledOnce();
      expect(harness.placements.current()).toMatchObject({ state: "failed" });
    },
  );

  it.each([
    { name: "withdraws its required node command", revocation: "command" as const },
    { name: "denies its required command in Gateway policy", revocation: "policy" as const },
  ])("fences a cloud node that $name inside the activation callback", async (scenario) => {
    let currentNode = deviceProof(0);
    const harness = await createHarness(database, placementStore, {
      isCurrentNodePlacement: (node, requirement) =>
        node.nodeId === currentNode.nodeId &&
        node.connId === currentNode.connId &&
        node.pairingGeneration === currentNode.pairingGeneration &&
        requirement.requiredNodeCommands.every(
          (command) =>
            currentNode.commands.includes(command) &&
            runtimeNodeCommandPolicy.commands.allow?.includes(command) === true &&
            runtimeNodeCommandPolicy.commands.deny?.includes(command) !== true,
        ),
    });
    bindDeviceWorkerAvailability(harness.environments, async () => ({
      available: true,
      node: currentNode,
    }));
    const request = prepareCloudNodeDispatch(harness);
    let isStarting = false;

    await expect(
      harness.service.dispatch(
        request,
        (placement) => {
          isStarting = placement.state === "starting";
        },
        () => {
          if (isStarting) {
            if (scenario.revocation === "command") {
              currentNode = {
                ...currentNode,
                commands: currentNode.commands.filter((command) => command !== CODEX_COMMAND),
              };
            } else {
              runtimeNodeCommandPolicy.commands = { deny: [CODEX_COMMAND] };
            }
          }
        },
      ),
    ).rejects.toThrow();

    expect(harness.environments.startTunnel).toHaveBeenCalledOnce();
    expect(harness.placements.current()).toMatchObject({ state: "failed" });
  });

  it.each([
    ["an unpaired device", undefined, "not a paired node host"],
    ["a replaced node connection", { connId: "replaced-connection" }, "reconnect"],
    ["a re-paired device", { pairingGeneration: "generation-2" }, "reconnect"],
  ])("rejects %s", async (_name, current, error) => {
    const service = {};
    bindDeviceWorkerAvailability(service, async () =>
      current
        ? { available: true, node: deviceProof() }
        : { available: false, unavailableReason: "unpaired" },
    );

    const result = await resolveDevicePlacementEligibility({
      environmentService: service,
      deviceId: "device-1",
      requirement: OPENCLAW_DEVICE_REQUIREMENT,
      config: {},
      currentNode: current && { nodeId: "device-1", ...current },
    });

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(error) });
  });

  it.each([
    ["a node without sandbox exec", {}, "run openclaw update, then start the node again"],
    [
      "a container-isolated node",
      { sandboxExecIsolation: "container" as const },
      'nodeHost.workerRuns.isolation="container"',
    ],
  ])("refuses OpenClaw placement on %s without a runtime id", async (_name, sandbox, error) => {
    const service = {};
    bindDeviceWorkerAvailability(service, async () => ({
      available: true,
      node: deviceProof(2, undefined, sandbox),
    }));

    await expect(
      resolveDevicePlacementEligibility({
        environmentService: service,
        deviceId: "device-1",
        requirement: OPENCLAW_DEVICE_REQUIREMENT,
        config: {},
      }),
    ).resolves.toMatchObject({ ok: false, error: expect.stringContaining(error) });
    await expect(
      resolveDevicePlacementEligibility({
        environmentService: service,
        deviceId: "device-1",
        requirement: CODEX_DEVICE_REQUIREMENT,
        config: { gateway: { nodes: { commands: { allow: [CODEX_COMMAND] } } } },
      }),
    ).resolves.toMatchObject({ ok: true });
  });

  it("refuses a cloud node whose installed build lacks the current launch contract", async () => {
    const harness = await createHarness(database, placementStore);
    bindDeviceWorkerAvailability(harness.environments, async () => ({
      available: true,
      node: deviceProof(),
    }));
    const request = prepareCloudNodeDispatch(harness);
    vi.mocked(harness.environments.createWithRequest).mockResolvedValue({
      ...harness.ready,
      providerId: "generic-cloud-node",
      nodeDeviceId: "device-1",
      sshEndpoint: null,
      bootstrapReceipt: {
        bundleHash: "a".repeat(64),
        openclawVersion: VERSION,
        protocolFeatures: [WORKER_EXECUTION_CONTEXT_PROTOCOL_FEATURE],
        installKind: "bundle",
      },
    });

    await expect(harness.service.dispatch(request)).rejects.toThrow(
      "current worker launch contract",
    );

    expect(harness.environments.startTunnel).not.toHaveBeenCalled();
    expect(harness.placements.current()).toMatchObject({ state: "failed" });
  });

  it("adopts an offline paired-device placement without eagerly starting its tunnel", async () => {
    const harness = await createHarness(database, placementStore);
    await harness.environments.attachSession({
      environmentId: harness.ready.environmentId,
      ownerEpoch: harness.ready.ownerEpoch,
      sessionId: REQUEST.sessionId,
    });
    await harness.placements.seedActive(harness.attached.ownerEpoch);
    harness.markEnvironmentNodeDeviceId("offline-device");
    harness.log.length = 0;

    await harness.service.reconcile();

    expect(harness.log).toEqual(["environment:reconcile", "placement:adopted"]);
    expect(harness.placements.current()).toMatchObject({ state: "active" });
    expect(harness.environments.startTunnel).not.toHaveBeenCalled();
    expect(harness.environments.destroy).not.toHaveBeenCalled();
  });
});
