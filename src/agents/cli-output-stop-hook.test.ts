import { describe, expect, it } from "vitest";
import type { CliStreamingDelta } from "./cli-output-contracts.js";
import {
  claudeStopHookFeedback as blockFeedback,
  claudeStreamEvent,
  createClaudeParser,
  joinJsonlFrames,
} from "./cli-output.test-helpers.js";

// Record shapes follow Claude Code 2.1.333 stream-json output for a Stop hook
// that warns (exit 1), blocks with exit 2, or blocks with JSON decision "block".
const replay = {
  type: "user",
  message: { role: "user", content: "Say a fixture sentence." },
  parent_tool_use_id: null,
  isReplay: true,
};
const message = (id: string, text: string, stopReason = "end_turn") => [
  claudeStreamEvent({ type: "message_start", message: { id } }),
  claudeStreamEvent({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
  claudeStreamEvent({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text },
  }),
  {
    type: "assistant",
    uuid: `${id}-row`,
    session_id: "native",
    parent_tool_use_id: null,
    message: { id, role: "assistant", stop_reason: null, content: [{ type: "text", text }] },
  },
  claudeStreamEvent({ type: "content_block_stop", index: 0 }),
  claudeStreamEvent({ type: "message_delta", delta: { stop_reason: stopReason } }),
  claudeStreamEvent({ type: "message_stop" }),
];
const notification = { type: "system", subtype: "notification", key: "stop-hook-error" };
const result = (text: string) => ({ type: "result", subtype: "success", result: text });

function run(...frames: unknown[]) {
  const replies = new Set<string>();
  const deltas: CliStreamingDelta[] = [];
  const parser = createClaudeParser({
    onAssistantDelta: (delta) => deltas.push(delta),
    onNativeReply: ({ externalId }) => replies.add(externalId),
    onNativeReplyRejected: (id) => replies.delete(id),
  });
  parser.push(
    joinJsonlFrames(
      { type: "system", subtype: "init", session_id: "native" },
      replay,
      ...frames,
      "",
    ),
  );
  return { replies: [...replies], deltas, output: parser.getOutput() };
}

describe("Claude CLI Stop hook outcomes", () => {
  it.each([
    ["before the result", [result("Fixture draft.")]],
    ["when stopped before the result", []],
  ])("keeps a reply whose Stop hook only warned (%s)", (_name, tail) => {
    const { replies, deltas, output } = run(
      ...message("draft", "Fixture draft."),
      notification,
      ...tail,
    );
    expect(replies).toEqual(["draft-row"]);
    expect(deltas.some((delta) => delta.replace)).toBe(false);
    expect(output?.partialOutputRejected).toBeUndefined();
    expect(output?.text).toBe("Fixture draft.");
  });

  it("retracts a blocked reply as soon as the hook feedback arrives", () => {
    // A second, slower Stop hook can hold the notification back; the run may stop first.
    const { replies, deltas, output } = run(...message("draft", "Fixture draft."), blockFeedback);
    expect(replies).toEqual([]);
    expect(deltas.at(-1)).toMatchObject({ text: "", replace: true });
    expect(output).toMatchObject({ text: "", partialOutputRejected: true });
  });

  it("retracts every blocked round, including repeats without a notification", () => {
    const { replies, output } = run(
      ...message("draft", "Fixture draft."),
      blockFeedback,
      notification,
      ...message("second", "Fixture second draft."),
      blockFeedback,
      ...message("final", "Fixture final."),
      result("Fixture final."),
    );
    expect(replies).toEqual(["final-row"]);
    expect(output?.text).toBe("Fixture final.");
  });

  it.each([
    ["replayed synthetic input", "end_turn", { ...blockFeedback, isReplay: true }],
    [
      "unrelated synthetic input",
      "end_turn",
      {
        ...blockFeedback,
        message: { role: "user", content: [{ type: "text", text: "Additional context." }] },
      },
    ],
    ["unmarked user text", "end_turn", { ...blockFeedback, isSynthetic: undefined }],
    ["a recovery nudge after a cut-off reply", "max_tokens", blockFeedback],
  ])("keeps the reply across %s", (_name, stopReason, record) => {
    const { replies, deltas } = run(...message("draft", "Fixture draft.", stopReason), record);
    expect(replies).toEqual(["draft-row"]);
    expect(deltas.some((delta) => delta.replace)).toBe(false);
  });
});
