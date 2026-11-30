import { describe, expect, it } from "vitest";
import { createCliJsonlStreamingParser } from "./cli-output-stream.js";

const AGENT_CALL = "agent-call-1";

function createParser(onProgress?: (id: string) => void) {
  return createCliJsonlStreamingParser({
    backend: { command: "claude", output: "jsonl", jsonlDialect: "claude-stream-json" },
    providerId: "claude-cli",
    onAssistantDelta: () => {},
    onAttributedSubagentProgress: onProgress,
  });
}

function runTurn(parentToolUseId: string | null, records: number, chars: number) {
  const progress: string[] = [];
  const parser = createParser((id) => progress.push(id));
  const push = (record: unknown) => parser.push(`${JSON.stringify(record)}\n`);
  const agentCall = {
    type: "tool_use",
    id: AGENT_CALL,
    name: "Agent",
    input: { prompt: "research" },
  };
  push({ type: "assistant", message: { id: "parent-call", content: [agentCall] } });
  for (let index = 0; index < records; index += 1) {
    // Mixed parent records retain raw accounting; only child attribution earns a discount.
    push({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: `sub-${index}`, content: "r".repeat(chars) },
          { type: "text", text: "note" },
        ],
      },
      parent_tool_use_id: parentToolUseId,
    });
  }
  push({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: AGENT_CALL, content: "findings" }] },
  });
  push({
    type: "assistant",
    message: { id: "final-message", content: [{ type: "text", text: "completed" }] },
  });
  // A spent budget is fatal only while the turn's outcome is unknown, so the
  // bound is observable here, before the terminal result recovers the turn.
  const errorBeforeResult = parser.getErrorText();
  push({ type: "result", subtype: "success", result: "completed" });
  parser.finish();
  return { parser, progress, errorBeforeResult };
}

describe("Claude subagent output budget", () => {
  it("keeps the parent reply after subagent traffic far beyond the raw limit", () => {
    // 12 MiB of forwarded subagent tool results, which the parser never keeps.
    const { parser, progress, errorBeforeResult } = runTurn(AGENT_CALL, 300, 40 * 1024);
    expect(errorBeforeResult).toBeNull();
    expect(parser.getErrorText()).toBeNull();
    expect(parser.getOutputTruncationText()).toBeNull();
    expect(parser.getOutput()?.text).toBe("completed");
    expect(progress.length).toBe(300);
    expect(new Set(progress)).toEqual(new Set([AGENT_CALL]));
  });

  it("still bounds the same volume in the parent conversation", () => {
    const { parser, errorBeforeResult } = runTurn(null, 300, 40 * 1024);
    expect(errorBeforeResult).toMatch(/exceeded 8388608 characters/);
    // The finished turn is kept and the spent bound is reported as truncation.
    expect(parser.getErrorText()).toBeNull();
    expect(parser.getOutputTruncationText()).toMatch(/exceeded 8388608 characters/);
    expect(parser.getOutput()?.text).toBe("completed");
  });

  it("charges retained child-attributed text deltas against the parent budget", () => {
    const parser = createParser();
    for (let index = 0; index < 2; index += 1) {
      parser.push(
        `${JSON.stringify({
          type: "stream_event",
          parent_tool_use_id: AGENT_CALL,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "r".repeat(4_300_000) },
          },
        })}\n`,
      );
    }
    parser.finish();
    expect(parser.getErrorText()).toMatch(/exceeded 8388608 characters/);
  });

  it("still bounds a subagent flood by its fixed per-record charge", () => {
    const { parser, errorBeforeResult } = runTurn(
      AGENT_CALL,
      Math.floor((8 * 1024 * 1024) / 65) + 1,
      1,
    );
    expect(errorBeforeResult).toMatch(/exceeded 8388608 characters/);
    expect(parser.getErrorText()).toBeNull();
    expect(parser.getOutputTruncationText()).toMatch(/exceeded 8388608 characters/);
    expect(parser.getOutput()?.text).toBe("completed");
  });
});
