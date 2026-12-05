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

test("retains transport correlation on an oversized record's placeholder", () => {
  const transport = { channel: "discord", messageId: 'discord"\\msg-1' };
  const parsed = parseTranscriptRecord(
    JSON.stringify({
      type: "message",
      id: "outer-id",
      message: {
        role: "user",
        content: "x".repeat(MAX_TRANSCRIPT_PARSE_LINE_BYTES),
        __openclaw: { transport },
      },
    }),
  );

  expect(parsed?.record.message).toMatchObject({
    role: "user",
    __openclaw: { truncated: true, reason: "oversized", transport },
  });
});

test("ignores a structured payload's own transport key when recovering correlation", () => {
  const parsed = parseTranscriptRecord(
    JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            transport: { channel: "not-the-channel", messageId: "not-the-message" },
          },
          { type: "text", text: "x".repeat(MAX_TRANSCRIPT_PARSE_LINE_BYTES) },
        ],
        __openclaw: { transport: { channel: "slack", messageId: "1793736900.000001" } },
      },
    }),
  );

  expect(parsed?.record.message).toMatchObject({
    __openclaw: {
      truncated: true,
      reason: "oversized",
      transport: { channel: "slack", messageId: "1793736900.000001" },
    },
  });
});

test("ignores a nested __openclaw lookalike inside content when recovering correlation", () => {
  const parsed = parseTranscriptRecord(
    JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            __openclaw: { transport: { channel: "wrong", messageId: "wrong" } },
          },
          { type: "text", text: "x".repeat(MAX_TRANSCRIPT_PARSE_LINE_BYTES) },
        ],
        __openclaw: { transport: { channel: "slack", messageId: "1793736900.000001" } },
      },
    }),
  );

  expect(parsed?.record.message).toMatchObject({
    __openclaw: {
      truncated: true,
      reason: "oversized",
      transport: { channel: "slack", messageId: "1793736900.000001" },
    },
  });
});

test("ignores a root-level __openclaw lookalike when recovering correlation", () => {
  const parsed = parseTranscriptRecord(
    JSON.stringify({
      type: "message",
      __openclaw: { transport: { channel: "root", messageId: "root" } },
      message: { role: "user", content: "x".repeat(MAX_TRANSCRIPT_PARSE_LINE_BYTES) },
    }),
  );

  // Assert the lookalike pair is absent, not merely that the placeholder shape matches.
  expect(parsed?.record.message).toMatchObject({
    __openclaw: { truncated: true, reason: "oversized" },
  });
  const metadata = (parsed?.record.message as { __openclaw?: Record<string, unknown> } | undefined)
    ?.__openclaw;
  expect(metadata).not.toHaveProperty("transport");
});

test("recovers correlation after a payload-sized string", () => {
  // A 1 MiB content part precedes the metadata: the token scan must pass over it and still
  // reach the metadata. The scan bounds what it decodes, so this also covers that skip path.
  const parsed = parseTranscriptRecord(
    JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: [{ type: "text", text: "x".repeat(1024 * 1024) }],
        __openclaw: { transport: { channel: "slack", messageId: "1793736900.000001" } },
      },
    }),
  );

  expect(parsed?.record.message).toMatchObject({
    __openclaw: {
      truncated: true,
      reason: "oversized",
      transport: { channel: "slack", messageId: "1793736900.000001" },
    },
  });
});

test.each([
  { messageId: "msg{1}", label: "an opening brace" },
  { messageId: "msg}1", label: "a closing brace" },
  { messageId: 'msg{"nested":true}', label: "a brace pair spanning a nested object" },
])("retains a transport id containing $label", ({ messageId }) => {
  const transport = { channel: "a2a", messageId };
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

  expect(parsed?.record.message).toMatchObject({
    __openclaw: { truncated: true, reason: "oversized", transport },
  });
});

test("omits an unbounded transport id instead of copying it into the placeholder", () => {
  const oversizedId = "m".repeat(2048);
  const parsed = parseTranscriptRecord(
    JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: "x".repeat(MAX_TRANSCRIPT_PARSE_LINE_BYTES),
        __openclaw: { transport: { channel: "discord", messageId: oversizedId } },
      },
    }),
  );

  expect(parsed?.record.message).toMatchObject({
    __openclaw: { truncated: true, reason: "oversized", transport: { channel: "discord" } },
  });
  expect(JSON.stringify(parsed?.record)).not.toContain(oversizedId);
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
