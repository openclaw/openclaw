import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { GATEWAY_CLIENT_IDS } from "../../../packages/gateway-protocol/src/client-info.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { disposeAllSessionMcpRuntimes } from "../../agents/agent-bundle-mcp-manager-api.js";
import { updateAuthProfileStoreWithLock } from "../../agents/auth-profiles/store-runtime.js";
import { providerResponse } from "../../agents/embedded-agent-runner.wire.test-support.js";
import { runWithModelFallback } from "../../agents/model-fallback-runner.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../../agents/prepared-model-runtime.test-support.js";
import {
  installSessionPlacementAdmissionProvider,
  type SessionPlacementAdmissionProvider,
} from "../../agents/session-placement-admission.js";
import { SessionTranscriptWriterClaimReboundError } from "../../config/sessions/transcript-write-context.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND } from "../../infra/node-commands.js";
import { NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE } from "../../infra/node-runner-inventory.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { captureEnv } from "../../test-utils/env.js";
import { reserveTestPortListener } from "../../test-utils/port-claims.js";
import { resetGatewayTestState } from "../gateway.test-support.js";
import { createNodeRegistryRuntime, updateNodeRunnerInventory } from "../node-registry-private.js";
import { NodeRegistry } from "../node-registry.js";
import { makeClient } from "../node-registry.test-helpers.js";
import { sessionByKeyReadHandlers } from "../server-methods/sessions-read-by-key.js";
import { requestContext } from "../server-methods/sessions-read-cache.test-support.js";
import { gatewayTestTextTransport } from "../server/connection-transport.test-support.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createSessionRowProjection } from "../session-row-projection.js";
import { disconnectGatewayClient, startGatewayWithClient } from "../test-helpers.e2e.js";
import { createNodeWorkerTunnelManager } from "./node-worker-tunnel.js";
import { workspaceTransfer as createNodeWorkspaceTransfer } from "./node-worker-tunnel.test-support.js";
import { placementTurnOwner } from "./placement-record.js";
import { journalOwner } from "./placement-suite.test-support.js";
import {
  createProbeProofConfig,
  probeProofAgentDir,
  writeProbeProofCooldown,
} from "./repro-cooldown-probe.test-support.js";
import {
  WorkerRunnerCapacityError,
  WorkerRunnerUnavailableError,
  WorkerTunnelOwnerDisconnectedError,
  type WorkerTunnelHandle,
} from "./tunnel-contract.js";
import { success } from "./tunnel.test-support.js";
import { failHandedOffTurn } from "./worker-turn-failure.js";
import {
  appendNativeRunnerReply,
  createLauncher,
  createRemoteExecTunnel,
  environmentForTunnel,
  executeTurn,
  expectUncalled,
  localResult,
  runIdentity,
} from "./worker-turn-launcher-flow.test-support.js";
import * as fx from "./worker-turn-launcher.test-support.js";
import { prepareLocalWorkspaceReconciliation } from "./workspace-local-reconciliation.js";
import { workspaceJournal } from "./workspace-manifest-fixtures.test-support.js";

async function startLoopbackProbeNode(nodeId: string) {
  const connId = `probe-connection-${randomUUID()}`;
  const { nodeRegistry, nodeWorkerSupervisorTransport } = createNodeRegistryRuntime(
    () => new NodeRegistry(),
  );
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("expected loopback node listener");
  }
  const accepted = once(server, "connection");
  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  await once(client, "open");
  const [socket] = await accepted;
  const nodeClient = makeClient(connId, nodeId, [], {
    socket: gatewayTestTextTransport(socket),
    clientId: GATEWAY_CLIENT_IDS.NODE_HOST,
    version: "probe-proof",
    platform: process.platform,
    commands: [NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND],
  });
  Object.assign(nodeClient.connect.device!, {
    publicKey: "probe-proof",
    signature: "probe-proof",
    nonce: "probe-proof",
  });
  nodeRegistry.register(nodeClient, {
    pairingIdentity: "probe-proof",
    pairingGeneration: "probe-proof",
  });
  const inventory = updateNodeRunnerInventory({
    registry: nodeRegistry,
    nodeId,
    connId,
    declaration: {
      protocolFeatures: [NODE_WORKER_SUPERVISOR_PROTOCOL_FEATURE],
      workerHost: {
        enabled: true,
        capacity: { total: 1, available: 1 },
        environmentSession: 1,
        capturedExecPolicy: true,
        promptContext: 1,
      },
    },
  });
  if (!inventory) {
    throw new Error("loopback probe node did not publish worker inventory");
  }
  if (!(await nodeWorkerSupervisorTransport.getCurrentNode(nodeId))) {
    throw new Error("loopback probe node did not register with the worker transport");
  }
  return {
    nodeRegistry,
    nodeWorkerSupervisorTransport,
    disconnect: () => {
      nodeRegistry.unregister(connId);
      client.terminate();
      socket.terminate();
    },
    close: async () => {
      nodeRegistry.unregister(connId);
      client.terminate();
      socket.terminate();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

afterAll(closeStateDatabaseForTest);

function heldOperation() {
  const started = createDeferred();
  const finish = createDeferred();
  return {
    started: started.promise,
    finish,
    run: async () => {
      started.resolve();
      await finish.promise;
    },
  };
}

function activePlacement() {
  const active = fx.placements.get(fx.SESSION_ID);
  assert(active?.state === "active", "expected active placement");
  return active;
}

function expectPlacement(expected: object) {
  expect(fx.placements.get(fx.SESSION_ID)).toMatchObject(expected);
}

function workerEnvironment(tunnel: Partial<WorkerTunnelHandle>) {
  return environmentForTunnel({
    startTunnel: vi.fn(async () => createRemoteExecTunnel(tunnel)),
  });
}

function strictEnvironment(overrides: Partial<fx.WorkerTurnEnvironmentService>) {
  return { ...fx.unusedEnvironments(), get: vi.fn(fx.attachedEnvironment), ...overrides };
}

async function claimActivePlacement(claimId: string, runId: string) {
  await fx.seedActivePlacement();
  const active = activePlacement();
  const turnClaim = await fx.placements.claimTurn({
    ...runIdentity(runId),
    claimId,
    owner: placementTurnOwner(active),
  });
  return { active, turnClaim };
}

function heldFailure(
  { active, turnClaim }: Awaited<ReturnType<typeof claimActivePlacement>>,
  error: Error,
) {
  const teardown = heldOperation();
  const destroy = vi.fn(async () => fx.attachedEnvironment());
  const cleanup = failHandedOffTurn({
    environments: { ...fx.unusedEnvironments(), stopTunnel: teardown.run, destroy },
    placements: fx.placements,
    placement: active,
    turnClaim,
    error,
  });
  return { active, teardown, destroy, cleanup };
}

describe("worker turn launcher failure recovery", () => {
  beforeEach(fx.setupWorkerTurnLauncherTest);
  afterEach(() => fx.cleanupWorkerTurnLauncherTest({ reuseReadWorkers: true }));

  it("does not destroy a replacement after failed-turn teardown loses its placement", async () => {
    const { active, teardown, destroy, cleanup } = heldFailure(
      await claimActivePlacement("old-turn-claim", "old-turn-run"),
      new Error("original turn failed"),
    );
    try {
      await teardown.started;
      const reconciling = await fx.placements.startReconcile({
        sessionId: fx.SESSION_ID,
        environmentId: active.environmentId,
        ownerEpoch: active.activeOwnerEpoch,
        expectedGeneration: active.generation + 1,
      });
      await fx.placements.fail({
        sessionId: fx.SESSION_ID,
        expectedGeneration: reconciling.generation,
        recoveryError: "recovered elsewhere",
      });
      const replacement = await fx.placements.startDispatch({
        sessionId: fx.SESSION_ID,
        sessionKey: fx.SESSION_KEY,
        agentId: "main",
      });
      teardown.finish.resolve();
      await cleanup;
      expect(destroy).not.toHaveBeenCalled();
      expect(fx.placements.get(fx.SESSION_ID)).toEqual(replacement);
    } finally {
      teardown.finish.resolve();
      await cleanup;
    }
  });

  it("publishes bounded launch and cancellation diagnostics after held cleanup", async () => {
    const claim = await claimActivePlacement("rejected-launch-claim", "rejected-launch-run");
    const secret = "synthetic-worker-recovery-secret";
    const launchDiagnosis = "node worker supervisor worker.launch.v1 failed: invalid descriptor";
    const cancellationDiagnosis =
      "node worker cancellation did not produce a terminal receipt before its deadline";
    const cfg = {
      session: { store: fx.sessionTarget.storePath },
      agents: {
        entries: { main: {} },
        defaults: { model: "unit-test/model", utilityModel: "" },
      },
    };
    const projection = await createSessionRowProjection({
      cfg,
      modelCatalog: [],
      placementFactsReader: fx.placements,
    });
    const context = bindSessionRowProjection(requestContext(cfg), () => projection);
    const respond = vi.fn();
    const expectDescribedPlacement = async (placement: object) => {
      respond.mockClear();
      await sessionByKeyReadHandlers["sessions.describe"]!({
        req: { type: "req", id: "failed-worker-placement", method: "sessions.describe" },
        params: { key: fx.SESSION_KEY },
        client: null,
        context,
        isWebchatConnect: () => false,
        respond,
      });
      expect(respond).toHaveBeenCalledExactlyOnceWith(true, {
        session: expect.objectContaining({ placement: expect.objectContaining(placement) }),
      });
    };
    const { teardown, cleanup } = heldFailure(
      claim,
      new AggregateError(
        [
          new Error(`${launchDiagnosis}\n token="${secret}"\n${"x".repeat(2_048)}`),
          new Error(cancellationDiagnosis),
        ],
        "node worker launch failed and cancellation could not be confirmed",
      ),
    );
    try {
      await awaitGateBeforeSettlement(
        teardown.started,
        cleanup,
        "Failed worker did not enter teardown",
      );
      await expectDescribedPlacement({ state: "draining" });
      teardown.finish.resolve();
      await cleanup;
      const failed = fx.placements.get(fx.SESSION_ID);
      expect(failed).toMatchObject({ state: "failed", turnClaim: null });
      expect(failed?.recoveryError).toContain(launchDiagnosis);
      expect(failed?.recoveryError).toContain(cancellationDiagnosis);
      expect(failed?.recoveryError).not.toContain(secret);
      expect(failed?.recoveryError).not.toContain("\n");
      expect(failed?.recoveryError?.length).toBeLessThanOrEqual(1_024);
      expect(failed?.terminalReason).toBe(failed?.recoveryError);
      await expectDescribedPlacement({ state: "failed", recoveryError: failed?.recoveryError });
    } finally {
      teardown.finish.resolve();
      await cleanup;
      projection.dispose();
    }
  });

  it("releases an exact remote-exec claim after another lifecycle owner starts draining", async () => {
    const { active, turnClaim } = await claimActivePlacement(
      "move-remote-exec-claim",
      "move-remote-exec-run",
    );
    const draining = await fx.placements.startDrain({
      sessionId: active.sessionId,
      environmentId: active.environmentId,
      ownerEpoch: active.activeOwnerEpoch,
      expectedGeneration: active.generation,
    });
    const stopTunnel = vi.fn(async () => {});
    const destroy = vi.fn(async () => fx.attachedEnvironment());
    await failHandedOffTurn({
      environments: { ...fx.unusedEnvironments(), stopTunnel, destroy },
      placements: fx.placements,
      placement: active,
      turnClaim,
      error: new Error("turn interrupted for placement move"),
    });
    expectPlacement({
      state: "draining",
      generation: draining.generation,
      environmentId: active.environmentId,
      activeOwnerEpoch: active.activeOwnerEpoch,
      turnClaim: null,
    });
    expectUncalled(stopTunnel, destroy);
  });

  it("preserves an unresolved rollback journal when pre-launch recovery conflicts", async () => {
    await fx.seedActivePlacement();
    const active = activePlacement();
    const owner = journalOwner(active);
    const basePack = Buffer.from("conflicted journal snapshot");
    const fileEntry = (text: string) => ({
      path: "blocked.txt",
      type: "file" as const,
      mode: 0o644,
      size: Buffer.byteLength(text),
      sha256: createHash("sha256").update(text).digest("hex"),
    });
    await fx.placements.beginWorkspaceReconciliation(
      owner,
      workspaceJournal(active.workspaceBaseManifestRef, `sha256:${"f".repeat(64)}`, {
        temporaryNonce: "e".repeat(32),
        baseEntries: [fileEntry("base\n")],
        appliedEntries: [fileEntry("worker\n")],
        baseTree: "d".repeat(40),
        basePack,
      }),
    );
    await fs.writeFile(path.join(fx.root, "blocked.txt"), "local\n");
    const runLocal = vi.fn(localResult);
    const environments = workerEnvironment({
      reconcileWorkspace: async (request) => {
        assert(request.source.kind === "local");
        await prepareLocalWorkspaceReconciliation({
          request: { ...request.source, localPath: request.source.path, ...request },
          hashMemo: new Map(),
        });
        throw new Error("conflicted journal unexpectedly recovered");
      },
    });
    const workspaceQueue = heldOperation();
    const workspaceOperations: NonNullable<fx.WorkerTurnLauncherOptions["workspaceOperations"]> = {
      async run(environmentId, operation) {
        expect(environmentId).toBe(fx.ENVIRONMENT_ID);
        await workspaceQueue.run();
        return await operation();
      },
    };
    const reconcileActivePlacement = vi.fn(async () => {});
    const provider = createLauncher({
      environments,
      workspaceOperations,
      reconcileActivePlacement,
    });
    const attempt = executeTurn(provider, "run-blocked-journal", runLocal);
    await awaitGateBeforeSettlement(workspaceQueue.started, attempt, "Recovery did not start");
    expectUncalled(runLocal);
    workspaceQueue.finish.resolve();
    await expect(attempt).rejects.toThrow("workspace recovery could not complete");
    expectPlacement({
      state: "failed",
      turnClaim: null,
      terminalReason: expect.stringContaining("workspace recovery could not complete"),
    });
    expect(await fx.placements.listWorkspaceReconciliationOwners()).toEqual([owner]);
    expect(reconcileActivePlacement).toHaveBeenCalledExactlyOnceWith(fx.ENVIRONMENT_ID);
    expect(await fx.placements.listPendingWorkspaceResultsAsync()).toEqual([]);
    expect(environments.startTunnel).toHaveBeenCalledOnce();
    expectUncalled(runLocal, environments.destroy);
  });

  it.each(["before", "after"] as const)(
    "retries a cooled-down primary only if the worker disconnects before dispatch (disconnect: %s)",
    async (disconnect) => {
      await fx.seedActivePlacement();
      const agentDir = path.join(fx.root, "agents", "main", "agent");
      await updateAuthProfileStoreWithLock({
        agentDir,
        updater: (store) => {
          store.profiles.primary = { type: "api_key", provider: "openai", key: "fixture-key" };
          store.usageStats = {
            primary: { cooldownUntil: Date.now() + 120_000, cooldownReason: "overloaded" },
          };
          return true;
        },
      });
      const dispatched: string[] = [];
      let offline = false;
      const launcher = createLauncher({
        environments: environmentForTunnel({
          startTunnel: vi.fn(async () => {
            if (offline) {
              throw new WorkerRunnerUnavailableError();
            }
            return createRemoteExecTunnel();
          }),
        }),
      });
      const run = (runId: string) => {
        const turn = fx.turn(runId);
        offline = runId === "probe-offline" && disconnect === "before";
        const runLocal = async () => {
          dispatched.push(runId);
          if (runId === "probe-offline") {
            throw new WorkerRunnerUnavailableError();
          }
          return await appendNativeRunnerReply("Recovered", Date.now());
        };
        return runWithModelFallback({
          cfg: turn.config,
          provider: turn.provider,
          model: turn.model,
          agentDir,
          fallbacksOverride: [],
          manifestPlugins: [],
          run: (_provider, _model, options) =>
            launcher.executeTurn(runIdentity(runId), { ...turn, ...options }, runLocal),
        });
      };
      using clock = vi.spyOn(Date, "now");
      clock.mockReturnValue(Date.now());
      await expect(run("probe-offline")).rejects.toThrow();
      if (disconnect === "before") {
        await expect(run("probe-retry")).resolves.toMatchObject({ outcome: "completed" });
        expect(dispatched).toEqual(["probe-retry"]);
      } else {
        await expect(run("probe-retry")).rejects.toMatchObject({ code: "MODEL_FALLBACK_SKIPPED" });
        expect(dispatched).toEqual(["probe-offline"]);
      }
    },
  );

  it.each([
    [false, new WorkerRunnerUnavailableError(), "The device runner is offline"],
    [true, new WorkerRunnerUnavailableError(), "The device runner is offline"],
    [true, new WorkerRunnerCapacityError(), "device worker capacity remained full"],
  ] as const)(
    "preserves placement state after a runner rejection (dispatched: %s)",
    async (dispatched, error, expectedMessage) => {
      await fx.seedActivePlacement();
      const startReconcile = vi.spyOn(fx.placements, "startReconcile");
      const reconcileWorkspace = vi.fn(fx.reconcileUnchangedLocalWorkspace);
      const environments = environmentForTunnel({
        startTunnel: vi.fn(async () => {
          if (!dispatched) {
            throw error;
          }
          return createRemoteExecTunnel({ reconcileWorkspace });
        }),
      });
      const { stopTunnel, destroy } = environments;
      const provider = createLauncher({ environments });
      const runLocal = vi.fn(async (): Promise<never> => {
        throw error;
      });

      const releaseUnstartedProbe = vi.fn();
      await expect(
        provider.executeTurn(
          runIdentity("run-failed"),
          { ...fx.turn("run-failed"), releaseUnstartedProbe },
          runLocal,
        ),
      ).rejects.toThrow(expectedMessage);
      expect(releaseUnstartedProbe).toHaveBeenCalledTimes(dispatched ? 0 : 1);
      if (error instanceof WorkerRunnerUnavailableError) {
        expect(error.providerDispatchStarted).toBe(dispatched ? undefined : false);
      }
      expect(runLocal).toHaveBeenCalledTimes(dispatched ? 1 : 0);
      expect(reconcileWorkspace).toHaveBeenCalledTimes(dispatched ? 2 : 0);
      expectPlacement({ state: "active", turnClaim: null });
      expect(await fx.placements.listPendingWorkspaceResultsAsync()).toEqual([]);
      expectUncalled(destroy, startReconcile, stopTunnel);
    },
  );

  it("keeps the device workspace after a failed save and saves it with the next turn", async () => {
    await fx.seedActivePlacement();
    const reconciliationError = new Error("workspace manifest memo exceeds its entry limit");
    const tunnel: WorkerTunnelHandle = {
      environmentId: fx.ENVIRONMENT_ID,
      ownerEpoch: fx.OWNER_EPOCH,
      runWorkspaceCommand: vi.fn(async () => success()),
      quiesceWorkspace: vi.fn(async () => ({
        assertActive: vi.fn(async () => {}),
        resume: vi.fn(async () => {}),
      })),
      syncWorkspace: vi.fn(),
      reconcileWorkspace: vi
        .fn<WorkerTunnelHandle["reconcileWorkspace"]>(async () => {
          throw reconciliationError;
        })
        .mockImplementationOnce(fx.reconcileUnchangedLocalWorkspace),
      stop: vi.fn(async () => {}),
    };
    const environments = strictEnvironment({
      get: vi.fn(fx.pairedDeviceEnvironment),
      startTunnel: vi.fn(async () => tunnel),
    });
    const active = activePlacement();
    const reconcileActivePlacement = vi.fn(async () => {
      expectPlacement({ state: "active", turnClaim: null });
      expect(await fx.placements.listPendingWorkspaceResultsAsync()).toEqual([]);
    });
    const provider = createLauncher({
      environments,
      reconcileActivePlacement,
    });

    await expect(
      executeTurn(provider, "run-remote-exec-reconcile-failure", async () => ({
        payloads: [{ text: "remote work completed" }],
        meta: {
          durationMs: 1,
          terminalReply: { disposition: "visible", text: "remote work completed" },
        },
      })),
    ).rejects.toMatchObject({
      message: `Cloud worker finished, but its workspace result could not be reconciled: ${reconciliationError.message}`,
    });

    expect(reconcileActivePlacement).toHaveBeenCalledWith(fx.ENVIRONMENT_ID);
    tunnel.reconcileWorkspace = vi.fn(fx.reconcileUnchangedLocalWorkspace);
    const nextRun = vi.fn(localResult);
    await executeTurn(provider, "run-after-failed-save", nextRun);
    expect(nextRun).toHaveBeenCalledOnce();
    expect(tunnel.reconcileWorkspace).toHaveBeenCalledTimes(2);
    expectPlacement({
      state: "active",
      generation: active.generation,
      environmentId: active.environmentId,
      turnClaim: null,
    });
    expect(await fx.placements.listPendingWorkspaceResultsAsync()).toEqual([]);
    expectUncalled(environments.destroy);
  });

  it("preserves a disconnected node-backed placement after failed paired-device execution for a fresh attempt", async () => {
    await fx.seedActivePlacement();
    const original = activePlacement();
    let connected = true;
    const quiesceWorkspace = vi.fn(async () => {
      if (!connected) {
        throw new WorkerTunnelOwnerDisconnectedError(
          "device worker node is not connected with the supervisor dialect",
        );
      }
      return { assertActive: vi.fn(async () => {}), resume: vi.fn(async () => {}) };
    });
    const reconcileWorkspace = vi.fn(fx.reconcileUnchangedLocalWorkspace);
    const tunnel: WorkerTunnelHandle = createRemoteExecTunnel({
      runWorkspaceCommand: vi.fn(async () => success()),
      quiesceWorkspace,
      syncWorkspace: vi.fn(),
      reconcileWorkspace,
    });
    const environment = {
      ...fx.attachedEnvironment(),
      providerId: "device",
      nodeDeviceId: "paired-node-1",
      sshEndpoint: null,
    };
    const environments = strictEnvironment({
      get: vi.fn(() => environment),
      startTunnel: vi.fn(async () => tunnel),
    });
    const reconcileActivePlacement = vi.fn(async () => {});
    const provider = createLauncher({
      environments,
      reconcileActivePlacement,
    });
    const executionFailure = "Codex paired execution device disconnected; start a fresh attempt";

    await expect(
      executeTurn(provider, "run-paired-device-disconnected", async () => {
        connected = false;
        throw new Error(executionFailure);
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining(
        `${executionFailure}\n\nWorkspace recovery also failed: device worker node is not connected`,
      ),
      cause: expect.any(Error),
    });

    expectPlacement({
      state: "active",
      generation: original.generation,
      environmentId: original.environmentId,
      activeOwnerEpoch: original.activeOwnerEpoch,
      workspaceBaseManifestRef: original.workspaceBaseManifestRef,
      turnClaim: null,
      terminalReason: null,
    });
    expect(await fx.placements.listPendingWorkspaceResultsAsync()).toEqual([]);
    expect(reconcileWorkspace).toHaveBeenCalledOnce();
    expectUncalled(reconcileActivePlacement);

    connected = true;
    await expect(
      executeTurn(provider, "run-paired-device-fresh-attempt", async () => ({
        payloads: [{ text: "fresh node attempt" }],
        meta: { durationMs: 1 },
      })),
    ).resolves.toMatchObject({ payloads: [{ text: "fresh node attempt" }] });

    expect(reconcileWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ baseManifestRef: original.workspaceBaseManifestRef }),
    );
    expectPlacement({ state: "active", turnClaim: null });
  });

  it("proves cooldown behavior through Gateway RPC and worker/provider boundaries", async () => {
    let serverMode: "success" | "rate-limit" = "success";
    let successRequests = 0;
    let rateLimitRequests = 0;
    const workspaceDir = path.join(fx.root, "workspace");
    const server = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((request, reply) => {
          request.resume();
          if (serverMode === "rate-limit") {
            rateLimitRequests += 1;
            reply.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
            reply.end(
              JSON.stringify({
                error: {
                  message: "synthetic loopback rate limit",
                  type: "rate_limit_error",
                  code: "rate_limit_exceeded",
                },
              }),
            );
            return;
          }
          successRequests += 1;
          const response = providerResponse({
            api: "openai-completions",
            model: "gpt-probe-fixture",
            id: "loopback-probe-response",
            messageId: "loopback-probe-message",
            text: "loopback provider started",
            calls: [],
          }).response;
          reply.writeHead(200, { "content-type": "text/event-stream" });
          void response.text().then((body) => reply.end(body));
        }),
    });
    const endpoint = `http://127.0.0.1:${server.claim.port}/v1`;
    const agentDirFor = (agentId: string) => probeProofAgentDir(fx.root, agentId);
    const configFor = (agentId: string, agentDir: string, profileId: string) =>
      createProbeProofConfig({
        agentId,
        agentDir,
        profileId,
        workspaceDir,
        sessionStorePath: fx.sessionTarget.storePath,
        endpoint,
      });
    let loopbackNode: Awaited<ReturnType<typeof startLoopbackProbeNode>> | undefined;
    let nodeTunnelManager: ReturnType<typeof createNodeWorkerTunnelManager> | undefined;
    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    let uninstallPlacement: (() => void) | undefined;
    let restoreGatewayEnv: (() => void) | undefined;
    try {
      await fx.seedActivePlacement();
      const nodeId = `probe-node-${randomUUID()}`;
      loopbackNode = await startLoopbackProbeNode(nodeId);
      const nodeEnvironment = {
        ...fx.attachedEnvironment(),
        nodeDeviceId: nodeId,
        sshEndpoint: null,
      };
      assert(nodeEnvironment.bootstrapReceipt);
      nodeTunnelManager = createNodeWorkerTunnelManager({
        gatewayDeviceId: "probe-proof-gateway",
        getEnvironment: (environmentId) =>
          environmentId === nodeEnvironment.environmentId ? nodeEnvironment : undefined,
        listEnvironments: () => [nodeEnvironment],
        getTransport: () => loopbackNode?.nodeWorkerSupervisorTransport,
        workspaceTransfer: createNodeWorkspaceTransfer(),
      });
      const reconcileActivePlacement = vi.fn(async () => {});
      let nodeDisconnected = false;
      const worker = createLauncher({
        reconcileActivePlacement,
        redispatchPlacement: async () => {
          if (!nodeDisconnected) {
            await fx.seedActivePlacement();
            const active = fx.placements.get(fx.SESSION_ID);
            if (active?.state !== "active") {
              throw new Error("expected active redispatched placement");
            }
            return active;
          }
          const unavailable = new WorkerRunnerUnavailableError();
          unavailable.providerDispatchStarted = false;
          throw unavailable;
        },
        environments: environmentForTunnel({
          get: vi.fn(() => nodeEnvironment),
          startTunnel: async ({ environmentId, ownerEpoch }) => {
            const tunnel = await nodeTunnelManager!.start({
              executionMode: "remote-exec",
              environmentId,
              ownerEpoch,
              deviceId: nodeId,
              sessionId: fx.SESSION_ID,
              expectedBuild: nodeEnvironment.bootstrapReceipt!,
            });
            if (!nodeDisconnected) {
              expect(
                await loopbackNode!.nodeWorkerSupervisorTransport.getCurrentNode(nodeId),
              ).toBeDefined();
              loopbackNode!.disconnect();
              expect(
                await loopbackNode!.nodeWorkerSupervisorTransport.getCurrentNode(nodeId),
              ).toBeUndefined();
              nodeDisconnected = true;
            }
            return { ...tunnel, reconcileWorkspace: fx.reconcileUnchangedLocalWorkspace };
          },
        }),
      });

      const gatewayEnv = captureEnv([
        "OPENCLAW_STATE_DIR",
        "OPENCLAW_CONFIG_PATH",
        "OPENCLAW_AGENT_DIR",
        "OPENCLAW_GATEWAY_TOKEN",
        "OPENCLAW_TEST_MINIMAL_GATEWAY",
        "OPENCLAW_SKIP_CHANNELS",
        "OPENCLAW_SKIP_GMAIL_WATCHER",
        "OPENCLAW_SKIP_CRON",
        "OPENCLAW_SKIP_CANVAS_HOST",
        "OPENCLAW_SKIP_BROWSER_CONTROL_SERVER",
        "OPENCLAW_SKIP_PROVIDERS",
        "OPENCLAW_DISABLE_BUNDLED_PLUGINS",
      ]);
      restoreGatewayEnv = () => gatewayEnv.restore();
      const stateDir = path.dirname(path.dirname(fx.database.path));
      const gatewayConfigPath = path.join(stateDir, "openclaw-gateway-proof.json");
      process.env.OPENCLAW_STATE_DIR = stateDir;
      process.env.OPENCLAW_CONFIG_PATH = gatewayConfigPath;
      delete process.env.OPENCLAW_AGENT_DIR;
      delete process.env.OPENCLAW_GATEWAY_TOKEN;
      delete process.env.OPENCLAW_TEST_MINIMAL_GATEWAY;
      process.env.OPENCLAW_SKIP_CHANNELS = "1";
      process.env.OPENCLAW_SKIP_GMAIL_WATCHER = "1";
      process.env.OPENCLAW_SKIP_CRON = "1";
      process.env.OPENCLAW_SKIP_CANVAS_HOST = "1";
      process.env.OPENCLAW_SKIP_BROWSER_CONTROL_SERVER = "1";
      process.env.OPENCLAW_SKIP_PROVIDERS = "1";
      process.env.OPENCLAW_DISABLE_BUNDLED_PLUGINS = "1";
      resetGatewayTestState();

      const preAgentDir = agentDirFor("main");
      const profileId = "openai:probe-proof";
      const preConfig = configFor("main", preAgentDir, profileId);
      const postAgentId = "postdispatch";
      const postAgentDir = agentDirFor(postAgentId);
      const gatewayConfig: OpenClawConfig = {
        ...preConfig,
        session: { store: fx.sessionTarget.storePath },
        agents: {
          ...preConfig.agents,
          ownership: "explicit",
          entries: {
            ...preConfig.agents?.entries,
            [postAgentId]: { agentDir: postAgentDir, workspace: workspaceDir },
          },
        },
      };
      await writeProbeProofCooldown({ root: fx.root, agentId: "main", profileId });
      await writeProbeProofCooldown({ root: fx.root, agentId: postAgentId, profileId });

      const token = `probe-gateway-${randomUUID()}`;
      gateway = await startGatewayWithClient({
        cfg: gatewayConfig,
        configPath: gatewayConfigPath,
        token,
        scopes: ["operator.admin", "operator.read", "operator.write"],
      });

      let workerFailure: unknown;
      let mainPlacementCalls = 0;
      let postPlacementCalls = 0;
      const expectRetry = process.env.OPENCLAW_EXPECT_PROBE_RETRY !== "false";
      uninstallPlacement = installSessionPlacementAdmissionProvider({
        assertCompactionSuccessorAllowed: () => {},
        resolveRuntimeOverride: async () => "openclaw",
        executeLocalTurn: async <T>(
          _claim: Parameters<SessionPlacementAdmissionProvider["executeLocalTurn"]>[0],
          runLocal: () => Promise<T>,
        ) => runLocal(),
        executeTurn: async (claim, _params, runLocal) => {
          if (claim.agentId === "main" && mainPlacementCalls++ === 0) {
            const runId = `gateway-pre-dispatch-${randomUUID()}`;
            try {
              await worker.executeTurn(
                runIdentity(runId),
                { ...fx.turn(runId), timeoutMs: 30_000 },
                localResult,
              );
            } catch (error) {
              workerFailure = error;
              throw error;
            }
            throw new Error("expected the worker launch to fail before handoff");
          }

          if (claim.agentId === postAgentId && postPlacementCalls++ === 0) {
            const requestsBefore = rateLimitRequests + successRequests;
            try {
              await runLocal();
            } catch {}
            await writeProbeProofCooldown({ root: fx.root, agentId: postAgentId, profileId });
            expect(rateLimitRequests + successRequests).toBeGreaterThan(requestsBefore);
            throw new SessionTranscriptWriterClaimReboundError();
          }

          return await runLocal();
        },
      });

      const gatewayTurn = async (agentId: string, sessionKey: string) => {
        const idempotencyKey = randomUUID();
        const accepted = await gateway!.client.request<{ runId?: string; status?: string }>(
          "agent",
          {
            agentId,
            sessionKey,
            message: "Reply with the loopback result.",
            deliver: false,
            idempotencyKey,
          },
        );
        expect(accepted.status).toBe("accepted");
        return await gateway!.client.request<{ status?: string; error?: unknown }>(
          "agent.wait",
          { runId: accepted.runId ?? idempotencyKey, timeoutMs: 30_000 },
          { timeoutMs: 35_000 },
        );
      };

      const mainSession = "agent:main:probe-proof-gateway";
      const failedGatewayTurn = await gatewayTurn("main", mainSession);
      expect(failedGatewayTurn.status).toBe("error");
      expect(workerFailure).toBeInstanceOf(WorkerRunnerUnavailableError);
      expect(reconcileActivePlacement).not.toHaveBeenCalled();
      expect(fx.placements.get(fx.SESSION_ID)).toMatchObject({ state: "active", turnClaim: null });
      expect(await fx.placements.listPendingWorkspaceResultsAsync()).toEqual([]);
      const dispatchStarted = (workerFailure as Error & { providerDispatchStarted?: boolean })
        .providerDispatchStarted;
      expect(dispatchStarted).toBe(expectRetry ? false : undefined);
      if (expectRetry) {
        const recovered = await gatewayTurn("main", mainSession);
        expect(recovered.status).toBe("ok");
        expect(mainPlacementCalls).toBe(2);
        expect(successRequests).toBe(1);
      } else {
        const throttled = await gatewayTurn("main", mainSession);
        expect(throttled.status).toBe("error");
        expect(mainPlacementCalls).toBe(1);
        expect(successRequests).toBe(0);
      }
      expect(nodeDisconnected).toBe(true);
      console.info(
        `[gateway-proof] rpc=agent/agent.wait pre-dispatch=WorkerRunnerUnavailableError transport=node-registry-websocket disconnected-before-handoff=true recovery=${expectRetry ? "ok" : "throttled"} provider_requests=${successRequests}`,
      );

      serverMode = "rate-limit";
      const postSession = `agent:${postAgentId}:probe-proof-gateway`;
      const requestsBeforePostDispatch = rateLimitRequests + successRequests;
      const postFailure = await gatewayTurn(postAgentId, postSession);
      expect(postFailure.status).toBe("error");
      expect(rateLimitRequests).toBeGreaterThan(0);
      expect(postPlacementCalls).toBe(1);
      const postFailureRequestCount =
        rateLimitRequests + successRequests - requestsBeforePostDispatch;
      const postRetry = await gatewayTurn(postAgentId, postSession);
      expect(postRetry.status).toBe("error");
      expect(postPlacementCalls).toBe(1);
      expect(rateLimitRequests + successRequests).toBe(
        requestsBeforePostDispatch + postFailureRequestCount,
      );
      console.info(
        `[gateway-proof] post-dispatch=loopback-429 then transcript-coordination retry=throttled provider_requests=${postFailureRequestCount} no-extra-request=true`,
      );
    } finally {
      if (gateway) {
        await disconnectGatewayClient(gateway.client);
        await gateway.server.close({ reason: "cooldown probe Gateway proof complete" });
      }
      uninstallPlacement?.();
      restoreGatewayEnv?.();
      if (nodeTunnelManager) {
        await nodeTunnelManager.stop(fx.ENVIRONMENT_ID, fx.OWNER_EPOCH, "provider-destroyed");
      }
      await loopbackNode?.close();
      server.listener.closeAllConnections();
      await server.releaseListener();
      await server.claim.release();
      await disposeAllSessionMcpRuntimes();
      await resetPreparedModelRuntimeSnapshotsForTest();
    }
  }, 120_000);
});
