import { expect, it } from "vitest";
import { HEARTBEAT_PROMPT } from "../auto-reply/heartbeat.js";
import { projectChatDisplayMessagesWithState } from "./chat-display-projection.js";
import { projectSessionMessagePayload } from "./session-transcript-message.js";

const META = "__openclaw";
const meta = (seq: number) => ({ [META]: { seq, id: `m${seq}` } });
const user = (seq: number, text: string, provenance?: Record<string, unknown>) => ({
  role: "user",
  content: [{ type: "text", text }],
  ...(provenance ? { provenance } : {}),
  ...meta(seq),
});
const assistant = (seq: number, content: unknown[]) => ({
  role: "assistant",
  content,
  ...meta(seq),
});
const text = (value: string) => ({ type: "text", text: value });

const transcript = [
  user(1, "Summarize the release notes."),
  assistant(2, [
    { type: "thinking", thinking: "Read the notes first." },
    text("Reading them now."),
    { type: "toolCall", id: "read-1", name: "read", arguments: { path: "NOTES.md" } },
  ]),
  {
    role: "toolResult",
    toolCallId: "read-1",
    toolName: "read",
    content: [text("v2 ships")],
    ...meta(3),
  },
  assistant(4, [text("v2 ships today.")]),
  user(
    5,
    'Session "agent:main:other" changed (other actor). Reconcile before acting: session_status sessionKey "agent:main:other" changesSince 4.',
    { kind: "internal_system", sourceTool: "session" },
  ),
  user(6, "Exec completed (job-1, code 0) :: private output", {
    kind: "internal_system",
    sourceTool: "exec",
  }),
  user(7, "private child settlement", { kind: "inter_session", sourceTool: "subagent_settle" }),
  assistant(8, [text("The background job finished.")]),
  { ...user(9, "hidden runtime note"), display: false },
  user(10, HEARTBEAT_PROMPT),
  assistant(11, [text("HEARTBEAT_OK")]),
  user(12, "Thanks."),
  assistant(13, [text("NO_REPLY")]),
  assistant(14, [text("Anything else?")]),
];

it("shows the same rows live, in deltas, and in history for one transcript", () => {
  const history = projectChatDisplayMessagesWithState(transcript, { activity: false }).messages;
  const live = transcript.flatMap((message, index) => {
    const payload = projectSessionMessagePayload({
      message,
      sessionKey: "agent:main:main",
      messageId: `m${index + 1}`,
      messageSeq: index + 1,
    }).payload;
    return payload ? [payload.message] : [];
  });
  let projectionState = { assistantErrorPending: false, turnBoundaryPending: false as const };
  const delta = transcript.flatMap((message, index) => {
    const projected = projectSessionMessagePayload({
      message,
      historyDelta: true,
      projectionState,
      sessionKey: "agent:main:main",
      messageId: `m${index + 1}`,
      messageSeq: index + 1,
    });
    expect(projected.requiresHistoryReset).toBeUndefined();
    projectionState = projected.projectionState as typeof projectionState;
    return projected.payload ? [projected.payload.message] : [];
  });
  const visibleIds = ["m1", "m2", "m3", "m4", "m8", "m12", "m14"];
  expect(history).toMatchObject(visibleIds.map((id) => ({ [META]: { id } })));
  expect(delta).toEqual(history);
  expect(history[4]).toMatchObject({ [META]: { continuation: { source: "subagent" } } });
  expect(live.toSpliced(4, 1)).toEqual(history.toSpliced(4, 1));
  expect(live[4]).toEqual({ ...history[4], [META]: { id: "m8", seq: 8 } });
});

it("refreshes the chat when a silent ending retires earlier activity from its run", () => {
  const run = { [META]: { runId: "wake" } };
  const call = { ...transcript[1], ...run, stopReason: "toolUse" };
  const result = { ...transcript[2], ...run, isError: true };
  const final = { ...assistant(4, [text("NO_REPLY")]), ...run, stopReason: "stop" };
  const request = { sessionKey: "agent:main:main" };
  const live = projectSessionMessagePayload({ ...request, message: call });
  expect(live.payload?.message).toMatchObject(run);
  for (const historyDelta of [false, true]) {
    const end = projectSessionMessagePayload({ ...request, message: final, historyDelta });
    expect(end.requiresHistoryReset).toBe(true);
  }
  const project = (...messages: unknown[]) => {
    const page = projectChatDisplayMessagesWithState([call, result, ...messages]);
    return page.messages.map((row) => row[META]);
  };
  const hidden = { ...run[META], silentTurnActivity: true };
  expect(project(final)).toEqual([hidden, hidden]);
  const help = { ...final, content: [text("Which file should I use?")] };
  expect(project(help, final)).toEqual([run[META], run[META], run[META]]);
  const caption = {
    ...assistant(3, [text("Release chart"), { type: "image", url: "/media/chart.png" }]),
    [META]: { ...run[META], id: "chart" },
    phase: "commentary",
  };
  const page = projectChatDisplayMessagesWithState([caption, final], {
    includeCommentaryFallbacks: true,
  });
  expect(page.messages).toMatchObject([{ content: [text("Release chart"), { type: "image" }] }]);
  expect(page.messages[0]).not.toHaveProperty("__openclaw.silentTurnActivity");
});

it.each(["message", "metadata"])(
  "keeps a passive exec in the same display turn with the key on the %s",
  (location) => {
    const progress = assistant(1, [text("Checking now.")]);
    const exit = user(2, "Exec completed (job, code 0)", {
      kind: "internal_system",
      sourceTool: "exec",
      runId: "launch",
    });
    const key = { idempotencyKey: "exec:job:starting-run" };
    const passive =
      location === "message" ? { ...exit, ...key } : { ...exit, [META]: { ...exit[META], ...key } };
    const answer = assistant(3, [text("Done.")]);
    const project = (messages: unknown[]) =>
      projectChatDisplayMessagesWithState(messages, { activity: false });
    expect(project([progress, passive, answer]).messages).toEqual([progress, answer]);
    expect(project([progress, passive]).turnBoundaryPending).toBe(false);

    const wake = { ...exit, idempotencyKey: "exec:job" };
    expect(project([progress, wake, answer]).messages).toEqual([
      progress,
      {
        ...answer,
        [META]: { ...answer[META], turnBoundary: true, continuation: { source: "exec" } },
      },
    ]);
  },
);
