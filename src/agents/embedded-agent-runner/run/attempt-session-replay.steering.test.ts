import { expect, it } from "vitest";
import { recordDeliveredCommandExchange } from "../../../config/sessions/command-transcript.js";
import type { Context } from "../../../llm/types.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import { resolveOpenClawPluginToolInputs } from "../../openclaw-tools.plugin-context.js";
import {
  createAssistant,
  holdAssistantResponse,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { withInterruptedTurn, withReplaySession } from "./attempt-session-replay.test-support.js";

registerAgentSessionLoopTestLifecycle();

it.each(["legacy", "worker"] as const)(
  "answers the original request when a status command lands before %s replay admission",
  async (mode) => {
    await withInterruptedTurn(
      false,
      async (fixture) => {
        const recordStatus = async () => {
          const exchange = await recordDeliveredCommandExchange({
            ...fixture.target,
            expectedSessionId: fixture.target.sessionId,
            commandText: "/status",
            replyText: "Status command reply",
            commandId: "concurrent-status",
            replyId: "concurrent-status-reply",
            contextFreeCommand: true,
          });
          expect(exchange.ok).toBe(true);
        };
        await withReplaySession(
          fixture,
          async (session, submit) => {
            const requests: Context["messages"][] = [];
            streamMocks.streamSimple.mockImplementation((_model, context) => {
              requests.push(structuredClone(context.messages));
              const answer = holdAssistantResponse("Original request answered.");
              answer.release();
              return answer.response;
            });

            await submit();

            expect(session.getLastAssistantText()).toBe("Original request answered.");
            expect(requests).toHaveLength(1);
            const request = JSON.stringify(requests[0]);
            expect(request.split(fixture.attempt.prompt)).toHaveLength(2);
            expect(request).not.toContain("/status");
            expect(request).not.toContain("Status command reply");
            const persisted = await SessionManager.openAsync(fixture.target);
            const messages = persisted
              .getBranch()
              .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
            expect(messages.map(({ role }) => role)).toEqual([
              "user",
              "user",
              "assistant",
              "assistant",
            ]);
            expect(messages[1]).toMatchObject({
              content: [{ type: "text", text: "/status" }],
              excludeFromContext: true,
            });
          },
          { beforeStart: recordStatus },
        );
      },
      { interruptedTurn: false, selectedOwner: mode === "worker", admittedReceipt: true },
    );
  },
);

it("saves the answer to steering that arrives while a compacted turn is resent in place", async () => {
  await withInterruptedTurn(
    true,
    async (fixture) => {
      fixture.attempt.replayCurrentTranscript = true;
      fixture.attempt.suppressNextUserMessagePersistence = true;
      const followUp = createUserTurnTranscriptRecorder({
        target: { ...fixture.target, sessionEntry: undefined },
        input: { text: "Reply with EDGE-ALIVE-PINE", timestamp: 5, idempotencyKey: "next:user" },
      });
      await followUp.stageApproved!({ runId: fixture.attempt.runId, assertCurrent: () => {} });
      try {
        await withReplaySession(fixture, async (session, submit, sessionManager, currentInput) => {
          const { context } = resolveOpenClawPluginToolInputs({
            options: { getCurrentUserMessages: currentInput },
          });
          const fixtureOperations: Promise<PromiseSettledResult<unknown>[]>[] = [];
          streamMocks.streamSimple
            .mockImplementationOnce(() => {
              const resumed = holdAssistantResponse("Resumed work finished.");
              fixtureOperations.push(
                Promise.allSettled([
                  session
                    .steer("Reply with EDGE-ALIVE-PINE", undefined, followUp)
                    .finally(resumed.release),
                ]),
              );
              return resumed.response;
            })
            .mockImplementation((model, request) => {
              const answer = holdAssistantResponse(() => createAssistant(model, "EDGE-ALIVE-PINE"));
              fixtureOperations.push(
                Promise.allSettled([
                  followUp
                    .persistApproved()
                    .then(() => {
                      const lastUser = request.messages.findLast(
                        (message) => message.role === "user",
                      );
                      const shown =
                        typeof lastUser?.content === "string"
                          ? lastUser.content
                          : lastUser?.content.find((part) => part.type === "text")?.text;
                      expect(shown).toMatch(/^\[.+\] Reply with EDGE-ALIVE-PINE$/u);
                      expect(context.resolveUserMessageExcerpt?.(shown!)).toBe(
                        "Reply with EDGE-ALIVE-PINE",
                      );
                      expect(
                        context.resolveUserMessageExcerpt?.("Reply  with EDGE—ALIVE PINE!"),
                      ).toBe("Reply with EDGE-ALIVE-PINE");
                      expect(
                        context.resolveUserMessageExcerpt?.(fixture.attempt.prompt),
                      ).toBeUndefined();
                    })
                    .finally(answer.release),
                ]),
              );
              return answer.response;
            });
          const submission = await Promise.allSettled([submit()]);
          const operations = (await Promise.all(fixtureOperations)).flat();
          for (const result of [...operations, ...submission]) {
            if (result.status === "rejected") {
              throw result.reason;
            }
          }
          expect(session.getLastAssistantText()).toBe("EDGE-ALIVE-PINE");
          const entries = (
            await SessionManager.openAsync(fixture.target, fixture.attempt.workspaceDir)
          ).getEntries();
          const followUpRows = entries.filter(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "user" &&
              JSON.stringify(entry.message.content).includes("EDGE-ALIVE-PINE"),
          );
          expect(followUpRows).toHaveLength(1);
          expect(entries.at(-1)).toMatchObject({
            parentId: followUpRows[0]!.id,
            message: { role: "assistant", content: [{ type: "text", text: "EDGE-ALIVE-PINE" }] },
          });
          expect(sessionManager.getLeafEntry()?.id).toBe(entries.at(-1)!.id);
        });
      } finally {
        followUp.finishPendingInput!("interrupted", "failed");
      }
    },
    { interruptedTurn: false, toolProgress: true, compactedInput: true, admittedReceipt: true },
  );
});
