import path from "node:path";
import { expect, it } from "vitest";
import {
  appendTranscriptMessages,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { buildCronFailureRepairBrief } from "../cron/service/failure-repair-brief.js";
import { buildPersistedUserTurnMessage } from "../sessions/user-turn-transcript.message.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { projectChatDisplayMessages } from "./chat-display-projection.js";
import { readChatHistoryPage } from "./server-methods/chat-history-pages.js";
import { projectPendingInputMessage } from "./server-methods/chat-pending-inputs.js";
import { projectSessionMessagePayload } from "./session-transcript-message.js";

const watcherNotice =
  'Session "agent:main:watched" changed (other actor). Reconcile before acting: session_status sessionKey "agent:main:watched" changesSince 12.';

it.each(["cron_failure_repair", "restart", "session_state", "session"] as const)(
  "keeps private %s instructions out of pending, live, and reloaded chat",
  async (sourceTool) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const entry = { sessionId: "automation-repair", updatedAt: 1 };
      const scope = {
        agentId: "main",
        sessionKey: "agent:main:automation-repair",
        sessionId: entry.sessionId,
        storePath: path.join(state.sessionsDir("main"), "sessions.json"),
      };
      await replaceSessionEntry(scope, entry);
      const brief =
        sourceTool === "session_state" || sourceTool === "session"
          ? watcherNotice
          : buildCronFailureRepairBrief({
              job: makeCronJob({ id: "queue-check" }),
              consecutiveErrors: 2,
              error: "The queue helper is unavailable.",
              runAtMs: 1,
            });
      const sourceSummary = "“Queue check” requested a repair";
      const repair = buildPersistedUserTurnMessage({
        text: brief,
        timestamp: 2,
        provenance: {
          kind: "internal_system",
          sourceTool,
          sourceSummary,
          jobId: "queue-check",
        },
      });
      const human = { role: "user", content: "Keep checking the queue.", timestamp: 1 };
      const answer = {
        role: "assistant",
        content: "Updated the queue helper path.",
        timestamp: 3,
        __openclaw: { runId: "cron-failure-repair:repair-1" },
      };
      const quote = { ...human, content: brief, timestamp: 4 };
      await appendTranscriptMessages(scope, {
        messages: [human, repair, answer, quote].map((message, index) => ({
          eventId: `message-${index}`,
          message,
          now: index + 1,
        })),
      });
      const history = await readChatHistoryPage({
        ...scope,
        entry,
        provider: undefined,
        sessionAgentId: scope.agentId,
        canonicalKey: scope.sessionKey,
        max: 20,
        maxHistoryBytes: 100_000,
        effectiveMaxChars: 20_000,
        offset: undefined,
        messageId: undefined,
      });
      const live = (message: unknown) =>
        projectSessionMessagePayload({ message, sessionKey: scope.sessionKey }).payload;
      if (sourceTool === "cron_failure_repair") {
        const card = { role: "custom", customType: "cron-failure-repair", content: sourceSummary };
        expect(history.messages).toMatchObject([human, card, answer, quote]);
        expect(live(repair)?.message).toMatchObject(card);
        expect(JSON.stringify([history.messages[1], live(repair)])).not.toContain("queue helper");
      } else {
        expect(history.messages).toMatchObject([human, answer, quote]);
        expect(live(repair)).toBeUndefined();
      }
      if (sourceTool === "restart") {
        expect(history.messages[1]).toMatchObject({
          __openclaw: { turnBoundary: true, continuation: { source: "restart" } },
        });
      }
      expect(live(answer)?.message).toMatchObject(answer);
      if (sourceTool === "restart") {
        const hidden = projectSessionMessagePayload({
          message: repair,
          sessionKey: scope.sessionKey,
          projectionState: { assistantErrorPending: false, turnBoundaryPending: false },
        });
        expect(hidden.projectionState.turnBoundaryPending).toBe("restart");
        const continued = projectSessionMessagePayload({
          message: answer,
          sessionKey: scope.sessionKey,
          projectionState: hidden.projectionState,
        });
        expect(continued.payload?.message).toMatchObject({
          ...answer,
          __openclaw: {
            runId: "cron-failure-repair:repair-1",
            turnBoundary: true,
            continuation: { source: "restart" },
          },
        });
      }
      const pending = projectPendingInputMessage(
        {
          id: "repair-1",
          runId: "cron-failure-repair:repair-1",
          message: repair,
          acceptedAt: 2,
          state: "queued",
        },
        20_000,
      );
      expect(pending).toBeUndefined();
      expect(await loadTranscriptEvents(scope)).toContainEqual(
        expect.objectContaining({ type: "message", message: expect.objectContaining(repair) }),
      );
      if (sourceTool === "session_state") {
        expect(repair).toHaveProperty("display", false);
      } else {
        expect(repair).not.toHaveProperty("display");
      }
    });
  },
);

it("hides complete legacy watcher batches without hiding generic system wakes or human quotes", () => {
  const internal = (content: string) => ({
    role: "user",
    content,
    timestamp: 1,
    provenance: { kind: "internal_system", sourceTool: "session" },
  });
  const human = { role: "user", content: watcherNotice, timestamp: 2 };
  const generic = internal("Deploy finished. Check the result.");
  const mixed = internal(`${watcherNotice}\nAnother event needs attention.`);
  const mismatched = internal(
    watcherNotice.replace('sessionKey "agent:main:watched"', 'sessionKey "agent:main:other"'),
  );
  const visible = [human, generic, mixed, mismatched];
  expect(
    projectChatDisplayMessages([internal(`${watcherNotice}\n${watcherNotice}`), ...visible]),
  ).toMatchObject(visible);
});
