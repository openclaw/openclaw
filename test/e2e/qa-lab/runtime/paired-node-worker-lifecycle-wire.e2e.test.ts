import fs from "node:fs/promises";
import { createServer } from "node:http";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { sha256HexPrefixCore } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { GatewayClient } from "openclaw/plugin-sdk/gateway-runtime";
import { redactSensitiveText } from "openclaw/plugin-sdk/logging-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import type { WorkerInferenceTerminalFrame } from "../../../../packages/gateway-protocol/src/schema/worker-inference.js";
import {
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../../../src/infra/kysely-sync.js";
import {
  NODE_WORKER_BUNDLE_INSTALL_COMMAND,
  NODE_WORKER_ENVIRONMENT_STOP_COMMAND,
  NODE_WORKER_SUPERVISOR_CANCEL_COMMAND,
  NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND,
  NODE_WORKER_WORKSPACE_RETAIN_COMMAND,
} from "../../../../src/infra/node-commands.js";
import { withOpenClawStateDatabaseReadOnly } from "../../../../src/state/openclaw-state-db-readonly.js";
import type { DB as StateDatabase } from "../../../../src/state/openclaw-state-db.generated.js";
import { createDeferred } from "../../../helpers/promise.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { runQaGatewayTestFixture } from "../../../helpers/qa-gateway-test-lifetime.js";
import { useAutoCleanupTempDirTracker } from "../../../helpers/temp-dir.js";
import { BASELINE_REPLY, PROOF_TIMEOUT_MS } from "./cloud-worker-midturn-loss-fixture.js";
import { startPairedNodeWorkerLifecycleProvider } from "./paired-node-worker-lifecycle-provider.js";
import {
  bundleInstallFrames,
  closeWireServer,
  connectWireClient,
  createPairedNodeWorkerHost,
  createPublishedWireWorkspace,
  createWireWorkspaceSettlementWaiter,
  startPairedNodeWorkerGateway,
  type PairedNodeWorkerHost,
  type PublishedWireWorkspace,
  type WireGateway,
  type WireNodeRead,
  wireMessageText,
} from "./paired-node-worker-wire-fixture.js";

const TEST_TIMEOUT_MS = PROOF_TIMEOUT_MS + 180_000;
const SESSION_PREFIX = "agent:qa:paired-node-worker-lifecycle";
const HOLD_A = "WIRE-HOLD-A";
const HOLD_B = "WIRE-HOLD-B";
const HOLD_REVOKED = "WIRE-HOLD-REVOKED";
const HOLD_UNCONFIRMED = "WIRE-HOLD-UNCONFIRMED";

type TurnResult = { runId?: string; status?: string; summary?: string };
type Placement = {
  activeOwnerEpoch?: number;
  environmentId?: string;
  generation?: number;
  recoveryError?: string;
  state?: string;
  workerBundleHash?: string;
};
type EnvironmentRead = {
  id: string;
  type: string;
  workerBundle?: WireNodeRead["workerBundle"];
  worker?: { state?: string; attachedSessionIds?: string[]; tunnelStatus?: string };
};

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function createSession(
  operator: GatewayClient,
  published: PublishedWireWorkspace,
  suffix: string,
): Promise<string> {
  const key = `${SESSION_PREFIX}:${suffix}`;
  await operator.request("sessions.create", {
    key,
    agentId: "qa",
    worktree: true,
    worktreeName: `paired-node-${suffix}`,
    worktreeBaseRef: "main",
    cwd: published.source,
  });
  return key;
}

async function dispatchNodeSession(
  gateway: WireGateway,
  key: string,
  nodeId: string,
): Promise<Placement> {
  const result = (await gateway.call(
    "sessions.dispatch",
    { key, deviceId: nodeId },
    { timeoutMs: PROOF_TIMEOUT_MS },
  )) as { placement?: Placement };
  expect(result.placement).toMatchObject({ state: "active" });
  return result.placement!;
}

async function startTurn(operator: GatewayClient, key: string, marker: string): Promise<string> {
  const runId = `${marker.toLowerCase()}-${Date.now()}`;
  const started = await operator.request<TurnResult>("chat.send", {
    sessionKey: key,
    message: `Reply exactly: ${marker}`,
    deliver: false,
    idempotencyKey: runId,
  });
  expect(started).toMatchObject({ runId, status: "started" });
  return runId;
}

async function waitForTurn(operator: GatewayClient, runId: string): Promise<TurnResult> {
  return await operator.request<TurnResult>(
    "agent.wait",
    { runId, timeoutMs: PROOF_TIMEOUT_MS },
    { timeoutMs: PROOF_TIMEOUT_MS + 5_000 },
  );
}

function hasMessage(messages: unknown[] | undefined, role: string, marker: string) {
  return (
    messages?.some(
      (message) =>
        (message as { role?: unknown }).role === role && wireMessageText(message).includes(marker),
    ) ?? false
  );
}

async function expectSuccessfulTurn(
  operator: GatewayClient,
  key: string,
  marker: string,
): Promise<void> {
  const runId = await startTurn(operator, key, marker);
  const completed = await waitForTurn(operator, runId);
  expect(
    completed,
    `turn ${marker}: ${redactSensitiveText(JSON.stringify(completed)).slice(0, 8_000)}`,
  ).toMatchObject({ status: "ok" });
  await vi.waitFor(
    async () => {
      const history = await operator.request<{ messages?: unknown[] }>("chat.history", {
        sessionKey: key,
        limit: 100,
      });
      expect(hasMessage(history.messages, "assistant", marker)).toBe(true);
    },
    { timeout: 30_000, interval: 100 },
  );
}

async function describePlacement(gateway: WireGateway, key: string): Promise<Placement> {
  const described = (await gateway.call("sessions.describe", { key })) as {
    session?: { placement?: Placement };
  };
  return described.session?.placement ?? {};
}

function readPlacementOwner(gateway: WireGateway, key: string) {
  return withOpenClawStateDatabaseReadOnly(
    ({ db }) =>
      executeSqliteQueryTakeFirstSync(
        db,
        getNodeSqliteKysely<StateDatabase>(db)
          .selectFrom("worker_session_placements as placement")
          .leftJoin(
            "worker_workspace_pending_results as pending",
            "pending.session_id",
            "placement.session_id",
          )
          .select([
            "placement.state",
            "placement.turn_claim_owner",
            "placement.turn_claim_id",
            "placement.turn_claim_run_id",
            "pending.claim_id as pending_claim_id",
            "pending.run_id as pending_run_id",
          ])
          .where("placement.session_key", "=", key),
      ),
    { env: gateway.runtimeEnv },
  );
}

function expectDrainingWithoutTurnExecution(gateway: WireGateway, key: string): void {
  const placement = readPlacementOwner(gateway, key);
  const claimId = placement?.turn_claim_id;
  // The interrupted-drain sweep may already own the workspace result, not a chat turn.
  const recoveryClaim = claimId?.startsWith("reclaim-") ? claimId : null;
  expect(placement).toMatchObject({
    state: "draining",
    turn_claim_owner: recoveryClaim ? "worker" : null,
    turn_claim_id: recoveryClaim,
    turn_claim_run_id: recoveryClaim,
    pending_claim_id: recoveryClaim,
    pending_run_id: recoveryClaim,
  });
}

async function readNode(
  operator: GatewayClient,
  nodeId: string,
): Promise<WireNodeRead | undefined> {
  const result = await operator.request<{ nodes?: WireNodeRead[] }>("node.list", {});
  return result.nodes?.find((node) => node.nodeId === nodeId);
}

async function waitForNodeDisconnected(operator: GatewayClient, nodeId: string): Promise<void> {
  await vi.waitFor(
    async () => expect(await readNode(operator, nodeId)).toMatchObject({ connected: false }),
    { timeout: 30_000, interval: 100 },
  );
}

async function readEnvironments(operator: GatewayClient): Promise<EnvironmentRead[]> {
  const result = await operator.request<{ environments?: EnvironmentRead[] }>(
    "environments.list",
    {},
  );
  return result.environments ?? [];
}

async function expectPublicBundleStatus(params: {
  operator: GatewayClient;
  gateway: WireGateway;
  host: PairedNodeWorkerHost;
  nodeId: string;
  phase: "before-loss" | "after-loss" | "after-repair";
  status: "installed" | "missing";
}): Promise<void> {
  await vi.waitFor(
    async () => {
      const node = await readNode(params.operator, params.nodeId);
      const environment = (await readEnvironments(params.operator)).find(
        (entry) => entry.id === `node:${params.nodeId}`,
      );
      const diagnostic = redactSensitiveText(
        JSON.stringify({
          phase: params.phase,
          expectedStatus: params.status,
          node: node?.workerBundle,
          environment: environment?.workerBundle,
          bundleInstalls: bundleInstallFrames(params.host).length,
          invokeErrors: params.host.invokeErrors.map(String),
          gatewayLogTail: params.gateway.logs().slice(-4_000),
        }),
      ).slice(0, 8_000);
      expect(node?.workerBundle?.status, diagnostic).toBe(params.status);
      expect(environment?.workerBundle?.status, diagnostic).toBe(params.status);
      for (const projection of [node?.workerBundle, environment?.workerBundle]) {
        expect(Object.keys(projection ?? {}).toSorted()).toEqual(
          params.status === "installed" ? ["status", "version"] : ["status"],
        );
      }
    },
    { timeout: 30_000, interval: 100 },
  );
}

function launchFrameForRun(host: PairedNodeWorkerHost, runId: string) {
  return host.frames.find((frame) => {
    if (frame.command !== NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND || !frame.paramsJSON) {
      return false;
    }
    const input = JSON.parse(frame.paramsJSON) as {
      descriptor?: { assignment?: { runId?: string } };
    };
    return input.descriptor?.assignment?.runId === runId;
  });
}

function requireLaunchId(host: PairedNodeWorkerHost, runId: string): string {
  const frame = launchFrameForRun(host, runId);
  if (!frame?.paramsJSON) {
    throw new Error(`node launch request missing for run ${runId}`);
  }
  const input = JSON.parse(frame.paramsJSON) as { launchId?: string };
  if (!input.launchId) {
    throw new Error(`node launch request omitted launch ID for run ${runId}`);
  }
  return input.launchId;
}

async function createWorkerCancellationGate(gatewayUrl: string) {
  const server = createServer();
  const sockets = new WebSocketServer({ server });
  const peers = new Set<{ upstream: WebSocket; downstream: WebSocket }>();
  let blockedRunId: string | undefined;
  sockets.on("connection", (downstream, request) => {
    const upstream = new WebSocket(new URL(request.url ?? "/", gatewayUrl));
    const peer = { upstream, downstream };
    peers.add(peer);
    const pending: RawData[] = [];
    downstream.on("message", (data) => {
      if (upstream.readyState === WebSocket.OPEN) {
        upstream.send(data);
      } else {
        pending.push(data);
      }
    });
    upstream.on("open", () => {
      for (const data of pending.splice(0)) {
        upstream.send(data);
      }
    });
    upstream.on("message", (data) => {
      const frame = JSON.parse(rawDataToString(data)) as WorkerInferenceTerminalFrame;
      if (
        frame.event === "worker.inference.terminal" &&
        frame.payload.runId === blockedRunId &&
        frame.payload.outcome.type === "error" &&
        frame.payload.outcome.reason === "cancelled"
      ) {
        return;
      }
      if (downstream.readyState === WebSocket.OPEN) {
        downstream.send(data);
      }
    });
    const close = () => {
      peers.delete(peer);
      upstream.terminate();
      downstream.terminate();
    };
    upstream.on("error", close);
    downstream.on("error", close);
    upstream.on("close", close);
    downstream.on("close", close);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("worker cancellation gate did not bind");
  }
  return {
    url: `ws://127.0.0.1:${address.port}`,
    block(runId: string) {
      blockedRunId = runId;
    },
    async close() {
      for (const peer of peers) {
        peer.upstream.terminate();
        peer.downstream.terminate();
      }
      await new Promise<void>((resolve) => {
        sockets.close(() => resolve());
      });
      await closeWireServer(server);
    },
  };
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

describe("paired node worker lifecycle wire", () => {
  const gatewayOwner = createQaGatewayChild();
  const settlement = createWireWorkspaceSettlementWaiter();
  let provider: Awaited<ReturnType<typeof startPairedNodeWorkerLifecycleProvider>>;
  let gateway: WireGateway;
  let operator: GatewayClient;

  // Each case owns its node, workspace and sessions; Gateway startup is not under test.
  beforeAll(async () => {
    provider = await startPairedNodeWorkerLifecycleProvider([
      HOLD_REVOKED,
      HOLD_UNCONFIRMED,
      HOLD_A,
      HOLD_B,
    ]);
    gateway = await startPairedNodeWorkerGateway({
      owner: gatewayOwner,
      providerBaseUrl: provider.baseUrl,
      useRepoCli: false,
    });
    operator = await connectWireClient({
      gateway,
      role: "operator",
      identity: null,
      onEvent: settlement.onEvent,
    });
    await operator.request("sessions.subscribe", {});
  });

  afterAll(async () => {
    provider?.releaseAll();
    const cleanup = await Promise.allSettled([
      operator?.stopAndWait({ timeoutMs: 2_000 }) ?? Promise.resolve(),
      stopQaGatewayFixture(gatewayOwner),
      provider?.stop() ?? Promise.resolve(),
    ]);
    const failures = cleanup.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length) {
      throw new AggregateError(failures, "paired node lifecycle Gateway cleanup failed");
    }
  });

  it(
    "resumes startup when the device reconnects during bundle installation",
    async (context) => {
      let host: PairedNodeWorkerHost | undefined;
      let published: PublishedWireWorkspace | undefined;
      let interrupted = false;
      await runQaGatewayTestFixture(
        context,
        async ({ createTempDir }) => {
          const root = createTempDir("paired-node-provisioning-reconnect-");
          published = await createPublishedWireWorkspace(root);
          host = await createPairedNodeWorkerHost({
            gateway,
            operator,
            root,
            beforeInvoke: async (frame, device) => {
              if (frame.command === NODE_WORKER_BUNDLE_INSTALL_COMMAND && !interrupted) {
                interrupted = true;
                await device.disconnect();
                await device.connect();
              }
            },
          });
          const key = await createSession(operator, published, "provisioning-reconnect");
          await dispatchNodeSession(gateway, key, host.identity.deviceId);
          expect(interrupted).toBe(true);
          expect(bundleInstallFrames(host)).toHaveLength(2);
        },
        async () => {
          await host?.stop();
        },
        async () => {
          if (published) {
            await closeWireServer(published.server);
          }
        },
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "negotiates legacy capability and reconnects the same device before worker execution",
    { timeout: TEST_TIMEOUT_MS },
    async (context) => {
      let published: PublishedWireWorkspace | undefined;
      let caseOperator: GatewayClient | undefined;
      let modernNode: PairedNodeWorkerHost | undefined;
      let legacyNode: PairedNodeWorkerHost | undefined;
      await runQaGatewayTestFixture(
        context,
        async ({ createTempDir, signal }) => {
          const root = createTempDir("openclaw-paired-node-worker-legacy-capability-");
          const caseSettlement = createWireWorkspaceSettlementWaiter();
          let legacyBundlePrewarm: unknown;
          try {
            published = await createPublishedWireWorkspace(root);
            caseOperator = await connectWireClient({
              gateway,
              role: "operator",
              identity: null,
              onEvent: (event) => {
                if (event.event === "sessions.changed" && isRecord(event.payload)) {
                  // Refresh the placement; an earlier embedded snapshot cannot prove settlement.
                  caseSettlement.onEvent({
                    event: event.event,
                    payload: { sessionKey: event.payload.sessionKey },
                  });
                }
              },
            });
            await caseOperator.request("sessions.subscribe", {});
            modernNode = await createPairedNodeWorkerHost({
              gateway,
              operator: caseOperator,
              root,
              label: "capability-modern",
              bundlePrewarm: true,
            });
            // Current supervisor, old capability declaration: negotiation, not an old binary upgrade.
            legacyNode = await createPairedNodeWorkerHost({
              gateway,
              operator: caseOperator,
              root,
              label: "capability-legacy",
              environmentSession: false,
              onInvoke: (frame) => {
                if (frame.command === NODE_WORKER_BUNDLE_INSTALL_COMMAND && frame.paramsJSON) {
                  legacyBundlePrewarm = (
                    JSON.parse(frame.paramsJSON) as { bundlePrewarm?: unknown }
                  ).bundlePrewarm;
                }
              },
            });
            const legacyDeviceId = legacyNode.identity.deviceId;
            expect(legacyDeviceId).not.toBe(modernNode.identity.deviceId);
            const attemptId = sha256HexPrefixCore(root, 16);
            const key = await createSession(
              caseOperator,
              published,
              `legacy-capability-${attemptId}`,
            );
            await dispatchNodeSession(gateway, key, legacyDeviceId);
            const unsupportedRunId = await startTurn(caseOperator, key, BASELINE_REPLY);
            await expect(waitForTurn(caseOperator, unsupportedRunId)).resolves.toMatchObject({
              status: "error",
              error: expect.stringMatching(
                /requires an update.*openclaw update.*reconnect.*openclaw node restart/su,
              ),
            });
            await legacyNode.waitForInvokes();
            expect(legacyNode.commands).not.toContain(NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND);
            await expect(gateway.call("sessions.describe", { key })).resolves.toMatchObject({
              session: { placement: { state: "active" } },
            });

            await legacyNode.disconnect();
            await legacyNode.connect({ environmentSession: true });
            expect(legacyNode.identity.deviceId).toBe(legacyDeviceId);
            const supportedRunId = await startTurn(caseOperator, key, BASELINE_REPLY);
            await expect(waitForTurn(caseOperator, supportedRunId)).resolves.toMatchObject({
              status: "ok",
            });
            await legacyNode.waitForInvokes();
            expect(legacyNode.invokeErrors).toEqual([]);
            expect(legacyNode.commands).toContain(NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND);
            expect(legacyBundlePrewarm).toBeUndefined();
            const history = await caseOperator.request<{ messages?: unknown[] }>("chat.history", {
              sessionKey: key,
              limit: 20,
            });
            expect(
              history.messages?.filter(
                (message) =>
                  isRecord(message) &&
                  message.role === "assistant" &&
                  wireMessageText(message).includes(BASELINE_REPLY),
              ),
            ).toHaveLength(1);
            await caseSettlement.wait(caseOperator, key, signal);
          } catch (error) {
            process.stderr.write(
              `Paired node legacy capability failed; Gateway log tail:\n${redactSensitiveText(gateway.logs().slice(-8_000))}\n`,
            );
            throw error;
          }
        },
        async () => {
          const cleanup = await Promise.allSettled([
            legacyNode?.stop() ?? Promise.resolve(),
            modernNode?.stop() ?? Promise.resolve(),
            caseOperator?.stopAndWait({ timeoutMs: 2_000 }) ?? Promise.resolve(),
            published ? closeWireServer(published.server) : Promise.resolve(),
          ]);
          const failures = cleanup.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : [],
          );
          if (failures.length === 1) {
            throw failures[0];
          }
          if (failures.length > 1) {
            throw new AggregateError(failures, "paired node legacy capability cleanup failed");
          }
        },
      );
    },
  );
  it(
    "fences revoked and unconfirmed turns before real node successor I/O",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const root = tempDirs.make("openclaw-paired-node-worker-turn-fence-");
      const published = await createPublishedWireWorkspace(root);
      const cancellationGate = await createWorkerCancellationGate(gateway.wsUrl);
      let workerNode: PairedNodeWorkerHost | undefined;
      let testFailure: unknown;
      let cleanupFailures: unknown[];
      let releaseStopAcknowledgement: (() => void) | undefined;
      try {
        workerNode = await createPairedNodeWorkerHost({
          gateway,
          operator,
          root,
          workerGatewayUrl: cancellationGate.url,
        });
        const nodeId = workerNode.identity.deviceId;

        const revokedKey = await createSession(operator, published, "revoked");
        await dispatchNodeSession(gateway, revokedKey, nodeId);
        const heldRunId = await startTurn(operator, revokedKey, HOLD_REVOKED);
        await vi.waitFor(() => expect(provider.hasHeld(HOLD_REVOKED)).toBe(true), {
          timeout: PROOF_TIMEOUT_MS,
          interval: 100,
        });
        const revokedRunId = await startTurn(operator, revokedKey, "WIRE-REVOKED-BEFORE-DISPATCH");
        await expect(
          operator.request("chat.abort", { sessionKey: revokedKey, runId: revokedRunId }),
        ).resolves.toMatchObject({ aborted: true });
        provider.release(HOLD_REVOKED);
        await expect(waitForTurn(operator, heldRunId)).resolves.toMatchObject({ status: "ok" });
        const revokedResult = await waitForTurn(operator, revokedRunId);
        expect(revokedResult.status).not.toBe("timeout");
        await workerNode.waitForInvokes();
        expect(launchFrameForRun(workerNode, revokedRunId)).toBeUndefined();

        const unconfirmedKey = await createSession(operator, published, "unconfirmed");
        const originalPlacement = await dispatchNodeSession(gateway, unconfirmedKey, nodeId);
        const unconfirmedRunId = await startTurn(operator, unconfirmedKey, HOLD_UNCONFIRMED);
        await vi.waitFor(() => expect(provider.hasHeld(HOLD_UNCONFIRMED)).toBe(true), {
          timeout: PROOF_TIMEOUT_MS,
          interval: 100,
        });
        const oldLaunchId = requireLaunchId(workerNode, unconfirmedRunId);
        const oldReceipt = await workerNode.supervisor.status(oldLaunchId);
        const oldPid = oldReceipt?.worker?.pid;
        if (oldReceipt?.state !== "running" || typeof oldPid !== "number") {
          throw new Error("held node worker did not expose its live child process");
        }
        expect(processIsAlive(oldPid)).toBe(true);

        // Lose both cancellation channels: the worker must remain unconfirmed
        // until the node's real environment stop proves physical cleanup.
        cancellationGate.block(unconfirmedRunId);
        const commandStart = workerNode.frames.length;
        const stopEntered = createDeferred();
        const stopCompleted = createDeferred();
        const stopAcknowledgement = createDeferred();
        releaseStopAcknowledgement = () => stopAcknowledgement.resolve();
        const originalStopEnvironment = workerNode.supervisor.stopEnvironment.bind(
          workerNode.supervisor,
        );
        vi.spyOn(workerNode.supervisor, "stopEnvironment").mockImplementation(async (identity) => {
          stopEntered.resolve();
          try {
            await originalStopEnvironment(identity);
            stopCompleted.resolve();
          } catch (error) {
            stopCompleted.reject(error);
            throw error;
          }
          await stopAcknowledgement.promise;
        });
        const originalCancel = workerNode.supervisor.cancel.bind(workerNode.supervisor);
        vi.spyOn(workerNode.supervisor, "cancel").mockImplementation(async (identity) => {
          if (identity.launchId === oldLaunchId) {
            throw new Error("synthetic node cancellation acknowledgement loss");
          }
          return await originalCancel(identity);
        });
        await expect(
          operator.request("chat.abort", {
            sessionKey: unconfirmedKey,
            runId: unconfirmedRunId,
          }),
        ).resolves.toMatchObject({ aborted: true });
        const unconfirmedResult = await waitForTurn(operator, unconfirmedRunId);
        expect(unconfirmedResult.status).not.toBe("timeout");
        await stopEntered.promise;
        await stopCompleted.promise;
        expect(processIsAlive(oldPid)).toBe(false);
        expectDrainingWithoutTurnExecution(gateway, unconfirmedKey);

        const launchCountBeforeSuccessor = workerNode.frames.filter(
          (frame) => frame.command === NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND,
        ).length;
        const fencedRunId = await startTurn(operator, unconfirmedKey, "WIRE-FENCED-DURING-STOP");
        await expect(
          operator.request("agent.wait", { runId: fencedRunId, timeoutMs: 0 }),
        ).resolves.toMatchObject({ status: "timeout" });
        expectDrainingWithoutTurnExecution(gateway, unconfirmedKey);
        expect(launchFrameForRun(workerNode, fencedRunId)).toBeUndefined();
        await expect(
          operator.request("chat.abort", { sessionKey: unconfirmedKey, runId: fencedRunId }),
        ).resolves.toMatchObject({ aborted: true });
        const fencedResult = await waitForTurn(operator, fencedRunId);
        expect(fencedResult.status).not.toBe("timeout");
        releaseStopAcknowledgement();
        releaseStopAcknowledgement = undefined;

        const stoppedPlacement = await vi.waitFor(
          async () => {
            const placement = await describePlacement(gateway, unconfirmedKey);
            expect(placement.state).toMatch(/^(failed|reclaimed)$/u);
            return placement;
          },
          { timeout: PROOF_TIMEOUT_MS, interval: 100 },
        );
        expect(readPlacementOwner(gateway, unconfirmedKey)).toMatchObject({
          state: stoppedPlacement.state,
          turn_claim_owner: null,
          turn_claim_id: null,
          turn_claim_run_id: null,
          pending_claim_id: null,
          pending_run_id: null,
        });
        // A successful background final save already completed reclaim. A failed drain
        // still needs explicit recovery before a replacement can use the session.
        if (stoppedPlacement.state === "failed") {
          if (typeof stoppedPlacement.generation !== "number") {
            throw new Error("failed placement omitted its recovery generation");
          }
          await expect(
            gateway.call(
              "sessions.reclaim",
              {
                key: unconfirmedKey,
                recoverToGateway: { expectedGeneration: stoppedPlacement.generation },
              },
              { timeoutMs: PROOF_TIMEOUT_MS },
            ),
          ).resolves.toMatchObject({ placement: { state: "local" } });
        }

        const replacementPlacement = await dispatchNodeSession(gateway, unconfirmedKey, nodeId);
        expect(replacementPlacement).toMatchObject({
          state: "active",
          environmentId: expect.any(String),
          activeOwnerEpoch: expect.any(Number),
        });
        expect(replacementPlacement.environmentId).not.toBe(originalPlacement.environmentId);

        const successorRunId = await startTurn(
          operator,
          unconfirmedKey,
          "WIRE-SUCCESSOR-AFTER-STOP",
        );
        const successorResult = waitForTurn(operator, successorRunId);
        await expect(successorResult).resolves.toMatchObject({
          status: "ok",
        });
        await workerNode.waitForInvokes();
        expect(
          workerNode.frames.filter(
            (frame) => frame.command === NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND,
          ),
        ).toHaveLength(launchCountBeforeSuccessor + 1);
        const lifecycleFrames = workerNode.frames.slice(commandStart);
        const cancelIndex = lifecycleFrames.findIndex(
          (frame) => frame.command === NODE_WORKER_SUPERVISOR_CANCEL_COMMAND,
        );
        const stopIndex = lifecycleFrames.findIndex(
          (frame) => frame.command === NODE_WORKER_ENVIRONMENT_STOP_COMMAND,
        );
        const successorFrame = launchFrameForRun(workerNode, successorRunId);
        const successorIndex = successorFrame ? lifecycleFrames.indexOf(successorFrame) : -1;
        expect({ cancelIndex, stopIndex, successorIndex }).toSatisfy(
          (indexes) =>
            indexes.cancelIndex >= 0 &&
            indexes.stopIndex > indexes.cancelIndex &&
            indexes.successorIndex > indexes.stopIndex,
        );
        expect(workerNode.invokeErrors).toEqual([]);
      } catch (error) {
        testFailure = error;
      } finally {
        releaseStopAcknowledgement?.();
        provider.release(HOLD_REVOKED);
        provider.release(HOLD_UNCONFIRMED);
        const cleanup = await Promise.allSettled([
          workerNode?.stop() ?? Promise.resolve(),
          cancellationGate.close(),
          closeWireServer(published.server),
        ]);
        cleanupFailures = cleanup.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        );
      }
      const failures = [...(testFailure ? [testFailure] : []), ...cleanupFailures];
      if (failures.length === 1) {
        throw failures[0];
      }
      if (failures.length > 1) {
        throw new AggregateError(failures, "paired node turn-fence proof failed");
      }
    },
  );

  it(
    "keeps local control usable across bundle loss, disconnect, capacity, and role removal",
    { timeout: TEST_TIMEOUT_MS },
    async ({ signal }) => {
      const root = tempDirs.make("openclaw-paired-node-worker-lifecycle-");
      const published = await createPublishedWireWorkspace(root);
      let workerNode: PairedNodeWorkerHost | undefined;
      let testFailure: { error: unknown } | undefined;
      let cleanupFailures: unknown[];
      try {
        workerNode = await createPairedNodeWorkerHost({
          gateway,
          operator,
          root,
          capacity: 2,
          bundlePrewarm: true,
          bundleRetention: true,
          bundleStatus: true,
        });
        const nodeId = workerNode.identity.deviceId;
        const retainHost = workerNode;
        const retainCommandCount = () =>
          retainHost.commands.filter((command) => command === NODE_WORKER_WORKSPACE_RETAIN_COMMAND)
            .length;
        const waitForNewRetainCommand = async (previousCount: number) => {
          await vi.waitFor(() => expect(retainCommandCount()).toBeGreaterThan(previousCount), {
            timeout: 30_000,
            interval: 100,
          });
          await retainHost.waitForInvokes();
          expect(retainHost.invokeErrors).toEqual([]);
        };
        const localKey = await createSession(operator, published, "local-control");
        const retainedKey = await createSession(operator, published, "retention");
        const retainedPlacement = await dispatchNodeSession(gateway, retainedKey, nodeId);
        const bundleHash = retainedPlacement.workerBundleHash;
        expect(bundleHash).toMatch(/^[a-f0-9]{64}$/u);

        // Local and node-placed sessions share the Gateway without sharing failure state.
        await expectSuccessfulTurn(operator, retainedKey, "WIRE-NODE-BASELINE");
        await settlement.wait(operator, retainedKey, signal);
        await expectSuccessfulTurn(operator, localKey, "WIRE-LOCAL-BASELINE");

        // Stop-and-continue moves reconcile the source before returning local, never pass through
        // reclaimed, and the same session can dispatch back to its paired node afterward.
        const sourcePlacement = await describePlacement(gateway, retainedKey);
        expect(sourcePlacement).toMatchObject({
          state: "active",
          environmentId: retainedPlacement.environmentId,
          generation: expect.any(Number),
          activeOwnerEpoch: expect.any(Number),
        });
        if (
          typeof sourcePlacement.generation !== "number" ||
          typeof sourcePlacement.environmentId !== "string" ||
          typeof sourcePlacement.activeOwnerEpoch !== "number"
        ) {
          throw new Error("active placement did not expose exact move source facts");
        }
        const movedLocal = (await gateway.call(
          "sessions.move",
          {
            key: retainedKey,
            expected: {
              generation: sourcePlacement.generation,
              environmentId: sourcePlacement.environmentId,
              ownerEpoch: sourcePlacement.activeOwnerEpoch,
            },
            target: { kind: "gateway" },
          },
          { timeoutMs: PROOF_TIMEOUT_MS },
        )) as { placement?: Placement };
        expect(movedLocal.placement).toMatchObject({ state: "local" });
        // Session displays may lag the move; its committed owner must already be local.
        expect(readPlacementOwner(gateway, retainedKey)).toMatchObject({
          state: "local",
          turn_claim_owner: null,
          turn_claim_run_id: null,
        });
        await workerNode.waitForInvokes();
        expect(
          workerNode.frames
            .filter((frame) => frame.command === NODE_WORKER_ENVIRONMENT_STOP_COMMAND)
            .map((frame) => JSON.parse(frame.paramsJSON!)),
        ).toContainEqual(
          expect.objectContaining({
            environmentId: sourcePlacement.environmentId,
            ownerEpoch: sourcePlacement.activeOwnerEpoch,
          }),
        );
        await expectSuccessfulTurn(operator, retainedKey, "WIRE-MOVED-LOCAL");
        await dispatchNodeSession(gateway, retainedKey, nodeId);
        await expectSuccessfulTurn(operator, retainedKey, "WIRE-MOVED-BACK");
        await settlement.wait(operator, retainedKey, signal);

        // Bundle maintenance reports only the public status/version projection and repairs loss.
        const expectBundle = (
          phase: "before-loss" | "after-loss" | "after-repair",
          status: "installed" | "missing",
        ) =>
          expectPublicBundleStatus({ operator, gateway, host: retainHost, nodeId, phase, status });
        await expectBundle("before-loss", "installed");
        const installedBundle = await workerNode.installedBundleDirectory(bundleHash!);
        const installCountBeforeLoss = bundleInstallFrames(workerNode).length;
        await fs.rm(installedBundle, { recursive: true, force: true });
        await workerNode.disconnect();
        await waitForNodeDisconnected(operator, nodeId);
        const retainCountBeforeReconnect = retainCommandCount();
        await workerNode.connect();
        await waitForNewRetainCommand(retainCountBeforeReconnect);
        await expectBundle("after-loss", "missing");
        await expectSuccessfulTurn(operator, localKey, "WIRE-LOCAL-AFTER-LOSS");

        const repairedKey = await createSession(operator, published, "reinstalled");
        const retainCountBeforeRepair = retainCommandCount();
        await dispatchNodeSession(gateway, repairedKey, nodeId);
        await vi.waitFor(
          () => expect(bundleInstallFrames(workerNode!).length).toBe(installCountBeforeLoss + 1),
          { timeout: 30_000, interval: 100 },
        );
        await waitForNewRetainCommand(retainCountBeforeRepair);
        await expectBundle("after-repair", "installed");

        // An offline runner fails before handoff, leaves the active placement retryable, and
        // does not terminalize the independent local session.
        await workerNode.disconnect();
        await waitForNodeDisconnected(operator, nodeId);
        const offlineRunId = await startTurn(operator, repairedKey, "WIRE-OFFLINE-ATTEMPT");
        const offline = await waitForTurn(operator, offlineRunId);
        expect(offline).toMatchObject({
          status: "error",
          error:
            "⚠️ The device runner is offline. Reconnect it, retry later, or bring the session back to this gateway.",
        });
        expect(launchFrameForRun(workerNode, offlineRunId)).toBeUndefined();
        expect(await describePlacement(gateway, repairedKey)).toMatchObject({ state: "active" });
        await expectSuccessfulTurn(operator, localKey, "WIRE-LOCAL-AFTER-OFFLINE");
        await workerNode.connect();
        await expectSuccessfulTurn(operator, repairedKey, "WIRE-OFFLINE-RETRY");
        await settlement.wait(operator, repairedKey, signal);
        await workerNode.waitForWorkersIdle();

        // Two nonterminal real worker children consume both physical slots. The third turn
        // records a bounded capacity failure at the public RPC/history/placement boundaries.
        const holdAKey = await createSession(operator, published, "capacity-a");
        const holdBKey = await createSession(operator, published, "capacity-b");
        const capacityKey = await createSession(operator, published, "capacity-c");
        await dispatchNodeSession(gateway, holdAKey, nodeId);
        await dispatchNodeSession(gateway, holdBKey, nodeId);
        await dispatchNodeSession(gateway, capacityKey, nodeId);
        const holdARunId = await startTurn(operator, holdAKey, HOLD_A);
        const holdBRunId = await startTurn(operator, holdBKey, HOLD_B);
        await vi.waitFor(
          () => {
            expect(provider.hasHeld(HOLD_A)).toBe(true);
            expect(provider.hasHeld(HOLD_B)).toBe(true);
          },
          { timeout: 30_000, interval: 100 },
        );
        const capacityRunId = await startTurn(operator, capacityKey, "WIRE-CAPACITY-ATTEMPT");
        const capacity = await waitForTurn(operator, capacityRunId);
        expect(capacity.status).not.toBe("ok");
        expect(`${capacity.summary ?? ""} ${JSON.stringify(capacity)}`).toMatch(/capacity/iu);
        expect(await describePlacement(gateway, capacityKey)).toMatchObject({ state: "active" });
        await vi.waitFor(
          async () => {
            const history = await operator!.request<{ messages?: unknown[] }>("chat.history", {
              sessionKey: capacityKey,
              limit: 100,
            });
            expect(hasMessage(history.messages, "user", "WIRE-CAPACITY-ATTEMPT")).toBe(true);
            expect(hasMessage(history.messages, "assistant", "WIRE-CAPACITY-ATTEMPT")).toBe(false);
          },
          { timeout: 30_000, interval: 100 },
        );
        await expectSuccessfulTurn(operator, localKey, "WIRE-LOCAL-AT-CAPACITY");
        provider.release(HOLD_A);
        await expect(waitForTurn(operator, holdARunId)).resolves.toMatchObject({ status: "ok" });
        await settlement.wait(operator, holdAKey, signal);
        await expectSuccessfulTurn(operator, capacityKey, "WIRE-CAPACITY-RETRY");
        await settlement.wait(operator, capacityKey, signal);
        provider.release(HOLD_B);
        await expect(waitForTurn(operator, holdBRunId)).resolves.toMatchObject({ status: "ok" });
        await settlement.wait(operator, holdBKey, signal);

        // Revocation fences placement before responding but cannot prove remote extinction.
        // Keep the exact attachment pending cleanup rather than invent a terminal environment.
        const removalKey = await createSession(operator, published, "role-removal");
        const removalPlacement = await dispatchNodeSession(gateway, removalKey, nodeId);
        const removalEnvironment = (await readEnvironments(operator)).find(
          (entry) => entry.id === removalPlacement.environmentId,
        );
        const attachedSessionIds = removalEnvironment?.worker?.attachedSessionIds;
        if (
          !removalPlacement.environmentId ||
          typeof removalPlacement.activeOwnerEpoch !== "number" ||
          attachedSessionIds?.length !== 1
        ) {
          throw new Error("role-removal placement did not expose exact ownership");
        }
        const removalEnvironmentId = removalPlacement.environmentId;
        expect(workerNode.client).toBeTruthy();
        await expect(operator.request("node.pair.remove", { nodeId })).resolves.toMatchObject({
          nodeId,
        });
        const removedEnvironment = (await readEnvironments(operator)).find(
          (entry) => entry.id === removalPlacement.environmentId,
        );
        expect(removedEnvironment?.worker).toMatchObject({
          state: "attached",
          attachedSessionIds,
          tunnelStatus: "stopped",
        });
        withOpenClawStateDatabaseReadOnly(
          ({ db }) => {
            const query = getNodeSqliteKysely<StateDatabase>(db);
            expect(
              executeSqliteQueryTakeFirstSync(
                db,
                query
                  .selectFrom("worker_environments")
                  .select([
                    "owner_epoch",
                    "attached_session_ids_json",
                    "destroy_requested_at_ms",
                    "teardown_terminal_state",
                    "last_error",
                  ])
                  .where("environment_id", "=", removalEnvironmentId),
              ),
            ).toMatchObject({
              owner_epoch: removalPlacement.activeOwnerEpoch,
              attached_session_ids_json: JSON.stringify(attachedSessionIds),
              destroy_requested_at_ms: expect.any(Number),
              teardown_terminal_state: "failed",
              last_error: "Worker provider no longer recognizes the lease",
            });
            expect(
              executeSqliteQueryTakeFirstSync(
                db,
                query
                  .selectFrom("worker_environment_credentials")
                  .select("environment_id")
                  .where("environment_id", "=", removalEnvironmentId),
              ),
            ).toBeUndefined();
          },
          { env: gateway.runtimeEnv },
        );
        expect(await describePlacement(gateway, removalKey)).toMatchObject({
          state: "failed",
          recoveryError: expect.stringContaining("Worker provider no longer recognizes the lease"),
        });
        await expect(workerNode.publishInventory()).rejects.toBeTruthy();
        await vi.waitFor(
          async () => {
            const node = await readNode(operator!, nodeId);
            expect(node?.connected).not.toBe(true);
          },
          { timeout: 30_000, interval: 100 },
        );
        await expectSuccessfulTurn(operator, localKey, "WIRE-LOCAL-AFTER-REMOVAL");
        await workerNode.waitForInvokes();
        expect(workerNode.invokeErrors).toEqual([]);
      } catch (error) {
        testFailure = { error };
        process.stderr.write(
          `Paired node worker lifecycle failed; Gateway log tail:\n${redactSensitiveText(gateway?.logs().slice(-8_000) ?? "Gateway did not start")}\n`,
        );
      } finally {
        provider.releaseAll();
        const cleanup = await Promise.allSettled([
          workerNode?.stop() ?? Promise.resolve(),
          closeWireServer(published.server),
        ]);
        cleanupFailures = cleanup.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        );
      }
      const failures = [...(testFailure ? [testFailure.error] : []), ...cleanupFailures];
      if (failures.length === 1) {
        throw failures[0];
      }
      if (failures.length > 1) {
        throw new AggregateError(failures, "paired node worker lifecycle test failed");
      }
    },
  );
});
