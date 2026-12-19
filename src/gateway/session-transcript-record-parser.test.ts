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

test("retains transport correlation in an oversized message placeholder", () => {
  const transport = {
    channel: "telegram",
    messageId: "123",
    conversationRef: "chat:456",
    accountId: "work",
  };
  const parsed = parseTranscriptRecord(
    JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: "x".repeat(MAX_TRANSCRIPT_PARSE_LINE_BYTES),
        __openclaw: { transport },
      },
    }),
  );

  expect(parsed?.record).toMatchObject({
    message: { __openclaw: { truncated: true, reason: "oversized", transport } },
  });
});

test("finds transport after a large string containing JSON lookalikes", () => {
  const transport = { channel: "telegram", messageId: 'braces{}-quote"-backslash\\' };
  const fakeMetadata = `{"__openclaw":{"transport":{"channel":"fake","messageId":"fake"}}}`;
  const parsed = parseTranscriptRecord(
    JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: `${"x".repeat(MAX_TRANSCRIPT_PARSE_LINE_BYTES)}${fakeMetadata}\\`,
        __openclaw: { transport },
      },
    }),
  );

  expect(parsed?.record).toMatchObject({ message: { __openclaw: { transport } } });
});

test.each([
  {
    name: "root-level metadata",
    root: { __openclaw: { transport: { channel: "fake" } } },
  },
  {
    name: "metadata nested in message content",
    content: [{ type: "text", __openclaw: { transport: { channel: "fake" } } }],
  },
  { name: "an array", transport: [{ channel: "fake" }] },
  { name: "a string", transport: "fake" },
  { name: "null", transport: null },
  { name: "an oversized UTF-8 object", transport: { messageId: "€".repeat(3_000) } },
])("does not recover transport from $name", ({ root, content, transport }) => {
  const parsed = parseTranscriptRecord(
    JSON.stringify({
      type: "message",
      ...root,
      message: {
        role: "user",
        content: [
          ...(content ?? []),
          { type: "text", text: "x".repeat(MAX_TRANSCRIPT_PARSE_LINE_BYTES) },
        ],
        __openclaw: { transport },
      },
    }),
  );

  expect(parsed?.record.message).toHaveProperty("__openclaw", {
    truncated: true,
    reason: "oversized",
  });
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
