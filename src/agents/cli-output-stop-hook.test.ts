import { describe, expect, it } from "vitest";
import type { CliNativeReply, CliStreamingDelta } from "./cli-output-contracts.js";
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
  it("retracts every native snapshot of a rejected mixed segment", () => {
    const note = { type: "text", text: "Draft." };
    const snapshot = (uuid: string, content: unknown[]) => ({
      type: "assistant",
      uuid,
      message: { id: "mixed", stop_reason: null, content },
    });
    const { replies, output } = run(
      snapshot("before-tool", [note]),
      snapshot("after-tool", [
        note,
        { type: "tool_use", id: "read", name: "Read", input: {} },
        { type: "text", text: "Rejected answer." },
      ]),
      ...end("end_turn"),
      blockFeedback,
    );
    expect(replies).toEqual([]);
    expect(output).toMatchObject({ text: "", partialOutputRejected: true });
  });

  it("keeps repeated multi-block held answers distinct from pre-tool notes after a warning", () => {
    const replies = new Map<string, CliNativeReply>();
    const completed: string[] = [];
    const parser = createClaudeParser({
      onNativeReply: (reply) => replies.set(reply.externalId, reply),
      onCompletedReply: (text) => completed.push(text),
      onCommentaryText: () => {},
    });
    for (const id of ["first", "repeat"]) {
      parser.push(
        joinJsonlFrames(
          { type: "system", subtype: "init", session_id: "native" },
          claudeStreamEvent({ type: "message_start", message: { id } }),
          ...textBlock(id, "Ready now.", `${id}-note`, 0),
          claudeBlockStart(
            { type: "server_tool_use", id: `${id}-tool`, name: "web_search", input: {} },
            1,
          ),
          claudeBlockStop(1),
          ...textBlock(id, "Ready ", `${id}-answer-start`, 2),
          ...textBlock(id, "now.", `${id}-answer-end`, 3),
          ...end("end_turn"),
          notification,
          { ...result("Ready now."), openclaw_interim_result: true },
          "",
        ),
      );
    }
    parser.finish();
    expect(completed).toEqual(["Ready now."]);
    expect(
      [...replies.values()].map(({ externalId, commentary }) => [externalId, commentary === true]),
    ).toEqual([
      ["first-note", true],
      ["first-answer-start", false],
      ["first-answer-end", false],
      ["repeat-note", true],
      ["repeat-answer-start", false],
      ["repeat-answer-end", false],
    ]);
    for (const text of ["Different answer.", "Checking."]) {
      parser.push(
        joinJsonlFrames(
          claudeStreamEvent({ type: "message_start", message: { id: "progress" } }),
          ...textBlock("progress", "Checking.", "progress-row", 0),
          claudeBlockStart(
            { type: "tool_use", id: `progress-${text}`, name: "Read", input: {} },
            1,
          ),
          claudeBlockStop(1),
          ...end("tool_use"),
          claudeStreamEvent({ type: "message_start", message: { id: "missing-snapshot" } }),
          claudeTextDelta(text),
          ...end("end_turn"),
          { ...result(text), openclaw_interim_result: true },
          "",
        ),
      );
      expect(replies.get("progress-row")).toMatchObject({ commentary: true });
    }
  });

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
