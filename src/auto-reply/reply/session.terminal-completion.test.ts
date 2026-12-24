import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  appendTranscriptMessage,
  loadTranscriptEvents,
} from "../../config/sessions/session-accessor.js";
import { deriveSessionLifecycleSnapshot } from "../../config/sessions/session-run-lifecycle-projection.js";
import {
  buildSessionTranscriptTurnExpectedState,
  sessionMatchesExpectedTranscriptTurn,
} from "../../config/sessions/session-transcript-turn-state.js";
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

  it("keeps a recovered visible-turn entry a matching adoption preimage when the next run starts", async () => {
    const storePath = path.join(
      tempDirs.make("openclaw-terminal-recovery-preimage-"),
      "sessions.json",
    );
    const sessionKey = "agent:main:slack:fixture:direct:requester";
    const sessionId = "recovery-preimage-session";
    const sourceRunId = "announce:child:succeeded-preimage";
    await writeSessionStoreFast(storePath, {
      [sessionKey]: {
        sessionId,
        lifecycleRevision: "recovery-preimage-revision",
        status: "killed",
        abortedLastRun: true,
        updatedAt: Date.now(),
      },
    });
    const scope = { agentId: "main", storePath, sessionId };
    await appendTranscriptMessage(
      { ...scope, sessionKey },
      {
        eventId: "recovery-preimage-input",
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
    const result = await initSessionState({
      cfg: { session: { store: storePath } },
      ctx: { Body: "Queued after the restart", SessionKey: sessionKey, Provider: "slack" },
    });
    expect(result.isNewSession).toBe(false);
    const recovered = readSessionStoreFast(storePath)[sessionKey];
    if (!recovered) {
      throw new Error("expected the recovered session entry");
    }
    expect(recovered.status).toBeUndefined();

    const expectation = buildSessionTranscriptTurnExpectedState(recovered);
    const startedAt = Date.now() + 1;
    const projected = {
      ...recovered,
      ...deriveSessionLifecycleSnapshot({
        session: recovered,
        event: { runId: "replayed-run", ts: startedAt, data: { phase: "start", startedAt } },
      }),
    };
    expect(
      sessionMatchesExpectedTranscriptTurn(
        { entry: projected },
        { expectedSessionId: recovered.sessionId, expectedSessionState: expectation },
      ),
    ).toBe(true);
  });
});
