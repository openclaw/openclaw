import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveSessionTranscriptsDirForAgent } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { resolveOpenClawAgentSqlitePath } from "openclaw/plugin-sdk/sqlite-runtime";
import { appendSqliteSessionTranscriptEventForTest } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, expect, it, vi } from "vitest";
import * as cpu from "./manager-cpu-worker-runtime.js";
import {
  createManagerIndexFixture,
  memoryIndexFixtureWriter,
} from "./manager-index.test-support.js";

const { closeAllMemorySearchManagers, getMemorySearchManager } = await import("./index.js");
const fixture = createManagerIndexFixture({ getMemorySearchManager, closeAllMemorySearchManagers });

afterEach(() => vi.restoreAllMocks());

const sessionId = "growing-chat";
const sessionKey = `agent:main:chat:${sessionId}`;

function readIndex() {
  using db = new DatabaseSync(resolveOpenClawAgentSqlitePath({ agentId: "main" }), {
    readOnly: true,
  });
  const sizes = db.prepare("SELECT size FROM memory_index_sources WHERE source = 'sessions'").all();
  const chunks = db
    .prepare(
      `SELECT c.id, c.start_line, c.end_line, c.text, length(c.embedding) > 2 AS embedded,
         p.origin_class, p.session_kind, p.observed_at
       FROM memory_index_chunks c
       LEFT JOIN memory_index_chunk_provenance p ON p.chunk_id = c.id
       WHERE c.source = 'sessions' ORDER BY c.id`,
    )
    .all();
  return { chunks, sizes };
}

it.each(["none", "openai"])(
  "indexes only new messages and matches a full rebuild (provider: %s)",
  async (provider) => {
    let streamedLines = 0;
    const prepare = cpu.prepareSessionIndexInWorker;
    vi.spyOn(cpu, "prepareSessionIndexInWorker").mockImplementation((input, stream, signal) =>
      prepare(
        input,
        (sink) =>
          stream({
            ...sink,
            onPage(page) {
              streamedLines += page.lines.length;
              return sink.onPage?.(page);
            },
          }),
        signal,
      ),
    );
    let turn = 0;
    const append = (count: number) =>
      fixture.seedSessionTranscript({
        sessionId,
        sessionKey,
        messages: Array.from({ length: count }, () => {
          turn += 1;
          return {
            role: turn % 2 ? ("user" as const) : ("assistant" as const),
            senderIsOwner: turn % 4 === 1,
            timestamp: turn,
            content: `turn${turn} alpha ` + `topic${turn} detail `.repeat(turn % 5 === 0 ? 200 : 4),
          };
        }),
      });
    await append(60);
    const manager = await fixture.getFreshManager(
      fixture.createConfig({ provider, sources: ["sessions"], sessionMemory: true }),
      "cli",
    );
    await manager.sync({ reason: "first", force: true });
    const wholeChat = streamedLines;
    expect(wholeChat).toBeGreaterThan(60);
    const update = async () => {
      streamedLines = 0;
      await manager.sync({
        reason: "post-compaction",
        sessions: [{ agentId: "main", sessionId, sessionKey }],
      });
      return streamedLines;
    };
    for (const count of [1, 2, 5, 1]) {
      await append(count);
      expect(await update()).toBeLessThan(wholeChat / 2);
    }
    await appendSqliteSessionTranscriptEventForTest({
      agentId: "main",
      sessionId,
      sessionKey,
      storePath: path.join(resolveSessionTranscriptsDirForAgent("main"), "sessions.json"),
      event: { type: "reset", id: "reset", reason: "reset", timestamp: "2026-09-01T00:00:00.000Z" },
    });
    await append(2);
    expect(await update()).toBeGreaterThan(wholeChat);
    await append(3);
    expect(await update()).toBeLessThan(wholeChat / 2);

    memoryIndexFixtureWriter(manager)
      .prepare(
        `UPDATE transcript_events
         SET event_json = event_json || '   ', event_utf8_bytes = event_utf8_bytes + 3
         WHERE session_id = ? AND seq = 2 AND event_json IS NOT NULL`,
      )
      .run(sessionId);
    await append(1);
    expect(await update()).toBeLessThan(wholeChat / 2);

    const scheduled = manager as unknown as {
      markSessionStartupCatchupDirtyFiles(): Promise<string[]>;
      syncPublishedIndexInBackground(params: { reason: string }): Promise<void>;
    };
    await append(1);
    streamedLines = 0;
    expect(await scheduled.markSessionStartupCatchupDirtyFiles()).toHaveLength(1);
    await scheduled.syncPublishedIndexInBackground({ reason: "reconcile" });
    expect(streamedLines).toBeGreaterThan(0);
    expect(streamedLines).toBeLessThan(wholeChat / 2);
    expect(await update()).toBe(0);
    await append(1);
    expect(await update()).toBeLessThan(wholeChat / 2);

    const incremental = readIndex();
    expect(incremental.chunks.some((row) => String(row.text).includes(`turn${turn} `))).toBe(true);

    const reconcile = async () => {
      streamedLines = 0;
      await manager.sync({ reason: "cli" });
      return streamedLines;
    };
    expect(await reconcile()).toBeGreaterThan(wholeChat);
    expect(await reconcile()).toBe(0);
    const reconciled = readIndex();

    await manager.sync({ reason: "compare", force: true });
    const rebuilt = readIndex();
    expect(rebuilt.chunks).toEqual(incremental.chunks);
    expect(rebuilt).toEqual(reconciled);
  },
);
