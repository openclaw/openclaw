import { assert, expect, it } from "vitest";
import { runWithSessionTranscriptReadFence } from "../../../config/sessions/session-transcript-read-fence.js";
import type { Context } from "../../../llm/types.js";
import { readSessionTranscriptReplayGroups } from "../../../plugin-sdk/context-engine-transcript-runtime.js";
import type { AgentMessage } from "../../runtime/index.js";
import {
  createAssistant,
  createAssistantResultStream,
  holdAssistantResponse,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { makeEmbeddedRunnerAttempt } from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { persistedUserTurnKey, TOOL_FAILURE_INSTRUCTION } from "../../tool-outcome-instructions.js";
import {
  persistSessionSystemPrompt,
  prepareSessionSystemPrompt,
  retainEmbeddedSessionPromptState,
} from "../session-prompt-state.js";
import { withInterruptedTurn, withReplaySession } from "./attempt-session-replay.test-support.js";
import { resolveSettledToolTerminalContinuation } from "./incomplete-turn-recovery.js";
import { createEmbeddedRunSessionPromptState } from "./session-prompt-state.js";
import { TRANSCRIPT_CONTINUATION_PROMPT } from "./transcript-continuation-prompt.js";

registerAgentSessionLoopTestLifecycle();

const REPETITION_REMINDER = "Your previous response was stopped for repetition.";
const occurrences = (value: unknown, text: string) => JSON.stringify(value).split(text).length - 1;

it("resends a turn a context engine imported during mid-turn compaction without re-admitting it", async () => {
  await withInterruptedTurn(
    true,
    async (fixture) => {
      const { attempt, target } = fixture;
      await using promptState = await createEmbeddedRunSessionPromptState({
        runParams: {
          runId: attempt.runId,
          sessionId: target.sessionId,
          sessionFile: attempt.sessionFile,
          workspaceDir: attempt.workspaceDir,
          prompt: attempt.prompt,
          timeoutMs: attempt.timeoutMs,
          userTurnTranscriptRecorder: attempt.userTurnTranscriptRecorder,
          sessionTarget: { ...target, expectedWriterRunId: attempt.runId },
          suppressNextUserMessagePersistence: true,
        },
        sessionAgentId: target.agentId,
        resolvedSessionKey: target.sessionKey,
        lifecycleGeneration: "current-generation",
        onInterrupt: () => {},
      });
      promptState.continueFromCurrentTranscript({ includeToolFailureInstruction: true });
      expect(promptState.activePrompt.replayCurrentTranscript).toBe(
        "with_tool_failure_instruction",
      );
      await promptState.prepareCompactedTranscriptRetry(() => {});
      fixture.attempt.replayCurrentTranscript = promptState.activePrompt.replayCurrentTranscript;
      const admission = fixture.attempt.userTurnTranscriptRecorder!.getAdmissionReceipt();
      if (!admission) {
        throw new Error("Expected an admitted current turn");
      }
      await withReplaySession(
        fixture,
        async (session, submit) => {
          const live = session.messages;
          const userIndex = live.findIndex((message) => message.role === "user");
          const user = live[userIndex] as Extract<AgentMessage, { role: "user" }>;
          const imported = {
            role: "user" as const,
            content: user.content,
            timestamp: user.timestamp,
          };
          const [group] = await runWithSessionTranscriptReadFence(admission, () =>
            readSessionTranscriptReplayGroups({ ...fixture.target, entryIds: [admission.entryId] }),
          );
          const restored: AgentMessage[] =
            group?.message.role === "user"
              ? [
                  { ...imported, ...group.message, content: imported.content },
                  ...group.carriers.filter((carrier) => carrier.role === "custom"),
                ]
              : [imported];
          session.agent.state.messages = [
            ...restored,
            ...live
              .slice(userIndex + 1)
              .filter(
                (message) =>
                  message.role !== "custom" || message.customType !== "openclaw.runtime-context",
              ),
          ];

          const requests: Context["messages"][] = [];
          streamMocks.streamSimple.mockImplementation((_model, context) => {
            requests.push(structuredClone(context.messages));
            const answer = holdAssistantResponse("Resumed after compaction.");
            answer.release();
            return answer.response;
          });

          await submit();

          expect(session.messages).not.toContainEqual(
            expect.objectContaining({
              stopReason: "error",
              errorMessage: expect.stringContaining("conflicts with the admitted message"),
            }),
          );
          expect(session.getLastAssistantText()).toBe("Resumed after compaction.");
          expect(requests).toHaveLength(1);
          expect(JSON.stringify(requests[0]).split(fixture.attempt.prompt)).toHaveLength(2);
          expect(JSON.stringify(requests[0]?.at(-1)), "model request after compaction").toContain(
            TOOL_FAILURE_INSTRUCTION,
          );
          const persisted = await SessionManager.openAsync(fixture.target);
          expect(occurrences(persisted.getBranch(), TOOL_FAILURE_INSTRUCTION)).toBe(1);
          const keyedUsers = persisted
            .getBranch()
            .filter(
              (entry) =>
                entry.type === "message" &&
                entry.message.role === "user" &&
                "idempotencyKey" in entry.message &&
                entry.message.idempotencyKey === `${fixture.attempt.runId}:user`,
            );
          expect(keyedUsers).toHaveLength(1);
        },
        { withoutPendingInput: true },
      );
    },
    {
      interruptedTurn: false,
      toolProgress: true,
      admittedReceipt: true,
      provenance: { kind: "internal_system", sourceTool: "cron" },
    },
  );
});

it.each([false, true])(
  "reports the outcome of a tool retry after a 401 (retry succeeds: %s)",
  async (succeeds) => {
    const requests: Context["messages"][] = [];
    const calls: string[] = [];
    const write = {
      ...createStubTool("write"),
      execute: async (id: string) => {
        calls.push(id);
        if (id === "original-write" || !succeeds) {
          throw new Error("Write failed.");
        }
        return { content: [{ type: "text" as const, text: "Write completed." }], details: {} };
      },
    };
    streamMocks.streamSimple.mockImplementation((model, context) => {
      const step = requests.push(structuredClone(context.messages));
      if (step === 1 || step === 3) {
        const id = step === 1 ? "original-write" : "retried-write";
        const call = { type: "toolCall" as const, id, name: "write", arguments: {} };
        return createAssistantResultStream(createAssistant(model, [call], "toolUse"));
      }
      if (step === 2) {
        return createAssistantResultStream({
          ...createAssistant(model, [], "error"),
          errorMessage: "HTTP 401: authentication expired",
        });
      }
      expect(step).toBe(4);
      const retry = context.messages.findLast((message) => message.role === "toolResult");
      expect(retry?.toolCallId).toBe("retried-write");
      expect(retry?.isError === true).toBe(!succeeds);
      if (succeeds) {
        expect(JSON.stringify(retry?.content)).toContain("Write completed.");
      }
      return createAssistantResultStream(
        createAssistant(model, retry?.isError ? "Write failed." : "Write completed."),
      );
    });
    await withInterruptedTurn(
      true,
      async (fixture) => {
        await withReplaySession(
          fixture,
          async (session, submit, manager) => {
            await submit();
            expect(session.messages).toContainEqual(
              expect.objectContaining({
                role: "assistant",
                stopReason: "error",
                errorMessage: expect.stringContaining("401"),
              }),
            );
            using series = retainEmbeddedSessionPromptState(`${fixture.target.sessionId}:series`);
            const prepareSeries = () =>
              prepareSessionSystemPrompt({
                state: series.state,
                routeKey: "fixture",
                systemPrompt: "Pinned system prompt",
                entries: manager.getBranch(),
              });
            prepareSeries().commit();
            await persistSessionSystemPrompt(series.state, (kind, data) =>
              manager.appendCustomEntryAsync(kind, data),
            );
            fixture.attempt.replayCurrentTranscript = "with_tool_failure_instruction";
            await submit();
            expect(session.getLastAssistantText()).toBe(
              succeeds ? "Write completed." : "Write failed.",
            );
            expect(prepareSeries().restart, "system prompt series after recovery").toBe(false);
          },
          { withoutPendingInput: true, customTools: [write] },
        );
      },
      { interruptedTurn: false, admittedReceipt: true },
    );
    expect(calls).toEqual(["original-write", "retried-write"]);
    expect(requests).toHaveLength(4);
    expect(requests[1]).toContainEqual(
      expect.objectContaining({ role: "toolResult", toolCallId: "original-write", isError: true }),
    );
    const replayRequest = requests[2];
    const resultRequest = requests[3];
    assert(replayRequest && resultRequest, "Expected both provider requests for the retried write");
    expect(JSON.stringify(replayRequest.at(-1))).toContain(TOOL_FAILURE_INSTRUCTION);
    expect(resultRequest.slice(0, replayRequest.length)).toEqual(replayRequest);
    expect(occurrences(resultRequest, TOOL_FAILURE_INSTRUCTION)).toBe(1);
  },
);

it("reuses recorded tool-failure guidance when a resumed request is rejected again", async () => {
  const requests: Context["messages"][] = [];
  const write = {
    ...createStubTool("write"),
    execute: async (id: string) => {
      if (id === "original-write") {
        throw new Error("Write failed.");
      }
      return { content: [{ type: "text" as const, text: "Write completed." }], details: {} };
    },
  };
  streamMocks.streamSimple.mockImplementation((model, context) => {
    const step = requests.push(structuredClone(context.messages));
    if (step === 1 || step === 4) {
      const id = step === 1 ? "original-write" : "retried-write";
      const call = { type: "toolCall" as const, id, name: "write", arguments: {} };
      return createAssistantResultStream(createAssistant(model, [call], "toolUse"));
    }
    if (step === 2 || step === 3) {
      return createAssistantResultStream({
        ...createAssistant(model, [], "error"),
        errorMessage: "HTTP 401: authentication expired",
      });
    }
    return createAssistantResultStream(createAssistant(model, "Write completed."));
  });
  await withInterruptedTurn(
    true,
    async (fixture) => {
      await withReplaySession(
        fixture,
        async (session, submit) => {
          await submit();
          fixture.attempt.replayCurrentTranscript = "with_tool_failure_instruction";
          await submit();
          await submit();
          expect(session.getLastAssistantText()).toBe("Write completed.");
          const persisted = await SessionManager.openAsync(fixture.target);
          expect(occurrences(persisted.getBranch(), TOOL_FAILURE_INSTRUCTION)).toBe(1);
        },
        { withoutPendingInput: true, customTools: [write] },
      );
    },
    { interruptedTurn: false, admittedReceipt: true },
  );
  expect(requests).toHaveLength(5);
  expect(JSON.stringify(requests[2]?.at(-1))).toContain(TOOL_FAILURE_INSTRUCTION);
  for (const request of requests.slice(2)) {
    expect(occurrences(request, TOOL_FAILURE_INSTRUCTION)).toBe(1);
  }
});

it("adds recorded tool-failure guidance once to a settled-tool continuation after a resumed request", async () => {
  const requests: Context["messages"][] = [];
  const write = {
    ...createStubTool("write"),
    execute: async () => {
      throw new Error("Write failed.");
    },
  };
  streamMocks.streamSimple.mockImplementation((model, context) => {
    const step = requests.push(structuredClone(context.messages));
    if (step === 1 || step === 3) {
      const id = step === 1 ? "original-write" : "retried-write";
      const call = { type: "toolCall" as const, id, name: "write", arguments: {} };
      return createAssistantResultStream(createAssistant(model, [call], "toolUse"));
    }
    if (step === 2) {
      return createAssistantResultStream({
        ...createAssistant(model, [], "error"),
        errorMessage: "HTTP 401: authentication expired",
      });
    }
    if (step === 4) {
      return createAssistantResultStream(createAssistant(model, [], "stop"));
    }
    return createAssistantResultStream(createAssistant(model, "Write failed."));
  });
  await withInterruptedTurn(
    true,
    async (fixture) => {
      await withReplaySession(
        fixture,
        async (session, submit) => {
          await submit();
          fixture.attempt.replayCurrentTranscript = "with_tool_failure_instruction";
          await submit();
          const continuation = resolveSettledToolTerminalContinuation({
            executionContract: "strict-agentic",
            replyDeliveryState: "missing",
            allowEmptyStopContinuation: true,
            payloadCount: 0,
            aborted: false,
            timedOut: false,
            currentUserIdempotencyKey: persistedUserTurnKey(
              fixture.attempt.userTurnTranscriptRecorder,
            ),
            attempt: makeEmbeddedRunnerAttempt({
              messagesSnapshot: session.messages,
              lastAssistant: session.messages.findLast((message) => message.role === "assistant"),
              itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
              toolMetas: [{ toolName: "write", toolCallId: "retried-write", isError: true }],
            }),
          });
          assert(continuation, "Expected a settled-tool continuation");
          Object.assign(fixture.attempt, {
            prompt: continuation.instruction,
            replayCurrentTranscript: undefined,
            skipPreparedUserTurnMessage: true,
            suppressNextUserMessagePersistence: true,
          });
          await submit();
          expect(session.getLastAssistantText()).toBe("Write failed.");
        },
        { withoutPendingInput: true, customTools: [write] },
      );
    },
    { interruptedTurn: false, admittedReceipt: true },
  );
  const previousRequest = requests[3];
  const continuationRequest = requests[4];
  assert(
    previousRequest && continuationRequest && requests.length === 5,
    "Expected the resumed requests and one continuation request",
  );
  expect(continuationRequest.slice(0, previousRequest.length)).toEqual(previousRequest);
  expect(occurrences(continuationRequest, TOOL_FAILURE_INSTRUCTION)).toBe(1);
});

it("keeps the repetition reminder in place for the rest of the attempt", async () => {
  const requests: Context["messages"][] = [];
  const write = {
    ...createStubTool("write"),
    execute: async () => ({
      content: [{ type: "text" as const, text: "Write completed." }],
      details: {},
    }),
  };
  streamMocks.streamSimple.mockImplementation((model, context) => {
    const step = requests.push(structuredClone(context.messages));
    if (step === 1) {
      const call = { type: "toolCall" as const, id: "write", name: "write", arguments: {} };
      return createAssistantResultStream(createAssistant(model, [call], "toolUse"));
    }
    return createAssistantResultStream(createAssistant(model, "Write completed."));
  });
  await withInterruptedTurn(
    true,
    async (fixture) => {
      Object.assign(fixture.attempt, {
        prompt: TRANSCRIPT_CONTINUATION_PROMPT,
        skipPreparedUserTurnMessage: true,
        suppressNextUserMessagePersistence: true,
        afterRepetition: true,
      });
      await withReplaySession(
        fixture,
        async (session, submit) => {
          await submit();
          expect(session.getLastAssistantText()).toBe("Write completed.");
          const persisted = await SessionManager.openAsync(fixture.target);
          expect(occurrences(persisted.getBranch(), REPETITION_REMINDER)).toBe(1);
        },
        { withoutPendingInput: true, customTools: [write] },
      );
    },
    { interruptedTurn: false, admittedReceipt: true },
  );
  const [toolRequest, resultRequest] = requests;
  assert(toolRequest && resultRequest && requests.length === 2, "Expected two provider requests");
  expect(JSON.stringify(toolRequest.at(-1))).toContain(REPETITION_REMINDER);
  expect(resultRequest.slice(0, toolRequest.length)).toEqual(toolRequest);
  expect(occurrences(resultRequest, REPETITION_REMINDER)).toBe(1);
});

it.each([
  { source: "restores", prompt: TRANSCRIPT_CONTINUATION_PROMPT },
  { source: "does not repeat", prompt: 'Revise the answer.\n\nSplit "it" into lines.' },
])("$source a plugin's revision request across retries", async ({ prompt }) => {
  const instruction = 'Revise the answer.\n\nSplit "it" into lines.';
  const requests: Context["messages"][] = [];
  streamMocks.streamSimple.mockImplementation((model, context) => {
    requests.push(structuredClone(context.messages));
    return createAssistantResultStream(createAssistant(model, "Revised."));
  });
  await withInterruptedTurn(
    true,
    async (fixture) => {
      Object.assign(fixture.attempt, {
        prompt,
        skipPreparedUserTurnMessage: true,
        suppressNextUserMessagePersistence: true,
        afterRevisionRewind: { instruction },
      });
      await withReplaySession(
        fixture,
        async (session, submit) => {
          const call = { type: "toolCall" as const, id: "quote", name: "read", arguments: {} };
          session.agent.state.messages = [
            ...session.messages,
            createAssistant(session.model!, [call], "toolUse"),
            {
              role: "toolResult",
              toolCallId: "quote",
              toolName: "read",
              content: [{ type: "text", text: `Quoted: ${instruction} End.` }],
              isError: false,
              timestamp: 2,
            },
          ];
          await submit();
          fixture.attempt.prompt = TRANSCRIPT_CONTINUATION_PROMPT;
          await submit();
        },
        { withoutPendingInput: true },
      );
    },
    { interruptedTurn: false, admittedReceipt: true },
  );
  const escaped = JSON.stringify(instruction).slice(1, -1);
  const own = requests.map((request) => request.filter((message) => message.role !== "toolResult"));
  expect(own.map((request) => occurrences(request, escaped))).toEqual([1, 1]);
  expect(requests.map((request) => occurrences(request, escaped))).toEqual([2, 2]);
});
