import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import {
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { commitBackgroundResultToSession } from "../../../sessions/background-session-result.js";
import { beginSessionEffect } from "../../../sessions/session-controller.lifecycle.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import { createBackgroundResultPlacement } from "../../sessions/background-result-placement.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { stripSessionsYieldArtifacts } from "./attempt-sessions-yield.js";
import { normalizeCompactionRecoveryTranscriptTail } from "./attempt-transcript-helpers.js";
import { canContinueFromMessage } from "./compaction-timeout.js";

const cases = (["recovery", "yield"] as const).flatMap((caller) =>
  (["none", "before", "after", "after metadata following"] as const).flatMap((arrival) =>
    [false, true].map((bounded) => ({ caller, arrival, bounded })),
  ),
);

it.each(cases)(
  "keeps a sub-agent result that lands $arrival the failed reply when $caller trims (bounded=$bounded)",
  async ({ caller, arrival, bounded }) => {
    await withOpenClawTestState({ label: "late-result" }, async (state) => {
      const target = {
        agentId: "main",
        sessionId: "late-result",
        sessionKey: "agent:main:late-result",
        storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
        expectedWriterRunId: "running-turn",
        expectedLifecycleRevision: "revision",
      };
      await upsertSessionEntryCore(target, {
        sessionId: target.sessionId,
        updatedAt: 1,
        activeWriterRunId: target.expectedWriterRunId,
        lifecycleRevision: target.expectedLifecycleRevision,
      });
      const work = await beginSessionEffect({
        scope: target.storePath,
        identities: [target.sessionKey, target.sessionId],
        agentId: target.agentId,
        assertAllowed: () => {},
      });
      try {
        const sessionManager = guardSessionManager(
          await SessionManager.openAsync(
            target,
            state.workspaceDir,
            bounded ? { maxBytes: 64_000, maxEvents: 20 } : undefined,
          ),
          { agentId: target.agentId, sessionKey: target.sessionKey },
        );
        const resultArrives = async () => {
          const committed = await commitBackgroundResultToSession({
            agentId: target.agentId,
            sessionKey: target.sessionKey,
            text: "Sub-agent finding",
            idempotencyKey: "sub-agent-result",
            provenance: { kind: "subagent-completion" },
            config: { session: { store: target.storePath } },
          });
          expect(committed).toEqual({ ok: true });
        };
        const user = { role: "user" as const, content: "Continue the task", timestamp: 1 };
        const failed = makeAgentAssistantMessage({
          content: [],
          stopReason: caller === "yield" ? "aborted" : "error",
          errorMessage: "stopped",
          timestamp: 2,
        });
        await sessionManager.appendMessageAsync(user);
        if (arrival === "before") {
          await resultArrives();
        }
        await sessionManager.appendMessageAsync(failed);
        if (arrival === "after metadata following") {
          await sessionManager.appendCustomEntryAsync("test-usage", { value: 1 });
        }
        if (arrival === "after" || arrival === "after metadata following") {
          await resultArrives();
          await sessionManager.appendCustomEntryAsync("test-metadata", { value: 1 });
        }
        const messages = [user, failed];
        const activeSession = {
          messages,
          agent: { state: { messages: [...messages] } },
          sessionManager,
        };
        const stored = async () =>
          (await loadTranscriptEvents(target))
            .filter(isRecord)
            .flatMap((event) => (isRecord(event.message) ? [event.message] : []));
        const results = async () =>
          (await stored()).filter((message) => message.model === "automation-result");
        const replies = async () =>
          (await stored()).filter((message) => message.errorMessage === "stopped");
        const expectedResults = arrival === "none" ? 0 : 1;
        expect(await results()).toHaveLength(expectedResults);
        for (const message of await results()) {
          expect(message.openclawModelPlacement).toBe("pending");
        }
        expect(await replies()).toHaveLength(1);

        const failure = await (
          caller === "recovery"
            ? normalizeCompactionRecoveryTranscriptTail({ activeSession, sessionManager })
            : stripSessionsYieldArtifacts(activeSession)
        ).then(
          () => undefined,
          (error: unknown) => String(error),
        );

        expect({
          failure,
          results: (await results()).length,
          failedReplies: (await replies()).length,
        }).toEqual({ failure: undefined, results: expectedResults, failedReplies: 0 });
        expect(canContinueFromMessage(activeSession.agent.state.messages.at(-1))).toBe(true);

        const reopened = await SessionManager.openAsync(target, state.workspaceDir);
        expect(reopened.getLeafId()).toBe(sessionManager.getLeafId());
        const placement = createBackgroundResultPlacement(reopened);
        try {
          expect((await placement.beforeRequest()) ?? []).toHaveLength(expectedResults);
          expect(await placement.beforeRequest()).toBeUndefined();
        } finally {
          placement.dispose();
        }
        const context = JSON.stringify(
          (await SessionManager.openAsync(target, state.workspaceDir)).buildSessionContext()
            .messages,
        );
        expect(context.split("Sub-agent finding")).toHaveLength(expectedResults + 1);
      } finally {
        work.release();
      }
    });
  },
);
