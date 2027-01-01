import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliSessionBinding } from "../config/sessions.js";
import * as transcript from "../config/sessions/transcript.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import {
  createClaudeParser,
  claudeBlockStart,
  claudeBlockStop,
  claudeMessageStart,
  claudeTextDelta,
  finishCliFrames,
} from "./cli-output.test-helpers.js";
import { runCliAgent, runPreparedCliAgent } from "./cli-runner.js";
import { buildPreparedCliRunContext } from "./cli-runner.test-helpers.js";
import { createCliStreamRefusalError } from "./cli-runner/exit-error.js";
import * as cliPreparation from "./cli-runner/prepare.runtime.js";
import * as cliTranscript from "./command/attempt-execution.helpers.js";
import { CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE } from "./failover/error.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
  createAgentRunSupersededAbortError,
} from "./run-termination.js";

const { executePreparedCliRunMock } = vi.hoisted(() => ({
  executePreparedCliRunMock: vi.fn(),
}));

vi.mock("./cli-runner/execute.runtime.js", () => ({
  executePreparedCliRun: executePreparedCliRunMock,
}));

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: vi.fn(() => null),
}));

const getGlobalHookRunnerMock = vi.mocked(getGlobalHookRunner);
const partialText = "partial answer";
const sessionId = "stopped-first-session";
const partialOutput = (reason: "aborted" | "timeout") => ({
  text: partialText,
  rawText: partialText,
  sessionId,
  terminalInterruption: { reason },
});

beforeEach(() => {
  executePreparedCliRunMock.mockReset();
  getGlobalHookRunnerMock.mockReset();
});

function restartContext() {
  const target = {
    agentId: "main",
    sessionKey: "agent:main:restart",
    sessionId: "restart",
    storePath: "store",
  };
  const context = buildPreparedCliRunContext({ sessionTarget: target });
  const controller = new AbortController();
  return { target, context, controller };
}

describe("runPreparedCliAgent interrupted partial output", () => {
  it.each(["restart", "stop"] as const)(
    "settles one pre-tool note and one answer on %s",
    async (mode) => {
      const { target, context, controller } = restartContext();
      const reason =
        mode === "restart"
          ? createAgentRunRestartAbortError()
          : createAgentRunDirectAbortError("rpc");
      context.params.persistAssistantTranscript = true;
      context.params.abortSignal = controller.signal;
      context.params.assertCurrent = () => controller.signal.throwIfAborted();
      using append = vi
        .spyOn(transcript, "appendExactAssistantMessageToSessionTranscript")
        .mockResolvedValue({ ok: true, target, messageId: "saved" });
      executePreparedCliRunMock.mockImplementationOnce(async (_context, _session, options) => {
        const note = vi.fn();
        const parser = createClaudeParser({ ...options, onCommentaryText: note });
        const call = { type: "tool_use", id: "call", name: "Read", input: {} };
        finishCliFrames(
          parser,
          { type: "init", session_id: sessionId },
          claudeMessageStart("message"),
          claudeTextDelta("Checking.", 0),
          claudeBlockStart(call, 1),
          claudeBlockStop(1),
          claudeTextDelta("Ready.", 2),
          {
            type: "assistant",
            uuid: "native",
            message: {
              id: "message",
              role: "assistant",
              stop_reason: null,
              content: [
                { type: "text", text: "Checking." },
                call,
                { type: "text", text: "Ready." },
              ],
            },
          },
        );
        expect(note.mock.calls).toEqual([["Checking."]]);
        controller.abort(reason);
        return { ...parser.getOutput(), terminalInterruption: { reason: "aborted" } };
      });
      await expect(runPreparedCliAgent(context)).rejects.toBe(reason);
      expect(append.mock.calls.map(([row]) => row.message)).toMatchObject(
        mode === "stop"
          ? []
          : [
              {
                role: "assistant",
                stopReason: "aborted",
                endTurn: false,
                excludeFromContext: true,
                __openclaw: { externalId: "native", cliBlockIndex: 0, cliToolUseIds: ["call"] },
                content: [
                  {
                    text: "Checking.",
                    textSignature: expect.stringContaining('"phase":"commentary"'),
                  },
                ],
              },
              {
                role: "assistant",
                stopReason: "aborted",
                __openclaw: { externalId: "native", cliBlockIndex: 2 },
                content: [{ text: "Ready." }],
              },
            ],
      );
      if (mode === "restart") {
        expect(append.mock.calls[1]?.[0].message).not.toHaveProperty("excludeFromContext", true);
      }
    },
  );

  it.each(["", '\n<invoke name="Read">'])(
    "retains only accepted unfinished text on restart: %s",
    async (suffix) => {
      const { target, context, controller } = restartContext();
      const reason = createAgentRunRestartAbortError();
      context.params.persistAssistantTranscript = true;
      context.params.abortSignal = controller.signal;
      context.params.assertCurrent = () => controller.signal.throwIfAborted();
      using append = vi
        .spyOn(transcript, "appendExactAssistantMessageToSessionTranscript")
        .mockResolvedValue({ ok: true, target, messageId: "saved" });
      executePreparedCliRunMock.mockImplementationOnce(async (_context, _session, options) => {
        const parser = createClaudeParser({ onNativeReply: options?.onNativeReply });
        finishCliFrames(
          parser,
          claudeMessageStart("pending"),
          claudeTextDelta("First.", 0),
          claudeTextDelta(" More." + suffix, 0),
        );
        controller.abort(reason);
        return { ...parser.getOutput(), terminalInterruption: { reason: "aborted" } };
      });
      await expect(runPreparedCliAgent(context)).rejects.toBe(reason);
      expect(append.mock.calls.map(([row]) => row.message)).toMatchObject([
        { stopReason: "aborted", content: [{ text: "First. More." }] },
      ]);
    },
  );

  it.each(["aborted", "timeout"] as const)(
    "retains partial text while settling %s as non-success",
    async (reason) => {
      const onSuccessfulAuthBinding = vi.fn();
      const hookRunner = {
        hasHooks: vi.fn((hookName: string) => hookName === "agent_end"),
        runAgentEnd: vi.fn(async (_event: { messages?: unknown[] }) => undefined),
      };
      getGlobalHookRunnerMock.mockReturnValue(hookRunner as never);
      executePreparedCliRunMock.mockResolvedValue(partialOutput(reason));
      const context = buildPreparedCliRunContext({ onSuccessfulAuthBinding });
      context.reusableCliSession = { mode: "reuse", sessionId };

      const result = await runPreparedCliAgent(context);

      expect(result.payloads).toEqual([{ text: partialText }]);
      expect(result.meta).toMatchObject({
        aborted: true,
        providerStarted: true,
        stopReason: reason,
        ...(reason === "timeout" ? { timeoutPhase: "provider" } : {}),
        completion: { finishReason: reason, stopReason: reason, refusal: false },
        executionTrace: {
          attempts: [{ provider: "claude-cli", model: "sonnet", result: reason }],
        },
        agentMeta: { sessionId: "", clearCliSessionBinding: true },
      });
      expect(onSuccessfulAuthBinding).not.toHaveBeenCalled();
      expect(hookRunner.runAgentEnd).toHaveBeenCalledOnce();
      expect(hookRunner.runAgentEnd.mock.calls[0]?.[0]).toMatchObject({
        success: false,
        error: `CLI turn ${reason} after partial output`,
        messages: [
          expect.objectContaining({ role: "user", content: "hi" }),
          expect.objectContaining({
            role: "assistant",
            content: [{ type: "text", text: partialText }],
            stopReason: "aborted",
          }),
        ],
      });
    },
  );
});

describe("runPreparedCliAgent directly stopped first turn", () => {
  const transcriptProbe = vi.fn(async (_params: { sessionId?: string }) => true);

  beforeEach(() => {
    transcriptProbe.mockReset().mockResolvedValue(true);
    vi.spyOn(cliTranscript, "claudeCliSessionTranscriptHasContent").mockImplementation(
      transcriptProbe,
    );
  });

  afterEach(() => vi.restoreAllMocks());

  it("keeps a flushed first binding when restart rejects the protocol suffix", async () => {
    const context = buildPreparedCliRunContext();
    const controller = new AbortController();
    const persist = vi.fn(async () => {});
    context.params.persistStoppedFirstCliSession = persist;
    context.params.abortSignal = controller.signal;
    const reason = createAgentRunRestartAbortError();
    executePreparedCliRunMock.mockImplementationOnce(async () => {
      controller.abort(reason);
      throw createCliStreamRefusalError(
        "protocol",
        context.params,
        { ...partialOutput("aborted"), restartBlocks: [{ kind: "text", index: 0, text: "Kept." }] },
        { code: CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE },
      );
    });
    await expect(runPreparedCliAgent(context)).rejects.toBe(reason);
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ sessionId }));
  });

  it.each([
    { name: "a flushed first turn", bind: true },
    {
      name: "a flushed turn after session invalidation",
      bind: true,
      invalidatedSessionId: "invalidated-session",
    },
    { name: "a refused binding write", bind: true, refused: true },
    { name: "a superseded run", abort: createAgentRunSupersededAbortError() },
    { name: "a resumed turn", reusableSessionId: "established-session" },
    { name: "an unflushed transcript", unflushed: true },
    { name: "a run without operator model authority", bind: true, noOperator: true },
  ])(
    "keeps the stop unsettled for $name",
    async ({
      bind,
      invalidatedSessionId,
      refused,
      abort,
      reusableSessionId,
      unflushed,
      noOperator,
    }) => {
      transcriptProbe.mockResolvedValue(!unflushed);
      const reason = abort ?? createAgentRunDirectAbortError("rpc");
      const stop = new AbortController();
      const persist = vi.fn(
        async (
          _binding: CliSessionBinding,
          _options?: { replacesInvalidatedSessionId?: string },
        ) => {
          if (refused) {
            throw new Error("settlement closed");
          }
        },
      );
      const context = buildPreparedCliRunContext();
      context.params.persistStoppedFirstCliSession = persist;
      context.params.abortSignal = stop.signal;
      context.params.assertCurrent = noOperator
        ? undefined
        : () => {
            throw reason;
          };
      if (reusableSessionId) {
        context.reusableCliSession = { mode: "reuse", sessionId: reusableSessionId };
      } else if (invalidatedSessionId) {
        context.params.cliSessionBinding = { sessionId: invalidatedSessionId };
        context.reusableCliSession = { mode: "invalidate", invalidatedReason: "prompt-tools" };
      }
      if (noOperator) {
        vi.spyOn(cliPreparation, "prepareCliRunContext").mockImplementation(async (params) => ({
          ...context,
          params: { ...params, admittedRunContext: context.params.admittedRunContext },
        }));
      }
      executePreparedCliRunMock.mockImplementation(async () => {
        stop.abort(reason);
        return partialOutput("aborted");
      });
      const run = noOperator ? runCliAgent(context.params) : runPreparedCliAgent(context);
      await expect(run).rejects.toBe(reason);
      expect(persist).toHaveBeenCalledTimes(bind ? 1 : 0);
      if (bind) {
        expect(transcriptProbe).toHaveBeenCalledWith(expect.objectContaining({ sessionId }));
        expect(persist.mock.calls[0]?.[0]).toMatchObject({ sessionId });
        if (invalidatedSessionId) {
          expect(persist.mock.calls[0]?.[1]).toEqual({
            replacesInvalidatedSessionId: invalidatedSessionId,
          });
        } else {
          expect(persist.mock.calls[0]).toHaveLength(1);
        }
      }
    },
  );
});
