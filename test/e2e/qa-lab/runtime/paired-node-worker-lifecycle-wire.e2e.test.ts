import fs from "node:fs/promises";
import { sha256HexPrefixCore } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { GatewayClient } from "openclaw/plugin-sdk/gateway-runtime";
import { redactSensitiveText } from "openclaw/plugin-sdk/logging-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import {
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../../../src/infra/kysely-sync.js";
import {
  NODE_WORKER_BUNDLE_INSTALL_COMMAND,
  NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND,
  NODE_WORKER_WORKSPACE_RETAIN_COMMAND,
} from "../../../../src/infra/node-commands.js";
import { withOpenClawStateDatabaseReadOnly } from "../../../../src/state/openclaw-state-db-readonly.js";
import type { DB as StateDatabase } from "../../../../src/state/openclaw-state-db.generated.js";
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

describe("paired node worker lifecycle wire", () => {
  const gatewayOwner = createQaGatewayChild();
  const settlement = createWireWorkspaceSettlementWaiter();
  let provider: Awaited<ReturnType<typeof startPairedNodeWorkerLifecycleProvider>>;
  let gateway: WireGateway;
  let operator: GatewayClient;

  beforeAll(async () => {
    provider = await startPairedNodeWorkerLifecycleProvider([]);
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
    "runs Gateway-owned turns on a node without the worker environment session across reconnect",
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
            const legacyRunId = await startTurn(caseOperator, key, BASELINE_REPLY);
            await expect(waitForTurn(caseOperator, legacyRunId)).resolves.toMatchObject({
              status: "ok",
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
            expect(legacyNode.commands).not.toContain(NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND);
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
            ).toHaveLength(2);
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
    "keeps local control usable across bundle loss, disconnect, and role removal",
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

        await expectSuccessfulTurn(operator, retainedKey, "WIRE-NODE-BASELINE");
        await settlement.wait(operator, retainedKey, signal);
        await expectSuccessfulTurn(operator, localKey, "WIRE-LOCAL-BASELINE");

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
        expect(readPlacementOwner(gateway, retainedKey)).toMatchObject({
          state: "local",
          turn_claim_owner: null,
          turn_claim_run_id: null,
        });
        await workerNode.waitForInvokes();
        expect(workerNode.commands).not.toContain(NODE_WORKER_SUPERVISOR_LAUNCH_COMMAND);
        await expectSuccessfulTurn(operator, retainedKey, "WIRE-MOVED-LOCAL");
        await dispatchNodeSession(gateway, retainedKey, nodeId);
        await expectSuccessfulTurn(operator, retainedKey, "WIRE-MOVED-BACK");
        await settlement.wait(operator, retainedKey, signal);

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

        await workerNode.disconnect();
        await waitForNodeDisconnected(operator, nodeId);
        const offlineRunId = await startTurn(operator, repairedKey, "WIRE-OFFLINE-ATTEMPT");
        const offline = await waitForTurn(operator, offlineRunId);
        expect(offline).toMatchObject({
          status: "error",
          error:
            "⚠️ The device runner is offline. Reconnect it, retry later, or bring the session back to this gateway.",
        });
        expect(await describePlacement(gateway, repairedKey)).toMatchObject({ state: "active" });
        await expectSuccessfulTurn(operator, localKey, "WIRE-LOCAL-AFTER-OFFLINE");
        await workerNode.connect();
        await expectSuccessfulTurn(operator, repairedKey, "WIRE-OFFLINE-RETRY");
        await settlement.wait(operator, repairedKey, signal);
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
