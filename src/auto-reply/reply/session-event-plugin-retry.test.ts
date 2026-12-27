import "../../test-utils/prepare-compiled-subprocesses.js";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import {
  admitModelTurn,
  completionConfig,
} from "../../agents/bash-tools.lifecycle.test-support.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { resetSystemEventsForTest } from "../../infra/system-events.js";
import { withPluginRuntimePluginScope } from "../../plugins/runtime/gateway-request-scope.js";
import { createRuntimeBase } from "../../plugins/runtime/runtime-base.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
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
