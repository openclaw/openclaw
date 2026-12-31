import { describe, expect, it } from "vitest";
import type { CliStreamingDelta } from "./cli-output-contracts.js";
import {
  claudeBlockStart,
  claudeBlockStop,
  claudeStopHookFeedback as blockFeedback,
  claudeStreamEvent,
  claudeTextDelta,
  createClaudeParser,
  joinJsonlFrames,
} from "./cli-output.test-helpers.js";

const textBlock = (id: string, text: string, uuid: string, index: number) => [
  claudeBlockStart({ type: "text", text: "" }, index),
  claudeTextDelta(text, index),
  {
    type: "assistant",
    uuid,
    session_id: "native",
    parent_tool_use_id: null,
    message: { id, role: "assistant", stop_reason: null, content: [{ type: "text", text }] },
  },
  claudeBlockStop(index),
];
const end = (stopReason: string) => [
  claudeStreamEvent({ type: "message_delta", delta: { stop_reason: stopReason } }),
  claudeStreamEvent({ type: "message_stop" }),
];
const message = (id: string, text: string, stopReason = "end_turn") => [
  claudeStreamEvent({ type: "message_start", message: { id } }),
  ...textBlock(id, text, `${id}-row`, 0),
  ...end(stopReason),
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
    joinJsonlFrames({ type: "system", subtype: "init", session_id: "native" }, ...frames, ""),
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

  it.each([false, true])("retains warning continuation previews (prior answer=%s)", (prior) => {
    const { deltas } = run(
      ...(prior
        ? [
            ...message("earlier", "Completed earlier."),
            { ...result("Completed earlier."), openclaw_interim_result: true },
          ]
        : []),
      ...message("draft", "Fixture draft."),
      notification,
      ...message("continuation", "More text."),
    );
    const latest = deltas.at(-1);
    const preview = latest?.currentReplyText ?? latest?.text;
    expect(latest?.text).toContain("Fixture draft.");
    expect(preview).toContain("Fixture draft.");
    expect(preview).toContain("More text.");
    expect(preview).not.toContain("Completed earlier.");
  });

  it.each(["end_turn", "pause_turn"])(
    "retracts a blocked %s reply as soon as the hook feedback arrives",
    (reason) => {
      const { replies, deltas, output } = run(
        ...message("draft", "Fixture draft.", reason),
        blockFeedback,
      );
      expect(replies).toEqual([]);
      expect(deltas.at(-1)).toMatchObject({ text: "", replace: true });
      expect(output).toMatchObject({ text: "", partialOutputRejected: true });
    },
  );

  it.each(["end_turn", "pause_turn"])("retains narration before a blocked %s suffix", (reason) => {
    const tool = { type: "server_tool_use", id: "search", name: "web_search", input: {} };
    const prefix = [
      claudeStreamEvent({ type: "message_start", message: { id: "one" } }),
      ...textBlock("one", "Checking.", "narration", 0),
      claudeBlockStart(tool, 1),
      claudeBlockStop(1),
    ];
    const blocked = run(
      ...prefix,
      ...textBlock("one", "Draft.", "draft", 2),
      ...end(reason),
      blockFeedback,
    );
    expect(blocked.replies).toEqual(["narration"]);
    expect(blocked.deltas.at(-1)).toMatchObject({ text: "Checking.", replace: true });
    const noSuffix = run(...prefix, ...end(reason), blockFeedback);
    expect(noSuffix.replies).toEqual(["narration"]);
    expect(noSuffix.deltas.some((delta) => delta.replace)).toBe(false);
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
