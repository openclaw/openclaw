import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliSessionBinding } from "../config/sessions.js";
import * as transcript from "../config/sessions/transcript.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import {
  claudeBlockStart,
  claudeBlockStop,
  claudeMessageStart,
  claudeMessageStop,
  claudeStopHookFeedback,
  claudeStreamEvent,
  claudeTextDelta,
  createClaudeParser,
  finishCliFrames,
} from "./cli-output.test-helpers.js";
import { runCliAgent, runPreparedCliAgent } from "./cli-runner.js";
import { buildPreparedCliRunContext } from "./cli-runner.test-helpers.js";
import { attachCliMessagingDeliveryEvidence } from "./cli-runner/delivery-evidence.js";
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

describe("runPreparedCliAgent interrupted partial output", () => {
  const record = (text: string, id = "native") => ({
    type: "assistant",
    uuid: id,
    message: { id, role: "assistant", content: [{ type: "text", text }] },
  });
  const held = (result: string) => ({ type: "result", result, openclaw_interim_result: true });
  const tool = [
    claudeBlockStart({ type: "tool_use", id: "read", name: "Read", input: {} }, 1),
    claudeBlockStop(1),
    claudeMessageStop(),
  ];
  const note = "Reading the file.";
  const start = [claudeMessageStart("first"), claudeTextDelta("First."), record("First.", "first")];
  const opening = [claudeMessageStart("opening"), claudeTextDelta("Opening.")];
  const narration = [claudeMessageStart("note"), claudeTextDelta(note), ...tool];
  const done = [claudeMessageStart("done"), claudeTextDelta("Done.")];
  const reject = [
    claudeStreamEvent({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
    claudeMessageStop(),
    claudeStopHookFeedback,
  ];
  const adjacent = [
    ...start,
    claudeTextDelta(" More."),
    { ...record(" More.", "first"), uuid: "more" },
  ];
  const protocol = 'Safe.\n<invoke name="Read">';
  const paragraphs = [
    ...start,
    claudeMessageStart("second"),
    claudeTextDelta("Second."),
    record("Second.", "second"),
  ];
  const nativeNote = (text: string) => ({
    ...record(text, "note"),
    message: {
      id: "note",
      content: [
        { type: "text", text },
        { type: "tool_use", id: "read", name: "Read", input: {} },
      ],
    },
  });
  const link = [claudeMessageStart("link"), claudeTextDelta("Details"), record("Details", "link")];
  const formatted = "Opening.\n\n[Details](https://example.test)";
  const inline = "Opening. [Details](https://example.test)";
  const linkedAnswer = "See [Details](https://example.test).";
  const separated = "[Details](https://example.test)\n\nDone.";
  const repeated = "No errors found.";
  const withTail = "Done.\n\nThe backup is ready.";
  const links = "[Details](https://example.test/info) and [Schedule](https://example.test/time)";
  const bothLabels = [
    ...link,
    claudeMessageStart("schedule"),
    claudeTextDelta("Schedule"),
    record("Schedule", "schedule"),
  ];
  const repeatedAnswer = "No errors found.\n\nAll checks passed.";
  const repeatedNote = [
    claudeMessageStart("note"),
    claudeTextDelta(repeated),
    ...tool,
    claudeMessageStart("answer"),
  ];
  const fence = "```xml";
  const example = "<invoke>example</invoke>\n```";
  const code = [
    claudeMessageStart("code"),
    claudeTextDelta(fence),
    record(fence, "code"),
    claudeTextDelta("\n" + example),
  ];
  const preamble = nativeNote(note);
  const spanningRecord = {
    ...preamble,
    message: {
      ...preamble.message,
      stop_reason: null,
      content: [...preamble.message.content, { type: "text", text: "Ready." }],
    },
  };
  const spanning = [
    claudeMessageStart("note"),
    claudeTextDelta(note),
    ...tool.slice(0, 2),
    claudeTextDelta("Ready."),
    spanningRecord,
  ];
  it.each([
    {
      name: "distinct notes before separate tools",
      frames: [
        claudeMessageStart("previous"),
        claudeTextDelta(note),
        ...tool,
        claudeMessageStart("note"),
        spanningRecord,
      ],
      expected: [note, note, "Ready."],
    },
    {
      name: "a joined held result spanning a tool",
      frames: [...spanning, held(note + "Ready.")],
      expected: [note, "Ready."],
    },
    {
      name: "a held paragraph spanning a tool",
      frames: [...spanning, held(note + " Ready.")],
      expected: [note, "Ready."],
    },
    {
      name: "a single native record spanning a tool",
      frames: spanning,
      expected: [note, "Ready."],
    },
    {
      name: "a single native record spanning a tool with live notes",
      frames: spanning,
      live: note,
      expected: [note, "Ready."],
    },
    {
      name: "a mixed note and answer delivered together",
      frames: [...narration, ...done],
      receipt: note + "\n\nDone.",
      expected: [],
    },
    {
      name: "a full pending receipt before its matching note",
      frames: [
        claudeMessageStart("note"),
        claudeTextDelta("Done."),
        ...tool,
        claudeMessageStart("answer"),
        claudeTextDelta(withTail),
      ],
      live: "Done.",
      receipt: withTail,
      secondReceipt: "Done.",
      expected: [],
    },
    {
      name: "two nested labels inside a styled paragraph",
      frames: [...bothLabels, held("**See " + links + "**")],
      expected: ["**See " + links + "**"],
    },
    {
      name: "adjacent native link labels from one response",
      frames: [
        ...link,
        claudeTextDelta("Schedule"),
        { ...record("Schedule", "link"), uuid: "schedule" },
        held(links),
      ],
      expected: [links],
    },
    {
      name: "a receipt that ends within the next block",
      frames: [
        ...start,
        ...done,
        claudeTextDelta("\n\nThe backup is ready."),
        record(withTail, "done"),
      ],
      receipt: "First.\n\nDone.",
      expected: ["The backup is ready."],
    },
    {
      name: "a word prefix that is not a whole receipt",
      frames: [claudeMessageStart(), claudeTextDelta("Done. More text.")],
      receipt: "Done.",
      expected: ["Done. More text."],
    },
    {
      name: "a delivered paragraph inside one native record",
      frames: [claudeMessageStart("backup"), claudeTextDelta(withTail), record(withTail, "backup")],
      receipt: "Done.",
      expected: ["The backup is ready."],
    },
    {
      name: "a delivered paragraph inside pending text",
      frames: [claudeMessageStart("backup"), claudeTextDelta(withTail)],
      receipt: "Done.",
      expected: ["The backup is ready."],
    },
    {
      name: "a live note identical to a delivered pending answer",
      frames: [...repeatedNote, claudeTextDelta(repeated)],
      live: repeated,
      receipt: repeated,
      expected: [repeated],
    },
    {
      name: "two native labels in a single formatted paragraph",
      frames: [...bothLabels, held(links)],
      expected: [links],
    },
    {
      name: "an exact native answer after an independent link label",
      frames: [
        ...link,
        claudeMessageStart("answer"),
        claudeTextDelta(linkedAnswer),
        record(linkedAnswer, "answer"),
        held(linkedAnswer),
      ],
      expected: ["Details", linkedAnswer],
    },
    {
      name: "a whole receipt across a working note",
      frames: [
        ...link,
        claudeMessageStart("note"),
        claudeTextDelta(note),
        nativeNote(note),
        held(separated),
      ],
      receipt: separated,
      commentary: true,
      expected: [note],
    },
    {
      name: "a live note identical to the first answer paragraph",
      frames: [...repeatedNote, held(repeatedAnswer)],
      live: repeated,
      expected: [repeated, repeatedAnswer],
    },
    {
      name: "an earlier delivered range before a later identical held answer",
      frames: [
        ...done,
        record("Done.", "done"),
        held("Done.\n\nJob 1 complete."),
        claudeMessageStart("next"),
        claudeTextDelta("Done."),
        record("Done.", "next"),
        held("Done."),
      ],
      receipt: "Done.",
      expected: ["Job 1 complete.", "Done."],
    },
    {
      name: "a live note identical to a delivered held answer",
      frames: [...repeatedNote, held(repeated)],
      live: repeated,
      receipt: repeated,
      expected: [repeated],
    },
    {
      name: "a later answer after a rejected tool suffix",
      frames: [
        claudeMessageStart("bad"),
        claudeTextDelta(protocol),
        record(protocol, "bad"),
        ...tool,
        ...done,
        record("Done.", "done"),
      ],
      expected: ["Safe.", "Done."],
    },
    {
      name: "a clipped note followed by its late native record",
      frames: [
        claudeMessageStart("note"),
        claudeTextDelta(protocol),
        ...tool,
        nativeNote(protocol),
        ...done,
      ],
      live: protocol,
      expected: ["Safe.", "Done."],
    },
    {
      name: "a working note reused as a link label",
      frames: [
        claudeMessageStart("note"),
        claudeTextDelta("Details"),
        nativeNote("Details"),
        held(inline),
      ],
      commentary: true,
      expected: ["Details", inline],
    },
    {
      name: "a late native record for the same live note",
      frames: [...narration, nativeNote(note), ...done],
      live: note,
      commentary: true,
      expected: [note, "Done."],
    },
    {
      name: "a clipped live note without the rejected protocol",
      frames: [
        claudeMessageStart("note"),
        claudeTextDelta(protocol),
        record(protocol, "note"),
        ...tool,
        ...done,
      ],
      live: protocol,
      expected: ["Safe.", "Done."],
    },
    {
      name: "an inline link label in a held answer",
      frames: [...link, held(inline)],
      expected: [inline],
    },
    {
      name: "a rejected tag split across a native record and a delta",
      frames: [
        claudeMessageStart("split"),
        claudeTextDelta("Safe.\n<inv"),
        record("Safe.\n<inv", "split"),
        claudeTextDelta('oke name="Read">'),
      ],
      expected: ["Safe."],
    },
    {
      name: "a literal example before a real protocol suffix",
      frames: [...code, claudeTextDelta('\n<invoke name="Read">')],
      expected: [fence, example],
    },
    {
      name: "a receipt attached to a refused partial output",
      frames: [
        ...start,
        ...done,
        record("Done.", "done"),
        claudeMessageStart(),
        claudeTextDelta('<invoke name="Read">'),
      ],
      receipt: "Done.",
      expected: ["First."],
    },
    {
      name: "a delivered prefix across paragraph separators",
      frames: [...paragraphs, claudeTextDelta(" Tail.")],
      receipt: "First.\n\nSecond.",
      expected: [" Tail."],
    },
    {
      name: "a streamed live preamble before a tool",
      frames: [...narration, ...done],
      live: note,
      expected: [note, "Done."],
    },
    {
      name: "a native live preamble only once",
      frames: [
        claudeMessageStart("note"),
        claudeTextDelta(note),
        record(note, "note"),
        ...tool,
        ...done,
      ],
      live: note,
      commentary: true,
      expected: [note, "Done."],
    },
    {
      name: "a link label in a formatted held answer",
      frames: [...link, held(formatted)],
      expected: [formatted],
    },
    {
      name: "a pending example in an open Markdown fence",
      frames: code,
      expected: [fence, example],
    },
    {
      name: "a recorded example in an open Markdown fence",
      frames: [...code, { ...record(example, "code"), uuid: "example" }],
      expected: [fence, example],
    },
    {
      name: "no protocol continuation after a rejected native suffix",
      frames: [
        claudeMessageStart("bad"),
        claudeTextDelta(protocol),
        record(protocol, "bad"),
        claudeTextDelta("private invocation body"),
      ],
      expected: ["Safe."],
    },
    {
      name: "a shifted multi-paragraph group",
      frames: [
        ...start,
        claudeTextDelta(" More.\n\nLast."),
        { ...record(" More.\n\nLast.", "first"), uuid: "last" },
        held("Opening.\n\nFirst. More.\n\nLast."),
      ],
      expected: ["Opening.", "First.", " More.\n\nLast."],
    },
    {
      name: "a shortened adjacent reply and new tail",
      frames: [...adjacent, claudeTextDelta(" Tail.")],
      receipt: "A B",
      rendered: true,
      expected: [" Tail."],
    },
    {
      name: "the safe prefix of a rejected native record",
      frames: [claudeMessageStart("bad"), claudeTextDelta(protocol), record(protocol, "bad")],
      expected: ["Safe."],
    },
    {
      name: "adjacent native blocks after a held prefix",
      frames: [...adjacent, held("Opening.\n\nFirst. More.")],
      expected: ["Opening.", "First.", " More."],
    },
    {
      name: "a whole receipt covering two adjacent records",
      frames: [...adjacent, claudeTextDelta(" Tail.")],
      receipt: "First. More.",
      expected: [" Tail."],
    },
    {
      name: "a later identical occurrence without a receipt",
      frames: [...start, held("First."), claudeMessageStart(), claudeTextDelta("First.")],
      receipt: "First.",
      expected: ["First."],
    },
    {
      name: "an earlier native-only record after a rejected draft",
      frames: [
        record("Before.", "prior"),
        claudeMessageStart("discard"),
        claudeTextDelta("Rejected."),
        record("Rejected.", "discard"),
        ...reject,
        ...done,
      ],
      expected: ["Before.", "Done."],
    },
    {
      name: "pending text before a native-only block",
      frames: [...opening, record("Done.", "opening")],
      expected: ["Opening.", "Done."],
    },
    {
      name: "uncovered paragraphs between held records",
      frames: [
        ...start,
        ...done,
        record("Done.", "done"),
        held("First.\n\nOpening.\n\nDone.\n\nLast."),
      ],
      expected: ["First.", "Opening.", "Done.", "Last."],
    },
    {
      name: "accepted text before a refused unfinished segment",
      frames: [...opening, claudeMessageStart(), claudeTextDelta('<invoke name="Read">')],
      expected: ["Opening."],
    },
    {
      name: "accepted text before a native Stop-hook rejection",
      frames: [
        ...opening,
        claudeMessageStart("discard"),
        claudeTextDelta("Rejected."),
        record("Rejected.", "discard"),
        ...reject,
      ],
      expected: ["Opening."],
    },
    {
      name: "only the valid prefix of a pending message",
      frames: [
        ...start,
        held("First."),
        claudeMessageStart(),
        claudeTextDelta('Safe.\n<invoke name="Read">'),
      ],
      expected: ["First.", "Safe."],
    },
    {
      name: "held prefix",
      frames: [
        ...opening,
        claudeMessageStart("last"),
        claudeTextDelta("Read complete."),
        record("Read complete.", "last"),
        held("Opening.\n\nRead complete."),
      ],
      expected: ["Opening.", "Read complete."],
    },
    {
      name: "uncovered text before a later record",
      frames: [...start, ...opening, ...narration, ...done, record("Done.", "done")],
      expected: ["First.", "Opening.", note, "Done."],
    },
    {
      name: "delivered interim followed by pending text",
      frames: [...start, held("First."), ...done],
      receipt: "First.",
      expected: ["Done."],
    },
    {
      name: "raw tool protocol after a held reply",
      frames: [
        ...start,
        held("First."),
        claudeMessageStart(),
        claudeTextDelta('<invoke name="Read">'),
      ],
      expected: ["First."],
    },
    {
      name: "accepted answer before Stop-hook rejection",
      frames: [
        ...opening,
        held("Opening."),
        claudeMessageStart("discard"),
        claudeTextDelta("Rejected."),
        record("Rejected.", "discard"),
        ...reject,
        ...done,
      ],
      expected: ["Opening.", "Done."],
    },
    {
      name: "narration once in stream order",
      frames: [...start, ...opening, ...narration, ...done],
      expected: ["First.", "Opening.", note, "Done."],
    },
    {
      name: "read is not inside Already",
      frames: [
        claudeMessageStart(),
        claudeTextDelta("Already checked."),
        claudeMessageStart("read"),
        claudeTextDelta("read"),
        record("read", "read"),
        held("Already checked.\n\nread"),
      ],
      expected: ["Already checked.", "read"],
    },
    {
      name: "paragraphs around a native record",
      frames: [
        claudeMessageStart("middle"),
        claudeTextDelta("Middle."),
        record("Middle.", "middle"),
        held("First.\n\nMiddle.\n\nLast."),
      ],
      expected: ["First.", "Middle.", "Last."],
    },
    {
      name: "whole held receipt before a separate tail",
      frames: [...start, held("First. More."), ...done],
      receipt: "First. More.",
      expected: ["Done."],
    },
    {
      name: "unrecorded interim and rejected protocol",
      frames: [
        ...opening,
        held("Opening."),
        claudeMessageStart(),
        claudeTextDelta('<parameter name="file">'),
      ],
      expected: ["Opening."],
    },
    {
      name: "native commentary remains commentary",
      frames: [claudeMessageStart("note"), claudeTextDelta(note), nativeNote(note), ...done],
      expected: [note, "Done."],
      commentary: true,
    },
  ])(
    "restarts with $name",
    async ({ frames, receipt, secondReceipt, expected, commentary, rendered, live }) => {
      const target = {
        agentId: "main",
        sessionKey: "agent:main:restart",
        sessionId: "restart",
        storePath: "store",
      };
      const context = buildPreparedCliRunContext({ sessionTarget: target });
      const stop = new AbortController();
      const reason = createAgentRunRestartAbortError();
      if (rendered) {
        context.backendResolved.textTransforms = {
          output: [
            { from: "First.", to: "A" },
            { from: "More.", to: "B" },
          ],
        };
      }
      context.params.persistAssistantTranscript = true;
      context.params.abortSignal = stop.signal;
      context.params.assertCurrent = () => stop.signal.throwIfAborted();
      using append = vi
        .spyOn(transcript, "appendExactAssistantMessageToSessionTranscript")
        .mockResolvedValue({ ok: true, target, messageId: "reply" });
      executePreparedCliRunMock.mockImplementationOnce(async (_context, _session, options) => {
        const onCommentaryText = vi.fn();
        const parser = createClaudeParser({
          onCommentaryText: live ? onCommentaryText : undefined,
          onNativeReply: options?.onNativeReply,
          onNativeReplyRejected: options?.onNativeReplyRejected,
          onNativeReplyPhase: options?.onNativeReplyPhase,
        });
        finishCliFrames(parser, { type: "init", session_id: sessionId }, ...frames);
        if (live) {
          expect(onCommentaryText.mock.calls).toEqual([[live]]);
        }
        const output = parser.getOutput();
        assert(output);
        const delivery = receipt
          ? {
              didSendViaMessagingTool: true,
              didDeliverSourceReplyViaMessageTool: true,
              messagingToolSourceReplyPayloads: (secondReceipt
                ? [receipt, secondReceipt]
                : [receipt]
              ).map((text) => ({ text, sourceReplyFinal: true as const })),
            }
          : {};
        stop.abort(reason);
        if (output.partialOutputRejected && output.errorText) {
          const error = createCliStreamRefusalError(
            output.errorText,
            { provider: "claude-cli", model: "sonnet", sessionId },
            output,
            { code: CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE },
          );
          throw attachCliMessagingDeliveryEvidence(error, delivery);
        }
        assert(!output.errorText);
        return { ...output, ...delivery, terminalInterruption: { reason: "aborted" } };
      });
      await expect(runPreparedCliAgent(context)).rejects.toBe(reason);
      const calls = append.mock.calls.map(([row]) => row);
      expect(calls.map(({ message }) => message)).toMatchObject(
        expected.map((text) => ({
          role: "assistant",
          stopReason: "aborted",
          content: [{ type: "text", text }],
        })),
      );
      expect(new Set(calls.map((row) => row.idempotencyKey)).size).toBe(expected.length);
      for (const [i, text] of expected.entries()) {
        if (text === note || (i === 0 && (commentary || live))) {
          expect(calls[i]?.message).toMatchObject({ endTurn: false, excludeFromContext: true });
          expect(calls[i]?.message.content).toMatchObject([
            { textSignature: expect.stringContaining('"phase":"commentary"') },
          ]);
        }
      }
      if (commentary) {
        expect(calls[0]?.message).toMatchObject({
          __openclaw: { externalId: "note", cliSessionId: sessionId },
        });
      }
    },
  );

  const first = "Streamed before restart.";
  const second = "Another block.";
  const tail = " More text";
  it.each([
    { name: "native blocks", blocks: [first, second], expected: [first, second] },
    { name: "a pending tail", blocks: [first], pending: tail, expected: [first, tail] },
    { name: "text before a native record", blocks: [], pending: first, expected: [first] },
    { name: "ordinary Stop", blocks: [first], pending: tail, direct: true, expected: [] },
    {
      name: "one receipt covering only the first identical block",
      blocks: [first, first, second],
      receipt: first,
      expected: [first, second],
    },
    {
      name: "a delivered whole reply",
      blocks: [first],
      pending: tail,
      receipt: first + tail,
      expected: [],
    },
    {
      name: "a delivered block with a new tail",
      blocks: [first],
      pending: tail,
      receipt: first,
      expected: [tail],
    },
  ])(
    "preserves restart transcript ownership for $name",
    async ({ blocks, pending, direct, receipt, expected }) => {
      const target = {
        agentId: "main",
        sessionKey: "agent:main:restart",
        sessionId: "restart",
        storePath: "store",
      };
      const context = buildPreparedCliRunContext({ sessionTarget: target });
      const stop = new AbortController();
      const reason = direct
        ? createAgentRunDirectAbortError("rpc")
        : createAgentRunRestartAbortError();
      context.params.persistAssistantTranscript = true;
      if (receipt) {
        context.params.sourceReplyDeliveryMode = "message_tool_only";
      }
      context.params.abortSignal = stop.signal;
      context.params.assertCurrent = () => stop.signal.throwIfAborted();
      using append = vi
        .spyOn(transcript, "appendExactAssistantMessageToSessionTranscript")
        .mockResolvedValue({ ok: true, target, messageId: "reply" });
      executePreparedCliRunMock.mockImplementationOnce(async (_context, _session, options) => {
        for (const [index, text] of blocks.entries()) {
          options?.onNativeReply?.({
            text,
            cliSessionId: sessionId,
            externalId: String(index),
            timestamp: index + 1,
          });
        }
        stop.abort(reason);
        const text = blocks.join("\n\n") + (pending ?? "");
        return {
          ...partialOutput("aborted"),
          text,
          rawText: text,
          pendingNativeText: blocks.length ? pending : undefined,
          ...(receipt && {
            didDeliverSourceReplyViaMessageTool: true,
            messagingToolSourceReplyPayloads: [{ text: receipt, sourceReplyFinal: true }],
          }),
        };
      });

      await expect(runPreparedCliAgent(context)).rejects.toBe(reason);
      expect(append.mock.calls.map(([{ message }]) => message)).toMatchObject(
        expected.map((text) => ({
          role: "assistant",
          stopReason: "aborted",
          content: [{ type: "text", text }],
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
