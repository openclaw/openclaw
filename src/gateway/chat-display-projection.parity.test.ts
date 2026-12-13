import { expect, it } from "vitest";
import legacyReply from "../../test/fixtures/legacy-telegram-reply.json" with { type: "json" };
import quotedRow from "../../test/fixtures/telegram-quote-v2026.12.10.json" with { type: "json" };
import { HEARTBEAT_PROMPT } from "../auto-reply/heartbeat.js";
import { isIndexedSessionEntry } from "../config/sessions/session-entry-codec.js";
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

it("keeps an exact selected Telegram preview in history, delta and live session messages", () => {
  expect(isIndexedSessionEntry(quotedRow)).toBe(true);
  expect(
    isIndexedSessionEntry({ ...quotedRow, message: { ...quotedRow.message, content: {} } }),
  ).toBe(false);
  const savedMeta = quotedRow.message["__openclaw"];
  const message = {
    ...quotedRow.message,
    [META]: { ...meta(2)[META], ...savedMeta, upstreamUserText: "omit" },
  };
  const [history] = projectChatDisplayMessagesWithState([message], { activity: false }).messages;
  expect(history?.[META]).toEqual({ ...meta(2)[META], ...savedMeta });
  for (const historyDelta of [true, false]) {
    expect(
      projectSessionMessagePayload({
        message,
        sessionKey: "agent:main:main",
        messageId: "m2",
        messageSeq: 2,
        historyDelta,
      }).payload?.message,
    ).toEqual(history);
  }
});

it.each([true, false])(
  "loads a legacy saved reply without isQuote (Telegram transport: %s)",
  (withTransport) => {
    const { transport, ...metadata } = legacyReply.message["__openclaw"];
    const message = {
      ...legacyReply.message,
      __openclaw: { ...metadata, ...(withTransport ? { transport } : {}) },
    };
    expect(isIndexedSessionEntry({ ...legacyReply, message })).toBe(true);
    const [loaded] = projectChatDisplayMessagesWithState([message], { activity: false }).messages;
    expect(loaded?.[META]).toEqual(message["__openclaw"]);
  },
);
