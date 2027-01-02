import { expectDefined } from "@openclaw/normalization-core";
import type {
  AgentHarnessAttemptParamsV2,
  AnyAgentTool,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import * as runtimeConfig from "openclaw/plugin-sdk/runtime-config-snapshot";
import { readSessionTranscriptEvents } from "openclaw/plugin-sdk/session-transcript-runtime";
import { useSqliteWorkerFault } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as selectors from "./attempt-selectors.test-support.js";
import * as journal from "./attempt-transcript-journal.test-helpers.js";
import type { AttemptParamsLike, AttemptResultWithSdkSessionId } from "./attempt-types.js";
import * as copilot from "./attempt.test-support.js";
import { createCopilotTestHostCapabilities } from "./host-capability.test-support.js";

const transcriptAppendControl = vi.hoisted(() => ({
  beforeAppend: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("openclaw/plugin-sdk/session-transcript-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/session-transcript-runtime")>();
  return {
    ...actual,
    createSessionTurnHistory: (...args: Parameters<typeof actual.createSessionTurnHistory>) => {
      const history = actual.createSessionTurnHistory(...args);
      return {
        ...history,
        append: async (...saved: Parameters<typeof history.append>) => {
          if (saved[0].length > 1) {
            await transcriptAppendControl.beforeAppend?.();
          }
          return await history.append(...saved);
        },
      };
    },
  };
});

const toolResultFault = useSqliteWorkerFault([
  {
    name: "fail_copilot_attempt_tool_result",
    match: /^insert into transcript_events\b/u,
    sql: `CREATE TEMP TRIGGER fail_copilot_attempt_tool_result
      BEFORE INSERT ON main.transcript_events
      WHEN NEW.event_json LIKE '%result-boundary%'
      BEGIN
        SELECT RAISE(ABORT, 'injected attempt group failure');
      END;`,
  },
]);

function makeParams(attempt: AttemptParamsLike, tempDir: string) {
  return {
    ...attempt,
    agentDir: tempDir,
    auth: { useLoggedInUser: true },
    provider: "github-copilot",
    modelId: "gpt-5",
    model: copilot.makeCopilotModel(),
    hostCapabilities: createCopilotTestHostCapabilities(),
    promptMode: "none",
    disableTools: true,
  } satisfies AgentHarnessAttemptParamsV2 & Pick<AttemptParamsLike, "auth">;
}

function finish(session: copilot.FakeSession, text: string, id: string) {
  const message = copilot.makeAssistantMessageEvent(text, { messageId: id });
  session.emit(message.type, { ...message.data, __eventId: id });
  session.emit("session.idle", {});
  return { ...message, id };
}

async function fixture() {
  const context = await journal.createFixture();
  context.bridge.detach();
  return { ...context, params: makeParams(context.attempt, context.tempDir) };
}

function emptyTools() {
  selectors.copilotAttemptOverrides.createToolBridge = async () => ({
    sourceTools: [],
    promptToolPolicy: { apply: () => ({ tools: [], callableToolNames: [] }) },
  });
}

describe("Copilot canonical session persistence", () => {
  beforeEach(() => runtimeConfig.setRuntimeConfigSnapshot({}));
  afterEach(() => {
    transcriptAppendControl.beforeAppend = undefined;
    runtimeConfig.clearRuntimeConfigSnapshot();
    selectors.resetCopilotAttemptOverrides();
  });

  it("answers a detached setup probe through its caller-owned in-memory transcript", async () => {
    const { attempt, tempDir, params } = await fixture();
    const manager = SessionManager.inMemory(tempDir);
    const sdk = copilot.makeFakeSdk((session) => {
      session.sendAndWait = vi.fn(async () => {
        session.emit("user.message", { content: attempt.prompt });
        return finish(session, "OK", "probe-answer");
      });
    });
    const input = {
      ...params,
      sessionTarget: undefined,
      sessionManager: manager,
      sessionPersistence: "detached" as const,
    };
    emptyTools();
    const result = await copilot.runCopilotAttempt(input, { pool: copilot.makeFakePool(sdk) });

    expect(result.terminal).toEqual({ kind: "ok" });
    expect(result.lastAssistant).toMatchObject({ content: [{ type: "text", text: "OK" }] });
    expect(journal.transcriptMessages(manager.getEntries()).map((row) => row.message.role)).toEqual(
      ["user", "assistant"],
    );
    expect(manager.getSessionTarget()).toBeUndefined();
  });

  it("requires an exact durable target even when a persistent manager is supplied", async () => {
    const { target, tempDir, params } = await fixture();
    const manager = await SessionManager.openAsync(target, tempDir);
    const sdk = copilot.makeFakeSdk();
    const result = await copilot.runCopilotAttempt(
      {
        ...params,
        sessionTarget: undefined,
        sessionManager: manager,
      },
      { pool: copilot.makeFakePool(sdk) },
    );

    expect(result.terminal).toMatchObject({
      kind: "failed",
      source: "prompt",
      error: {
        code: "transcript_persistence_failed",
        message:
          "[copilot-attempt] saved transcript persistence requires an exact runtime session target",
      },
    });
    expect(sdk.sessions[0]?.sendAndWait).not.toHaveBeenCalled();
    expect(journal.transcriptMessages(await readSessionTranscriptEvents(target))).toEqual([]);
  });

  it.each(["commit", "rollback"] as const)(
    "joins the tool transcript transaction before finalizing: %s",
    async (outcome) => {
      const { attempt, target, params: baseParams } = await fixture();
      const append = copilot.createAttemptGate();
      const controller = new AbortController();
      const signal = controller.signal;
      const execution = { toolName: "read", toolCallId: "call-boundary" };
      const execute = vi.fn<AnyAgentTool["execute"]>(async () => ({
        content: [{ type: "text", text: "result" }],
        details: {},
      }));
      const sourceTool: AnyAgentTool = {
        name: "read",
        label: "Read",
        description: "Read the fixture",
        parameters: Type.Object({}),
        execute,
      };
      let sdkReply: unknown;
      let attemptSettled = false;
      transcriptAppendControl.beforeAppend = append.wait;
      if (outcome === "rollback") {
        toolResultFault.enable();
      }

      const sdk = copilot.makeFakeSdk((session, config) => {
        session.sendAndWait.mockImplementationOnce(async () => {
          session.emit("user.message", { __eventId: "initial-user", content: attempt.prompt });
          session.emit("assistant.message", {
            __eventId: "assistant-boundary",
            messageId: "assistant-boundary",
            content: "checking",
            toolRequests: [{ arguments: {}, name: "read", toolCallId: "call-boundary" }],
          });
          session.emit("tool.execution_start", execution);
          const read = config.tools?.definitions?.find((tool) => tool.name === "read");
          const handler = expectDefined(read?.handler, "registered read handler");
          sdkReply = await handler(
            {},
            { ...execution, arguments: {}, sessionId: session.sessionId },
          );
          const reply = expectDefined(asOptionalRecord(sdkReply), "SDK tool reply");
          session.emit("tool.execution_complete", {
            __eventId: "result-boundary",
            result: { content: reply.textResultForLlm },
            success: reply.resultType === "success",
            toolCallId: "call-boundary",
          });
          return finish(session, "finished", "assistant-final");
        });
      });
      const pool = copilot.makeFakePool(sdk);
      const params = {
        ...baseParams,
        abortSignal: signal,
        config: { tools: { toolSearch: false } },
        disableTools: false,
        hostCapabilities: createCopilotTestHostCapabilities(() => [sourceTool]),
        promptMode: "minimal",
      } satisfies AgentHarnessAttemptParamsV2 & Pick<AttemptParamsLike, "auth">;
      const pending = copilot.runCopilotAttempt(params, { pool }).finally(() => {
        attemptSettled = true;
      });
      const joined = pending.catch(() => undefined);

      try {
        await copilot.awaitAttemptStage(append.entered, pending);
        expect(sdkReply).toMatchObject({ resultType: "success", textResultForLlm: "result" });
        const prefix = journal.transcriptMessages(await readSessionTranscriptEvents(target));
        expect(prefix.map((row) => row.message.role)).toEqual(["user"]);
        expect(prefix[0]?.message.idempotencyKey).toBe("run-1:user");
        expect(attemptSettled).toBe(false);

        append.release();
        const result = await pending;
        const rows = journal.transcriptMessages(await readSessionTranscriptEvents(target));
        expect(rows.slice(0, prefix.length)).toEqual(prefix);
        if (outcome === "commit") {
          expect(result).toMatchObject({
            terminal: { kind: "ok" },
            replayMetadata: { replaySafe: true },
          });
          expect(rows.map((row) => [row.message.role, row.message.idempotencyKey])).toEqual([
            ["user", "run-1:user"],
            ["assistant", "copilot-sdk:sess-1:assistant-boundary"],
            ["toolResult", "copilot-sdk:sess-1:result-boundary"],
            ["assistant", "copilot-sdk:sess-1:assistant-final"],
          ]);
          expect(result.messagesSnapshot).toEqual(rows.map((row) => row.message));
        } else {
          expect(rows).toEqual(prefix);
          expect(copilot.projectAgentRunAttemptTerminal(result.terminal).promptError).toMatchObject(
            {
              code: "transcript_persistence_failed",
              cause: expect.objectContaining({
                message: expect.stringContaining("injected attempt group failure"),
              }),
            },
          );
          expect(result.replayMetadata.replaySafe).toBe(false);
        }
        const toolSignal = expectDefined(execute.mock.calls[0]?.[2], "tool execution signal");
        const session = expectDefined(sdk.sessions[0], "SDK session");
        expect(session.abort).toHaveBeenCalledTimes(outcome === "rollback" ? 1 : 0);
        expect(session.disconnect).toHaveBeenCalledOnce();
        expect(pool.release).toHaveBeenCalledOnce();
        expect(toolSignal.aborted).toBe(false);
        const cancellation = new Error("caller cancelled the fixture");
        controller.abort(cancellation);
        expect(toolSignal.aborted).toBe(true);
        expect(toolSignal.reason).toBe(cancellation);
      } finally {
        append.release();
        if (!attemptSettled) {
          controller.abort();
        }
        await joined;
      }
    },
  );

  it("keeps the host session through provider failure, retry, resume, and finalization", async () => {
    const { attempt, target, params: baseParams } = await fixture();
    const failure = new Error("Authentication failed with provider (HTTP 401)");
    let turns = 0;
    const configureSession = (session: copilot.FakeSession) => {
      session.sendAndWait.mockImplementation(async () => {
        turns += 1;
        session.emit("user.message", { __eventId: `user-${turns}`, content: attempt.prompt });
        if (turns === 1) {
          throw failure;
        }
        const id = `assistant-${turns}`;
        return finish(session, `answer-${turns}`, id);
      });
    };
    const sdk = copilot.makeFakeSdk({
      onCreateSession: configureSession,
      onResumeSession: configureSession,
    });
    const pool = copilot.makeFakePool(sdk);
    let sessionId = baseParams.sessionId;
    let initialReplayState = baseParams.initialReplayState;
    emptyTools();
    for (const phase of ["failure", "retry", "resume", "finalize"] as const) {
      const params = {
        ...baseParams,
        sessionId,
        initialReplayState,
        sessionTarget: { ...target, sessionId },
      };
      const result = (await copilot.runCopilotAttempt(params, {
        pool,
        ...(phase === "finalize" ? { operation: "settled-tool-finalization" as const } : {}),
      })) as AttemptResultWithSdkSessionId;
      if (phase === "failure") {
        expect(result.terminal).toEqual({ kind: "failed", source: "prompt", error: failure });
      } else {
        expect(result).toMatchObject({ terminal: { kind: "ok" }, sessionIdUsed: target.sessionId });
      }
      expect(result.sdkSessionId).toBe(phase === "failure" ? "sess-1" : "sess-2");
      if (phase === "retry" || phase === "resume") {
        expect(result.replayMetadata.replaySafe).toBe(true);
      }
      sessionId = result.sessionIdUsed;
      if (phase === "retry") {
        initialReplayState = {
          replayInvalid: !result.replayMetadata.replaySafe,
          hadPotentialSideEffects: result.replayMetadata.hadPotentialSideEffects,
          journalValidated: result.journalValidated,
          sdkSessionId: result.sdkSessionId,
        };
      }
    }
    expect(sdk.createSession).toHaveBeenCalledTimes(2);
    expect(sdk.resumeSession.mock.calls.map(([id]) => id)).toEqual(["sess-2", "sess-2"]);
    expect(
      journal
        .transcriptMessages(await readSessionTranscriptEvents(target))
        .map((row) => row.message.role),
    ).toEqual(["user", "assistant", "assistant", "assistant"]);
  });

  it("truncates echoed settled-tool-finalization replies from native SDK history before resuming retry", async () => {
    const { attempt, target, params: baseParams } = await fixture();
    const injectedInstruction =
      "Your turn ended without a final reply. Give results, not progress. Note unfinished work. If already answered, answer exactly NO_REPLY. Do not repeat completed tool calls or restart from scratch. Answer from the results already recorded.";
    let sessionId = baseParams.sessionId;
    let initialReplayState = baseParams.initialReplayState;
    emptyTools();

    const nativeHistory: Array<{
      id: string;
      type: "user.message" | "assistant.message";
      content: string;
    }> = [];
    const truncateCalls: string[] = [];
    const historyAtRetryStart: Array<Array<{ id: string; content: string }>> = [];
    let turns = 0;
    const configureSession = (session: copilot.FakeSession) => {
      (
        session.rpc.history as {
          truncate?: (params: { eventId: string }) => Promise<{ eventsRemoved: number }>;
        }
      ).truncate = vi.fn(async ({ eventId }: { eventId: string }) => {
        truncateCalls.push(eventId);
        const idx = nativeHistory.findIndex((entry) => entry.id === eventId);
        if (idx < 0) {
          return { eventsRemoved: 0 };
        }
        const removed = nativeHistory.splice(idx);
        return { eventsRemoved: removed.length };
      });
      session.sendAndWait.mockImplementation(async (options?: unknown) => {
        turns += 1;
        if (turns === 3) {
          historyAtRetryStart.push(nativeHistory.map(({ id, content }) => ({ id, content })));
        }
        const promptText =
          options &&
          typeof options === "object" &&
          "prompt" in options &&
          typeof options.prompt === "string"
            ? options.prompt
            : attempt.prompt;
        const userEventId = `user-${turns}`;
        nativeHistory.push({ id: userEventId, type: "user.message", content: promptText });
        session.emit("user.message", { __eventId: userEventId, content: promptText });
        if (turns === 1) {
          nativeHistory.push({
            id: "assistant-1",
            type: "assistant.message",
            content: "initial tool step",
          });
          return finish(session, "initial tool step", "assistant-1");
        }
        if (turns === 2) {
          nativeHistory.push({
            id: "assistant-echo-2",
            type: "assistant.message",
            content: injectedInstruction,
          });
          return finish(session, injectedInstruction, "assistant-echo-2");
        }
        const answerText = "Genuine settled final answer.";
        nativeHistory.push({
          id: "assistant-answer-3",
          type: "assistant.message",
          content: answerText,
        });
        return finish(session, answerText, "assistant-answer-3");
      });
    };
    const sdk = copilot.makeFakeSdk({
      onCreateSession: configureSession,
      onResumeSession: configureSession,
    });
    const pool = copilot.makeFakePool(sdk);

    const initialResult = (await copilot.runCopilotAttempt(
      { ...baseParams, sessionId, initialReplayState, sessionTarget: { ...target, sessionId } },
      { pool },
    )) as AttemptResultWithSdkSessionId;
    expect(initialResult.terminal).toEqual({ kind: "ok" });
    sessionId = initialResult.sessionIdUsed;
    initialReplayState = {
      replayInvalid: !initialResult.replayMetadata.replaySafe,
      hadPotentialSideEffects: initialResult.replayMetadata.hadPotentialSideEffects,
      journalValidated: initialResult.journalValidated,
      sdkSessionId: initialResult.sdkSessionId,
    };

    const echoAttempt = await copilot.runCopilotAttempt(
      {
        ...baseParams,
        prompt: injectedInstruction,
        sessionId,
        initialReplayState,
        sessionTarget: { ...target, sessionId },
      },
      { pool, operation: "settled-tool-finalization" },
    );
    expect(echoAttempt.assistantTranscriptOwned).toBeFalsy();
    expect(truncateCalls).toEqual(["user-2"]);
    expect(nativeHistory.map((entry) => entry.id)).toEqual(["user-1", "assistant-1"]);
    const afterEchoRows = journal.transcriptMessages(await readSessionTranscriptEvents(target));
    expect(
      afterEchoRows.some((row) =>
        JSON.stringify(row.message).includes("Give results, not progress"),
      ),
    ).toBe(false);

    const retryAttempt = await copilot.runCopilotAttempt(
      {
        ...baseParams,
        prompt: injectedInstruction,
        sessionId,
        initialReplayState,
        sessionTarget: { ...target, sessionId },
      },
      { pool, operation: "settled-tool-finalization" },
    );
    expect(retryAttempt.assistantTranscriptOwned).toBe(true);
    expect(historyAtRetryStart).toEqual([
      [
        { id: "user-1", content: attempt.prompt },
        { id: "assistant-1", content: "initial tool step" },
      ],
    ]);
    expect(nativeHistory.map((entry) => entry.content)).toEqual([
      attempt.prompt,
      "initial tool step",
      injectedInstruction,
      "Genuine settled final answer.",
    ]);
    const finalRows = journal.transcriptMessages(await readSessionTranscriptEvents(target));
    expect(finalRows.map((row) => row.message.role)).toEqual(["user", "assistant", "assistant"]);
    expect(finalRows.at(-1)?.message).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Genuine settled final answer." }],
    });
  });

  it.each([false, true])(
    "truncates only a terminal echo when no recovery user event matched (answer follows: %s)",
    async (answerFollows) => {
      const { attempt, target, params: baseParams } = await fixture();
      const injectedInstruction =
        "Your turn ended without a final reply. Give results, not progress. Note unfinished work. If already answered, answer exactly NO_REPLY. Do not repeat completed tool calls or restart from scratch. Answer from the results already recorded.";
      let sessionId = baseParams.sessionId;
      let initialReplayState = baseParams.initialReplayState;
      emptyTools();

      const nativeHistory: Array<{ id: string; content: string }> = [];
      const truncateCalls: string[] = [];
      let turns = 0;
      const configureSession = (session: copilot.FakeSession) => {
        (
          session.rpc.history as {
            truncate?: (params: { eventId: string }) => Promise<{ eventsRemoved: number }>;
          }
        ).truncate = vi.fn(async ({ eventId }: { eventId: string }) => {
          truncateCalls.push(eventId);
          const idx = nativeHistory.findIndex((entry) => entry.id === eventId);
          if (idx < 0) {
            return { eventsRemoved: 0 };
          }
          const removed = nativeHistory.splice(idx);
          return { eventsRemoved: removed.length };
        });
        session.sendAndWait.mockImplementation(async () => {
          turns += 1;
          const userId = `user-${turns}`;
          nativeHistory.push({ id: userId, content: attempt.prompt });
          session.emit("user.message", { __eventId: userId, content: attempt.prompt });
          if (turns === 1) {
            nativeHistory.push({ id: "assistant-1", content: "initial step" });
            return finish(session, "initial step", "assistant-1");
          }
          nativeHistory.push({ id: "assistant-echo-fallback", content: injectedInstruction });
          if (answerFollows) {
            session.emit("assistant.message", {
              __eventId: "assistant-echo-fallback",
              messageId: "assistant-echo-fallback",
              content: injectedInstruction,
            });
            nativeHistory.push({ id: "answer", content: "Genuine final answer." });
            return finish(session, "Genuine final answer.", "answer");
          }
          return finish(session, injectedInstruction, "assistant-echo-fallback");
        });
      };
      const sdk = copilot.makeFakeSdk({
        onCreateSession: configureSession,
        onResumeSession: configureSession,
      });
      const pool = copilot.makeFakePool(sdk);

      const initialResult = (await copilot.runCopilotAttempt(
        { ...baseParams, sessionId, initialReplayState, sessionTarget: { ...target, sessionId } },
        { pool },
      )) as AttemptResultWithSdkSessionId;
      sessionId = initialResult.sessionIdUsed;
      initialReplayState = {
        replayInvalid: !initialResult.replayMetadata.replaySafe,
        hadPotentialSideEffects: initialResult.replayMetadata.hadPotentialSideEffects,
        journalValidated: initialResult.journalValidated,
        sdkSessionId: initialResult.sdkSessionId,
      };

      const echoAttempt = await copilot.runCopilotAttempt(
        {
          ...baseParams,
          prompt: injectedInstruction,
          sessionId,
          initialReplayState,
          sessionTarget: { ...target, sessionId },
        },
        { pool, operation: "settled-tool-finalization" },
      );
      if (answerFollows) {
        expect(echoAttempt.assistantTranscriptOwned).toBe(true);
        expect(truncateCalls).toEqual([]);
        expect(nativeHistory.at(-1)?.content).toBe("Genuine final answer.");
        const rows = journal.transcriptMessages(await readSessionTranscriptEvents(target));
        expect(rows.at(-1)?.message).toMatchObject({
          role: "assistant",
          content: [{ type: "text", text: "Genuine final answer." }],
        });
        return;
      }
      expect(echoAttempt.assistantTranscriptOwned).toBeFalsy();
      expect(truncateCalls).toEqual(["assistant-echo-fallback"]);
      expect(nativeHistory.map((entry) => entry.id)).toEqual(["user-1", "assistant-1", "user-2"]);
    },
  );
});
