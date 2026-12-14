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
import { TOOL_FAILURE_INSTRUCTION } from "../../tool-outcome-instructions.js";
import { withInterruptedTurn, withReplaySession } from "./attempt-session-replay.test-support.js";
import { createEmbeddedRunSessionPromptState } from "./session-prompt-state.js";

registerAgentSessionLoopTestLifecycle();

it("resends a turn a context engine imported during mid-turn compaction without re-admitting it", async () => {
  await withInterruptedTurn(
    true,
    async (fixture) => {
      // Mid-turn compact_only recovery retries by resending the admitted turn in place.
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
          // The engine's compaction imported the current turn as raw content, without host
          // metadata. Assembly restores that metadata through the canonical replay read,
          // which runs under the current turn's admission fence.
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
          expect(JSON.stringify(persisted.getBranch())).not.toContain(TOOL_FAILURE_INSTRUCTION);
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
      // A scheduled run's admitted row carries host provenance the engine copy lacks.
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
          async (session, submit) => {
            await submit();
            expect(session.messages).toContainEqual(
              expect.objectContaining({
                role: "assistant",
                stopReason: "error",
                errorMessage: expect.stringContaining("401"),
              }),
            );
            fixture.attempt.replayCurrentTranscript = "with_tool_failure_instruction";
            await submit();
            expect(session.getLastAssistantText()).toBe(
              succeeds ? "Write completed." : "Write failed.",
            );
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
    const last = resultRequest.at(-1);
    if (!succeeds) {
      expect(JSON.stringify(last)).toContain(TOOL_FAILURE_INSTRUCTION);
    } else if (last?.role === "user") {
      expect(JSON.stringify(last.content), "guidance after a confirmed tool retry").not.toContain(
        "never claim completion or success",
      );
      expect(JSON.stringify(last.content)).toContain(
        "If a retry confirms success, report that result.",
      );
    }
  },
);
