import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import { assertNoActiveSqliteReaders } from "../../infra/sqlite-reader-lifecycle.js";
import { admitSqliteSchema } from "../../infra/sqlite-schema-facts.js";
import { resolveZstdCodec } from "../../infra/zstd-codec.js";
import * as readonlyStore from "../../state/openclaw-agent-db-readonly.js";
import type { PreparedSessionTranscriptHydration } from "./session-history-read.types.js";
import { createSessionTranscriptHydrationDecoder } from "./session-transcript-hydration-decoder.js";
import { readSessionTranscriptHydrationRequest } from "./session-transcript-hydration-read.worker.js";
import type {
  SessionTranscriptHydrationChunk,
  SessionTranscriptHydrationWorkerInput,
} from "./session-transcript-hydration.types.js";
import { streamSessionTranscriptHydration } from "./session-transcript-hydration.worker.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

function fixture(
  rows: Array<{ seq: number; text?: string; compressed?: Uint8Array; size?: number }>,
) {
  const pathname = path.join(tempDirs.make("hydration-pages-"), "transcript.sqlite");
  const writer = openNodeSqliteDatabase(pathname);
  // Minimal physical schema permits corrupt records and unusual sequence values.
  writer.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT,
      event_zstd BLOB, event_utf8_bytes INTEGER, navigation_json TEXT DEFAULT NULL,
      PRIMARY KEY(session_id, seq));
    CREATE TABLE transcript_event_identities (
      session_id TEXT NOT NULL, event_id TEXT NOT NULL, seq INTEGER NOT NULL,
      event_type TEXT, parent_id TEXT, message_idempotency_key TEXT, created_at INTEGER NOT NULL,
      PRIMARY KEY(session_id, event_id));
    CREATE INDEX idx_agent_transcript_message_idempotency
      ON transcript_event_identities(session_id, message_idempotency_key)
      WHERE message_idempotency_key IS NOT NULL;
    CREATE TABLE session_transcript_cold_archives (session_id TEXT, last_seq INTEGER);
    CREATE TABLE transcript_rewrite_watermarks (session_id TEXT, generation TEXT);
    CREATE TABLE session_windows (session_id TEXT, transcript_updated_at INTEGER);
    INSERT INTO transcript_rewrite_watermarks VALUES ('fixture', 'original');
    INSERT INTO session_windows VALUES ('fixture', 7);`);
  const insert = writer.prepare(
    "INSERT INTO transcript_events " +
      "(session_id, seq, event_json, event_zstd, event_utf8_bytes) " +
      "VALUES ('fixture', ?, ?, ?, ?)",
  );
  for (const row of rows) {
    insert.run(row.seq, row.text ?? null, row.compressed ?? null, row.size ?? null);
  }
  const reader = openNodeSqliteDatabase(pathname, { readOnly: true });
  admitSqliteSchema(reader);
  const transactionsAtClose: boolean[] = [];
  vi.spyOn(readonlyStore, "openOpenClawAgentDatabaseReadOnly").mockReturnValue({
    found: true,
    database: {
      agentId: "main",
      path: pathname,
      db: reader,
      close() {
        transactionsAtClose.push(reader.isTransaction);
        assertNoActiveSqliteReaders(reader, "hydration cleanup");
        reader.close();
      },
    },
  });
  const controller = new AbortController();
  const chunks: SessionTranscriptHydrationChunk[] = [];
  const stream = (
    onChunk?: (chunk: SessionTranscriptHydrationChunk) => Promise<void>,
    afterSeq?: number,
  ) =>
    streamSessionTranscriptHydration(
      {
        kind: "transcript-hydration",
        database: { agentId: "main", path: pathname },
        resolvedScope: { agentId: "main", sessionId: "fixture", path: pathname },
        target: { sessionId: "fixture" },
        includeEventJson: true,
        afterSeq,
      },
      async (value, transferList) => {
        const chunk = structuredClone(value, { transfer: transferList.slice() });
        chunks.push(chunk);
        await onChunk?.(chunk);
      },
      {
        signal: controller.signal,
        runNativeSection: async (operation) => operation(),
        throwIfCancelled: () => controller.signal.throwIfAborted(),
      },
    );
  return {
    writer,
    reader,
    pathname,
    chunks,
    controller,
    transactionsAtClose,
    stream,
    frames: () => chunks.flatMap((chunk) => chunk.frames),
    [Symbol.dispose]: () => writer.close(),
  };
}

function setFixtureNavigation(f: ReturnType<typeof fixture>, seq: number, event: object) {
  const navigationJson = JSON.stringify({
    version: 1,
    report: null,
    navigation: event,
    reset: {},
    model: {},
    modelBytes: 0,
    modelWithoutCheckpointBytes: 0,
    withoutCustomDataBytes: 0,
  });
  if (!navigationJson) {
    throw new Error("Could not serialize fixture navigation");
  }
  f.writer
    .prepare(
      "UPDATE transcript_events SET navigation_json = ? WHERE session_id = 'fixture' AND seq = ?",
    )
    .run(navigationJson, seq);
}

async function hydrateKeyedRows(f: ReturnType<typeof fixture>, idempotencyKey: string) {
  const codec = resolveZstdCodec();
  if (!codec) {
    throw new Error("Keyed hydration regression requires zstd support");
  }
  const chunks: SessionTranscriptHydrationChunk[] = [];
  const decoder = createSessionTranscriptHydrationDecoder({ includeEventJson: true });
  const channel = {
    async request(chunk: SessionTranscriptHydrationChunk, transfers: ArrayBuffer[]) {
      const owned = structuredClone(chunk, { transfer: transfers.slice() });
      chunks.push(owned);
      return { consumed() {} };
    },
  };
  const controller = new AbortController();
  const control = {
    signal: controller.signal,
    runNativeSection: async <T>(operation: () => T | Promise<T>) => await operation(),
    throwIfCancelled: () => controller.signal.throwIfAborted(),
  };
  const request: SessionTranscriptHydrationWorkerInput & { messageIdempotencyKey: string } = {
    kind: "transcript-hydration",
    database: { agentId: "main", path: f.pathname },
    resolvedScope: { agentId: "main", sessionId: "fixture", path: f.pathname },
    target: { sessionId: "fixture" },
    includeEventJson: true,
    messageIdempotencyKey: idempotencyKey,
  };
  const decompress = vi.spyOn(codec, "decompress");
  try {
    const result = await readSessionTranscriptHydrationRequest(request, channel as never, control);
    if (result.kind !== "full") {
      throw new Error("Expected full transcript hydration result");
    }
    chunks.forEach((chunk) => decoder.accept(chunk));
    const prepared = decoder.finish(result);
    if (prepared.kind !== "full") {
      throw new Error("Expected prepared full transcript hydration");
    }
    return {
      prepared,
      decompressedBytes: decompress.mock.calls.map(([, rawBytes]) => rawBytes ?? 0),
    };
  } finally {
    decompress.mockRestore();
  }
}

it("keeps exact bytes across bounded UTF-8 and compressed frames", async () => {
  const codec = resolveZstdCodec();
  if (!codec) {
    throw new Error("The hydration regression requires zstd support");
  }
  const texts = Array.from({ length: 270 }, (_, index) => JSON.stringify({ id: index }));
  // Split a multibyte code point and terminate exact slice multiples with an empty frame.
  texts[0] = `${" ".repeat(65535)}"🦞"`;
  texts[1] = "{}".padEnd(2 * 65536, " ");
  texts[257] = "{}".padEnd(20 * 65536, " ");
  using f = fixture(
    texts.map((text, seq) =>
      seq === 257
        ? {
            seq,
            compressed: codec.compress(Buffer.from(text), 1, true),
            size: Buffer.byteLength(text),
          }
        : { seq: seq === 0 ? -2 : seq, text },
    ),
  );
  const decompress = vi.spyOn(codec, "decompress");
  const result = await f.stream();
  expect(result).toEqual({
    kind: "full",
    eventCount: texts.length,
    version: { generation: "original", rawSeq: 269, updatedAt: 7 },
  });
  const events: Buffer[] = [];
  const sequences: Array<number | undefined> = [];
  let parts: Uint8Array[] = [];
  for (const chunk of f.chunks) {
    expect(chunk.encoding).toBe("UTF-8");
    expect(chunk.frames.length).toBeLessThanOrEqual(128);
    expect(chunk.frames.reduce((sum, frame) => sum + frame.data.byteLength, 0)).toBeLessThanOrEqual(
      1024 * 1024,
    );
    for (const frame of chunk.frames) {
      expect(frame.data.byteLength).toBeLessThanOrEqual(65536);
      parts.push(frame.data);
      if (frame.endOfEvent) {
        sequences.push(frame.seq);
        events.push(Buffer.concat(parts));
        parts = [];
      }
    }
  }
  expect(parts).toEqual([]);
  expect(events).toEqual(texts.map((text) => Buffer.from(text)));
  expect(sequences).toEqual(texts.map((_, index) => (index === 0 ? -2 : index)));
  expect(
    f
      .frames()
      .filter((frame) => frame.endOfEvent && frame.data.byteLength === 0)
      .map((frame) => frame.seq),
  ).toEqual([1, 257]);
  expect(f).toMatchObject({ transactionsAtClose: [false], reader: { isOpen: false } });
  expect(decompress).toHaveBeenCalledTimes(1);
});

it.each(["cancel", "host-error"] as const)(
  "closes the snapshot after %s without decoding unread payloads",
  async (failure) => {
    using f = fixture([
      ...Array.from({ length: 128 }, (_, seq) => ({ seq, text: "{}" })),
      { seq: 128, compressed: new Uint8Array([0]), size: 1 },
    ]);
    const error = new Error(failure);
    await expect(
      f.stream(async () => {
        expect(f.reader.isTransaction).toBe(true);
        if (failure === "cancel") {
          f.controller.abort(error);
        } else {
          throw error;
        }
      }),
    ).rejects.toBe(error);
    expect(f.chunks).toHaveLength(1);
    expect(f).toMatchObject({ transactionsAtClose: [false], reader: { isOpen: false } });
  },
);

it("keeps empty events and applies a negative sequence fence before decoding", async () => {
  using f = fixture([
    { seq: -4, compressed: new Uint8Array([0]), size: 1 },
    { seq: -3, text: "excluded" },
    { seq: -2, text: "" },
    { seq: 0, text: '{"id":"selected"}' },
  ]);
  await expect(f.stream(undefined, -3)).resolves.toMatchObject({ eventCount: 2 });
  const frames = f.frames();
  expect(frames.map((frame) => frame.seq)).toEqual([-2, 0]);
  expect(frames[0]).toEqual({ data: new Uint8Array(), endOfEvent: true, seq: -2 });
  expect(f.transactionsAtClose).toEqual([false]);
});

it("decodes complete full-fidelity rows once across native slices", async () => {
  const event = {
    type: "message",
    id: "full-fidelity",
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: {
      role: "toolResult",
      toolName: "read",
      toolCallId: "synthetic-call",
      content: [{ type: "text", text: `HEAD ${"漢字".repeat(40_000)} TAIL` }],
      details: { retainedStorageFact: "synthetic-private-data" },
      timestamp: 1,
    },
  };
  const json = JSON.stringify(event);
  using f = fixture([{ seq: 1, text: json }]);
  const decoder = createSessionTranscriptHydrationDecoder({ includeEventJson: true });
  const parse = vi.spyOn(JSON, "parse");
  let decoded: PreparedSessionTranscriptHydration;
  let rowDecodes = 0;
  try {
    const result = await f.stream(async (chunk) => decoder.accept(chunk));
    decoded = decoder.finish(result);
    rowDecodes = parse.mock.calls.filter(([value]) => value === json).length;
  } finally {
    parse.mockRestore();
  }
  expect(rowDecodes).toBe(1);
  expect(f.frames().length).toBeGreaterThan(1);
  expect(decoded.snapshot.events).toEqual([event]);
  if (decoded.kind !== "full") {
    throw new Error("Expected full transcript hydration");
  }
  expect(decoded.snapshot.eventJson).toEqual([json]);
  expect(decoded.snapshot.eventSeqs).toEqual([1]);
});

it("hydrates only the row selected by message idempotency key", async () => {
  const codec = resolveZstdCodec();
  if (!codec) {
    throw new Error("The keyed hydration regression requires zstd support");
  }
  const selectedEvent = {
    type: "message",
    id: "selected",
    parentId: null,
    message: {
      role: "assistant",
      idempotencyKey: "selected-key",
      content: "selected body ".repeat(16_384),
    },
  };
  const siblingEvent = {
    type: "message",
    id: "sibling",
    parentId: "selected",
    message: { role: "assistant", content: "sibling body ".repeat(16_384) },
  };
  const selectedJson = JSON.stringify(selectedEvent);
  const siblingJson = JSON.stringify(siblingEvent);
  using f = fixture(
    [selectedJson, siblingJson].map((text, seq) => ({
      seq: seq + 1,
      compressed: codec.compress(Buffer.from(text), 1, true),
      size: Buffer.byteLength(text),
    })),
  );
  f.writer
    .prepare(
      "INSERT INTO transcript_event_identities " +
        "(session_id, event_id, seq, event_type, parent_id, message_idempotency_key, created_at) " +
        "VALUES ('fixture', ?, ?, 'message', NULL, ?, 1)",
    )
    .run("selected", 1, "selected-key");
  f.writer
    .prepare(
      "INSERT INTO transcript_event_identities " +
        "(session_id, event_id, seq, event_type, parent_id, message_idempotency_key, created_at) " +
        "VALUES ('fixture', ?, ?, 'message', 'selected', ?, 1)",
    )
    .run("sibling", 2, "sibling-key");
  setFixtureNavigation(f, 1, selectedEvent);
  setFixtureNavigation(f, 2, siblingEvent);

  const { prepared, decompressedBytes } = await hydrateKeyedRows(f, "selected-key");
  expect(prepared.snapshot.eventJson?.map((json) => JSON.parse(json).id)).toEqual(["selected"]);
  expect(prepared.snapshot.eventSeqs).toEqual([1]);
  expect(decompressedBytes).toEqual([
    Buffer.byteLength(selectedJson),
    Buffer.byteLength(selectedJson),
  ]);
});

it("selects a later assistant payload when an earlier occurrence owns its key", async () => {
  const codec = resolveZstdCodec();
  if (!codec) {
    throw new Error("The duplicate assistant correction regression requires zstd support");
  }
  const earlierEvent = {
    type: "message",
    id: "earlier-assistant",
    parentId: null,
    message: {
      role: "assistant",
      idempotencyKey: "replayed-key",
      content: "earlier reply ".repeat(4096),
    },
  };
  const laterEvent = {
    type: "message",
    id: "later-assistant",
    parentId: "earlier-assistant",
    message: {
      role: "assistant",
      idempotencyKey: "replayed-key",
      content: "later reply ".repeat(4096),
    },
  };
  const earlierJson = JSON.stringify(earlierEvent);
  const laterJson = JSON.stringify(laterEvent);
  using f = fixture(
    [earlierJson, laterJson].map((text, index) => ({
      seq: index + 1,
      compressed: codec.compress(Buffer.from(text), 1, true),
      size: Buffer.byteLength(text),
    })),
  );
  f.writer
    .prepare(
      "INSERT INTO transcript_event_identities " +
        "(session_id, event_id, seq, event_type, parent_id, message_idempotency_key, created_at) " +
        "VALUES ('fixture', ?, ?, 'message', NULL, ?, 1)",
    )
    .run("earlier-assistant", 1, "replayed-key");
  f.writer
    .prepare(
      "INSERT INTO transcript_event_identities " +
        "(session_id, event_id, seq, event_type, parent_id, message_idempotency_key, created_at) " +
        "VALUES ('fixture', ?, ?, 'message', 'earlier-assistant', NULL, 1)",
    )
    .run("later-assistant", 2);
  setFixtureNavigation(f, 1, earlierEvent);
  setFixtureNavigation(f, 2, laterEvent);

  const { prepared, decompressedBytes } = await hydrateKeyedRows(f, "replayed-key");
  expect(prepared.snapshot.eventJson?.map((json) => JSON.parse(json).id)).toEqual([
    "later-assistant",
  ]);
  expect(prepared.snapshot.eventSeqs).toEqual([2]);
  expect(decompressedBytes).toEqual([
    Buffer.byteLength(earlierJson),
    Buffer.byteLength(laterJson),
    Buffer.byteLength(laterJson),
  ]);
});

it("finds a keyed assistant correction when a user event owns the indexed key", async () => {
  const codec = resolveZstdCodec();
  if (!codec) {
    throw new Error("The assistant key collision regression requires zstd support");
  }
  const userEvent = {
    type: "message",
    id: "user-owner",
    parentId: null,
    message: { role: "user", idempotencyKey: "collision-key", content: "user body ".repeat(4096) },
  };
  const assistantEvent = {
    type: "message",
    id: "assistant-target",
    parentId: "user-owner",
    message: {
      role: "assistant",
      idempotencyKey: "collision-key",
      content: "assistant body ".repeat(4096),
    },
  };
  const userJson = JSON.stringify(userEvent);
  const assistantJson = JSON.stringify(assistantEvent);
  using f = fixture(
    [userJson, assistantJson].map((text, index) => ({
      seq: index + 1,
      compressed: codec.compress(Buffer.from(text), 1, true),
      size: Buffer.byteLength(text),
    })),
  );
  f.writer
    .prepare(
      "INSERT INTO transcript_event_identities " +
        "(session_id, event_id, seq, event_type, parent_id, message_idempotency_key, created_at) " +
        "VALUES ('fixture', ?, ?, 'message', NULL, ?, 1)",
    )
    .run("user-owner", 1, "collision-key");
  f.writer
    .prepare(
      "INSERT INTO transcript_event_identities " +
        "(session_id, event_id, seq, event_type, parent_id, message_idempotency_key, created_at) " +
        "VALUES ('fixture', ?, ?, 'message', 'user-owner', NULL, 1)",
    )
    .run("assistant-target", 2);
  setFixtureNavigation(f, 1, userEvent);
  setFixtureNavigation(f, 2, assistantEvent);

  const { prepared, decompressedBytes } = await hydrateKeyedRows(f, "collision-key");
  expect(prepared.snapshot.eventJson?.map((json) => JSON.parse(json).id)).toEqual([
    "assistant-target",
  ]);
  expect(prepared.snapshot.eventSeqs).toEqual([2]);
  expect(decompressedBytes).toEqual([
    Buffer.byteLength(userJson),
    Buffer.byteLength(assistantJson),
    Buffer.byteLength(assistantJson),
  ]);
});
