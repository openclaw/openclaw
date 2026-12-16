import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  appendTranscriptMessage,
  loadTranscriptEvents,
} from "../../config/sessions/session-accessor.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import {
  initSessionState,
  readSessionStore as readSessionStoreFast,
  writeSessionStore as writeSessionStoreFast,
} from "./test/session.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawAgentDatabasesAsync();
    cleanup();
  }),
);

describe("terminal completion session reuse", () => {
  it.each(["failed", "timeout", "killed"] as const)(
    "reuses a %s session without changing its transcript when a later channel source arrives",
    async (status) => {
      const storePath = path.join(tempDirs.make("openclaw-terminal-completion-"), "sessions.json");
      const sessionKey = "agent:main:slack:fixture:direct:requester";
      const sessionId = "completion-session";
      const sourceRunId = "announce:child:succeeded";
      const retained = {
        sessionId,
        lifecycleRevision: "completion-revision",
      };
      await writeSessionStoreFast(storePath, {
        [sessionKey]: { ...retained, status, abortedLastRun: true, updatedAt: Date.now() },
      });
      const scope = { agentId: "main", storePath, sessionId };
      await appendTranscriptMessage(
        { ...scope, sessionKey },
        {
          eventId: "completion-input",
          message: {
            role: "user",
            content: "The child task completed.",
            idempotencyKey: `${sourceRunId}:user`,
            provenance: {
              kind: "inter_session",
              sourceChannel: "internal",
              sourceTool: "agent_harness_completion",
              sourceSessionKey: "child",
            },
            __openclaw: { runId: sourceRunId },
          },
        },
      );
      const transcriptBefore = await loadTranscriptEvents(scope);
      const result = await initSessionState({
        cfg: { session: { store: storePath } },
        ctx: { Body: "Are you there?", SessionKey: sessionKey, Provider: "slack" },
      });
      const entry = readSessionStoreFast(storePath)[sessionKey];
      expect(result.isNewSession).toBe(false);
      expect(result.sessionId).toBe(sessionId);
      expect(result.abortedLastRun).toBe(false);
      expect(entry).toMatchObject(retained);
      expect(entry?.status).toBeUndefined();
      expect(entry?.abortedLastRun).toBeUndefined();
      expect(await loadTranscriptEvents(scope)).toEqual(transcriptBefore);
    },
  );
});

it("keeps the main conversation when the stopped run saves its partial reply after Stop", async () => {
  const storePath = path.join(tempDirs.make("openclaw-main-stop-"), "sessions.json");
  const sessionKey = "agent:main:main";
  const sessionId = "stopped-main";
  const scope = { agentId: "main", storePath, sessionId, sessionKey };
  await writeSessionStoreFast(storePath, {
    [sessionKey]: {
      sessionId,
      lifecycleRevision: "before-stop",
      status: "killed",
      abortedLastRun: true,
      lastRunId: "stopped-run",
      updatedAt: Date.now(),
    },
  });
  await appendTranscriptMessage(scope, {
    eventId: "partial-reply",
    message: { role: "assistant", content: "Working", stopReason: "aborted" },
  });
  const before = await loadTranscriptEvents(scope);
  const result = await initSessionState({
    cfg: { session: { store: storePath } },
    ctx: { Body: "Continue", SessionKey: sessionKey, Provider: "webchat" },
  });
  expect(result.isNewSession).toBe(false);
  expect(readSessionStoreFast(storePath)[sessionKey]?.lifecycleRevision).toBe("before-stop");
  expect(await loadTranscriptEvents(scope)).toEqual(before);
});
