import path from "node:path";
import {
  createTurnHistoryHarness,
  registerTurnHistoryContract,
} from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { beforeEach, describe, expect, vi } from "vitest";
import { nativeCommandItem } from "./codex-app-server.test-fixtures.js";
import { itemNotification, turnCompleted } from "./protocol.test-helpers.js";
import {
  bindProductionHarnessHostCapabilitiesForTest,
  createParams,
  createStartedThreadHarness,
  fastWait,
  queueActiveRunMessageForTest,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
} from "./run-attempt-test-harness.js";

setupRunAttemptTestHooks({ sessionOwner: null });

let phase: string | undefined;
const harness = createTurnHistoryHarness(
  async (run, play, options?: { abortSignal?: AbortSignal }) => {
    const params = createParams(path.join(run.workspaceDir, "session.jsonl"), run.workspaceDir, {
      prompt: run.prompt,
      runId: run.runId,
      sessionId: run.scope.sessionId,
      sessionKey: run.scope.sessionKey,
    });
    params.agentId = run.scope.agentId;
    params.sessionTarget = run.scope;
    params.userTurnTranscriptRecorder = run.promptRecorder;
    params.abortSignal = options?.abortSignal;
    params.timeoutMs = 30_000;
    const closeHost = await bindProductionHarnessHostCapabilitiesForTest(params);
    const server = createStartedThreadHarness();
    try {
      const attempt = runCodexAppServerAttempt(params);
      await attempt.waitForTurnAccepted();
      let messages = 0;
      await play({
        say: async (text) => {
          const item = {
            type: "agentMessage",
            id: `message-${++messages}`,
            ...(phase ? { phase } : {}),
          };
          await server.notify(itemNotification("item/started", { ...item, text: "" }));
          await server.notify(itemNotification("item/completed", { ...item, text }));
        },
        tool: async (id) => {
          await server.notify(
            itemNotification("item/started", nativeCommandItem(id, "inProgress", null)),
          );
          await server.notify(
            itemNotification("item/completed", nativeCommandItem(id, "completed", 1)),
          );
        },
        steer: async (text) => {
          expect(
            queueActiveRunMessageForTest(params.sessionId, text, {
              debounceMs: 0,
              isInboundUserMessage: true,
              toolAuthorityFingerprint: params.toolAuthorityFingerprint,
              userTurnTranscriptRecorder: run.steerRecorder(text),
            }),
          ).toBe(true);
          await vi.waitFor(
            () => expect(server.requests.map(({ method }) => method)).toContain("turn/steer"),
            fastWait,
          );
        },
      });
      if (!options?.abortSignal?.aborted) {
        await server.notify(turnCompleted({ id: "turn-1", status: "completed", items: [] }));
      }
      return await attempt;
    } finally {
      closeHost();
    }
  },
);

describe.each(["partial_answer", "final_answer", undefined])("phase %s", (value) => {
  beforeEach(() => {
    phase = value;
  });
  registerTurnHistoryContract(harness);
});
