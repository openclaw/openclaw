import "../../test-utils/prepare-compiled-subprocesses.js";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { wrapToolWithBeforeToolCallHook } from "../../agents/agent-tools.before-tool-call.js";
import {
  admitModelTurn,
  completionConfig,
} from "../../agents/bash-tools.lifecycle.test-support.js";
import { jsonTool } from "../../agents/code-mode.test-support.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { projectChatDisplayMessages } from "../../gateway/chat-display-projection.core.js";
import { createAgentEventTestHarness } from "../../gateway/server-chat.agent-events.test-harness.js";
import { persistGatewaySessionLifecycleEvent } from "../../gateway/session-lifecycle-state.js";
import { readSessionMessagesAsync } from "../../gateway/session-transcript-readers.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { resetSystemEventsForTest } from "../../infra/system-events.js";
import { withPluginRuntimePluginScope } from "../../plugins/runtime/gateway-request-scope.js";
import { createRuntimeBase } from "../../plugins/runtime/runtime-base.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { enqueueSessionEventForHost } from "./session-event-handoff.js";

// mock-isolation: Only inference is synthetic; public adapter, admission, transcript and settlement stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const model = vi.mocked(runEmbeddedAgent);
await Promise.all([
  import("../dispatch.js"),
  import("./get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

it("does not dispatch a committed plugin notice again after runtime restart", async ({
  signal,
}) => {
  await withOpenClawTestState(
    { label: "plugin-notice-retry", env: { OPENCLAW_TEST_FAST: "0" } },
    async (state) => {
      const config = completionConfig(state.workspaceDir);
      setRuntimeConfigSnapshot(config);
      await state.writeConfig(config);
      openOpenClawStateDatabase();
      const scope = { agentId: "main", sessionKey: "agent:main:plugin-notice" };
      const sessionId = "plugin-notice-session";
      await replaceSessionEntry(scope, {
        sessionId,
        lifecycleRevision: "original",
        updatedAt: Date.now(),
        sessionStartedAt: Date.now(),
        permissionMode: "full",
      });
      const committed = createDeferred();
      const finish = createDeferred();
      let hold = false;
      model.mockReset().mockImplementation(async (params) => {
        await admitModelTurn(params);
        if (hold) {
          committed.resolve();
          await finish.promise;
        }
        return { payloads: [{ text: "Notice received." }], meta: { durationMs: 1 } };
      });
      const enqueue = async (
        pluginId: string,
        idempotencyKey: string,
        presentation?: "internal",
      ) => {
        const runtime = createRuntimeBase(enqueueSessionEventForHost).system;
        return withPluginRuntimePluginScope({ pluginId }, async () => {
          const expectedTarget = await runtime.captureSessionEventTarget(
            scope.agentId,
            scope.sessionKey,
          );
          return runtime.enqueueSessionEvent("Child finished.", {
            ...scope,
            expectedTarget,
            idempotencyKey,
            presentation,
            abortSignal: signal,
          });
        });
      };
      try {
        const first = await enqueue("fixture-owner", "result-1", "internal");
        const firstOutcome = await withinTest(first.settled, signal);
        expect(firstOutcome.error).toBeUndefined();
        expect(firstOutcome).toMatchObject({ status: "completed", executionStarted: true });
        expect(model).toHaveBeenCalledTimes(1);
        await drainGlobalSingletonLifecycleState("restart");
        resetSystemEventsForTest();
        resetGatewayWorkAdmission();
        setRuntimeConfigSnapshot(config);
        const retry = await enqueue("fixture-owner", "result-1", "internal");
        const outcome = await withinTest(retry.settled, signal);
        const messages = (await loadTranscriptEvents({ ...scope, sessionId })).map(
          readTranscriptEventMessage,
        );
        expect({
          transcriptInputs: messages.filter((message) => message?.role === "user").length,
          modelDispatches: model.mock.calls.length,
        }).toEqual({ transcriptInputs: 1, modelDispatches: 1 });
        expect(messages.find((message) => message?.role === "user")).toMatchObject({
          display: false,
          provenance: {
            kind: "internal_system",
            sourceTool: "plugin",
            internalPluginId: "fixture-owner",
          },
        });
        expect(retry.id).toBe(first.id);
        expect(outcome).toMatchObject({
          status: "completed",
          executionStarted: false,
          previouslyCommitted: true,
          delivered: false,
        });
        for (const [pluginId, key] of [
          ["fixture-owner", "result-2"],
          ["other-plugin", "result-1"],
        ] as const) {
          await withinTest((await enqueue(pluginId, key)).settled, signal);
        }
        expect(model).toHaveBeenCalledTimes(3);
        const ordinary = (await loadTranscriptEvents({ ...scope, sessionId }))
          .map(readTranscriptEventMessage)
          .filter((message) => message?.role === "user");
        expect(ordinary.slice(1).map((message) => message?.display === false)).toEqual([
          false,
          false,
        ]);
        hold = true;
        const running = await enqueue("fixture-owner", "unfinished-result");
        try {
          await withinTest(committed.promise, signal);
          const duplicate = await enqueue("fixture-owner", "unfinished-result");
          expect(await withinTest(duplicate.settled, signal)).toMatchObject({
            status: "completed",
            previouslyCommitted: true,
            executionStarted: false,
            delivered: false,
          });
          duplicate.cancel();
          expect(model).toHaveBeenCalledTimes(4);
        } finally {
          finish.resolve();
          expect(await withinTest(running.settled, signal)).toMatchObject({
            status: "completed",
            executionStarted: true,
          });
        }
        expect(
          (await loadTranscriptEvents({ ...scope, sessionId }))
            .map(readTranscriptEventMessage)
            .filter((message) => message?.role === "user"),
        ).toHaveLength(4);
        model.mockImplementationOnce(async () => {
          throw new Error("failed before committing input");
        });
        const failed = await enqueue("fixture-owner", "failed-input");
        expect(await withinTest(failed.settled, signal)).toMatchObject({ status: "failed" });
        expect(
          (await loadTranscriptEvents({ ...scope, sessionId }))
            .map(readTranscriptEventMessage)
            .filter((message) => message?.idempotencyKey === failed.id),
        ).toHaveLength(0);
        const retriedFailure = await enqueue("fixture-owner", "failed-input");
        expect(
          (await withinTest(retriedFailure.settled, signal)).previouslyCommitted,
        ).toBeUndefined();
      } finally {
        finish.resolve();
        await drainGlobalSingletonLifecycleState("restart");
        resetSystemEventsForTest();
        resetGatewayWorkAdmission();
      }
    },
  );
});

it.for(["plugin", "human"] as const)(
  "keeps finalization failure visibility after a completed tool on an optional %s turn",
  async (origin, { signal, onTestFinished }) => {
    await withOpenClawTestState(
      { label: "plugin-finalization", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const config = completionConfig(state.workspaceDir);
        config.agents = {
          ...config.agents,
          defaults: { ...config.agents?.defaults, silentReply: { group: "allow" } },
        };
        setRuntimeConfigSnapshot(config);
        await state.writeConfig(config);
        openOpenClawStateDatabase();
        const scope = {
          agentId: "main",
          sessionKey: "agent:main:telegram:group:-100000001:topic:42",
          sessionId: "mailbox-wake",
        };
        await replaceSessionEntry(scope, {
          sessionId: scope.sessionId,
          updatedAt: Date.now(),
          chatType: "group",
          delivery: normalizeSessionDeliveryState({
            context: { channel: "telegram", to: "-100000001", threadId: 42 },
          }),
        });
        const writes: Promise<void>[] = [];
        const gateway = createAgentEventTestHarness({
          lifecycleErrorRetryGraceMs: 0,
          persistGatewaySessionLifecycleEventForEvent(params) {
            const write = persistGatewaySessionLifecycleEvent({ ...params, ...scope });
            writes.push(write);
            return write;
          },
        });
        onTestFinished(() => gateway.handler.dispose());
        onTestFinished(
          onAgentEvent((event) => {
            if (event.sessionKey === scope.sessionKey && event.stream === "lifecycle") {
              writes.push(Promise.resolve(gateway.handler(event)));
            }
          }),
        );
        const ack = jsonTool("mail_ack", true, "Acknowledge mail");
        let cleanup;
        model.mockReset().mockImplementationOnce(async (params) => {
          await admitModelTurn(params);
          const owner = params.replyOperation;
          assert(owner);
          const attempt = owner.watchdog.attachAttempt({
            assertCurrent: () => owner.abortSignal.throwIfAborted(),
          });
          try {
            const tool = wrapToolWithBeforeToolCallHook(ack, { watchdogAttempt: attempt });
            await tool.execute("ack-call", {}, owner.abortSignal);
            owner.freezeAbort();
            const deadline = owner.watchdog.snapshot().cleanupDeadlineAtMs;
            assert(deadline);
            cleanup = await owner.watchdog.tick(deadline + 1);
            throw new Error("Synthetic finalization failure");
          } finally {
            attempt.close();
          }
        });
        if (origin === "plugin") {
          const runtime = createRuntimeBase(enqueueSessionEventForHost).system;
          const receipt = await withPluginRuntimePluginScope(
            { pluginId: "mail-fixture" },
            async () =>
              runtime.enqueueSessionEvent("Check the mailbox.", {
                ...scope,
                expectedTarget: await runtime.captureSessionEventTarget(
                  scope.agentId,
                  scope.sessionKey,
                ),
                idempotencyKey: "mail-check",
                abortSignal: signal,
              }),
          );
          expect((await withinTest(receipt.settled, signal)).status).toBe("failed");
        } else {
          const { getReplyFromConfig } = await import("../../plugin-sdk/reply-runtime.js");
          await getReplyFromConfig(
            {
              Body: "Check the mailbox.",
              SessionKey: scope.sessionKey,
              Provider: "telegram",
              Surface: "telegram",
              ChatType: "group",
              WasMentioned: false,
            },
            {},
            config,
          );
        }
        await Promise.all(writes);
        expect(ack.execute).toHaveBeenCalledOnce();
        expect(cleanup).toMatchObject({ reason: "cleanup_pending" });
        expect(model.mock.calls[0]?.[0].terminalReplyExpectation).toBe("optional");
        const reports = (await loadTranscriptEvents(scope)).filter(
          (row) => isRecord(row) && row.customType === "run-failed-before-reply",
        );
        expect(reports).toMatchObject([
          { display: origin === "human", details: { error: "Synthetic finalization failure" } },
        ]);
        const history = projectChatDisplayMessages(
          await readSessionMessagesAsync(scope, {
            mode: "full",
            reason: "finalization visibility",
          }),
        );
        expect(history.filter((row) => row.openclawRunError)).toHaveLength(
          origin === "human" ? 1 : 0,
        );
      },
    );
  },
);
