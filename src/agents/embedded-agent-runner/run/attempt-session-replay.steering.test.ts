import { expect, it } from "vitest";
import { recordDeliveredCommandExchange } from "../../../config/sessions/command-transcript.js";
import type { Context } from "../../../llm/types.js";
import { recordAcceptedSteeredInput } from "../../../sessions/reply-operation-steered-input.js";
import { createReplyOperation } from "../../../sessions/session-controller.operation.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import { resolveOpenClawPluginToolInputs } from "../../openclaw-tools.plugin-context.js";
import type { AgentMessage } from "../../runtime/index.js";
import {
  createAssistant,
  createAssistantResultStream,
  holdAssistantResponse,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { withInterruptedTurn, withReplaySession } from "./attempt-session-replay.test-support.js";
import { TRANSCRIPT_CONTINUATION_PROMPT } from "./transcript-continuation-prompt.js";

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

it("quotes every committed message of a live turn after tool work and a text response", async () => {
  await withInterruptedTurn(
    false,
    async (fixture) => {
      const steered = createUserTurnTranscriptRecorder({
        target: { ...fixture.target, sessionEntry: undefined },
        input: { text: "Attach the signed copy", timestamp: 5, idempotencyKey: "steered:user" },
      });
      await steered.stageApproved!({ runId: fixture.attempt.runId, assertCurrent: () => {} });
      let transcript: AgentMessage[] = [];
      const opener = fixture.attempt.prompt;
      const quotes: Record<string, string | undefined>[] = [];
      let steering: Promise<unknown> | undefined;
      let onToolCall: (() => Promise<void>) | undefined;
      const replyOperation = createReplyOperation({ ...fixture.target, resetTriggered: false });
      try {
        await withReplaySession(
          fixture,
          async (session, submit, _manager, currentInput) => {
            const { context } = resolveOpenClawPluginToolInputs({
              options: { getCurrentUserMessages: currentInput },
            });
            const candidates = [
              fixture.attempt.prompt,
              "Attach the signed copy",
              "Tool result text",
              "Assistant progress text",
            ];
            onToolCall = async () => {
              quotes.push(
                Object.fromEntries(
                  candidates.map((text) => [text, context.resolveUserMessageExcerpt?.(text)]),
                ),
              );
            };
            const callTool = (id: string) =>
              streamMocks.streamSimple.mockImplementationOnce((model) =>
                createAssistantResultStream(
                  createAssistant(
                    model,
                    [
                      { type: "text", text: "Assistant progress text" },
                      { type: "toolCall", id, name: "look_up", arguments: {} },
                    ],
                    "toolUse",
                  ),
                ),
              );
            callTool("before-steer");
            streamMocks.streamSimple.mockImplementationOnce(() => {
              const progress = holdAssistantResponse("Assistant progress text");
              steering = session
                .steer("Attach the signed copy", undefined, steered)
                .finally(progress.release);
              return progress.response;
            });
            callTool("after-steer");
            streamMocks.streamSimple.mockImplementation((model) =>
              createAssistantResultStream(createAssistant(model, "Done.")),
            );
            await submit();
            await steering;
            transcript = session.messages.slice(0, -1);
            expect(session.getLastAssistantText()).toBe("Done.");
          },
          {
            customTools: [
              {
                name: "look_up",
                label: "Look up",
                description: "Look up a record",
                parameters: { type: "object", properties: {} } as never,
                execute: async () => {
                  await onToolCall?.();
                  return {
                    content: [{ type: "text" as const, text: "Tool result text" }],
                    details: {},
                  };
                },
              },
            ],
          },
        );
        await steered.confirmSteerTargetRunIdForPersistence!(fixture.attempt.runId);
        recordAcceptedSteeredInput(replyOperation, steered);
        Object.assign(fixture.attempt, {
          replyOperation,
          prompt: TRANSCRIPT_CONTINUATION_PROMPT,
          skipPreparedUserTurnMessage: true,
          suppressNextUserMessagePersistence: true,
        });
        await withReplaySession(
          fixture,
          async (session, submit, _manager, currentInput) => {
            session.agent.state.messages = transcript;
            const quote = resolveOpenClawPluginToolInputs({
              options: { getCurrentUserMessages: currentInput },
            }).context.resolveUserMessageExcerpt!;
            await submit();
            expect(quote("Attach the signed copy")).toBe("Attach the signed copy");
            expect(quote(TRANSCRIPT_CONTINUATION_PROMPT)).toBeUndefined();
          },
          { withoutPendingInput: true },
        );
      } finally {
        replyOperation.complete();
        steered.finishPendingInput!("interrupted", "failed");
      }
      const refused = {
        "Tool result text": undefined,
        "Assistant progress text": undefined,
      };
      expect(quotes).toEqual([
        {
          [opener]: opener,
          "Attach the signed copy": undefined,
          ...refused,
        },
        {
          [opener]: opener,
          "Attach the signed copy": "Attach the signed copy",
          ...refused,
        },
      ]);
    },
    { interruptedTurn: false, admittedReceipt: true },
  );
});
