import "../../test-utils/prepare-compiled-subprocesses.js";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import {
  admitModelTurn,
  completionConfig,
} from "../../agents/bash-tools.lifecycle.test-support.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import {
  listSessionPendingInputs,
  loadTranscriptEvents,
  replaceSessionEntry,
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
import { owe } from "../../sessions/owed.js";
import * as wakeOwner from "../../sessions/wake.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as routedReplies from "./route-reply.js";
import { captureSessionEventTargetForHost } from "./session-event-handoff.js";
import { configureEventState } from "./session-event.test-support.js";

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
  { scenario: "retry", route: { channel: "telegram", to: "123" } },
  { scenario: "setup fails after start", started: true },
  { scenario: "string rewrite", rewrite: "string" },
  { scenario: "folded retry", rewrite: "blocks", fold: true },
  { scenario: "restart after string rewrite", rewrite: "string", restart: true },
  { scenario: "restart after block rewrite", rewrite: "blocks", restart: true },
  { scenario: "hook activated after restart", rewrite: "string", restart: true, lateHook: true },
  { scenario: "restart after metadata rewrite", rewrite: "metadata", restart: true },
])("saved exec result: $scenario", async (test, { signal, onTestFinished }) => {
  const { rewrite } = test;
  await withOpenClawTestState(
    { label: "owed-start-failure", env: { OPENCLAW_TEST_FAST: "0" } },
    async (state) => {
      const config = await configureEventState(state, completionConfig(state.workspaceDir));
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
      model.mockReset().mockImplementationOnce(async (params) => {
        if (test.started) {
          await params.preparedRunAdmission?.admit("gateway", params.runId);
          await params.onExecutionStarted?.();
          await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
        }
        if (restart) {
          markGatewayRestartDraining();
        }
        throw new Error("Sandbox container mount inspection timed out.");
      });
      using routed = test.route
        ? vi
            .spyOn(routedReplies, "routePreparedReply")
            .mockResolvedValue({ ok: true, delivered: true })
        : undefined;
      if (test.route) {
        model.mockRejectedValueOnce(new Error("Sandbox container mount inspection timed out."));
      }
      model.mockImplementation(async (params) => {
        await admitModelTurn(params);
        return { payloads: [{ text: "Result received." }], meta: { durationMs: 1 } };
      });
      try {
        const target = await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey);
        const to = chatRef({ ...scope, storePath: target.storePath! });
        const results = test.fold ? ["RESULT_A", "RESULT_B"] : ["RESULT_A"];
        const owed = results.map((text, index) => ({
          id: `exec:${index}`,
          to,
          kind: "exec" as const,
          text,
          originFacts: restart && {
            operatorSource: captureQueuedOperatorRecoverySource(restart.sourceAuthority),
          },
        }));
        for (const item of owed) {
          await owe(item);
        }
        const admit = async () => ({ target });
        const wakes = owed.map((item) =>
          wakeOwner.wakeForOwed({
            owed: item,
            requester: "owner",
            admit,
            sessionId,
            options: { deliveryContext: test.route },
          }),
        );
        await withinTest(Promise.all(wakes.map((wake) => wake.settled)), signal);
        if (restart) {
          expect(model).toHaveBeenCalledOnce();
          resetGatewayWorkAdmission();
          if (test.lateHook) {
            installHook();
          }
          using wake = vi.spyOn(wakeOwner, "wakeForOwed");
          await continueSessionQueuedInputs(restart.context, restart.target, {
            signal,
            assertCurrent: restart.assertCurrent,
          });
          await withinTest(
            Promise.all(wake.mock.results.map((result) => result.value.settled)),
            signal,
          );
        }

        const { items } = await listSessionPendingInputs({
          ...scope,
          sessionId,
          storePath: target.storePath,
        });
        const messages = (await loadTranscriptEvents({ ...scope, sessionId })).map(
          readTranscriptEventMessage,
        );
        const text = test.fold ? "RESULT_A\nRESULT_B" : "RESULT_A";
        if (restart) {
          expect(hookInputs).toEqual(rewrite === "metadata" ? [text, text] : [text]);
        }
        expect(items).toEqual([]);
        expect(model).toHaveBeenCalledTimes(test.route ? 3 : 2);
        if (routed) {
          expect(routed.mock.calls.map(([{ plan }]) => plan.payload)).toMatchObject([
            { isError: true, text: expect.any(String) },
            { text: "Result received." },
          ]);
        }
        expect(messages.filter((m) => m?.role === "user").map((m) => m?.content)).toEqual([
          rewrite === "blocks"
            ? [{ type: "text", text: `hook:${text}` }]
            : rewrite === "string"
              ? `hook:${text}`
              : text,
        ]);
      } finally {
        await drainGlobalSingletonLifecycleState("restart");
        resetSystemEventsForTest();
        resetGatewayWorkAdmission();
      }
    },
  );
});
