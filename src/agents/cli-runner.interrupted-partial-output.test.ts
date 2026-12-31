import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliSessionBinding } from "../config/sessions.js";
import * as transcript from "../config/sessions/transcript.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import {
  claudeBlockStart,
  claudeBlockStop,
  claudeMessageStart,
  claudeMessageStop,
  claudeTextDelta,
  createClaudeParser,
  finishCliFrames,
} from "./cli-output.test-helpers.js";
import { runCliAgent, runPreparedCliAgent } from "./cli-runner.js";
import { buildPreparedCliRunContext } from "./cli-runner.test-helpers.js";
import * as cliPreparation from "./cli-runner/prepare.runtime.js";
import * as cliTranscript from "./command/attempt-execution.helpers.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
  createAgentRunSupersededAbortError,
} from "./run-termination.js";

const { executePreparedCliRunMock } = vi.hoisted(() => ({
  executePreparedCliRunMock:
    vi.fn<typeof import("./cli-runner/execute.runtime.js").executePreparedCliRun>(),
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
const partialOutput = (reason: "aborted" | "timeout", text = partialText) => ({
  text,
  rawText: text,
  sessionId,
  terminalInterruption: { reason },
});

beforeEach(() => {
  executePreparedCliRunMock.mockReset();
  getGlobalHookRunnerMock.mockReset();
});

describe("runPreparedCliAgent interrupted partial output", () => {
  const recorded = "Streamed before restart.";
  const tail = " More text";
  const restart = createAgentRunRestartAbortError();
  const target = {
    agentId: "main",
    sessionKey: "agent:main:restart",
    sessionId: "restart",
    storePath: "store",
  };
  function interruptedRun() {
    const context = buildPreparedCliRunContext({ sessionTarget: target });
    const stop = new AbortController();
    context.params.persistAssistantTranscript = true;
    context.params.abortSignal = stop.signal;
    context.params.assertCurrent = () => stop.signal.throwIfAborted();
    return { context, stop };
  }
  function spyOnAppend() {
    return vi
      .spyOn(transcript, "appendExactAssistantMessageToSessionTranscript")
      .mockResolvedValue({ ok: true, target, messageId: "reply" });
  }

  const block = (uuid: string, text: string) => ({
    type: "assistant",
    uuid,
    message: { role: "assistant", content: [{ type: "text", text }] },
  });

  it.each([
    { note: "Found three matches.", answer: "Found three matches. Here they are." },
    { note: "MEDIA:report.pdf", answer: "The report is ready." },
  ])("distinguishes omitted commentary from retained media: $note", async ({ note, answer }) => {
    const { context, stop } = interruptedRun();
    using append = spyOnAppend();
    executePreparedCliRunMock.mockImplementationOnce(async (_context, _session, options) => {
      const parser = createClaudeParser({
        omitPreToolText: true,
        onNativeReply: options?.onNativeReply,
      });
      const comment = block("note", note);
      finishCliFrames(
        parser,
        { type: "init", session_id: sessionId },
        claudeMessageStart("note"),
        claudeTextDelta(note),
        {
          ...comment,
          message: {
            ...comment.message,
            id: "note",
            content: [
              ...comment.message.content,
              { type: "tool_use", id: "read", name: "Read", input: {} },
            ],
          },
        },
        claudeMessageStop(),
        claudeMessageStart("answer"),
        claudeTextDelta(answer),
        claudeMessageStop(),
        { type: "result", result: answer, openclaw_interim_result: true },
      );
      const output = parser.getOutput({ interrupted: true });
      assert(output);
      stop.abort(restart);
      return { ...output, terminalInterruption: { reason: "aborted" } };
    });
    await expect(runPreparedCliAgent(context)).rejects.toBe(restart);
    expect(append.mock.calls.map(([{ message }]) => message.content)).toEqual([
      [{ type: "text", text: note }],
      [{ type: "text", text: answer }],
    ]);
  });

  it.each([
    {
      name: "middle native block",
      fragment: "Middle.",
      result: "First.\n\nMiddle.\n\nLast.",
      mirrored: false,
      messageOnly: false,
      expected: ["First.", "Middle.", "Last."],
    },
    {
      name: "mirrored interim",
      fragment: "Prefix.",
      result: "Prefix. More.",
      mirrored: true,
      messageOnly: false,
      expected: [],
    },
    {
      name: "mirrored interim in message-tool-only mode",
      fragment: "Prefix.",
      result: "Prefix. More.",
      mirrored: true,
      messageOnly: true,
      expected: [],
    },
  ])(
    "reconciles the complete held reply before splitting a $name",
    async ({ fragment, result, mirrored, messageOnly, expected }) => {
      const { context, stop } = interruptedRun();
      if (messageOnly) {
        context.params.sourceReplyDeliveryMode = "message_tool_only";
      }
      using append = spyOnAppend();
      executePreparedCliRunMock.mockImplementationOnce(async (_context, _session, options) => {
        const parser = createClaudeParser({ onNativeReply: options?.onNativeReply });
        finishCliFrames(
          parser,
          { type: "init", session_id: sessionId },
          claudeMessageStart(),
          claudeTextDelta(fragment),
          block("native", fragment),
          claudeMessageStop(),
          { type: "result", result, openclaw_interim_result: true },
        );
        const output = parser.getOutput({ interrupted: true });
        assert(output);
        stop.abort(restart);
        return {
          ...output,
          terminalInterruption: { reason: "aborted" },
          ...(mirrored && {
            didSendViaMessagingTool: true,
            didDeliverSourceReplyViaMessageTool: true,
            messagingToolSourceReplyPayloads: [{ text: result, sourceReplyFinal: true }],
          }),
        };
      });
      await expect(runPreparedCliAgent(context)).rejects.toBe(restart);
      expect(append.mock.calls.map(([{ message }]) => message)).toMatchObject(
        expected.map((text) => ({
          role: "assistant",
          stopReason: "aborted",
          content: [{ type: "text", text }],
        })),
      );
      if (!mirrored) {
        expect(append.mock.calls[1]?.[0].message).toMatchObject({
          __openclaw: { externalId: "native" },
        });
        expect(new Set(append.mock.calls.map(([row]) => row.idempotencyKey)).size).toBe(3);
      }
    },
  );

  it.each([
    { interim: false, delta: "", unrecorded: true },
    { interim: true, delta: "" },
    { interim: true, delta: tail },
    { interim: false, delta: "" },
    { interim: false, delta: tail },
  ])(
    "keeps narration between native records before restart (interim: $interim, tail: $delta)",
    async ({ interim, delta, unrecorded }) => {
      const { context, stop } = interruptedRun();
      using append = spyOnAppend();
      executePreparedCliRunMock.mockImplementationOnce(async (_context, _session, options) => {
        const parser = createClaudeParser({
          omitPreToolText: true,
          onNativeReply: options?.onNativeReply,
        });
        finishCliFrames(
          parser,
          { type: "init", session_id: sessionId },
          claudeMessageStart(),
          claudeTextDelta("First.\n\n"),
          block("first", "First.\n\n"),
          claudeTextDelta("Reading the file."),
          claudeBlockStart({ type: "tool_use", id: "read", name: "Read", input: {} }, 1),
          claudeBlockStop(1),
          claudeMessageStop(),
          claudeMessageStart(),
          claudeTextDelta("Done."),
          ...(unrecorded ? [] : [block("answer", "Done.")]),
        );
        if (interim) {
          finishCliFrames(parser, {
            type: "result",
            result: "Done.",
            openclaw_interim_result: true,
          });
        }
        if (delta) {
          finishCliFrames(parser, claudeTextDelta(delta));
        }
        const output = parser.getOutput({ interrupted: true });
        assert(output);
        stop.abort(restart);
        return { ...output, terminalInterruption: { reason: "aborted" } };
      });

      await expect(runPreparedCliAgent(context)).rejects.toBe(restart);
      const messages = append.mock.calls.map(([{ message }]) => message);
      expect(messages).toMatchObject(
        ["First.", "Reading the file.", "Done.", ...(delta ? [delta] : [])].map((text) => ({
          role: "assistant",
          stopReason: "aborted",
          content: [{ type: "text", text }],
        })),
      );
      expect(messages[1]).toMatchObject({ endTurn: false, excludeFromContext: true });
    },
  );

  it.each([
    { hasRecord: false, mirrored: false, expected: ["Interim.\n\nStill working."] },
    { hasRecord: true, mirrored: false, expected: ["Interim.", "Still working."] },
    {
      hasRecord: true,
      mirrored: false,
      prefixRecord: true,
      expected: ["Prefix.", "Interim.", "Still working."],
    },
    { hasRecord: false, mirrored: true, expected: ["Still working."] },
  ])(
    "keeps an unrecorded interim and its continuation once (hasRecord: $hasRecord, mirrored: $mirrored)",
    async ({ hasRecord, mirrored, prefixRecord, expected }) => {
      const { context, stop } = interruptedRun();
      using append = spyOnAppend();
      executePreparedCliRunMock.mockImplementationOnce(async (_context, _session, options) => {
        const parser = createClaudeParser({ onNativeReply: options?.onNativeReply });
        finishCliFrames(
          parser,
          { type: "init", session_id: sessionId },
          claudeMessageStart(),
          ...(prefixRecord
            ? [
                claudeTextDelta("Checking."),
                claudeBlockStart({ type: "tool_use", id: "inspect", name: "Read", input: {} }, 1),
                claudeBlockStop(1),
                claudeMessageStop(),
                claudeMessageStart(),
                claudeTextDelta("Prefix."),
                {
                  type: "assistant",
                  uuid: "prefix",
                  message: { role: "assistant", content: [{ type: "text", text: "Prefix." }] },
                },
              ]
            : []),
          ...(!prefixRecord ? [claudeTextDelta("Interim.")] : []),
          claudeMessageStop(),
          {
            type: "result",
            result: prefixRecord ? "Prefix.Interim." : "Interim.",
            openclaw_interim_result: true,
          },
          claudeMessageStart(),
          claudeTextDelta("Still working."),
        );
        if (hasRecord) {
          finishCliFrames(parser, {
            type: "assistant",
            uuid: "continuation",
            message: { role: "assistant", content: [{ type: "text", text: "Still working." }] },
          });
        }
        expect(parser.getOutput()?.text).toBe(prefixRecord ? "Prefix.Interim." : "Interim.");
        const output = parser.getOutput({ interrupted: true });
        assert(output);
        stop.abort(restart);
        return {
          ...output,
          terminalInterruption: { reason: "aborted" },
          ...(mirrored && {
            didDeliverSourceReplyViaMessageTool: true,
            messagingToolSourceReplyPayloads: [{ text: "Interim.", sourceReplyFinal: true }],
          }),
        };
      });

      await expect(runPreparedCliAgent(context)).rejects.toBe(restart);
      expect(append.mock.calls.map(([{ message }]) => message)).toMatchObject(
        expected.map((text) => ({
          role: "assistant",
          stopReason: "aborted",
          content: [{ type: "text", text }],
        })),
      );
      if (hasRecord && !prefixRecord) {
        expect(append.mock.calls[0]?.[0].message).not.toHaveProperty("__openclaw.externalId");
        expect(append.mock.calls[1]?.[0].message).toMatchObject({
          __openclaw: { externalId: "continuation" },
        });
      }
    },
  );

  it.each([
    { name: "a complete block", expected: [recorded] },
    { name: "a block with a tail", streamed: tail, expected: [recorded, tail] },
    { name: "only streamed text", streamed: tail, noRecord: true, expected: [tail] },
    { name: "a tail after a tool reply", streamed: tail, delivered: true, expected: [tail] },
    {
      name: "only streamed text after a tool reply",
      streamed: tail,
      delivered: true,
      noRecord: true,
      expected: [tail],
    },
    {
      name: "a required result after a progress reply",
      streamed: tail,
      progress: true,
      messageOnly: true,
      expected: [tail],
    },
    { name: "a mirrored tail", streamed: recorded, delivered: true, expected: [] },
    {
      name: "a message-tool-only turn",
      streamed: tail,
      delivered: true,
      messageOnly: true,
      expected: [],
    },
    {
      name: "a direct Stop handled by the Gateway buffer",
      reason: createAgentRunDirectAbortError("rpc"),
      streamed: tail,
      expected: [],
    },
    {
      name: "a direct restart abort handled by the Gateway buffer",
      reason: createAgentRunDirectAbortError("restart"),
      streamed: tail,
      expected: [],
    },
  ])(
    "saves only restart output for $name",
    async ({
      reason = restart,
      streamed,
      noRecord,
      delivered,
      messageOnly,
      progress,
      expected,
    }) => {
      const { context, stop } = interruptedRun();
      using append = spyOnAppend();
      if (messageOnly) {
        context.params.sourceReplyDeliveryMode = "message_tool_only";
      }
      if (progress) {
        context.params.terminalReplyExpectation = "result-required";
      }
      executePreparedCliRunMock.mockImplementationOnce(async (_context, _session, options) => {
        if (!noRecord) {
          options?.onNativeReply?.({
            text: recorded,
            cliSessionId: sessionId,
            externalId: "reply",
            timestamp: 1,
          });
        }
        stop.abort(reason);
        const text = (noRecord ? "" : recorded) + (streamed ?? "");
        return {
          ...partialOutput("aborted", text),
          pendingNativeText: noRecord ? undefined : streamed,
          ...((delivered || progress) && {
            didSendViaMessagingTool: true,
            didDeliverSourceReplyViaMessageTool: true,
            messagingToolSourceReplyPayloads: [{ text: recorded, sourceReplyFinal: !progress }],
          }),
        };
      });

      await expect(runPreparedCliAgent(context)).rejects.toBe(reason);
      expect(append.mock.calls.map(([{ message }]) => message)).toMatchObject(
        expected.map((text) => ({
          role: "assistant",
          stopReason: "aborted",
          content: [{ type: "text", text }],
          ...(text === recorded && { __openclaw: { externalId: "reply" } }),
        })),
      );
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
