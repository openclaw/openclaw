import { describe, expect, it } from "vitest";
import type { CliBackendParseJsonlLifecycleEvent } from "../plugins/cli-backend.types.js";
import type {
  CliCompactionDelta,
  CliToolResultDelta,
  CliToolUseStartDelta,
} from "./cli-output-contracts.js";
import { dispatchClaudeCliStreamingToolEvent } from "./cli-output-events.js";
import { CLI_STREAM_JSON_OUTPUT_LIMITS } from "./cli-output-stream-limits.js";
import { createCliJsonlStreamingParser } from "./cli-output-stream.js";
import { createToolUseTracker } from "./cli-output-tool-tracker.js";

const PARENT_TOOL_CALL_ID = "toolu_parent_agent";

function createRecordingParser() {
  const assistantDeltas: string[] = [];
  const toolStarts: CliToolUseStartDelta[] = [];
  const toolResults: CliToolResultDelta[] = [];
  const attributedProgress: string[] = [];
  const parser = createCliJsonlStreamingParser({
    backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
    providerId: "claude-cli",
    onAssistantDelta: (delta) => assistantDeltas.push(delta.delta),
    onToolUseStart: (tool) => toolStarts.push(tool),
    onToolResult: (result) => toolResults.push(result),
    onAttributedSubagentProgress: (parentToolUseId) => attributedProgress.push(parentToolUseId),
  });
  return { parser, assistantDeltas, toolStarts, toolResults, attributedProgress };
}

/** One forwarded subagent record, as Claude Code writes it on the parent's stdout. */
function subagentLine(text: string) {
  return JSON.stringify({
    type: "assistant",
    parent_tool_use_id: PARENT_TOOL_CALL_ID,
    message: { id: "msg_subagent", content: [{ type: "text", text }] },
  });
}

/** A forwarded subagent partial-message delta, the other shape child text arrives in. */
function subagentStreamTextLine(text: string) {
  return JSON.stringify({
    type: "stream_event",
    parent_tool_use_id: PARENT_TOOL_CALL_ID,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  });
}

function parentAssistantTextLine(text: string) {
  return JSON.stringify({
    type: "stream_event",
    parent_tool_use_id: null,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  });
}

function parentToolUseLine(toolCallId: string, name: string) {
  return JSON.stringify({
    type: "assistant",
    parent_tool_use_id: null,
    message: {
      id: "msg_parent_tool",
      content: [{ type: "tool_use", id: toolCallId, name, input: { command: "true" } }],
    },
  });
}

function parentToolResultLine(toolCallId: string) {
  return JSON.stringify({
    type: "user",
    parent_tool_use_id: null,
    message: {
      content: [{ type: "tool_result", tool_use_id: toolCallId, content: "Exit code 1" }],
    },
  });
}

function terminalResultLine(result: string) {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    result,
    session_id: "budget-session",
  });
}

/**
 * A parent status envelope with more than 1 KiB of discarded JSON. Main's
 * accounting charges it a fixed allowance and counts it toward the frame cap.
 */
function parentStatusLine() {
  return JSON.stringify({
    type: "system",
    subtype: "status",
    padding: "x".repeat(2048),
    parent_tool_use_id: null,
    session_id: "budget-session",
  });
}

/**
 * Spends the line budget with ordinary parent records and proves it is
 * spent before the caller tests anything that depends on it: with no terminal
 * result yet, a spent budget is still a hard error.
 */
function exhaustLineBudget(parser: ReturnType<typeof createCliJsonlStreamingParser>) {
  parser.push(`${parentStatusLine()}\n`.repeat(CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnLines + 1));
  expect(parser.getErrorText()).toContain("JSONL output exceeded 20000 lines");
}

function parentStreamEventLine(event: Record<string, unknown>) {
  return JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event });
}

const parentMessageStartLine = (id: string) =>
  parentStreamEventLine({ type: "message_start", message: { id } });
const parentMessageStopLine = parentStreamEventLine({ type: "message_stop" });
const parentToolBlockStartLine = parentStreamEventLine({
  type: "content_block_start",
  index: 1,
  content_block: { type: "tool_use", id: "toolu_split", name: "Read" },
});

describe("CLI stream-json turn budget and forwarded subagent traffic", () => {
  it("charges forwarded subagent traffic against the parent line budget", () => {
    // A discarded record still costs the parent a parse, and that is what the
    // frame odometer bounds, so a child flood spends it exactly as parent
    // traffic would. The same volume is pinned on the parent side by
    // `cli-output-subagent-budget.test.ts`.
    const { parser, assistantDeltas } = createRecordingParser();

    parser.push(
      `${subagentLine("s".repeat(2048))}\n`.repeat(CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnLines + 1),
    );
    expect(parser.getErrorText()).toContain("JSONL output exceeded 20000 lines");
    // None of it was ever parent reply text.
    expect(assistantDeltas).toEqual([]);

    // Charging the flood does not resurrect the discarded-turn defect: the
    // finished turn is still recovered, with the flood reported as truncation.
    parser.push(`${terminalResultLine("parent answer")}\n`);
    parser.finish();

    expect(parser.getErrorText()).toBeNull();
    expect(parser.getOutputTruncationText()).toContain("JSONL output exceeded 20000 lines");
    expect(parser.getOutput()).toMatchObject({ text: "parent answer" });
  });

  it("charges forwarded subagent message records a fixed allowance, not their wire length", () => {
    // Upstream #184352's `measureClaudeSubagentRecord`, unchanged here: 8 MiB of
    // forwarded child text costs the parent two parent-progress ids, so the
    // character odometer is not what a long Agent call spends.
    const { parser, assistantDeltas } = createRecordingParser();

    const halfBudgetText = "s".repeat(Math.ceil(CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnRawChars / 2));
    parser.push(`${subagentLine(halfBudgetText)}\n`);
    parser.push(`${subagentLine(halfBudgetText)}\n`);
    parser.push(`${parentAssistantTextLine("parent answer")}\n`);
    parser.push(`${terminalResultLine("parent answer")}\n`);
    parser.finish();

    expect(parser.getErrorText()).toBeNull();
    expect(parser.getOutputTruncationText()).toBeNull();
    expect(assistantDeltas.join("")).toBe("parent answer");
  });

  it("reports a spent line budget as truncation once the terminal result arrives", () => {
    const { parser } = createRecordingParser();

    // `exhaustLineBudget` streams `parent_tool_use_id: null` records and
    // asserts the budget is spent by them.
    exhaustLineBudget(parser);
    parser.push(`${terminalResultLine("recovered")}\n`);
    parser.finish();

    expect(parser.getOutputTruncationText()).toContain("JSONL output exceeded 20000 lines");
  });

  it("does not charge partial-message text deltas against the line budget", () => {
    // Control for the fixture above: these are exempt, so they cannot be what
    // spends a line budget in any test.
    const { parser, assistantDeltas } = createRecordingParser();

    parser.push(
      `${parentAssistantTextLine("x")}\n`.repeat(CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnLines + 1),
    );
    parser.push(`${terminalResultLine("recovered")}\n`);
    parser.finish();

    expect(parser.getOutputTruncationText()).toBeNull();
    expect(assistantDeltas).toHaveLength(CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnLines + 1);
  });

  it("keeps emitting parent tool start and result past an exhausted budget", () => {
    const { parser, toolStarts, toolResults } = createRecordingParser();

    exhaustLineBudget(parser);
    expect(toolStarts).toEqual([]);

    parser.push(`${parentToolUseLine("toolu_bash_after_budget", "Bash")}\n`);
    parser.push(`${parentToolResultLine("toolu_bash_after_budget")}\n`);
    const stale = {
      type: "result",
      origin: { kind: "task-notification", runId: "unrelated" },
      result: "stale task",
    };
    parser.push(`${JSON.stringify(stale)}\n`);
    expect(parser.hasTerminalResult()).toBe(false);
    parser.push(`${terminalResultLine("finished answer")}\n`);
    parser.finish();

    expect(toolStarts.map((tool) => [tool.toolCallId, tool.name])).toEqual([
      ["toolu_bash_after_budget", "Bash"],
    ]);
    expect(toolResults.map((result) => result.toolCallId)).toEqual(["toolu_bash_after_budget"]);
    // The finished turn is still recovered, exactly as before this change.
    expect(parser.getErrorText()).toBeNull();
    expect(parser.getOutput()).toMatchObject({ text: "finished answer" });
  });

  it("keeps reporting attributed subagent progress past an exhausted budget", () => {
    const { parser, attributedProgress } = createRecordingParser();

    exhaustLineBudget(parser);
    parser.push(`${subagentLine("still working")}\n`);
    parser.finish();

    expect(attributedProgress).toEqual([PARENT_TOOL_CALL_ID]);
  });

  it("does not assemble parent assistant text past an exhausted budget", () => {
    const { parser, assistantDeltas } = createRecordingParser();

    exhaustLineBudget(parser);
    parser.push(`${parentAssistantTextLine("dropped")}\n`);
    parser.finish();

    expect(assistantDeltas).toEqual([]);
  });

  it("charges but does not retain forwarded subagent partial-message deltas", () => {
    // A child-attributed stream event can carry text, so upstream charges it in
    // full rather than discounting it: these two records carry 8.6 MiB past an
    // 8 MiB budget and spend it. What this branch changes is only the leak —
    // none of that child text reaches the parent's reply. The same charge is
    // pinned on the parent side by `cli-output-subagent-budget.test.ts`.
    const { parser, assistantDeltas } = createRecordingParser();
    const childChunk = "c".repeat(4_300_000);

    parser.push(`${subagentStreamTextLine(childChunk)}\n`);
    parser.push(`${subagentStreamTextLine(childChunk)}\n`);

    expect(parser.getErrorText()).toContain("JSONL output exceeded 8388608 characters");
    expect(assistantDeltas).toEqual([]);

    // Nothing is assembled past exhaustion, but the finished turn is recovered.
    parser.push(`${parentAssistantTextLine("dropped")}\n`);
    parser.push(`${terminalResultLine("parent answer")}\n`);
    parser.finish();

    expect(parser.getErrorText()).toBeNull();
    expect(parser.getOutputTruncationText()).toContain("JSONL output exceeded 8388608 characters");
    expect(assistantDeltas).toEqual([]);
    expect(parser.getOutput()).toMatchObject({ text: "parent answer" });
  });

  it("keeps the parent's current-call usage after assembly stops", () => {
    const contextTokens: number[] = [];
    const parser = createCliJsonlStreamingParser({
      backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
      providerId: "claude-cli",
      onAssistantDelta: () => {},
      onContextTokens: (tokens) => contextTokens.push(tokens),
    });
    exhaustLineBudget(parser);
    parser.push(
      `${parentStreamEventLine({
        type: "message_start",
        message: { id: "last-call", usage: { input_tokens: 11, output_tokens: 7 } },
      })}\n`,
    );
    parser.push(
      `${parentStreamEventLine({
        type: "message_delta",
        usage: { output_tokens: 8 },
      })}\n`,
    );
    parser.push(`${terminalResultLine("finished")}\n`);
    parser.finish();
    expect(contextTokens).toEqual([18, 19]);
    expect(parser.getOutput()?.usage).toMatchObject({ input: 11, output: 8 });
  });

  it("charges blank Claude frames only against the character budget", () => {
    // Blank frames leave no discarded JSON outside their character charge.
    const { parser } = createRecordingParser();

    parser.push("\n".repeat(CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnLines + 1));
    expect(parser.getErrorText()).toBeNull();
    parser.push(`${" ".repeat(CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnRawChars - 1)}\n`);
    expect(parser.getErrorText()).toContain("JSONL output exceeded 8388608 characters");
  });
});

describe("terminal selection past a spent budget keeps the tool-split reply", () => {
  function selectReply(frames: { beforeBudget: string[]; afterBudget: string[] }) {
    const { parser, assistantDeltas } = createRecordingParser();
    parser.push(frames.beforeBudget.map((line) => `${line}\n`).join(""));
    const deltasAtExhaustion = assistantDeltas.length;
    exhaustLineBudget(parser);
    parser.push(frames.afterBudget.map((line) => `${line}\n`).join(""));
    parser.finish();
    // Nothing past the budget is assembled, whatever the selection keeps.
    expect(assistantDeltas).toHaveLength(deltasAtExhaustion);
    expect(parser.getErrorText()).toBeNull();
    expect(parser.getOutputTruncationText()).toContain("kept watching for the terminal result");
    return parser.getOutput()?.text;
  }

  it("keeps the pre-tool text when the final message arrives after exhaustion", () => {
    // The existing tool-split contract ("Before.\n\nDONE" from a result of
    // "DONE"), with the budget spent between the tool and the final message.
    expect(
      selectReply({
        beforeBudget: [
          parentMessageStartLine("msg_1"),
          parentAssistantTextLine("Before."),
          parentToolBlockStartLine,
        ],
        afterBudget: [
          parentMessageStopLine,
          parentMessageStartLine("msg_2"),
          parentAssistantTextLine("DONE"),
          terminalResultLine("DONE"),
        ],
      }),
    ).toBe("Before.\n\nDONE");
  });

  it("keeps the pre-tool text when exhaustion lands inside the final message", () => {
    expect(
      selectReply({
        beforeBudget: [
          parentMessageStartLine("msg_1"),
          parentAssistantTextLine("Before."),
          parentToolBlockStartLine,
          parentMessageStopLine,
          parentMessageStartLine("msg_2"),
          parentAssistantTextLine("DO"),
        ],
        afterBudget: [parentAssistantTextLine("NE"), terminalResultLine("DONE")],
      }),
    ).toBe("Before.\n\nDONE");
  });

  it("keeps the pre-tool text across a tool started by an assistant snapshot", () => {
    expect(
      selectReply({
        beforeBudget: [
          parentMessageStartLine("msg_parent_tool"),
          parentAssistantTextLine("Before."),
        ],
        afterBudget: [
          parentToolUseLine("toolu_snapshot", "Bash"),
          parentMessageStartLine("msg_2"),
          parentAssistantTextLine("DONE"),
          terminalResultLine("DONE"),
        ],
      }),
    ).toBe("Before.\n\nDONE");
  });

  it("still drops a superseded draft across a non-tool boundary", () => {
    // Control: only tool splits connect earlier text to the result.
    expect(
      selectReply({
        beforeBudget: [
          parentMessageStartLine("msg_1"),
          parentAssistantTextLine("Draft."),
          parentMessageStopLine,
        ],
        afterBudget: [
          parentMessageStartLine("msg_2"),
          parentAssistantTextLine("Final."),
          terminalResultLine("Final."),
        ],
      }),
    ).toBe("Final.");
  });

  it("ignores forwarded subagent messages when placing the final message", () => {
    expect(
      selectReply({
        beforeBudget: [
          parentMessageStartLine("msg_1"),
          parentAssistantTextLine("Before."),
          parentToolBlockStartLine,
        ],
        afterBudget: [
          subagentLine("child chatter"),
          parentMessageStopLine,
          parentMessageStartLine("msg_2"),
          parentAssistantTextLine("DONE"),
          terminalResultLine("DONE"),
        ],
      }),
    ).toBe("Before.\n\nDONE");
  });
});

/**
 * Native compaction phases past a spent budget. Claude Code goes silent while it
 * compacts, so these two records are the only evidence the no-output watchdog
 * ever gets that the turn is busy rather than hung. Shaped exactly like the
 * Anthropic extension's registered `parseClaudeCliJsonlLifecycleEvent` input.
 */
const compactionStartLine = JSON.stringify({
  type: "system",
  subtype: "status",
  status: "compacting",
  session_id: "budget-session",
});
const compactionEndLine = JSON.stringify({ compact_result: "success" });

/** The same recognition the registered Anthropic lifecycle parser performs. */
const parseJsonlLifecycleEvent: CliBackendParseJsonlLifecycleEvent = (line) => {
  if (!line.includes("compacting") && !line.includes("compact_result")) {
    return null;
  }
  const record = JSON.parse(line) as Record<string, unknown>;
  if (record.compact_result === "success" || record.compact_result === "failed") {
    return { kind: "compaction", phase: "end", completed: record.compact_result === "success" };
  }
  return record.type === "system" && record.subtype === "status" && record.status === "compacting"
    ? { kind: "compaction", phase: "start" }
    : null;
};

function createCompactionParser() {
  const compactions: CliCompactionDelta[] = [];
  const assistantDeltas: string[] = [];
  const parser = createCliJsonlStreamingParser({
    backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
    providerId: "claude-cli",
    onAssistantDelta: (delta) => assistantDeltas.push(delta.delta),
    parseJsonlLifecycleEvent,
    onCompaction: (delta) => compactions.push(delta),
  });
  return { parser, compactions, assistantDeltas };
}

describe("native compaction lifecycle past a spent budget", () => {
  it("reports a compaction that starts after exhaustion", () => {
    const { parser, compactions, assistantDeltas } = createCompactionParser();

    exhaustLineBudget(parser);
    expect(compactions).toEqual([]);

    parser.push(`${compactionStartLine}\n`);

    // The watchdog grants outstanding-work grace only on this fact.
    expect(compactions).toEqual([{ phase: "start" }]);

    parser.push(`${compactionEndLine}\n`);
    parser.push(`${terminalResultLine("compaction survived")}\n`);
    parser.finish();

    expect(compactions).toEqual([{ phase: "start" }, { phase: "end", completed: true }]);
    // Assembly stays stopped: the phases are projected, not re-assembled.
    expect(assistantDeltas).toEqual([]);
    expect(parser.getErrorText()).toBeNull();
    expect(parser.getOutput()).toMatchObject({ text: "compaction survived" });
  });

  it("reports the end of a compaction that started before exhaustion", () => {
    // The stuck-flag direction: a start seen while the budget was live must be
    // cleared by an end seen after it, or the turn keeps a grace it no longer has.
    const { parser, compactions } = createCompactionParser();

    parser.push(`${compactionStartLine}\n`);
    expect(compactions).toEqual([{ phase: "start" }]);

    exhaustLineBudget(parser);
    parser.push(`${compactionEndLine}\n`);

    expect(compactions).toEqual([{ phase: "start" }, { phase: "end", completed: true }]);
  });

  it("reports a compaction carried by the record that spends the budget", () => {
    // The budget is live until this very line, so it takes the pre-budget path
    // and is charged there; the charge failing must not discard the phase.
    const { parser, compactions } = createCompactionParser();

    parser.push(`${" ".repeat(CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnRawChars - 1)}\n`);
    expect(parser.getErrorText()).toBeNull();

    parser.push(`${compactionStartLine}\n`);

    expect(compactions).toEqual([{ phase: "start" }]);
    expect(parser.getErrorText()).toContain("JSONL output exceeded 8388608 characters");
  });

  it("does not invent a compaction from an unrecognized post-budget record", () => {
    // Control: only what the backend's lifecycle parser claims is a phase.
    const { parser, compactions } = createCompactionParser();

    exhaustLineBudget(parser);
    parser.push(`${parentToolUseLine("toolu_after_budget", "Bash")}\n`);
    parser.push(`${parentAssistantTextLine("not a compaction")}\n`);
    parser.finish();

    expect(compactions).toEqual([]);
  });
});

/** A parent tool result carrying Claude's echoed binary payload. */
function parentImageToolResultLine(toolCallId: string, data: string) {
  return JSON.stringify({
    type: "user",
    parent_tool_use_id: null,
    message: {
      content: [
        {
          tool_use_id: toolCallId,
          type: "tool_result",
          content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }],
        },
      ],
    },
  });
}

describe("echoed binary normalization past a spent budget", () => {
  const ECHOED = "Qk0".repeat(1_433_333); // 4,299,999 base64 characters

  it("omits an echoed image payload in a tool result that settles after exhaustion", () => {
    const { parser, toolResults } = createRecordingParser();

    exhaustLineBudget(parser);
    parser.push(`${parentToolUseLine("toolu_image_after_budget", "Read")}\n`);
    parser.push(`${parentImageToolResultLine("toolu_image_after_budget", ECHOED)}\n`);

    expect(toolResults.map((result) => result.toolCallId)).toEqual(["toolu_image_after_budget"]);
    const projected = JSON.stringify(toolResults);
    expect(projected).not.toContain(ECHOED);
    expect(projected).toContain('"omitted":true');
  });

  it("omits an echoed image payload in the tool result that spends the budget", () => {
    // This record takes the pre-budget path, fails the line charge, and is then
    // handed to the watcher as a raw line — so it is decoded a second time and
    // must be normalized a second time.
    const { parser, toolResults } = createRecordingParser();

    parser.push(`${parentToolUseLine("toolu_image_spender", "Read")}\n`);
    parser.push(`${parentStatusLine()}\n`.repeat(CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnLines));
    expect(parser.getErrorText()).toBeNull();

    parser.push(`${parentImageToolResultLine("toolu_image_spender", ECHOED)}\n`);

    expect(parser.getErrorText()).toContain("JSONL output exceeded 20000 lines");
    const projected = JSON.stringify(toolResults);
    expect(toolResults.map((result) => result.toolCallId)).toEqual(["toolu_image_spender"]);
    expect(projected).not.toContain(ECHOED);
    expect(projected).toContain('"omitted":true');
  });
});

/** A genuine parent record whose nested payload also carries the field. */
function parentTextLineWithNestedSubagentId(text: string) {
  return JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    tool_use_result: { forwarded: [{ type: "assistant", parent_tool_use_id: "toolu_nested" }] },
    parent_tool_use_id: null,
  });
}

describe("child attribution is read from the top level, not from the raw line", () => {
  it("charges and assembles a parent record that nests a subagent parent tool id", () => {
    const { parser, assistantDeltas } = createRecordingParser();

    parser.push(`${parentTextLineWithNestedSubagentId("assembled")}\n`);
    // `"parent_tool_use_id":` appears in the line, but only inside a payload, so
    // the record is the parent's own and the parent lane assembles it. Any
    // substring-level shortcut in the charge or attribution path would drop this
    // text from the reply and under-charge the line that produced it.
    expect(assistantDeltas.join("")).toBe("assembled");

    const line = `${parentTextLineWithNestedSubagentId("x")}\n`;
    parser.push(
      line.repeat(Math.floor(CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnRawChars / line.length) + 1),
    );
    parser.push(`${terminalResultLine("recovered")}\n`);
    parser.finish();

    expect(parser.getOutputTruncationText()).toContain("JSONL output exceeded 8388608 characters");
  });
});

const CLAUDE_TOOL_BACKEND = {
  backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
  providerId: "claude-cli",
} as const;

function dispatchToTracker(
  tracker: ReturnType<typeof createToolUseTracker>,
  parsed: Record<string, unknown>,
  sinks?: {
    onToolUseStart?: (d: CliToolUseStartDelta) => void;
    onToolResult?: (d: CliToolResultDelta) => void;
  },
) {
  dispatchClaudeCliStreamingToolEvent({
    ...CLAUDE_TOOL_BACKEND,
    parsed,
    tracker,
    ...(sinks?.onToolUseStart ? { onToolUseStart: sinks.onToolUseStart } : {}),
    ...(sinks?.onToolResult ? { onToolResult: sinks.onToolResult } : {}),
  });
}

describe("tool use tracker retention bounds", () => {
  it("keeps reporting every repeated tool call while bounding retained ids", () => {
    const tracker = createToolUseTracker();
    const starts: string[] = [];
    const results: string[] = [];
    const total = 20_000;

    for (let index = 0; index < total; index += 1) {
      const toolCallId = `toolu_repeat_${index}`;
      dispatchToTracker(
        tracker,
        {
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: toolCallId, name: "Bash", input: { command: "true" } },
            ],
          },
        },
        { onToolUseStart: (tool) => starts.push(tool.toolCallId) },
      );
      dispatchToTracker(
        tracker,
        {
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: toolCallId, content: "ok" }] },
        },
        { onToolResult: (result) => results.push(result.toolCallId) },
      );
    }

    // Progress reporting is preserved: every call still produced both events.
    expect(starts).toHaveLength(total);
    expect(results).toHaveLength(total);
    // Retention is not: the tracker holds a bounded window, not the whole turn.
    expect(tracker.startedTools.size).toBeLessThanOrEqual(4096);
    expect(tracker.resultDeliveredIds.size).toBeLessThanOrEqual(4096);
    expect(tracker.startedTools.has(`toolu_repeat_${total - 1}`)).toBe(true);
  });

  it("bounds buffered arguments of a tool call whose stop never arrives", () => {
    const tracker = createToolUseTracker();
    const starts: CliToolUseStartDelta[] = [];
    const chunk = "a".repeat(512 * 1024);
    const chunks = 24; // 12 MiB streamed against an 8 MiB bound.

    dispatchToTracker(tracker, {
      type: "stream_event",
      event: {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "tool_use",
          id: "toolu_unfinished",
          name: "Write",
          input: { path: "x" },
        },
      },
    });
    for (let index = 0; index < chunks; index += 1) {
      dispatchToTracker(tracker, {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: chunk },
        },
      });
    }

    const buffered = [...tracker.pendingByIndex.values()].reduce(
      (sum, pending) =>
        sum + pending.inputJsonParts.reduce((parts, part) => parts + part.length, 0),
      0,
    );
    expect(buffered).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(buffered).toBeLessThan(chunk.length * chunks);
    expect(tracker.pendingInputChars).toBeLessThanOrEqual(8 * 1024 * 1024);

    // The bound costs the streamed arguments, never the progress signal: the
    // block still settles into a start event when its stop finally arrives.
    dispatchToTracker(
      tracker,
      { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
      { onToolUseStart: (tool) => starts.push(tool) },
    );
    expect(starts.map((tool) => [tool.toolCallId, tool.name])).toEqual([
      ["toolu_unfinished", "Write"],
    ]);
    expect(tracker.pendingByIndex.size).toBe(0);
    expect(tracker.pendingInputChars).toBe(0);
  });

  it("bounds start snapshots retained by pending tool blocks", () => {
    const tracker = createToolUseTracker();
    const starts: CliToolUseStartDelta[] = [];
    const blocks = 16; // ~16 MiB of decoded start input against an 8 MiB bound.

    for (let index = 0; index < blocks; index += 1) {
      dispatchToTracker(tracker, {
        type: "stream_event",
        event: {
          type: "content_block_start",
          index,
          content_block: {
            type: "tool_use",
            id: `toolu_snapshot_${index}`,
            name: "Write",
            // Distinct per block, so retention is real rather than a shared ref.
            input: { content: `${index}`.padEnd(1024 * 1024, "a") },
          },
        },
      });
    }

    const retainedSnapshotChars = [...tracker.pendingByIndex.values()].reduce(
      (sum, pending) => sum + (pending.blockInput ? JSON.stringify(pending.blockInput).length : 0),
      0,
    );
    expect(retainedSnapshotChars).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(retainedSnapshotChars).toBeLessThan(blocks * 1024 * 1024);
    // The aggregate counter measures the snapshots, so the two agree exactly.
    expect(tracker.pendingInputChars).toBe(retainedSnapshotChars);
    // Only the oversized input was dropped; every block is still tracked.
    expect(tracker.pendingByIndex.size).toBe(blocks);

    // The bound costs the arguments, never the progress signal: a block whose
    // snapshot was refused still settles into a start when its stop arrives.
    dispatchToTracker(
      tracker,
      { type: "stream_event", event: { type: "content_block_stop", index: blocks - 1 } },
      { onToolUseStart: (tool) => starts.push(tool) },
    );
    expect(starts).toHaveLength(1);
    expect(starts[0]?.toolCallId).toBe(`toolu_snapshot_${blocks - 1}`);
    expect(starts[0]?.name).toBe("Write");
    expect(starts[0]?.args).toEqual({});
  });

  it("drops a start snapshot nested too deeply to measure instead of failing the turn", () => {
    const { parser, toolStarts } = createRecordingParser();
    // Deep enough that `JSON.stringify` overflows the stack on an input `JSON.parse` accepted:
    // Node 24 gives out near 5,000 levels and the Bun test runtime between 20,000 and 100,000.
    const depth = 200_000;
    const input = `${'{"a":'.repeat(depth)}1${"}".repeat(depth)}`;

    parser.push(`${parentMessageStartLine("msg_deep")}\n`);
    parser.push(
      `{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_deep","name":"Write","input":${input}}}}\n`,
    );
    parser.push(
      `${parentStreamEventLine({ type: "content_block_stop", index: 0 })}\n${parentMessageStopLine}\n`,
    );

    expect(parser.getErrorText()).toBeNull();
    expect(toolStarts).toMatchObject([{ toolCallId: "toolu_deep", name: "Write", args: {} }]);
  });

  it("refunds exactly what each pending block charged", () => {
    const tracker = createToolUseTracker();
    const begin = (index: number, input?: Record<string, unknown>) =>
      dispatchToTracker(tracker, {
        type: "stream_event",
        event: {
          type: "content_block_start",
          index,
          content_block: {
            type: "tool_use",
            id: `toolu_mixed_${index}`,
            name: "Bash",
            ...(input ? { input } : {}),
          },
        },
      });
    const appendInput = (index: number, partialJson: string) =>
      dispatchToTracker(tracker, {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: partialJson },
        },
      });
    const stop = (index: number) =>
      dispatchToTracker(tracker, {
        type: "stream_event",
        event: { type: "content_block_stop", index },
      });

    begin(0, { command: "echo one" }); // start snapshot only
    begin(1); // neither snapshot nor fragments
    begin(2, { command: "echo three" }); // snapshot superseded by fragments
    appendInput(2, '{"command":');
    appendInput(2, '"echo three"}');
    appendInput(1, '{"command":"echo two"}');

    const retainedChars = [...tracker.pendingByIndex.values()].reduce(
      (sum, pending) =>
        sum +
        (pending.blockInput ? JSON.stringify(pending.blockInput).length : 0) +
        pending.inputJsonParts.reduce((parts, part) => parts + part.length, 0),
      0,
    );
    expect(retainedChars).toBeGreaterThan(0);
    expect(tracker.pendingInputChars).toBe(retainedChars);

    // Releasing every block returns the counter to zero: no leak, no over-refund.
    stop(0);
    stop(1);
    stop(2);
    expect(tracker.pendingByIndex.size).toBe(0);
    expect(tracker.pendingInputChars).toBe(0);

    // Re-beginning an index releases the previous entry's charge first, so a
    // backend that restarts a block cannot accumulate a phantom balance.
    begin(3, { command: "echo again" });
    const chargedOnce = tracker.pendingInputChars;
    expect(chargedOnce).toBeGreaterThan(0);
    begin(3, { command: "echo again" });
    expect(tracker.pendingInputChars).toBe(chargedOnce);
  });

  it("bounds pending tool blocks that never stop", () => {
    const tracker = createToolUseTracker();
    for (let index = 0; index < 1_000; index += 1) {
      dispatchToTracker(tracker, {
        type: "stream_event",
        event: {
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: `toolu_pending_${index}`, name: "Bash" },
        },
      });
    }
    expect(tracker.pendingByIndex.size).toBeLessThanOrEqual(256);
  });
});
