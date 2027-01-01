import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliSessionBinding } from "../config/sessions.js";
import * as transcript from "../config/sessions/transcript.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import * as stream from "./cli-output.test-helpers.js";
import { runCliAgent, runPreparedCliAgent } from "./cli-runner.js";
import { buildPreparedCliRunContext } from "./cli-runner.test-helpers.js";
import { createCliStreamRefusalError } from "./cli-runner/exit-error.js";
import * as cliPreparation from "./cli-runner/prepare.runtime.js";
import * as cliTranscript from "./command/attempt-execution.helpers.js";
import { CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE } from "./failover/error.js";
import {
  createAgentRunDeadlineError,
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

const otherStops = new Map<string, Error>([
  ["stop", createAgentRunDirectAbortError("rpc")],
  ["timeout", createAgentRunDeadlineError()],
  ["superseded", createAgentRunSupersededAbortError()],
]);
const modes = ["restart", "stop", "signal only", "short delta", "timeout", "superseded"] as const;
type Mode = (typeof modes)[number] | "pending" | "finished" | "filtered";
async function interrupt(mode: Mode, ...frames: unknown[]) {
  const sessionKey = "agent:main:restart";
  const target = { agentId: "main", sessionKey, sessionId: "restart", storePath: "store" };
  const context = buildPreparedCliRunContext({ sessionTarget: target });
  const controller = new AbortController();
  const { signal } = controller;
  if (mode === "filtered") {
    context.backendResolved.textTransforms = { output: [{ from: "[internal]", to: "" }] };
  }
  context.params.persistAssistantTranscript = true;
  context.params.abortSignal = signal;
  context.params.assertCurrent = mode === "signal only" ? undefined : () => signal.throwIfAborted();
  using append = vi
    .spyOn(transcript, "appendExactAssistantMessageToSessionTranscript")
    .mockResolvedValue({ ok: true, target, messageId: "saved" });
  const reason = otherStops.get(mode) ?? createAgentRunRestartAbortError();
  const note = vi.fn();
  executePreparedCliRunMock.mockImplementationOnce(async (_context, _session, options) => {
    const parser = stream.createClaudeParser({ ...options, onCommentaryText: note });
    stream.finishCliFrames(parser, ...frames);
    if (mode !== "pending" && mode !== "finished" && mode !== "filtered") {
      expect(note.mock.calls).toEqual([["Checking."]]);
    }
    controller.abort(reason);
    const output = parser.getOutput();
    return mode === "finished"
      ? output
      : { ...output, terminalInterruption: { reason: "aborted" } };
  });
  await expect(runPreparedCliAgent(context)).rejects.toBe(reason);
  return append.mock.calls.map(([row]) => row.message);
}

describe("runPreparedCliAgent interrupted partial output", () => {
  it.each(modes)("settles one pre-tool note and one answer on %s", async (mode) => {
    const tool = { type: "tool_use", id: "call", name: "Read", input: {} };
    const rows = await interrupt(
      mode,
      { type: "init", session_id: sessionId },
      stream.claudeMessageStart("message"),
      stream.claudeTextDelta("Checking.", 0),
      stream.claudeBlockStart(tool, 1),
      stream.claudeBlockStop(1),
      stream.claudeTextDelta(mode === "short delta" ? "Re" : "Ready.", 2),
      String.raw`{"type":"assistant","uuid":"native","message":{"id":"message","role":"assistant","stop_reason":null,"content":[{"type":"text","text":"Checking."},{"type":"tool_use","id":"call","name":"Read","input":{}},{"type":"text","text":"Ready."}]}}`,
    );
    if (otherStops.has(mode)) {
      expect(rows).toEqual([]);
      return;
    }
    const base = { role: "assistant", stopReason: "aborted" };
    const textSignature = expect.stringContaining('"phase":"commentary"');
    const note = { text: "Checking.", textSignature };
    const before = { externalId: "native", cliBlockIndex: 0, cliToolUseIds: ["call"] };
    const after = { externalId: "native", cliBlockIndex: 2 };
    const commentary = { ...base, endTurn: false, excludeFromContext: true };
    expect(rows).toMatchObject([
      { ...commentary, __openclaw: before, content: [note] },
      { ...base, __openclaw: after, content: [{ text: "Ready." }] },
    ]);
    expect(rows[1]).not.toHaveProperty("excludeFromContext", true);
  });
  const { claudeTextDelta: delta, claudeMessageStart: start } = stream;
  const first = delta("First.", 0);
  const completion = { type: "result", result: "First. More.", openclaw_interim_result: true };
  const next = [completion, start("next"), delta("Next.", 0)];
  const fence = "```xml",
    example = "<invoke>\n```";
  const pending = (suffix = "") => [start("pending"), first, delta(" More." + suffix, 0)];
  it.each([
    ["unfinished text", pending(), ["First. More."]],
    ["protocol suffix", pending('\n<invoke name="Read">'), ["First. More."]],
    ["result-only interim", next, ["First. More.", "Next."]],
    ["interim completing a prefix", [first, ...next], ["First. More.", "Next."]],
    [
      "closing protocol across blocks",
      [delta("path: x\n", 0), delta("</invoke>\nleaked tail", 1)],
      ["path: x"],
    ],
    [
      "open protocol across blocks",
      [delta('Accepted.\n<invoke name="Read">', 0), delta("path: x\n</invoke>\nleaked tail", 1)],
      ["Accepted."],
    ],
    [
      "F1 split protocol tail",
      [delta('<invoke name="Read">\n', 0), delta("path: x\n</invoke>\nleaked tail", 1)],
      [],
    ],
    ["fenced invoke across blocks", [delta(fence + "\n", 0), delta(example, 1)], [fence, example]],
  ] as const)("retains %s on restart", async (_, frames, expected) => {
    const rows = await interrupt("pending", ...frames);
    expect(rows).toMatchObject(
      expected.map((text) => ({ stopReason: "aborted", content: [{ text }] })),
    );
  });
  const readCall = { type: "tool_use", id: "call", name: "Read", input: {} };
  const block = (text: string) => ({ type: "text", text });
  const record = (...content: unknown[]) => ({
    type: "assistant",
    session_id: sessionId,
    uuid: "record",
    message: { id: "response", role: "assistant", content },
  });
  const ready = block("Ready."),
    space = block(" ");
  it.each([
    ["whitespace", [space, readCall, ready], 2],
    ["leading call", [readCall, space, ready], 2],
    ["hidden thinking", [block("<think>hidden</think>"), readCall, ready], 2],
    ["F5a protocol carrier", [block('<invoke name="Read">'), readCall, ready], 2],
    ["F5b transformed carrier", [block("[internal]"), readCall, ready], 2],
    ["discarded middle", [ready, space, readCall], 0],
  ] as const)(
    "keeps the native tool with the surviving text: %s",
    async (_label, parts, cliBlockIndex) => {
      const rows = await interrupt("filtered", record(...parts));
      const ids = { externalId: "record", cliBlockIndex, cliToolUseIds: [readCall.id] };
      expect(rows).toMatchObject([{ content: [ready], __openclaw: ids }]);
    },
  );
  it.each([
    ["tool", readCall, 1],
    ["thinking", { type: "thinking", thinking: "" }, 0],
    ["empty text", block(""), 0],
  ] as const)(
    "F6 saves Checking. once after a stream-only %s",
    async (_kind, orphan, cliStreamPosition) => {
      const frames = [
        start("response"),
        stream.claudeBlockStart(orphan, 0),
        stream.claudeBlockStop(0),
        delta("Checking.", 1),
        stream.claudeBlockStop(1),
      ];
      const checking = block("Checking.");
      const rows = await interrupt("pending", ...frames, record(checking));
      expect(rows).toMatchObject([
        {
          content: [checking],
          __openclaw: { externalId: "record", cliStreamPosition, cliBlockIndex: 0 },
        },
      ]);
    },
  );
  it("settles the completed native reply if restart wins after the result", async () => {
    const content = [{ type: "text", text: "Done." }];
    const message = { id: "complete", role: "assistant", content };
    const native = { type: "assistant", session_id: sessionId, uuid: "done", message };
    const last = { type: "result", result: "Done." };
    const done = { stopReason: "aborted", __openclaw: { externalId: "done" }, content };
    expect(await interrupt("finished", native, last)).toMatchObject([done]);
    const interim = { type: "result", result: "First.", openclaw_interim_result: true };
    const rows = await interrupt("finished", interim, native, last);
    expect(rows).toMatchObject([{ content: [{ text: "First." }] }, done]);
  });
  it("retains accepted commentary and tool position on Stop hook rejection", () => {
    const onNativeReply = vi.fn();
    const parser = stream.createClaudeParser({ onNativeReply, onNativeReplyRejected: vi.fn() });
    const frame = String.raw`{"type":"assistant","session_id":"native","uuid":"note","message":{"role":"assistant","id":"draft","content":[{"type":"text","text":"Note."},{"type":"tool_use","id":"send","name":"message","input":{}},{"type":"text","text":"Rejected."}]}}`;
    const endTurn = { stop_reason: "end_turn" };
    const end = stream.claudeStreamEvent({ type: "message_delta", delta: endTurn });
    stream.finishCliFrames(parser, frame, end, stream.claudeStopHookFeedback);
    expect(parser.getOutput()?.restartBlocks).toMatchObject([
      { text: "Note.", phase: "commentary" },
      { toolUseId: "send", position: 1 },
    ]);
  });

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
  const restart = createAgentRunRestartAbortError();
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
    { name: "a flushed first binding", bind: true, abort: restart, protocol: true },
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
      protocol,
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
        const output = partialOutput("aborted");
        if (protocol) {
          const block = { kind: "text" as const, index: 0, position: 0, text: "Kept." };
          throw createCliStreamRefusalError(
            "protocol",
            context.params,
            { ...output, restartBlocks: [block] },
            { code: CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE },
          );
        }
        return output;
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
