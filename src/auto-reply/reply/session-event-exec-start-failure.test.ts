import "../../test-utils/prepare-compiled-subprocesses.js";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { wakeOwedExec } from "../../agents/bash-tools.exec-notify.js";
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
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { resetSystemEventsForTest } from "../../infra/system-events.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { owe } from "../../sessions/owed.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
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
  { scenario: "first try", attempts: 1 },
  { scenario: "retry", attempts: 2 },
  { scenario: "success without a native phase", attempts: 1 },
  { scenario: "setup fails after start", attempts: 2 },
  { scenario: "folded retry", attempts: 2 },
  { scenario: "exhausted", attempts: 2, endCause: "failed" },
  { scenario: "stop during start", attempts: 1, endCause: "user-stop" },
  { scenario: "internal abort", attempts: 1, endCause: "failed" },
  { scenario: "stop waiting for retry", attempts: 1, endCause: "user-stop" },
  { scenario: "failure after commit", attempts: 1 },
  { scenario: "started without commit", attempts: 1, endCause: "failed" },
])("saved exec result: $scenario", async ({ scenario, attempts, endCause }, { signal }) => {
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
      await replaceSessionEntry(scope, {
        sessionId,
        lifecycleRevision: "original",
        updatedAt: Date.now(),
        sessionStartedAt: Date.now(),
        permissionMode: "full",
      });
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
        } else if (scenario === "exhausted" || (scenario !== "first try" && calls === 1)) {
          throw new Error("Sandbox container mount inspection timed out.");
        } else {
          await admitModelTurn(params);
        }
        return { payloads: [{ text: "Result received." }], meta: { durationMs: 1 } };
      });
      try {
        const target = await captureSessionEventTargetForHost(scope.agentId, scope.sessionKey);
        const to = chatRef({ ...scope, storePath: target.storePath! });
        const results = scenario === "folded retry" ? ["RESULT_A", "RESULT_B"] : ["RESULT_A"];
        const owed = results.map((text, index) => ({
          id: `exec:${index}`,
          to,
          kind: "exec" as const,
          text,
        }));
        await Promise.all(owed.map(owe));
        const options = { expectedTarget: target, abortSignal: controller.signal };
        const onWake = (cancel: () => boolean) => {
          if (calls && scenario === "stop waiting for retry") {
            cancel();
          }
        };
        const completed = vi.fn();
        const wakes = owed.map((item) => wakeOwedExec(item, options, onWake, 1, completed));
        await withinTest(Promise.all(wakes), signal);
        if (scenario === "success without a native phase") {
          expect(completed).toHaveBeenCalledOnce();
        }
        const { items } = await listSessionPendingInputs({
          ...scope,
          sessionId,
          storePath: target.storePath,
        });
        const transcript = (await loadTranscriptEvents({ ...scope, sessionId }))
          .map(readTranscriptEventMessage)
          .map((message) => JSON.stringify(message ?? ""));
        expect({
          attempts: calls,
          delivered: transcript.flatMap((message) => message.match(/RESULT_[AB]/g) ?? []),
          rows: items.map((row) => ({ state: row.state, endCause: row.endCause })),
        }).toEqual({
          attempts,
          delivered: endCause ? [] : results,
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
