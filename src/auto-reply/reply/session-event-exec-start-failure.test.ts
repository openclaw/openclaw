import "../../test-utils/prepare-compiled-subprocesses.js";
import { assert, expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import * as execNotify from "../../agents/bash-tools.exec-notify.js";
import {
  admitModelTurn,
  completionConfig,
} from "../../agents/bash-tools.lifecycle.test-support.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  listSessionPendingInputs,
  loadTranscriptEvents,
  replaceSessionEntry,
  stageSessionPendingInput,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { captureQueuedOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.js";
import {
  pairedOperator,
  recoveryFixture,
} from "../../gateway/operator-run-recovery.test-support.js";
import { continueSessionQueuedInputs } from "../../gateway/queued-chat-inputs.js";
import { resetSystemEventsForTest } from "../../infra/system-events.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import type { PluginHookBeforeMessageWriteEvent } from "../../plugins/hook-types.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { chatRef } from "../../sessions/chat-ref.js";
import * as owedStore from "../../sessions/owed.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { captureSessionEventTargetForHost } from "./session-event-handoff.js";

vi.mock(import("../../agents/embedded-agent-runner/run.js"), async (original) => ({
  ...(await original()),
  runEmbeddedAgent: vi.fn(),
}));
const model = vi.mocked(runEmbeddedAgent);
await Promise.all([
  import("../dispatch.js"),
  import("./get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

it.for([
  { scenario: "block rewrite", attempts: 2, rewrite: "blocks" },
  { scenario: "block exhaustion", attempts: 2, rewrite: "blocks", endCause: "failed" },
  { scenario: "string rewrite", attempts: 2, rewrite: "string" },
  { scenario: "restart after string rewrite", attempts: 2, rewrite: "string", restart: true },
  { scenario: "restart after block rewrite", attempts: 2, rewrite: "blocks", restart: true },
  {
    scenario: "hook activated after restart",
    attempts: 2,
    rewrite: "string",
    restart: true,
    lateHook: true,
  },
  { scenario: "restart after metadata rewrite", attempts: 2, rewrite: "metadata", restart: true },
  {
    scenario: "restart after legacy fold",
    attempts: 1,
    rewrite: "string",
    restart: true,
    legacy: "RESULT_A\nRESULT_B",
  },
  {
    scenario: "restart after legacy staging",
    attempts: 1,
    rewrite: "string",
    restart: true,
    legacy: "hook:RESULT_A",
  },
  { scenario: "retry", attempts: 2 },
  { scenario: "success without a native phase", attempts: 1 },
  { scenario: "setup fails after start", attempts: 2 },
  { scenario: "folded retry", attempts: 2, rewrite: "blocks" },
  { scenario: "fold committed without acknowledgement", attempts: 1 },
  { scenario: "recovered fold committed without acknowledgement", attempts: 1, recovered: true },
  { scenario: "exhausted", attempts: 2, endCause: "failed" },
  { scenario: "stop during start", attempts: 1, endCause: "user-stop" },
  { scenario: "internal abort", attempts: 1, endCause: "failed" },
  { scenario: "stop waiting for retry", attempts: 1, endCause: "user-stop" },
  { scenario: "failure after commit", attempts: 1 },
  { scenario: "started without commit", attempts: 1, endCause: "failed" },
])("saved exec result: $scenario", async (test, { signal, onTestFinished }) => {
  const { scenario, attempts, endCause, rewrite, recovered, legacy } = test;
  const lostFoldReply = recovered || scenario === "fold committed without acknowledgement";
  await withOpenClawTestState(
    { label: "owed-start-failure", env: { OPENCLAW_TEST_FAST: "0" } },
    async (state) => {
      let calls = 0;
      const config = completionConfig(state.workspaceDir);
      setRuntimeConfigSnapshot(config);
      await state.writeConfig(config);
      openOpenClawStateDatabase();
      const scope = { agentId: "main", sessionKey: "agent:main:owed-start" };
      const sessionId = "owed-start-session";
      const restart = test.restart
        ? await recoveryFixture(state.stateDir, ensureProfileForEmail("exec@example.test").id, {
            ...scope,
            sessionId,
            config,
            device: pairedOperator(),
          })
        : undefined;
      await replaceSessionEntry(scope, {
        ...restart?.entry,
        sessionId,
        lifecycleRevision: "original",
        updatedAt: Date.now(),
        sessionStartedAt: Date.now(),
        permissionMode: "full",
      });
      const hookInputs: unknown[] = [];
      const installHook = () => {
        const registry = createEmptyPluginRegistry();
        registry.typedHooks.push({
          hookName: "before_message_write",
          pluginId: "rewrite",
          source: "test",
          handler: ({ message }: PluginHookBeforeMessageWriteEvent) => {
            if (message.role === "user") {
              hookInputs.push(message.content);
            }
            if (message.role === "user" && typeof message.content === "string") {
              if (rewrite === "metadata") {
                return { message: { ...message, timestamp: message.timestamp + 1 } };
              }
              const text = `hook:${message.content}`;
              return {
                message: {
                  ...message,
                  content: rewrite === "blocks" ? [{ type: "text" as const, text }] : text,
                },
              };
            }
            return undefined;
          },
        });
        initializeGlobalHookRunner(registry);
        onTestFinished(resetGlobalHookRunner);
      };
      if (rewrite && !test.lateHook) {
        installHook();
      }
      const controller = new AbortController();
      model.mockReset().mockImplementation(async (params) => {
        calls++;
        if (
          calls === 1 &&
          (scenario === "setup fails after start" || scenario === "success without a native phase")
        ) {
          await params.preparedRunAdmission?.admit("gateway", params.runId);
          await params.onExecutionStarted?.();
          await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
        }
        if (scenario === "stop during start" || scenario === "internal abort") {
          controller.abort(
            createAgentRunDirectAbortError(
              scenario === "internal abort" ? "watchdog" : "user-stop",
            ),
          );
        }
        if (scenario === "failure after commit") {
          await admitModelTurn(params);
        }
        if (scenario === "started without commit") {
          params.onExecutionPhase?.({ phase: "process_spawned" });
        }
        if (scenario === "success without a native phase") {
          await params.userTurnTranscriptRecorder?.persistApproved();
        } else if (endCause || (calls === 1 && !lostFoldReply && !legacy)) {
          if (restart) {
            markGatewayRestartDraining();
          }
          throw new Error("Sandbox container mount inspection timed out.");
        } else {
          await admitModelTurn(params);
        }
        return { payloads: [{ text: "Result received." }], meta: { durationMs: 1 } };
      });
      try {
        const target = await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey);
        const to = chatRef({ ...scope, storePath: target.storePath! });
        const results =
          scenario === "folded retry" || lostFoldReply ? ["RESULT_A", "RESULT_B"] : ["RESULT_A"];
        const owed = results.map((text, index) => ({
          id: `exec:${index}`,
          to,
          kind: "exec" as const,
          text,
          originFacts: restart
            ? { operatorSource: captureQueuedOperatorRecoverySource(restart.sourceAuthority) }
            : recovered
              ? { sourceRunId: "same-launch" }
              : undefined,
        }));
        for (const item of owed) {
          await owedStore.owe(item);
          if (legacy || (recovered && item === owed[0])) {
            const staged = await stageSessionPendingInput(
              { ...scope, sessionId, storePath: target.storePath },
              {
                runId: "earlier-turn",
                message: {
                  role: "user",
                  content: legacy ?? item.text,
                  timestamp: Date.now(),
                  idempotencyKey: item.id,
                  provenance: { kind: "internal_system", sourceTool: "exec" },
                },
                assertCurrent() {},
              },
            );
            assert.isDefined(staged);
            staged.relinquish();
            await staged.settled?.();
          }
        }
        if (lostFoldReply) {
          const fold = owedStore.fold;
          const spy = vi.spyOn(owedStore, "fold").mockImplementationOnce(async (...args) => {
            await fold(...args);
            throw new Error("Fold reply lost after commit");
          });
          onTestFinished(() => spy.mockRestore());
        }
        const options = { expectedTarget: target, abortSignal: controller.signal };
        const onWake = (cancel: () => boolean) => {
          if (calls && scenario === "stop waiting for retry") {
            cancel();
          }
        };
        const completed = vi.fn();
        if (!legacy) {
          const wakes = owed.map((item) =>
            execNotify.wakeOwedExec(item, options, onWake, 1, completed),
          );
          await withinTest(Promise.all(wakes), signal);
        }
        if (restart) {
          expect(calls).toBe(legacy ? 0 : 1);
          resetGatewayWorkAdmission();
          if (test.lateHook) {
            installHook();
          }
          using wake = vi.spyOn(execNotify, "wakeOwedExec");
          await continueSessionQueuedInputs(restart.context, restart.target, {
            signal,
            assertCurrent: restart.assertCurrent,
          });
          await withinTest(Promise.all(wake.mock.results.map((result) => result.value)), signal);
        }
        if (scenario === "success without a native phase") {
          expect(completed).toHaveBeenCalledOnce();
        }
        const { items } = await listSessionPendingInputs({
          ...scope,
          sessionId,
          storePath: target.storePath,
        });
        const messages = (await loadTranscriptEvents({ ...scope, sessionId })).map(
          readTranscriptEventMessage,
        );
        if (restart) {
          expect(hookInputs).toEqual(
            rewrite === "metadata" ? ["RESULT_A", "RESULT_A"] : [legacy ?? "RESULT_A"],
          );
          expect(items).toEqual([]);
          expect(calls).toBe(attempts);
          expect(messages.filter((m) => m?.role === "user").map((m) => m?.content)).toEqual([
            rewrite === "blocks"
              ? [{ type: "text", text: "hook:RESULT_A" }]
              : rewrite === "metadata"
                ? "RESULT_A"
                : `hook:${legacy ?? "RESULT_A"}`,
          ]);
          return;
        }
        const transcript = messages.map((message) => JSON.stringify(message ?? ""));
        expect({
          attempts: calls,
          delivered: transcript.flatMap((message) => message.match(/(?:hook:)*RESULT_[AB]/g) ?? []),
          rows: items.map((row) => ({ state: row.state, endCause: row.endCause })),
        }).toEqual({
          attempts,
          delivered: endCause ? [] : rewrite ? ["hook:RESULT_A", ...results.slice(1)] : results,
          rows: endCause ? [{ state: "cancelled", endCause }] : [],
        });
      } finally {
        await drainGlobalSingletonLifecycleState("restart");
        resetSystemEventsForTest();
        resetGatewayWorkAdmission();
      }
    },
  );
});
