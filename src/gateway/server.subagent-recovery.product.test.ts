import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { PreparedModelRuntimePublicationSupersededError } from "../agents/prepared-model-runtime.errors.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import * as wake from "../agents/subagents/registry/subagent-registry-requester-wake-mutation.js";
import { resetSubagentRegistryForTests } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { readSessionSubmittedInput } from "../config/sessions/session-accessor.pending-inputs.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import * as modelAdmission from "./agent-turn/agent-run-admission-model.js";
import * as execution from "./agent-turn/agent-run-execution-phase.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import {
  createSubagentModelConfig,
  findSubagentSpawnReceipt,
  type SpawnReceipt,
} from "./server.subagent-stop-settlement.product.test-support.js";
import * as admission from "./session-sharing-authorization-async.js";
import { readSessionTranscriptBoundedMessageTailPageAsync } from "./session-transcript-readers.js";
import {
  connectGatewayClient,
  disconnectGatewayClient,
  startGatewayWithClient,
} from "./test-helpers.e2e.js";

it.each(["resume", "takeover", "retry", "refused"] as const)(
  "recovers only the inspected native checkpoint: %s",
  async (scenario) => {
    const action = scenario === "refused" ? "resume" : scenario;
    const retry = action === "retry";
    const spawned = createDeferred<SpawnReceipt>();
    const finish = createDeferred();
    const settle = createDeferred();
    const prompt = "Delegate a release plan check and wait for it.";
    const task = "Review the release plan, then pause before drafting the summary.";
    let parent = 0;
    let child = 0;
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
        } else if (++child === 1 && !retry) {
          writeToolCall(response, "sessions_yield", {
            waitFor: "message",
            acknowledgment: "Release plan reviewed.",
          });
          return;
        }
        writeOpenAiResponsesText(response, {
          text: "Summary ready.",
          messageId: "summary",
          responseId: "ready",
        });
      },
    });
    const state = await createOpenClawTestState({ label: "subagent-recovery" });
    const gateway = await startGatewayWithClient({
      cfg: {
        ...createSubagentModelConfig(state.workspaceDir, {
          baseUrl: model.baseUrl + "/v1",
          modelId: "checklist",
          runtime: true,
        }),
        gateway: { controlUi: { enabled: false } },
      },
      configPath: state.configPath,
      token: "subagent-recovery-fixture",
    });
    try {
      await gateway.server.startupSettled;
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
                  await spawned.promise;
                  throw new PreparedModelRuntimePublicationSupersededError();
                },
              },
            });
          }
          return start(params);
        });
      }
      await gateway.client.request("chat.send", {
        sessionKey: "main",
        message: prompt,
        deliver: false,
        idempotencyKey: randomUUID(),
      });
      const { runId, childSessionKey } = await spawned.promise;
      await gateway.client.request("agent.wait", { runId, timeoutMs: 30000 }, { timeoutMs: 35000 });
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
        expect(child).toBe(0);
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
        agentId: "main",
        sessionKey: childSessionKey,
      });
      const scope = {
        agentId: "main",
        sessionId: session!.sessionId,
        sessionKey: childSessionKey,
        storePath: run.requesterStorePath!,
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
        const { isUndispatchedFailure } =
          await import("../agents/subagents/registry/subagent-run-recovery-control.js");
        expect(run.recovery).toBe("undispatched");
        expect(run.delivery?.status).toBe("not_required");
        expect(isUndispatchedFailure(run)).toBe(true);
        expect(session?.activeWriterRunId).toBeUndefined();
        expect(session?.lastRunId ?? runId).toBe(runId);
        expect(session?.providerOverride + "/" + session?.modelOverride).toBe(run.model);
        const { readUnreadSubagentTask } =
          await import("../config/sessions/session-pending-input-source.js");
        expect(Boolean(await readUnreadSubagentTask(scope, runId, "failed"))).toBe(true);
        expect(child).toBe(0);
      } else {
        const page = await readSessionTranscriptBoundedMessageTailPageAsync(scope, {
          offset: 0,
          maxBytes: 65536,
          maxMessages: 30,
        });
        const { isRecoverablePause, readRecoveryCheckpoint } =
          await import("../agents/subagents/registry/subagent-run-recovery-control.js");
        expect(run.recovery).toBe("checkpoint");
        expect(readRecoveryCheckpoint(run, page)).toEqual({
          acknowledgment: "Release plan reviewed.",
        });
        expect(run.completionRequesterSessionId).toBeTruthy();
        expect(run.completionRequesterLifecycleRevision).toBeTruthy();
        expect(run.controllerStorePath).toBeTruthy();
        expect(isRecoverablePause(run)).toBe(true);
      }
      const input = {
        key: childSessionKey,
        agentId: "main",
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
      const recovery = { ...input, action, target: inspected.target! };
      await expect(
        gateway.client.request("sessions.subagentRecovery", {
          ...input,
          action: "inspect",
          target: { ...recovery.target, taskRunId: "older-task" },
        }),
      ).resolves.toMatchObject({ status: "inspect-only", actions: [] });
      if (scenario === "resume") {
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
          expect(child).toBe(1);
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
      expect(child).toBe(retry ? 0 : 1);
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
        ).resolves.toMatchObject({ status: "rejected", operation: "resume", actions: [] });
        await expect(
          gateway.client.request("sessions.subagentRecovery", {
            ...recovery,
            action: "inspect",
            operation: "resume",
          }),
        ).resolves.toMatchObject({
          status: "rejected",
          operation: "resume",
          target: recovery.target,
          actions: [],
        });
        expect(subagentRuns.get(runId)?.recoveryAttempt?.admission).toBe("rejected");
        expect(child).toBe(1);
        return;
      }
      await expect(
        gateway.client.request("sessions.subagentRecovery", recovery),
      ).resolves.toMatchObject({ status: "accepted" });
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
        expect(child).toBe(1);
        return;
      }
      await expect.poll(() => child, { timeout: 10000 }).toBe(retry ? 1 : 2);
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
      await gateway.client.request(
        "agent.wait",
        { runId: successor!.runId, timeoutMs: 30000 },
        { timeoutMs: 35000 },
      );
      finish.resolve();
      if (retry) {
        const consumed = await readSessionSubmittedInput(scope, runId + ":user", {
          includeSource: true,
        });
        expect(consumed?.message).toMatchObject(original!.message);
        expect(consumed?.state).toBeUndefined();
        expect(consumed?.messageSeq).toBeGreaterThan(0);
        expect(await readSessionSubmittedInput(scope, successor!.runId + ":user")).toBeUndefined();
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
  90000,
);
