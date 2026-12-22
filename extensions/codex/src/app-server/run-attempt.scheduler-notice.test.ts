import path from "node:path";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { loadUserTurnTranscriptRecorderFactoryForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it } from "vitest";
import type { CodexTurnStartParams } from "./protocol.js";
import {
  assistantMessage,
  createResumeHarness,
  createStartedThreadHarness,
  createTestParams,
  runCodexAppServerAttempt,
  setupRunAttemptTestHooks,
  tempDir,
  userMessage,
} from "./run-attempt-test-harness.js";
import { writeCodexAppServerBinding } from "./session-binding.test-helpers.js";
import { attachSqliteSessionTarget } from "./sqlite-session.test-helpers.js";

setupRunAttemptTestHooks({ sessionOwner: null });

describe("Codex scheduler notice context", () => {
  it.each(["started", "resumed"] as const)(
    "quotes the scheduler notice before the admitted reply (%s)",
    async (mode) => {
      const params = createTestParams();
      params.agentId = "main";
      await attachSqliteSessionTarget(params, path.join(tempDir, "sessions.sqlite"), "session-1");
      const target = {
        agentId: "main",
        sessionId: params.sessionId,
        sessionKey: params.sessionKey!,
        storePath: params.sessionTarget!.storePath!,
      };
      const manager = await SessionManager.openAsync(target, params.workspaceDir);
      await manager.appendMessageAsync(userMessage("Keep the fleet healthy.", 1));
      await manager.appendMessageAsync(assistantMessage("Watching it.", 2));
      const mirror = {
        openclawDeliveryMirror: {
          kind: "plugin-notice",
          pluginId: "cron",
          type: "system-notice",
          data: {},
        },
      };
      await manager.appendMessageAsync({
        ...assistantMessage("PAUSED_FLEET_JOB", 40),
        provider: "openclaw",
        model: "delivery-mirror",
        ...mirror,
      });
      const createRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
      const recorder = createRecorder({
        input: { text: "Fix it", idempotencyKey: `${params.runId}:user` },
        target: { ...target, sessionEntry: undefined },
      });
      await recorder.persistApproved();
      params.userTurnTranscriptRecorder = recorder;
      params.suppressNextUserMessagePersistence = true;
      params.prompt = "Fix it";
      if (mode === "resumed") {
        await writeCodexAppServerBinding(params.sessionFile, {
          threadId: "thread-existing",
          cwd: params.workspaceDir,
          model: params.modelId,
          modelProvider: "openai",
          historyCoveredThrough: new Date(30).toISOString(),
          dynamicToolsFingerprint: "[]",
          webSearchThreadConfigFingerprint: JSON.stringify({
            "features.standalone_web_search": false,
            web_search: "disabled",
          }),
        });
      }
      const harness = mode === "resumed" ? createResumeHarness() : createStartedThreadHarness();
      const run = runCodexAppServerAttempt(params);
      await run.waitForTurnAccepted();
      await harness.completeTurn({
        threadId: mode === "resumed" ? "thread-existing" : "thread-1",
        turnId: "turn-1",
      });
      expect((await run).terminal).toEqual({ kind: "ok" });
      const request = harness.requests.find(({ method }) => method === "turn/start")!
        .params as CodexTurnStartParams;
      const input = request.input
        .flatMap((item) => (item.type === "text" ? [item.text] : []))
        .join("\n");
      const notice = input.indexOf("Scheduler notice shown to the user in this conversation");
      expect(notice, input).toBeGreaterThan(-1);
      expect(input.indexOf("PAUSED_FLEET_JOB")).toBeGreaterThan(notice);
      expect(input.lastIndexOf("Fix it")).toBeGreaterThan(input.indexOf("PAUSED_FLEET_JOB"));
      expect(input.split("PAUSED_FLEET_JOB")).toHaveLength(2);
      expect(input).not.toContain("[assistant]\nPAUSED_FLEET_JOB");
    },
  );
});
