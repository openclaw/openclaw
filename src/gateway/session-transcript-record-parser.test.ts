import { expect, test } from "vitest";
import {
  MAX_OVERSIZED_TRANSCRIPT_RECORD_BYTES,
  oversizedTranscriptStandIn,
} from "../sessions/transcript-display-row.js";
import {
  MAX_TRANSCRIPT_PARSE_LINE_BYTES,
  parseTranscriptRecord,
} from "./session-transcript-record-parser.js";

test.each(["id", "parentId", "type", "role"] as const)(
  "bounds oversized %s metadata in history placeholders",
  (field) => {
    const oversized = "x".repeat(MAX_OVERSIZED_TRANSCRIPT_RECORD_BYTES);
    const record = oversizedTranscriptStandIn({
      id: "message-id",
      role: "user",
      [field]: oversized,
    });
    const json = JSON.stringify(record);

    expect(Buffer.byteLength(json)).toBeLessThan(MAX_OVERSIZED_TRANSCRIPT_RECORD_BYTES);
    expect(json).not.toContain(oversized);
    expect(record).toMatchObject({
      ...(field === "id" ? {} : { id: "message-id" }),
      message: {
        role: field === "role" ? "assistant" : "user",
        __openclaw: { truncated: true, reason: "oversized" },
      },
    });
  },
);

test("retains an oversized record's ID after its message field", () => {
  const parsed = parseTranscriptRecord(
    JSON.stringify({
      type: "message",
      message: { role: "user", content: "Short message" },
      id: "outer-id",
      extra: "x".repeat(MAX_TRANSCRIPT_PARSE_LINE_BYTES),
    }),
  );

  expect(parsed?.id).toBe("outer-id");
  expect(parsed?.record.id).toBe("outer-id");
});

test.each([
  { parentId: null, timestamp: "2026-10-16T12:00:00Z" },
  { parentId: 'parent"\\id', timestamp: 1.7e21 },
])("retains oversized record metadata with $timestamp", ({ parentId, timestamp }) => {
  const id = 'message"\\id';
  const idempotencyKey = 'delivery"\\key';
  const parsed = parseTranscriptRecord(
    JSON.stringify({
      type: "message",
      id,
      parentId,
      timestamp,
      message: {
        role: "user",
        idempotencyKey,
        content: "x".repeat(MAX_TRANSCRIPT_PARSE_LINE_BYTES),
      },
    }),
  );

  expect(parsed?.id).toBe(id);
  expect(parsed?.record).toMatchObject({
    type: "message",
    id,
    parentId,
    timestamp,
    message: { role: "user", idempotencyKey, __openclaw: { truncated: true, reason: "oversized" } },
  });
});

test("retains oversized message.__openclaw.transport and ignores spoofed or invalid values", () => {
  const pad = "x".repeat(MAX_TRANSCRIPT_PARSE_LINE_BYTES);
  const spoof = `\\" } ] {"__openclaw":{"transport":{"channel":"text"}}} ${pad}`;
  const transport = {
    channel: "slack",
    messageId: 'm-"}\\1',
    clients: [{ id: "openclaw-control-ui", mode: "webchat" }],
  };
  const valid = JSON.stringify({
    type: "message",
    id: "m-ok",
    transport: { channel: "root-ignored" },
    message: {
      role: "user",
      content: [{ type: "text", text: spoof }],
      __openclaw: { nested: { transport: { channel: "nested" } }, transport },
    },
  });
  expect(parseTranscriptRecord(valid)?.record).not.toHaveProperty("message.__openclaw.transport");
  for (const line of [
    valid,
    valid.replace('"transport":{"channel":"slack"', '"\\u0074ransport":{"channel":"slack"'),
  ]) {
    expect(parseTranscriptRecord(line, { includeOversizedTransport: true })?.record).toMatchObject({
      id: "m-ok",
      message: { role: "user", __openclaw: { transport, truncated: true, reason: "oversized" } },
    });
  }
  const big = { id: "界".repeat(12_000) };
  for (const bad of [
    { transport: { channel: "root" }, message: { role: "user", content: pad } },
    { __openclaw: { transport: { channel: "root" } }, message: { role: "user", content: pad } },
    { message: { role: "assistant", content: spoof } },
    { message: { role: "user", content: pad, __openclaw: { transport: ["slack"] } } },
    { message: { role: "user", content: pad, __openclaw: { transport: big } } },
  ]) {
    const parsed = parseTranscriptRecord(JSON.stringify({ type: "message", id: "m-neg", ...bad }), {
      includeOversizedTransport: true,
    });
    expect(parsed?.record).toMatchObject({
      id: "m-neg",
      message: { __openclaw: { truncated: true, reason: "oversized" } },
    });
    expect(parsed?.record).not.toHaveProperty("message.__openclaw.transport");
  }
});
