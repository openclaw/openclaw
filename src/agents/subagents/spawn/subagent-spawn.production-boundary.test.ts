// oxfmt-ignore
import { installSpawnBoundaryFixture } from "./subagent-spawn.production-boundary.fixture.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it } from "vitest";
import { createDeferred, withinTest } from "../../../../test/helpers/promise.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { readAgentRuntimeExecutionLineage } from "../../../gateway/agent-runtime-execution-lineage.js";
import { dispatchGatewayMethodInProcess } from "../../../gateway/server-plugin-in-process-dispatch.js";
import { createSyntheticPluginRuntimeClient } from "../../../gateway/server-plugin-runtime-client.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../../../infra/agent-run-registry.js";
import { withTimeout } from "../../../infra/fs-safe.js";
import { withPluginRuntimeGatewayRequestScope } from "../../../plugins/runtime/gateway-request-scope.js";
import { enqueueCommandInLane } from "../../../process/command-queue.js";
import {
  getRpcSource,
  getRpcSourceIdentity,
} from "../../../sessions/session-controller.rpc-sources.js";
import {
  createOperationalRunInstanceRef,
  getAdmittedRunDelegatedAuthority,
  resolveAdmittedRunActiveAssertion,
  resolvePreparedRunAdmission,
} from "../../admitted-run-context.js";
import { resolveGlobalLane } from "../../embedded-agent-runner/lanes.js";
import { createLaneControllerFixture } from "../../embedded-agent-runner/run/lane-controller.test-support.js";
import { assertAgentHarnessExecutionEnvironment } from "../../harness/execution-environment.js";
import type { AgentHarness } from "../../harness/types.js";
import { registerNativePluginListCases } from "../../plugin-native-subagent.list.test-support.js";
import { getPreparedModelRuntimeMocks } from "../../prepared-model-runtime.test-harness.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../tools/gateway-caller-context.js";
import { callInProcessGatewayTool } from "../../tools/in-process-gateway.js";
import { callSessionsSendGateway } from "../../tools/sessions-send-tool.delivery.js";
import { createSessionsSendTool } from "../../tools/sessions-send-tool.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { resolveSubagentSessionStatus } from "../registry/subagent-session-metrics.js";
import {
  prepareSubagentTaskLaunch,
  resolveSubagentTaskExecution,
} from "../registry/subagent-task-capacity.js";
import {
  activateSwarmRun,
  closeSwarmScheduler,
  holdQueuedSwarmRun,
  releaseSwarmRun,
  reserveSwarmRun,
} from "../swarm/swarm-scheduler.js";
import { cleanupProvisionalSession } from "./subagent-spawn-cleanup.js";
import { callSubagentGateway } from "./subagent-spawn-gateway.js";
import { registerAccessRequestSpawnCases } from "./subagent-spawn.access-request.test-support.js";
import { registerAccessStateSpawnCases } from "./subagent-spawn.access-state.test-support.js";
import { materializeSessionProjection } from "./subagent-spawn.boundary-run.test-support.js";
import { registerCollectorResultSpawnCases } from "./subagent-spawn.collector-results.test-support.js";
import { registerGuestSpawnCases } from "./subagent-spawn.guest.test-support.js";
import { registerParticipantSpawnCases } from "./subagent-spawn.participants.test-support.js";
import { registerNativePluginSpawnCases } from "./subagent-spawn.plugin-native.test-support.js";
import { readBoundExecutionState } from "./subagent-spawn.production-boundary.diagnostics.test-support.js";
import {
  createBoundSpawnInvocation,
  createSpawnBoundaryParent,
  createSpawnOperatorSource,
  holdSpawnCapacity,
  prepareIsolatedChildAdmissionProof,
} from "./subagent-spawn.production-boundary.test-support.js";
import { registerRequestCustodySpawnCases } from "./subagent-spawn.request-custody.test-support.js";
import { registerYieldedRequesterBatchCase } from "./subagent-spawn.requester-yield.test-support.js";
import { registerOperatorSpawnRollbackCases } from "./subagent-spawn.rollback.test-support.js";
import { registerTalkSpawnCases } from "./subagent-spawn.talk.test-support.js";
import { throwBoundFailures } from "./subagent-spawn.test-helpers.js";
import { registerToolUsageRankingSpawnCase } from "./subagent-spawn.tool-usage-ranking.test-support.js";
import { registerManagedWorktreeSpawnCases } from "./subagent-spawn.worktree.test-support.js";

async function collectFailures(failures: unknown[], ...actions: (() => unknown)[]) {
  for (const action of actions) {
    try {
      await action();
    } catch (error) {
      failures.push(error);
    }
  }
}

registerNativePluginListCases();

describe("recursive spawn production boundary", () => {
  const boundSpawnFixture = installSpawnBoundaryFixture();
  const {
    createBoundParent,
    createBoundGateway,
    closeBoundGateway,
    runEmbeddedAgent,
    waitForEmbeddedRun,
    holdModelRun,
    readSession,
    parentSessionKey,
    parentRunId,
  } = boundSpawnFixture;

  it.each([
    ["owner", "456", true],
    ["guest", "789", false],
  ] as const)(
    "fences remembered native consent for a child spawned by a channel %s",
    async (_sender, senderId, owner) => {
      const runtimeConfig = boundSpawnFixture.config();
      await boundSpawnFixture.configure(
        {
          ...runtimeConfig,
          commands: { ownerAllowFrom: ["telegram:456"] },
          agents: {
            ...runtimeConfig.agents,
            entries: { main: { nativeRuntimeConsent: ["native-fixture"] } },
          },
        },
        false,
      );
      const bound = await createSpawnBoundaryParent({
        stateDir: boundSpawnFixture.stateDir(),
        parentSessionKey,
        parentRunId,
        requesterOrigin: { sessionKey: parentSessionKey, messageProvider: "telegram", senderId },
      });
      const { runtime } = await createBoundGateway(bound);
      const harness: AgentHarness = {
        id: "native-fixture",
        label: "Native fixture",
        executionEnvironment: "host-only",
        supports: () => ({ supported: true }),
        runAttempt: async () => {
          throw new Error("unused");
        },
      };
      let consented: boolean | undefined;
      const modelRun = holdModelRun(bound, "child complete", async (params) => {
        consented = (await assertAgentHarnessExecutionEnvironment(harness, params)).consented;
        const admitted = await resolvePreparedRunAdmission({
          runId: params.runId,
          runtimeKind: "embedded",
          admittedRunContext: params.admittedRunContext,
          preparedRunAdmission: params.preparedRunAdmission,
        });
        const active = expectDefined(resolveAdmittedRunActiveAssertion(admitted), "active child");
        active();
      });
      let childRunId: string | undefined;
      const failures: unknown[] = [];
      try {
        const result = await createBoundSpawnInvocation(
          bound,
          { context: "isolated" },
          undefined,
          true,
        )();
        const details = result.details as { childSessionKey: string; runId: string };
        childRunId = details.runId;
        await waitForEmbeddedRun(bound, details.runId, modelRun.started);
        expect(runEmbeddedAgent.mock.calls[0]?.[0]).toMatchObject({ senderIsOwner: owner });
        expect(consented).toBe(owner);
      } catch (error) {
        failures.push(error);
      } finally {
        modelRun.finish();
        failures.push(...(await closeBoundGateway(bound, runtime, childRunId)));
        throwBoundFailures(failures);
      }
    },
  );

  registerNativePluginSpawnCases(boundSpawnFixture);
  registerCollectorResultSpawnCases(boundSpawnFixture);
  registerRequestCustodySpawnCases(boundSpawnFixture);
  registerGuestSpawnCases(boundSpawnFixture);
  registerManagedWorktreeSpawnCases({
    ...boundSpawnFixture,
    settleRegistry: () => boundSpawnFixture.settleRootWork(true),
  });
  registerParticipantSpawnCases(boundSpawnFixture);
  registerYieldedRequesterBatchCase(boundSpawnFixture);
  registerOperatorSpawnRollbackCases(boundSpawnFixture);
  registerToolUsageRankingSpawnCase(boundSpawnFixture);

  registerAccessStateSpawnCases(boundSpawnFixture);
  registerAccessRequestSpawnCases(boundSpawnFixture);
  registerTalkSpawnCases(boundSpawnFixture);

  it.for(["registry", "pinned"] as const)(
    "queues a zero-wait native child followup in the sender's task through Gateway admission (%s)",
    async (route, { signal }) => {
      await boundSpawnFixture.configure((cfg) => ({
        ...cfg,
        agents: {
          ...cfg.agents,
          defaults: { ...cfg.agents?.defaults, subagents: { maxConcurrentPerTask: 1 } },
        },
      }));
      const bound = await createBoundParent();
      const { context, runtime } = await createBoundGateway(bound);
      const childKey = "agent:main:subagent:kept-child";
      const sessionId = "kept-session";
      const runId = "followup-run";
      const root = {
        sessionKey: "agent:main:main",
        operationalRunInstance: createOperationalRunInstanceRef("source"),
      };
      using launch = prepareSubagentTaskLaunch(1, root.sessionKey, root);
      launch?.bind(parentRunId, parentSessionKey, "parent-session");
      const owner = expectDefined(
        resolveSubagentTaskExecution(
          bound.admission.operationalRunInstance,
          parentSessionKey,
          "parent-session",
        ),
        "task owner",
      );
      const caller = createAdmittedGatewayToolCallerIdentity({
        admittedRunContext: bound.admitted,
        agentId: "main",
        sessionKey: parentSessionKey,
      });
      const admitted = createDeferred();
      const decision = createDeferred<"started" | "queued">();
      let started = 0;
      let staged = false;
      let dispatches = 0;
      const budget = () =>
        resolveSubagentTaskExecution(createOperationalRunInstanceRef(runId), childKey, sessionId)
          ?.capacity;
      const model = holdModelRun(bound, "child finished", async (params) => {
        await admitted.promise;
        const { controller } = createLaneControllerFixture(
          { ...params, sessionFile: sessionId, sessionPersistence: "detached" },
          { globalLane: resolveGlobalLane(params.lane, params), configureRuntime: false },
        );
        await controller.enqueueGlobal(
          async () => {
            started++;
            decision.resolve("started");
            return { meta: { durationMs: 1 } };
          },
          { onQueued: () => decision.resolve("queued") },
        );
      });
      const failures: unknown[] = [];
      try {
        await upsertSessionEntryCore(
          { storePath: bound.storePath, sessionKey: childKey },
          {
            sessionId,
            spawnedBy: parentSessionKey,
            parentSessionKey,
            spawnedBySessionId: "parent-session",
            parentSessionId: "parent-session",
            parentSessionLifecycleRevision: readSession(bound)?.lifecycleRevision,
            spawnDepth: 2,
            completionOwnerSessionKey: parentSessionKey,
          },
        );
        await materializeSessionProjection(bound, context);
        const tool = createSessionsSendTool({
          agentSessionKey: parentSessionKey,
          agentSessionId: "parent-session",
          ...(route === "pinned"
            ? {
                expectedTargetSessionId: sessionId,
                expectedTargetStorePath: bound.storePath,
                completionOwner: "caller" as const,
              }
            : { requesterTurnRunId: parentRunId }),
          config: bound.cfg,
          idempotencyKey: runId,
          callGateway: (request) => {
            if (request.method === "agent") {
              dispatches++;
              staged = budget() === owner.capacity;
            }
            return callSessionsSendGateway(request);
          },
        });
        await enqueueCommandInLane(
          owner.lane,
          async () => {
            const send = (timeoutSeconds: number) =>
              withPluginRuntimeGatewayRequestScope({ context, isWebchatConnect: () => false }, () =>
                withGatewayToolCallerIdentity(caller, () =>
                  tool.execute("followup", {
                    message: "continue",
                    sessionKey: childKey,
                    mode: "followup",
                    timeoutSeconds,
                  }),
                ),
              );
            if (route === "registry") {
              expect((await send(2)).details).toMatchObject({
                status: "forbidden",
                error: expect.stringContaining("timeoutSeconds: 0"),
              });
              expect(dispatches).toBe(0);
              expect(budget()).toBeUndefined();
            }
            const result = await send(0);
            admitted.resolve();
            const details = result.details;
            if (details && typeof details === "object" && "error" in details) {
              throw new Error(String(details.error));
            }
            expect(details).toMatchObject({
              status: "accepted",
              targetDisposition: "queued",
              runId,
              delivery: { status: route === "registry" ? "pending" : "skipped" },
            });
            if (route === "registry") {
              expect(subagentRuns.get(runId)).toMatchObject({
                childSessionKey: childKey,
                requesterTurnRunId: parentRunId,
                controllerSessionKey: parentSessionKey,
              });
              expect(budget() === owner.capacity).toBe(true);
            } else {
              expect(subagentRuns.has(runId)).toBe(false);
              expect(budget()).toBeUndefined();
            }
            expect(dispatches).toBe(1);
            const outcome = await withinTest(decision.promise, signal);
            expect(owner.capacity.active).toBe(1);
            const instance = getRpcSource(runId)?.adapter.operationalRunInstance;
            const retained =
              resolveSubagentTaskExecution(instance, childKey, sessionId)?.capacity ===
              owner.capacity;
            expect({ outcome, started, staged, retained }).toEqual({
              outcome: "queued",
              started: 0,
              staged: true,
              retained: true,
            });
            await enqueueCommandInLane("subagent:agent:main:independent", async () =>
              expect(started).toBe(0),
            );
          },
          { subagentTask: owner.capacity },
        );
        await withinTest(model.started, signal);
        expect(started).toBe(1);
        expect(owner.capacity).toMatchObject({ active: 0, waiting: new Map() });
      } catch (error) {
        failures.push(error);
      } finally {
        admitted.resolve();
        model.finish();
        failures.push(...(await closeBoundGateway(bound, runtime, runId)));
        throwBoundFailures(failures);
      }
    },
  );

  it("admits an isolated descendant with current policy, saved thinking, and the active parent turn model", async () => {
    const runtimeConfig = boundSpawnFixture.config();
    const customProvider = expectDefined(
      runtimeConfig.models?.providers?.custom,
      "custom provider fixture",
    );
    const primaryModel = expectDefined(customProvider.models[0], "primary model fixture");
    const childModel = { ...primaryModel, id: "child-model", name: "Child model", reasoning: true };
    const nextConfig = {
      ...runtimeConfig,
      agents: {
        ...runtimeConfig.agents,
        defaults: {
          ...runtimeConfig.agents?.defaults,
          modelPolicy: { allow: ["custom/manual-only"] },
          subagents: { ...runtimeConfig.agents?.defaults?.subagents, maxConcurrentPerTask: 2 },
        },
      },
      models: {
        ...runtimeConfig.models,
        providers: {
          ...runtimeConfig.models?.providers,
          custom: { ...customProvider, models: [primaryModel, childModel] },
        },
      },
    };
    const catalog = [primaryModel, childModel].map((model) =>
      Object.assign({}, model, {
        provider: "custom",
        api: "openai-completions" as const,
        baseUrl: customProvider.baseUrl,
        contextWindow: 4_096,
      }),
    );
    getPreparedModelRuntimeMocks().buildPreparedModelCatalogSnapshot.mockResolvedValue({
      entries: catalog,
      routeVariants: catalog,
    });
    await boundSpawnFixture.configure(nextConfig, false);
    const bound = await createBoundParent();
    await upsertSessionEntryCore(
      { storePath: bound.storePath, sessionKey: parentSessionKey },
      {
        providerOverride: "custom",
        modelOverride: "test-model",
        modelOverrideSource: "user",
      },
    );
    const { runtime, identities } = await createBoundGateway(bound);
    const childProof = await prepareIsolatedChildAdmissionProof(bound);
    const modelRun = holdModelRun(bound, "descendant complete");
    let childRunId: string | undefined;
    const failures: unknown[] = [];
    try {
      const request = {
        context: "isolated" as const,
        thinking: "low",
        senderIsOwner: false,
        spawnedBySenderIsOwner: false,
      };
      const result = await createBoundSpawnInvocation(
        bound,
        request,
        { provider: "custom", model: "child-model" },
        true,
      )();
      expect(result.details, JSON.stringify(result)).toMatchObject({
        status: "accepted",
        childSessionKey: expect.any(String),
        runId: expect.any(String),
      });
      const details = result.details as { childSessionKey: string; runId: string };
      childRunId = details.runId;
      await waitForEmbeddedRun(bound, details.runId, modelRun.started);
      const embeddedRun = runEmbeddedAgent.mock.calls[0]?.[0];
      expect(embeddedRun).toMatchObject({
        runId: details.runId,
        sessionKey: details.childSessionKey,
        provider: "custom",
        model: "child-model",
      });
      const source = expectDefined(getRpcSource(details.runId), "accepted child source");
      expect(getRpcSourceIdentity(source)).toMatchObject({
        agentId: "main",
        sessionKey: details.childSessionKey,
      });
      expect(source.adapter).toMatchObject({
        operationalRunInstance: { runId: details.runId },
      });
      const observedRuntimeIdentity = identities.at(-1);
      expect(observedRuntimeIdentity).toMatchObject({
        kind: "agentRuntime",
        agentId: "main",
        sessionKey: parentSessionKey,
      });
      expect(
        readAgentRuntimeExecutionLineage(observedRuntimeIdentity?.sessionSpawnContext),
      ).toMatchObject({
        relation: "sessions_spawn",
        requesterRef: parentSessionKey,
        controllerRef: parentSessionKey,
        depth: 2,
        applicableGrantRefs: ["tool:sessions_spawn"],
        runtimeAssuranceRefs: ["spawn-runtime:subagent"],
      });
      const admittedChild = childProof.assertAdmitted(details.childSessionKey, embeddedRun);
      expect(
        resolveSubagentTaskExecution(
          embeddedRun?.preparedRunAdmission?.operationalRunInstance,
          details.childSessionKey,
          admittedChild.sessionId,
        ),
      ).toMatchObject({ lane: "subagent:" + parentSessionKey, capacity: { maxConcurrent: 2 } });
      expect(admittedChild).toMatchObject({
        spawnedBy: parentSessionKey,
        spawnedBySessionId: "parent-session",
        spawnedBySenderIsOwner: true,
        spawnDepth: 2,
        providerOverride: "custom",
        modelOverride: "child-model",
        modelOverrideSource: "auto",
        modelOverrideFallbackOriginProvider: "custom",
        modelOverrideFallbackOriginModel: "child-model",
      });
      expect(admittedChild.parentSessionId).toBeUndefined();
      expect(admittedChild.groupId).toBeUndefined();
      expect(subagentRuns.get(details.runId)).toMatchObject({
        childSessionKey: details.childSessionKey,
        requesterSessionKey: parentSessionKey,
      });
    } catch (error) {
      failures.push(error);
    } finally {
      childProof.restore();
      modelRun.finish();
      failures.push(...(await closeBoundGateway(bound, runtime, childRunId)));
      throwBoundFailures(failures);
    }
  });

  it.each([
    "completed",
    "stopped",
    "operator-completed",
    "operator-revoked",
    "operator-stopped",
  ] as const)(
    "keeps queued collector effects with their original parent when it is %s",
    async (parentState) => {
      const source = parentState.startsWith("operator-") ? createSpawnOperatorSource() : undefined;
      const operatorAuthority = source?.authority;
      if (operatorAuthority) {
        await boundSpawnFixture.configure(
          (config) => ({ ...config, logging: { audit: { enabled: false } } }),
          false,
        );
      }
      const bound = await createBoundParent(operatorAuthority);
      const { context, runtime, identities } = await createBoundGateway(bound);
      const groupId = "production-boundary-queued";
      await holdSpawnCapacity(
        JSON.stringify(["main", parentSessionKey, groupId]),
        "production-boundary-capacity",
      );
      const releaserInstance = createOperationalRunInstanceRef("capacity-releasing-run");
      const releaserAuthority = claimAgentRunDelegatedAuthority(releaserInstance);
      const modelRun = holdModelRun(bound, "collector complete", async (runParams) => {
        if (!operatorAuthority) {
          return;
        }
        const admitted = await resolvePreparedRunAdmission({
          runId: runParams.runId,
          runtimeKind: "embedded",
          admittedRunContext: runParams.admittedRunContext,
          preparedRunAdmission: runParams.preparedRunAdmission,
        });
        expect(admitted.executionIdentityToken).toBeUndefined();
        const caller = createAdmittedGatewayToolCallerIdentity({
          admittedRunContext: admitted,
          agentId: "main",
          sessionKey: runParams.sessionKey,
        });
        await expect(
          withGatewayToolCallerIdentity(caller, () =>
            callInProcessGatewayTool("sessions.delete", { key: parentSessionKey }),
          ),
        ).rejects.toThrow("missing scope: operator.admin");
        expect(readSession(bound)).toMatchObject({ sessionId: "parent-session" });
      });
      let childRunId: string | undefined;
      const failures: unknown[] = [];
      const abortParent = () =>
        withPluginRuntimeGatewayRequestScope(
          {
            context,
            client: {
              ...createSyntheticPluginRuntimeClient({
                scopes: ["operator.read", "operator.write"],
              }),
              connId: "owner-connection",
            },
            isWebchatConnect: () => false,
          },
          () =>
            dispatchGatewayMethodInProcess(
              "chat.abort",
              { sessionKey: parentSessionKey, runId: parentRunId },
              { resolveGatewayContext: bound.resolveGatewayContext },
            ),
        );
      try {
        const result = await createBoundSpawnInvocation(bound, {
          collect: true,
          groupId,
          context: "isolated",
        })();
        expect(result.details, JSON.stringify(result)).toMatchObject({
          status: "accepted",
          runId: expect.any(String),
          childSessionKey: expect.any(String),
        });
        const details = result.details as { runId: string; childSessionKey: string };
        childRunId = details.runId;
        expect(subagentRuns.get(childRunId)).toMatchObject({
          requesterTurnRunId: parentRunId,
          execution: { status: "queued" },
        });
        expect(runEmbeddedAgent).not.toHaveBeenCalled();
        if (
          parentState === "completed" ||
          parentState === "operator-completed" ||
          parentState === "operator-revoked"
        ) {
          bound.admission.close();
          bound.parent.cleanup();
          source?.closeRequest();
          expect(bound.parent.controller.signal.aborted).toBe(false);
          expect(getAdmittedRunDelegatedAuthority(bound.admitted)).toBeUndefined();
          if (operatorAuthority) {
            expect(source?.holds ?? 0).toBeGreaterThan(0);
          }
        } else if (parentState === "stopped" || parentState === "operator-stopped") {
          await expect(abortParent()).resolves.toMatchObject({
            aborted: true,
            runIds: [parentRunId],
          });
          expect(resolveSubagentSessionStatus(subagentRuns.get(childRunId))).toBe("killed");
        }
        if (parentState === "operator-revoked") {
          const queued = expectDefined(holdQueuedSwarmRun(childRunId), "queued collector");
          expectDefined(source, "operator source").revoke();
          try {
            await queued.release();
            const collector = subagentRuns.get(childRunId);
            if (collector) {
              expect(collector.execution.status).toBe("terminal");
              expect(collector.collectorLaunchCleanupPending).toBe(false);
            }
            expect(readSession(bound, details.childSessionKey)).toBeUndefined();
            expect(source?.holds ?? 0).toBe(0);
          } catch (cause) {
            throw new Error(
              `Revoked collector cleanup did not settle: ${JSON.stringify({
                ...readBoundExecutionState(bound, childRunId),
                sourceHolds: source?.holds,
              })}`,
              { cause },
            );
          }
          expect(runEmbeddedAgent).not.toHaveBeenCalled();
          expect(getRpcSource(childRunId)).toBeUndefined();
          expect(readSession(bound)).toMatchObject({ sessionId: "parent-session" });
        }
        identities.length = 0;
        await withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey: "agent:main:subagent:capacity-releaser",
            operationalRunInstance: releaserInstance,
            gatewayContextResolver: () => context,
          },
          () => expect(releaseSwarmRun("production-boundary-capacity")).toBe(true),
        );
        if (parentState === "stopped" || parentState === "operator-stopped") {
          await Promise.resolve();
          expect(runEmbeddedAgent).not.toHaveBeenCalled();
          expect(getRpcSource(childRunId)).toBeUndefined();
          expect(subagentRuns.get(childRunId)).toMatchObject({
            collectorCompletion: { status: "killed" },
          });
        } else if (parentState !== "operator-revoked") {
          await waitForEmbeddedRun(bound, childRunId, modelRun.started);
          expect(runEmbeddedAgent.mock.calls[0]?.[0]).toMatchObject({
            runId: childRunId,
            sessionKey: details.childSessionKey,
          });
          const childSource = expectDefined(getRpcSource(childRunId), "started child source");
          expect(getRpcSourceIdentity(childSource)).toMatchObject({
            sessionKey: details.childSessionKey,
          });
          expect(childSource.adapter).toMatchObject({
            operationalRunInstance: { runId: childRunId },
          });
          expect(subagentRuns.get(childRunId)).toMatchObject({
            requesterSessionKey: parentSessionKey,
            execution: { status: "running" },
          });
          expect(readSession(bound, details.childSessionKey)).toMatchObject({
            spawnedBy: parentSessionKey,
            spawnDepth: 2,
          });
          expect(
            identities.some((identity) => identity.operationalRunInstance === releaserInstance),
          ).toBe(false);
        }
      } catch (error) {
        failures.push(error);
      } finally {
        await collectFailures(
          failures,
          () => releaseSwarmRun("production-boundary-capacity"),
          async () => {
            if (childRunId && subagentRuns.get(childRunId)?.execution.status === "queued") {
              await withTimeout(abortParent(), 15_000, "queued parent fixture cancellation");
            }
          },
        );
        modelRun.finish();
        failures.push(
          ...(await closeBoundGateway(bound, runtime, childRunId, () =>
            releaseAgentRunDelegatedAuthority(releaserAuthority),
          )),
        );
        await collectFailures(failures, () => {
          expect(source?.holds ?? 0).toBe(0);
        });
        throwBoundFailures(failures);
      }
    },
  );

  it.each(["current", "replaced-session", "replaced-gateway"] as const)(
    "fences queued cleanup at the real session deletion boundary: %s",
    async (target) => {
      const bound = await createBoundParent();
      const { context, runtime } = await createBoundGateway(bound);
      const childSessionKey = "agent:main:subagent:queued-cleanup";
      const childScope = { storePath: bound.storePath, sessionKey: childSessionKey };
      const original = {
        sessionId: "queued-cleanup-session",
        lifecycleRevision: "queued-cleanup-generation",
        updatedAt: 1,
        label: "original",
      };
      await upsertSessionEntryCore(childScope, original);
      let expectedEntry = loadSessionEntry(childScope);
      const results: boolean[] = [];
      const errors: unknown[] = [];
      const failures: unknown[] = [];
      const caller = expectDefined(
        createAdmittedGatewayToolCallerIdentity({
          admittedRunContext: bound.admitted,
          agentId: "main",
          sessionKey: parentSessionKey,
        }),
        "admitted cleanup caller",
      );
      reserveSwarmRun({
        groupId: "queued-cleanup",
        runId: "queued-cleanup",
        maxConcurrent: 1,
        activeRunIds: ["cleanup-capacity"],
      });
      const activate = (identity: typeof caller) =>
        withPluginRuntimeGatewayRequestScope({ context, isWebchatConnect: () => false }, () =>
          withGatewayToolCallerIdentity(identity, () =>
            activateSwarmRun({
              groupId: "queued-cleanup",
              runId: "queued-cleanup",
              start: async () => {},
              onStartFailure: () => true,
              onRemoved: async () => {
                results.push(
                  await cleanupProvisionalSession(childSessionKey, {
                    expectedSessionId: original.sessionId,
                    expectedLifecycleRevision: original.lifecycleRevision,
                    callGateway: async (request) => {
                      try {
                        return await callSubagentGateway(request);
                      } catch (error) {
                        errors.push(error);
                        throw error;
                      }
                    },
                  }),
                );
              },
            }),
          ),
        );
      try {
        await activate(caller);
        if (target === "replaced-session") {
          await upsertSessionEntryCore(childScope, {
            ...original,
            sessionId: "replacement-session",
            lifecycleRevision: "replacement-generation",
            label: "replacement",
          });
          expectedEntry = loadSessionEntry(childScope);
        } else if (target === "replaced-gateway") {
          bound.gatewayBinding.current = { ...context };
        }
        const removal = withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey: "agent:main:subagent:cleanup-remover",
            gatewayContextResolver: () => context,
          },
          async () => {
            const hold = expectDefined(holdQueuedSwarmRun("queued-cleanup"), "cleanup reservation");
            expect(hold.withdraw()).toBe(true);
            await hold.release();
          },
        );
        await removal;
        const deleted = target === "current";
        expect(results, errors.map(String).join("\n")).toEqual([deleted]);
        if (deleted) {
          expect(errors).toEqual([]);
          expect(loadSessionEntry(childScope)).toBeUndefined();
        } else {
          expect(errors).toHaveLength(1);
          expect(loadSessionEntry(childScope)).toEqual(expectedEntry);
        }
        expect(runEmbeddedAgent).not.toHaveBeenCalled();
      } catch (error) {
        failures.push(error);
      } finally {
        bound.gatewayBinding.current = context;
        await collectFailures(
          failures,
          () => closeSwarmScheduler(),
          () => releaseSwarmRun("cleanup-capacity"),
        );
        failures.push(...(await closeBoundGateway(bound, runtime)));
        throwBoundFailures(failures);
      }
    },
  );
});
