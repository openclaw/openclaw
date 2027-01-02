import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { PreparedModelRuntimePublicationSupersededError } from "../agents/prepared-model-runtime.errors.js";
import * as announceOutput from "../agents/subagents/announce/subagent-announce-output.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import {
  mutateSubagentRuns,
  SubagentRegistryWriteError,
} from "../agents/subagents/registry/subagent-registry-persistence.js";
import * as wake from "../agents/subagents/registry/subagent-registry-requester-wake-mutation.js";
import { resetSubagentRegistryForTests } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import * as recoveryControl from "../agents/subagents/registry/subagent-run-recovery-control.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { updateSessionEntry } from "../config/sessions/session-accessor.js";
import { readSessionSubmittedInput } from "../config/sessions/session-accessor.pending-inputs.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { GatewayOperatorAccessDeniedError } from "../infra/operator-authority-error.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import * as modelAdmission from "./agent-turn/agent-run-admission-model.js";
import * as execution from "./agent-turn/agent-run-execution-phase.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import * as runAuthority from "./operator-run-authority.js";
import * as authorization from "./server-methods/request-authorization.js";
import * as requestGuard from "./server-methods/session-mutation-guards.js";
import * as dispatch from "./server-plugin-in-process-dispatch.js";
import {
  createSubagentModelConfig,
  findSubagentSpawnReceipt,
  type SpawnReceipt,
} from "./server.subagent-stop-settlement.product.test-support.js";
import { sessionMutationForbiddenError } from "./session-mutation-authorization-error.js";
import * as admission from "./session-sharing-authorization-async.js";
import { readSessionTranscriptBoundedMessageTailPageAsync } from "./session-transcript-readers.js";
import * as placementContext from "./session-worker-placement-context.js";
import {
  connectGatewayClient,
  disconnectGatewayClient,
  startGatewayWithClient,
} from "./test-helpers.e2e.js";
import { WorkerPlacementInventoryChangedError } from "./worker-environments/placement-inventory-changed-error.js";

function trackPlacementReads(sessionId: string) {
  const counts = { acquired: 0, released: 0, lateChecks: 0, changed: false };
  const resolve = placementContext.resolveSessionWorkerPlacementContext;
  vi.spyOn(placementContext, "resolveSessionWorkerPlacementContext").mockImplementation((owner) => {
    const context = resolve(owner);
    const service = context.workerSessionPlacementService;
    if (!service?.prepareRuntimeRefresh) {
      return context;
    }
    const prepare = service.prepareRuntimeRefresh;
    return {
      ...context,
      workerSessionPlacementService: {
        ...service,
        async prepareRuntimeRefresh(id) {
          const observation = await prepare(id);
          if (id !== sessionId) {
            return observation;
          }
          counts.acquired++;
          let released = false;
          return {
            ...observation,
            assertCurrent() {
              if (released) {
                counts.lateChecks++;
              }
              observation.assertCurrent();
              if (counts.changed) {
                throw new WorkerPlacementInventoryChangedError();
              }
            },
            release() {
              counts.released++;
              released = true;
              observation.release();
            },
          };
        },
      },
    };
  });
  return counts;
}

it.for([
  "resume",
  "takeover",
  "retry",
  "refused",
  "limited-resume",
  "limited-retry",
  "revoked-caller",
  "revoked-resume",
  "changed-model",
  "changed-placement",
  "second-pause",
  "revoked-retry",
  "global-same",
  "global-cross",
] as const)(
  "recovers only the inspected native checkpoint: %s",
  { timeout: 90000 },
  async (scenario, { signal }) => {
    const globalParent = scenario.startsWith("global-");
    const childAgent = scenario === "global-cross" ? "worker" : globalParent ? "research" : "main";
    const limited = scenario.startsWith("limited-");
    const retry = scenario.endsWith("retry");
    const action = retry ? "retry" : scenario === "takeover" ? "takeover" : "resume";
    const childModels: unknown[] = [];
    const retryInputs: { taskCopies: number; instructionBlocks: number }[] = [];
    const spawned = createDeferred<SpawnReceipt>();
    const finish = createDeferred();
    const settle = createDeferred();
    const prompt = "Delegate a release plan check and wait for it.";
    const task = "Review the release plan, then pause before drafting the summary.";
    let parent = 0;
    let handbacks = 0;
    const model = await startOpenAiResponsesModelServer({
      modelId: "checklist",
      bindError: "fixture unavailable",
      async onRequest(req, response) {
        const raw = await readRequestText(req);
        if (raw.includes(prompt)) {
          if (++parent === 1) {
            writeToolCall(response, "sessions_spawn", {
              task,
              ...(globalParent ? { agentId: childAgent } : {}),
              context: "isolated",
              cleanup: "keep",
              expectsCompletionMessage: !retry,
            });
            return;
          }
          const receipt = findSubagentSpawnReceipt(JSON.parse(raw).input);
          if (receipt) {
            spawned.resolve(receipt);
          }
          if (parent === 2) {
            await finish.promise;
            if (!retry) {
              writeToolCall(response, "sessions_yield", {});
              return;
            }
          } else if (raw.includes("Release plan reviewed.")) {
            handbacks++;
          }
        } else {
          const selected = asOptionalRecord(JSON.parse(raw))?.model;
          childModels.push(selected);
          if (retry) {
            retryInputs.push({
              taskCopies: raw.split(task).length - 1,
              instructionBlocks: raw.match(/(?<!#)# Subagent Context/g)?.length ?? 0,
            });
          }
          if (!retry && (childModels.length === 1 || scenario === "second-pause")) {
            writeToolCall(response, "sessions_yield", {
              waitFor: "message",
              acknowledgment: "Release plan reviewed.",
            });
            return;
          }
          if (limited && selected === "checklist") {
            const type = "rate_limit_exceeded";
            response.writeHead(429, { "content-type": "application/json", "retry-after": "300" });
            response.end(
              JSON.stringify({
                error: { type, code: type, message: "Synthetic rate limit exceeded." },
              }),
            );
            return;
          }
        }
        writeOpenAiResponsesText(response, {
          text: "Summary ready.",
          messageId: "summary",
          responseId: "ready",
        });
      },
    });
    const state = await createOpenClawTestState({ label: "subagent-recovery" });
    const cfg = createSubagentModelConfig(state.workspaceDir, {
      baseUrl: model.baseUrl + "/v1",
      modelId: "checklist",
      runtime: true,
    });
    if (globalParent) {
      cfg.session = { scope: "global" };
      cfg.agents = {
        ...cfg.agents,
        ownership: "explicit",
        entries: {
          research: { subagents: { allowAgents: ["research", "worker"] } },
          worker: {},
        },
      };
    }
    if (limited) {
      const providers = expectDefined(cfg.models?.providers, "fixture providers");
      const provider = expectDefined(providers.synthetic, "fixture primary");
      provider.apiKey = `synthetic-${randomUUID()}`;
      const primary = expectDefined(provider.models[0], "fixture model");
      providers["recovery-backup"] = {
        ...provider,
        models: [{ ...primary, id: "backup" }],
      };
      const subagents = expectDefined(cfg.agents?.defaults?.subagents, "fixture child config");
      subagents.model = {
        primary: "synthetic/checklist",
        fallbacks: ["recovery-backup/backup"],
      };
    }
    const gateway = await startGatewayWithClient({
      cfg: {
        ...cfg,
        gateway: { controlUi: { enabled: false } },
      },
      configPath: state.configPath,
      token: "subagent-recovery-fixture",
    });
    try {
      await gateway.server.startupSettled;
      if (limited && !retry) {
        vi.spyOn(announceOutput, "readLatestSubagentOutputWithRetry").mockResolvedValueOnce(
          undefined,
        );
      }
      if (retry) {
        const createSettlement = wake.createRequesterWakeSettlement;
        vi.spyOn(wake, "createRequesterWakeSettlement").mockImplementation((params) => {
          const run = createSettlement(params);
          return async () => {
            await settle.promise;
            await run();
          };
        });
        const start = execution.startAgentRunExecution;
        vi.spyOn(execution, "startAgentRunExecution").mockImplementation(async (params) => {
          if (params.prepared.nativePreparationModel) {
            return start({
              ...params,
              prepared: {
                ...params.prepared,
                acquireWorkspaceModelRuntime: async () => {
                  await withinTest(spawned.promise, signal);
                  throw new PreparedModelRuntimePublicationSupersededError();
                },
              },
            });
          }
          return start(params);
        });
      }
      await gateway.client.request("chat.send", {
        ...(globalParent ? { sessionKey: "global", agentId: "research" } : { sessionKey: "main" }),
        message: prompt,
        deliver: false,
        idempotencyKey: randomUUID(),
      });
      const { runId, childSessionKey } = await withinTest(spawned.promise, signal);
      const waitForRun = (id: string) =>
        gateway.client.request<{ status: string }>(
          "agent.wait",
          { runId: id, timeoutMs: 30000 },
          { timeoutMs: 35000 },
        );
      await waitForRun(runId);
      if (retry) {
        await expect
          .poll(() => subagentRuns.get(runId)?.requesterSettleWake, { timeout: 10000 })
          .toBeDefined();
        const pending = subagentRuns.get(runId)!;
        const inspect = {
          key: childSessionKey,
          agentId: "main",
          parentKey: pending.requesterSessionKey,
          sessionId: pending.childSessionIdentity!.sessionId,
          action: "inspect",
        };
        const target = { runId, taskRunId: runId, generation: 1, createdAt: pending.createdAt };
        await expect(
          gateway.client.request("sessions.subagentRecovery", {
            ...inspect,
            sessionId: "other-child",
          }),
        ).resolves.toEqual({ status: "inspect-only", actions: [] });
        await expect(
          gateway.client.request("sessions.subagentRecovery", {
            ...inspect,
            action: "retry",
            target,
          }),
        ).resolves.toMatchObject({ status: "stale", actions: [] });
        const deny = vi
          .spyOn(admission, "prepareSessionSystemTurnAuthority")
          .mockResolvedValueOnce(undefined);
        try {
          await expect(
            gateway.client.request("sessions.subagentRecovery", inspect),
          ).resolves.toEqual({ status: "inspect-only", actions: [] });
          expect(deny).toHaveBeenCalledTimes(1);
        } finally {
          deny.mockRestore();
        }
        await expect(gateway.client.request("sessions.subagentRecovery", inspect)).resolves.toEqual(
          { status: "unconfirmed", actions: [], reason: expect.stringMatching(/finishing/) },
        );
        expect(childModels).toHaveLength(0);
        settle.resolve();
        await expect
          .poll(
            () => {
              const row = subagentRuns.get(runId);
              return row?.cleanupCompletedAt !== undefined && !row.requesterSettleWake
                ? row.execution.outcome?.status
                : undefined;
            },
            { timeout: 10000 },
          )
          .toBe("error");
      } else {
        await expect.poll(() => subagentRuns.get(runId)?.pauseReason).toBe("sessions_yield");
      }
      const run = subagentRuns.get(runId)!;
      const session = await readSessionEntryReadOnlyInWorker({
        agentId: childAgent,
        sessionKey: childSessionKey,
      });
      const scope = {
        agentId: childAgent,
        sessionId: session!.sessionId,
        sessionKey: childSessionKey,
        storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId: childAgent }),
      };
      const original = await readSessionSubmittedInput(scope, runId + ":user", {
        includeSource: true,
      });
      if (retry) {
        expect(original).toMatchObject({
          source: "pending",
          state: "cancelled",
          endCause: "failed",
        });
        expect(run.recovery).toBe("undispatched");
        expect(run.delivery?.status).toBe("not_required");
        expect(recoveryControl.isUndispatchedFailure(run)).toBe(true);
        expect(session?.activeWriterRunId).toBeUndefined();
        expect(session?.lastRunId ?? runId).toBe(runId);
        expect(session?.providerOverride + "/" + session?.modelOverride).toBe(run.model);
        const { readUnreadSubagentTask } =
          await import("../config/sessions/session-pending-input-source.js");
        expect(Boolean(await readUnreadSubagentTask(scope, runId, "failed"))).toBe(true);
        expect(childModels).toHaveLength(0);
      } else {
        const page = await readSessionTranscriptBoundedMessageTailPageAsync(scope, {
          offset: 0,
          maxBytes: 65536,
          maxMessages: 30,
        });
        expect(run.recovery).toBe("checkpoint");
        expect(recoveryControl.readRecoveryCheckpoint(run, page)).toEqual({
          acknowledgment: "Release plan reviewed.",
        });
        expect(run.completionRequesterSessionId).toBeTruthy();
        expect(run.completionRequesterLifecycleRevision).toBeTruthy();
        expect(run.controllerStorePath).toBeTruthy();
        expect(recoveryControl.isRecoverablePause(run)).toBe(true);
      }
      const checkGlobalRoster = async (subagentView: "working" | "finished") => {
        const query = { spawnedBy: "global", subagentView, configuredAgentsOnly: true };
        for (const [filter, visible] of [
          [{}, true],
          [{ agentId: "worker" }, childAgent === "worker"],
          [{ agentId: "research" }, childAgent === "research"],
          [{ subagentRequesterAgentId: "research" }, true],
          [{ subagentRequesterAgentId: "worker" }, false],
          [{ subagentRequesterAgentId: "research", agentId: childAgent }, true],
          [{ subagentRequesterAgentId: "worker", agentId: childAgent }, false],
        ] as const) {
          const page = await gateway.client.request<{
            sessions: { key: string }[];
            totalCount: number;
          }>("sessions.list", { ...query, ...filter });
          expect(page.sessions.map((row) => row.key)).toEqual(visible ? [childSessionKey] : []);
          expect(page.totalCount).toBe(Number(visible));
        }
      };
      if (globalParent) {
        expect(run).toMatchObject({
          requesterSessionKey: "global",
          controllerSessionKey: "global",
          requesterAgentId: "research",
          childAgentId: childAgent,
        });
        expect(run.controllerStorePath).toBe(run.requesterStorePath);
        await checkGlobalRoster("working");
      }
      const input = {
        key: childSessionKey,
        agentId: childAgent,
        parentKey: run.requesterSessionKey,
        sessionId: session!.sessionId,
      };
      await expect(
        gateway.client.request("sessions.subagentRecovery", {
          ...input,
          action: "inspect",
          lastRunId: "other-run",
        }),
      ).resolves.toMatchObject({ status: "inspect-only", actions: [] });
      const observations = trackPlacementReads(input.sessionId);
      const expectReleased = () => {
        expect(observations.acquired).toBeGreaterThan(0);
        expect(observations.released).toBe(observations.acquired);
        expect(observations.lateChecks).toBe(0);
      };
      const inspected = await gateway.client.request<
        import("../../packages/gateway-protocol/src/schema/subagent-recovery.js").SubagentRecoveryResult
      >("sessions.subagentRecovery", {
        ...input,
        action: "inspect",
      });
      expect(inspected, inspected.reason).toMatchObject({
        status: "available",
        actions: retry ? ["retry"] : ["resume", "takeover"],
      });
      expectReleased();
      const recovery = { ...input, action, target: inspected.target! };
      await expect(
        gateway.client.request("sessions.subagentRecovery", {
          ...input,
          action: "inspect",
          target: { ...recovery.target, taskRunId: "older-task" },
        }),
      ).resolves.toMatchObject({ status: "inspect-only", actions: [] });
      const refusal = "Session access changed. Ask the owner to restore access.";
      if (scenario === "resume" || scenario === "retry") {
        const claim = vi.spyOn(recoveryControl, "claimRecoveryAttempt");
        const failClaim = (error: SubagentRegistryWriteError) => {
          claim.mockRejectedValueOnce(error);
          return gateway.client.request("sessions.subagentRecovery", recovery);
        };
        const cause = retry
          ? new OperatorRefusalError("requester-access-ended")
          : sessionMutationForbiddenError(refusal);
        try {
          for (const outcome of ["unknown", "committed"] as const) {
            await expect(
              failClaim(new SubagentRegistryWriteError(outcome, cause)),
            ).rejects.toMatchObject({ gatewayCode: "UNAVAILABLE" });
          }
          const request = failClaim(new SubagentRegistryWriteError("not-committed", cause));
          if (retry) {
            await expect(request).resolves.toEqual({
              status: "rejected",
              actions: [],
              reason: expect.stringMatching(/access.*Gateway admin/i),
            });
          } else {
            await expect(request).rejects.toMatchObject({
              gatewayCode: "FORBIDDEN",
              message: refusal,
            });
          }
          const failedWrite = new SubagentRegistryWriteError(
            "not-committed",
            new Error("internal storage detail"),
          );
          await expect(failClaim(failedWrite)).resolves.toEqual({
            status: "rejected",
            actions: [],
            reason: "The recovery did not start. Check the latest task progress.",
          });
        } finally {
          claim.mockRestore();
        }
        expect(subagentRuns.get(runId)?.recoveryAttempt).toBeUndefined();
        await expect(
          gateway.client.request("sessions.subagentRecovery", {
            ...recovery,
            action: "inspect",
            operation: action,
          }),
        ).resolves.toMatchObject({ status: "unconfirmed", actions: [] });
      }
      if (scenario === "resume") {
        vi.spyOn(admission, "prepareSessionSystemTurnAuthority").mockRejectedValueOnce(
          sessionMutationForbiddenError(refusal),
        );
        await expect(
          gateway.client.request("sessions.subagentRecovery", recovery),
        ).rejects.toMatchObject({ gatewayCode: "FORBIDDEN", message: refusal });
        expect(subagentRuns.get(runId)?.recoveryAttempt).toBeUndefined();
        const restore = vi
          .spyOn(admission, "prepareSessionSystemTurnAuthority")
          .mockRejectedValueOnce(new OperatorRefusalError("requester-access-ended"));
        try {
          await expect(
            gateway.client.request("sessions.subagentRecovery", recovery),
          ).resolves.toMatchObject({
            status: "rejected",
            actions: [],
            reason: expect.stringMatching(/access.*Gateway admin/i),
          });
          expect(childModels).toEqual(["checklist"]);
          expect(subagentRuns.get(runId)?.recovery).toBe("checkpoint");
        } finally {
          restore.mockRestore();
        }
        const readOnly = await connectGatewayClient({
          url: "ws://127.0.0.1:" + gateway.port,
          token: "subagent-recovery-fixture",
          scopes: ["operator.sessions.read"],
        });
        try {
          await expect(readOnly.request("sessions.subagentRecovery", recovery)).rejects.toThrow(
            /scope|forbidden|permission/i,
          );
        } finally {
          await disconnectGatewayClient(readOnly);
        }
      }
      await expect(
        gateway.client.request("sessions.subagentRecovery", {
          ...recovery,
          sessionId: "another-incarnation",
        }),
      ).resolves.toMatchObject({ status: "stale", actions: [] });
      await expect(
        gateway.client.request("sessions.subagentRecovery", {
          ...recovery,
          target: { ...recovery.target, generation: recovery.target.generation + 1 },
        }),
      ).resolves.toMatchObject({ status: "stale" });
      expect(childModels).toEqual(retry ? [] : ["checklist"]);
      expectReleased();
      const changedTarget = scenario.startsWith("changed-");
      if (scenario === "refused" || scenario.startsWith("revoked-") || changedTarget) {
        if (scenario === "refused") {
          const resolve = modelAdmission.resolveAgentRunAdmissionModel;
          vi.spyOn(modelAdmission, "resolveAgentRunAdmissionModel").mockImplementationOnce(
            async (params) => {
              const admitted = await resolve(params);
              if (!admitted?.resolvedRuntime) {
                throw new Error("Fixture must reach native model selection");
              }
              return {
                ...admitted,
                resolvedRuntime: { ...admitted.resolvedRuntime, model: "replacement" },
              };
            },
          );
          await expect(
            gateway.client.request("sessions.subagentRecovery", recovery),
          ).resolves.toMatchObject({ status: "rejected", operation: action, actions: [] });
        } else if (scenario === "revoked-caller") {
          vi.spyOn(dispatch, "dispatchGatewayMethodInProcess").mockRejectedValueOnce(
            sessionMutationForbiddenError(refusal),
          );
          await expect(
            gateway.client.request("sessions.subagentRecovery", recovery),
          ).resolves.toEqual({
            status: "rejected",
            actions: [],
            operation: action,
            target: recovery.target,
            reason: refusal,
          });
        } else {
          const atFacade = scenario === "revoked-resume" || changedTarget;
          const entered = createDeferred();
          const release = createDeferred();
          let ended = false;
          const authorize = authorization.authorizeGatewayRequestPreDispatch;
          const gate = vi
            .spyOn(authorization, "authorizeGatewayRequestPreDispatch")
            .mockImplementation(async (params) => {
              const result = await authorize(params);
              if (
                atFacade &&
                params.method === "agent" &&
                asOptionalRecord(params.requestParams)?.sessionKey === childSessionKey &&
                !result.error
              ) {
                entered.resolve();
                await release.promise;
                ended = !changedTarget;
              }
              return result;
            });
          const prepare = admission.prepareSessionSystemTurnAuthority;
          const revoked = vi
            .spyOn(admission, "prepareSessionSystemTurnAuthority")
            .mockImplementation(async (params) => {
              const grant = await prepare(params);
              if (!grant || params.sessionKey !== childSessionKey) {
                return grant;
              }
              return {
                ...grant,
                assertCurrent() {
                  grant.assertCurrent?.();
                  if (ended) {
                    throw new GatewayOperatorAccessDeniedError("grant-revoked");
                  }
                  if (!atFacade && subagentRuns.get(runId)?.recoveryAttempt) {
                    throw new OperatorRefusalError("requester-access-ended");
                  }
                },
              };
            });
          const method = "sessions.subagentRecovery";
          const pending = gateway.client.request(method, recovery);
          try {
            if (atFacade) {
              await awaitGateBeforeSettlement(
                entered.promise,
                pending,
                "Resume never reached admission",
              );
              expect(observations.acquired - observations.released).toBe(1);
              const other = await connectGatewayClient({
                url: "ws://127.0.0.1:" + gateway.port,
                token: "subagent-recovery-fixture",
              });
              try {
                await expect(
                  other.request(method, { ...recovery, action: "takeover" }),
                ).resolves.toMatchObject({ status: "stale", actions: [] });
                const waiting = {
                  status: "unconfirmed",
                  target: recovery.target,
                  operation: "resume",
                  actions: [],
                };
                await expect(other.request(method, recovery)).resolves.toEqual(waiting);
                await expect(
                  other.request(method, { ...recovery, action: "inspect", operation: "resume" }),
                ).resolves.toEqual(waiting);
                await expect(
                  other.request(method, { ...input, action: "inspect" }),
                ).resolves.toEqual(waiting);
                const attempt = expectDefined(
                  subagentRuns.get(runId)?.recoveryAttempt,
                  "pending claim",
                );
                await expect(
                  other.request(method, {
                    ...input,
                    lastRunId: attempt.successorRunId,
                    action: "inspect",
                  }),
                ).resolves.toEqual(waiting);
                await expect(
                  other.request(method, { ...input, lastRunId: "other-run", action: "inspect" }),
                ).resolves.toEqual({ status: "inspect-only", actions: [] });
              } finally {
                await disconnectGatewayClient(other);
              }
            }
            if (scenario === "changed-model") {
              await updateSessionEntry(scope, () => ({ modelOverride: "replacement" }));
            }
            observations.changed = scenario === "changed-placement";
            release.resolve();
            await expect(pending).resolves.toMatchObject({
              status: "rejected",
              actions: [],
              operation: action,
              target: recovery.target,
              reason: expect.stringMatching(
                changedTarget ? /task changed/i : /access.*Gateway admin/i,
              ),
            });
          } finally {
            release.resolve();
            gate.mockRestore();
            revoked.mockRestore();
          }
        }
        expectReleased();
        expect(subagentRuns.get(runId)?.recoveryAttempt?.admission).toBe("rejected");
        const inspect = { ...recovery, action: "inspect" };
        await expect(
          gateway.client.request("sessions.subagentRecovery", { ...inspect, operation: action }),
        ).resolves.toMatchObject({
          status: "rejected",
          operation: action,
          target: recovery.target,
          actions: [],
        });
        observations.changed = false;
        if (scenario === "changed-model") {
          await updateSessionEntry(scope, () => ({ modelOverride: session?.modelOverride }));
        }
        await expect(
          gateway.client.request("sessions.subagentRecovery", {
            ...inspect,
            operation: retry ? "resume" : "retry",
          }),
        ).resolves.toMatchObject({ status: "unconfirmed", actions: [] });
        await expect(
          gateway.client.request("sessions.subagentRecovery", inspect),
        ).resolves.toMatchObject(
          retry
            ? { status: "inspect-only", actions: [] }
            : { status: "available", actions: ["takeover"] },
        );
        await expect(
          gateway.client.request("sessions.subagentRecovery", recovery),
        ).resolves.toMatchObject({ status: "stale" });
        expect(childModels).toEqual(retry ? [] : ["checklist"]);
        if (retry) {
          const next = randomUUID();
          await gateway.client.request("agent", {
            agentId: "main",
            sessionKey: childSessionKey,
            message: "Draft an independent project outline.",
            deliver: false,
            idempotencyKey: next,
          });
          expect(await waitForRun(next)).toMatchObject({ status: "ok" });
          expect(subagentRuns.get(next)?.taskRunId).toBe(next);
          expect(subagentRuns.get(runId)?.recoveryAttempt?.admission).toBe("rejected");
          await expect(
            gateway.client.request("sessions.subagentRecovery", { ...inspect, operation: action }),
          ).resolves.toMatchObject({
            status: "rejected",
            operation: action,
            target: recovery.target,
            actions: [],
          });
          await expect(
            gateway.client.request("sessions.subagentRecovery", {
              ...inspect,
              operation: "resume",
            }),
          ).resolves.toMatchObject({ status: "unconfirmed", actions: [] });
          await expect(
            gateway.client.request("sessions.subagentRecovery", {
              ...inspect,
              operation: action,
              target: { ...recovery.target, taskRunId: next },
            }),
          ).resolves.toMatchObject({ status: "unconfirmed", actions: [] });
          await expect(
            gateway.client.request("sessions.subagentRecovery", recovery),
          ).resolves.toMatchObject({ status: "stale" });
          expect(childModels).toEqual(["checklist"]);
        }
        return;
      }
      if (scenario === "second-pause") {
        vi.spyOn(recoveryControl, "confirmRecoveryAdmission").mockResolvedValueOnce(false);
        const method = "sessions.subagentRecovery";
        const pending = { operation: action, target: recovery.target };
        const status = { ...pending, status: "unconfirmed", actions: [] };
        await expect(gateway.client.request(method, recovery)).resolves.toEqual(status);
        const next = expectDefined(
          [...subagentRuns.values()].find((row) => row.taskRunId === runId),
          "adopted run",
        );
        await waitForRun(next.runId);
        await expect.poll(() => subagentRuns.get(next.runId)?.recovery).toBe("checkpoint");
        const inspect = { ...input, action: "inspect", lastRunId: next.runId };
        const target = recoveryControl.recoveryTarget(next);
        await expect(gateway.client.request(method, inspect)).resolves.toEqual({
          status: "available",
          actions: ["resume", "takeover"],
          target,
          pending,
        });
        {
          const prepare = vi.spyOn(admission, "prepareSessionSystemTurnAuthority");
          try {
            prepare.mockResolvedValueOnce(undefined);
            await expect(gateway.client.request(method, inspect)).resolves.toEqual(status);
            prepare.mockRejectedValueOnce(new OperatorRefusalError("requester-access-ended"));
            await expect(gateway.client.request(method, inspect)).resolves.toEqual(status);
            const readOnly = await connectGatewayClient({
              url: "ws://127.0.0.1:" + gateway.port,
              token: "subagent-recovery-fixture",
              scopes: ["operator.sessions.read"],
            });
            try {
              await expect(readOnly.request(method, inspect)).rejects.toThrow(
                /scope|forbidden|permission/i,
              );
            } finally {
              await disconnectGatewayClient(readOnly);
            }
            prepare.mockRejectedValueOnce(sessionMutationForbiddenError(refusal));
            await expect(gateway.client.request(method, inspect)).resolves.toEqual(status);
            let lost = false;
            const read = requestGuard.readGatewayRequestMutationAuthority;
            const guard = vi
              .spyOn(requestGuard, "readGatewayRequestMutationAuthority")
              .mockImplementation((options) => {
                const current = read(options);
                if (options.req.method !== method) {
                  return current;
                }
                return {
                  ...current,
                  assertCurrent() {
                    current.assertCurrent();
                    if (lost) {
                      throw sessionMutationForbiddenError("Current caller lost access.");
                    }
                  },
                };
              });
            try {
              prepare.mockImplementationOnce(async () => {
                lost = true;
                throw sessionMutationForbiddenError(refusal);
              });
              await expect(gateway.client.request(method, inspect)).rejects.toMatchObject({
                gatewayCode: "FORBIDDEN",
                message: "Current caller lost access.",
              });
            } finally {
              guard.mockRestore();
            }
          } finally {
            prepare.mockRestore();
          }
        }
        await updateSessionEntry(scope, () => ({
          model: "replacement",
          modelProvider: session?.modelProvider,
        }));
        await expect(gateway.client.request(method, inspect)).resolves.toEqual(status);
        await updateSessionEntry(scope, () => ({
          model: session?.model,
          modelProvider: session?.modelProvider,
        }));
        vi.spyOn(dispatch, "dispatchGatewayMethodInProcess").mockRejectedValueOnce(
          sessionMutationForbiddenError(refusal),
        );
        const rejected = { status: "rejected", operation: action, target, actions: [] };
        await expect(
          gateway.client.request(method, { ...input, action, target }),
        ).resolves.toMatchObject(rejected);
        const fresh = await connectGatewayClient({
          url: "ws://127.0.0.1:" + gateway.port,
          token: "subagent-recovery-fixture",
        });
        try {
          await expect(
            fresh.request(method, { ...inspect, operation: action, target }),
          ).resolves.toMatchObject(rejected);
          await expect(fresh.request(method, inspect)).resolves.toEqual({
            status: "available",
            actions: ["takeover"],
            target,
            pending,
          });
          await expect(fresh.request(method, { ...inspect, ...pending })).resolves.toEqual(status);
        } finally {
          await disconnectGatewayClient(fresh);
        }
        await expect(
          gateway.client.request(method, { ...input, action: "takeover", target }),
        ).resolves.toMatchObject({ status: "accepted" });
        await expect(gateway.client.request(method, inspect)).resolves.toEqual(status);
        await expect(
          gateway.client.request(method, { ...inspect, sessionId: "another-incarnation" }),
        ).resolves.toEqual({ status: "inspect-only", actions: [] });
        expect(childModels).toEqual(["checklist", "checklist"]);
        expectReleased();
        return;
      }
      const retryDispatch = retry
        ? vi.spyOn(dispatch, "dispatchGatewayMethodInProcess")
        : undefined;
      await expect(
        gateway.client.request("sessions.subagentRecovery", recovery),
      ).resolves.toMatchObject({ status: "accepted" });
      expectReleased();
      const checkReceipt = async () => {
        await expect(
          gateway.client.request("sessions.subagentRecovery", recovery),
        ).resolves.toMatchObject({ status: "stale" });
        await expect(
          gateway.client.request("sessions.subagentRecovery", {
            ...recovery,
            action: "inspect",
            operation: action,
          }),
        ).resolves.toMatchObject({
          status: "accepted",
          operation: action,
          target: recovery.target,
          actions: [],
        });
      };
      await checkReceipt();
      await expect(
        gateway.client.request("sessions.subagentRecovery", {
          ...recovery,
          action: "inspect",
          operation: action === "takeover" ? "resume" : "takeover",
        }),
      ).resolves.toMatchObject({ status: "unconfirmed", actions: [] });
      if (action === "takeover") {
        expect(subagentRuns.get(runId)?.recovery).toBe("takeover");
        expect(subagentRuns.get(runId)?.completion?.resultText).toContain("Release plan reviewed.");
        finish.resolve();
        await expect.poll(() => handbacks, { timeout: 15000 }).toBe(1);
        expect(childModels).toEqual(["checklist"]);
        return;
      }
      await expect.poll(() => childModels.length, { timeout: 10000 }).toBe(retry ? 1 : 2);
      const successor = [...subagentRuns.values()].find((row) => row.taskRunId === runId);
      expect(successor?.generation).toBe(run.generation! + 1);
      expect(successor?.childSessionIdentity).toEqual(run.childSessionIdentity);
      expect(successor?.model).toBe(run.model);
      expect(successor?.requesterOperatorSource).toEqual(run.requesterOperatorSource);
      expect(successor?.task).toBe(run.task);
      expect(successor?.recoveryAttempt).toMatchObject({
        runId,
        successorRunId: successor?.runId,
        action,
      });
      const terminal = await waitForRun(successor!.runId);
      expect(childModels).toEqual(retry ? ["checklist"] : ["checklist", "checklist"]);
      expect(terminal.status).toBe(limited ? "error" : "ok");
      if (globalParent) {
        await checkGlobalRoster("finished");
      }
      if (limited) {
        expect(session?.modelOverrideSource).toBe("auto");
        const after = await readSessionEntryReadOnlyInWorker({
          agentId: "main",
          sessionKey: childSessionKey,
        });
        expect(after?.modelOverrideSource).toBe("auto");
        expect(after?.modelOverride).toBe(session?.modelOverride);
        expect(after?.providerOverride).toBe(session?.providerOverride);
        expect(after?.agentRuntimeOverride).toBe(session?.agentRuntimeOverride);
        expect(after?.modelSelectionLocked).toBe(session?.modelSelectionLocked);
        const prepare = runAuthority.prepareGatewayOperatorRunAuthority;
        const resaved = vi
          .spyOn(runAuthority, "prepareGatewayOperatorRunAuthority")
          .mockImplementation(async (params) => {
            const id = successor!.runId;
            await mutateSubagentRuns([id], (rows) => ({
              value: undefined,
              postimages: new Map([[id, { ...rows.get(id)! }]]),
            }));
            return prepare(params);
          });
        try {
          await checkReceipt();
          expect(resaved).toHaveBeenCalled();
        } finally {
          resaved.mockRestore();
        }
      }
      finish.resolve();
      if (retry) {
        expect(retryInputs).toEqual([{ taskCopies: 1, instructionBlocks: 1 }]);
        const requests = retryDispatch?.mock.calls.filter(
          ([method, params]) => method === "agent" && params.sessionKey === childSessionKey,
        );
        expect(requests?.map(([, params]) => Object.hasOwn(params, "extraSystemPrompt"))).toEqual([
          false,
        ]);
        const consumed = await readSessionSubmittedInput(scope, runId + ":user", {
          includeSource: true,
        });
        expect(consumed?.message).toMatchObject(original!.message);
        expect(consumed?.state).toBeUndefined();
        expect(consumed?.messageSeq).toBeGreaterThan(0);
        expect(await readSessionSubmittedInput(scope, successor!.runId + ":user")).toBeUndefined();
      } else if (limited) {
        await expect
          .poll(
            () => {
              const row = subagentRuns.get(successor!.runId);
              return row?.cleanupCompletedAt !== undefined && !row.requesterSettleWake
                ? row.delivery?.status
                : undefined;
            },
            { timeout: 15000 },
          )
          .toBe("delivered");
        expect(childModels).toEqual(["checklist", "checklist"]);
      } else {
        await expect.poll(() => parent, { timeout: 15000 }).toBe(3);
      }
    } finally {
      settle.resolve();
      vi.restoreAllMocks();
      finish.resolve();
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close({ reason: "proof complete" });
      await model.close();
      await state.cleanup();
      await resetSubagentRegistryForTests({ persist: false });
    }
  },
);
