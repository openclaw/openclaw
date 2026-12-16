import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { SessionColdChunkMetadata } from "../config/sessions/session-accessor.sqlite-archive-types.js";
import { hashSessionColdChunks } from "../config/sessions/session-cold-storage-chunks.js";
import { resolveSessionColdArchivePath } from "../config/sessions/session-cold-storage-codec.js";
import { prepareTranscriptPayload } from "../config/sessions/transcript-payload.js";
import { mergeProcessEnv } from "../infra/process-env.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { spawnNodeEvalSync } from "../test-utils/node-process.js";
import { createLegacyWorkerPromptFixture } from "./doctor-session-legacy-worker-prompts.test-support.js";

const tempDir = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(async () => {
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  });
});

it("verifies 320 MiB cold histories and plans cold/hot candidates under a 256 MiB heap", async () => {
  const stateDir = tempDir.make("legacy-worker-memory-");
  const loaderTempDir = tempDir.make("loader-", stateDir);
  const env = mergeProcessEnv([
    process.env,
    {
      OPENCLAW_STATE_DIR: stateDir,
      TMPDIR: loaderTempDir,
      TMP: loaderTempDir,
      TEMP: loaderTempDir,
    },
  ]);
  const database = openOpenClawAgentDatabase({ agentId: "main", env });
  const rowsPerSession = 2_560;
  const rowsPerChunk = 64;
  const payload = "x".repeat(128 * 1024);
  const fixture = createLegacyWorkerPromptFixture({
    text: "Keep the attachment.",
    imageData: "image",
  });
  const hash = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");
  const seed = (sessionId: string, isCold: boolean, candidate: boolean) => {
    const sessionKey = `agent:main:${sessionId}`;
    database.db
      .prepare(`INSERT INTO session_nodes
      (session_key,current_session_id,entry_json,updated_at) VALUES(?,?,'{}',1)`)
      .run(sessionKey, sessionId);
    database.db
      .prepare(`INSERT INTO session_windows
      (session_id,session_key,created_at,updated_at) VALUES(?,?,1,1)`)
      .run(sessionId, sessionKey);
    const insert = database.db.prepare(`INSERT INTO transcript_events
      (session_id,seq,event_json,event_zstd,event_utf8_bytes,navigation_json,created_at)
      VALUES(?,?,?,?,?,?,1)`);
    const chunks: SessionColdChunkMetadata[] = [];
    const header = JSON.stringify({ kind: "header", version: 1, sessionId, generation: "fixture" });
    let lines = [header];
    let rawBytes = -1;
    let seq = 0;
    let firstSeq = 0;
    let parentId: string | null = null;
    let sha256 = hash("openclaw-transcript-snapshot-v1");
    const flush = () => {
      if (seq === firstSeq) {
        return;
      }
      const bytes = zstdCompressSync(Buffer.from(lines.join("\n") + "\n"));
      const archiveSha256 = hash(bytes);
      const archiveName = `${archiveSha256}.jsonl.zst`;
      const archivePath = resolveSessionColdArchivePath(database.path, archiveName);
      fs.mkdirSync(path.dirname(archivePath), { recursive: true });
      fs.writeFileSync(archivePath, bytes);
      chunks.push({
        session_id: sessionId,
        chunk_index: chunks.length,
        archive_name: archiveName,
        archive_sha256: archiveSha256,
        first_seq: firstSeq,
        last_seq: seq - 1,
        event_count: seq - firstSeq,
        raw_bytes: rawBytes,
        archive_bytes: bytes.length,
      });
      lines = [header];
      firstSeq = seq;
      rawBytes = -1;
    };
    const append = (event: Record<string, unknown>) => {
      const eventJson = JSON.stringify({ ...event, parentId });
      sha256 = hash(JSON.stringify([sha256, seq, seq, eventJson]));
      if (isCold) {
        lines.push(
          JSON.stringify({ kind: "event", row: { seq, event_json: eventJson, created_at: 1 } }),
        );
        rawBytes += Buffer.byteLength(eventJson) + 1;
      } else {
        const row = prepareTranscriptPayload(database.db, eventJson);
        insert.run(
          sessionId,
          seq,
          row.event_json,
          row.event_zstd,
          row.event_utf8_bytes,
          row.navigation_json,
        );
      }
      seq++;
      parentId = typeof event.id === "string" ? event.id : null;
      if (isCold && seq - firstSeq === rowsPerChunk) {
        flush();
      }
    };
    const [baseCheckpoint, ...legacyTurn] = fixture.events;
    if (!baseCheckpoint) {
      throw new Error("Missing base checkpoint");
    }
    append({
      ...baseCheckpoint,
      data: { ...fixture.checkpoint, tools: [{ description: payload }] },
    });
    if (candidate) {
      for (const event of legacyTurn) {
        if (!isRecord(event)) {
          throw new Error("Expected a legacy transcript entry");
        }
        append(event);
      }
    }
    for (let index = 0; index < rowsPerSession; index++) {
      const role = index % 4 === 0 ? "user" : index % 4 === 2 ? "toolResult" : "assistant";
      append({
        type: "message",
        id: `ordinary-${index}`,
        message: {
          role,
          content:
            role === "user"
              ? [
                  { type: "text", text: "Ordinary authored message" },
                  { type: "image", data: payload },
                ]
              : index % 4 === 1
                ? [{ type: "toolCall", arguments: { payload } }]
                : [{ type: "text", text: payload }],
          provider: "provider",
          model: "model",
          api: "api",
          stopReason: index % 4 === 1 ? "toolUse" : "stop",
          ...(role === "user"
            ? {}
            : {
                idempotencyKey: `worker-commit-${createHash("sha256").update(String(index)).digest("base64url")}`,
              }),
          __openclaw:
            role === "user"
              ? { modelPromptProjection: { version: 1, text: "Ordinary hook projection" } }
              : { runId: `run-${Math.floor(index / 4)}` },
        },
      });
    }
    if (isCold) {
      flush();
      expect(chunks.length).toBeGreaterThan(1);
      const manifestHash = hashSessionColdChunks(chunks);
      database.db
        .prepare(`INSERT INTO session_transcript_cold_archives
        (session_id,generation,archive_name,archive_sha256,event_count,raw_bytes,archive_bytes,last_seq,archived_at,storage)
        VALUES(?,'fixture',?,?,?,?,?,?,1,'file')`)
        .run(
          sessionId,
          `${manifestHash}.jsonl.zst`,
          manifestHash,
          seq,
          chunks.reduce((sum, chunk) => sum + chunk.raw_bytes, chunks.length - 1),
          chunks.reduce((sum, chunk) => sum + chunk.archive_bytes, 0),
          seq - 1,
        );
      const insertChunk = database.db.prepare(`INSERT INTO session_transcript_cold_archive_chunks
        (session_id,chunk_index,archive_name,archive_sha256,first_seq,last_seq,event_count,raw_bytes,archive_bytes)
        VALUES(?,?,?,?,?,?,?,?,?)`);
      for (const chunk of chunks) {
        insertChunk.run(
          sessionId,
          chunk.chunk_index,
          chunk.archive_name,
          chunk.archive_sha256,
          chunk.first_seq,
          chunk.last_seq,
          chunk.event_count,
          chunk.raw_bytes,
          chunk.archive_bytes,
        );
      }
    }
    return { snapshot: { count: seq, lastSeq: seq - 1, sha256 }, chunks };
  };
  database.db.exec("BEGIN");
  const unaffected = seed("unaffected", true, false);
  const cold = seed("cold", true, true);
  const hot = seed("hot", false, true);
  database.db.exec("COMMIT");
  const databasePath = database.path;
  const lastChunk = unaffected.chunks.at(-1);
  if (!lastChunk) {
    throw new Error("Missing cold chunk");
  }
  const corruptPath = resolveSessionColdArchivePath(databasePath, lastChunk.archive_name);
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  const result = spawnNodeEvalSync(
    `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { openNodeSqliteDatabase } from "./src/infra/node-sqlite.ts";
    import { ReadOnlySqliteTranscriptReader } from "./src/commands/doctor-session-sqlite-transcript-readers.ts";
    import { isLegacyWorkerPromptUpdateCandidate as candidate, planLegacyWorkerPromptUpdates as planner }
      from "./src/config/sessions/legacy-worker-prompt-updates.ts";
    const database = openNodeSqliteDatabase(${JSON.stringify(databasePath)}, { readOnly: true });
    try {
      const reader = new ReadOnlySqliteTranscriptReader(database, ${JSON.stringify(databasePath)});
      const unaffected = reader.userPromptRepairSnapshot("unaffected", candidate, planner);
      const cold = reader.userPromptRepairSnapshot("cold", candidate, planner);
      const hot = reader.userPromptRepairSnapshot("hot", candidate, planner);
      assert.equal(reader.userPromptRepairSnapshot("cold", candidate, () => ({})).ok, false);
      fs.appendFileSync(${JSON.stringify(corruptPath)}, "corrupted tail");
      assert.equal(reader.userPromptRepairSnapshot("unaffected", candidate, planner).ok, false);
      process.stdout.write(JSON.stringify({ unaffected, cold, hot }));
    } finally { database.close(); }
  `,
    {
      execArgv: ["--max-old-space-size=256"],
      imports: ["tsx"],
      env,
      timeout: 120_000,
      maxBuffer: 1024 * 1024,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  const planned = JSON.parse(result.stdout);
  expect(planned.unaffected).toMatchObject({
    ok: true,
    cold: true,
    plan: { updates: [], preservedIntervals: 0 },
  });
  for (const [name, expected] of [
    ["cold", cold],
    ["hot", hot],
  ] as const) {
    expect(planned[name]).toMatchObject({
      ok: true,
      cold: name === "cold",
      snapshot: expected.snapshot,
    });
    expect(planned[name].plan.preservedIntervals).toBe(0);
    expect(
      planned[name].plan.updates.map((row: { seq: number; eventJson: string }) => ({
        seq: row.seq,
        event: JSON.parse(row.eventJson),
      })),
    ).toEqual([
      {
        seq: 1,
        event: {
          ...fixture.user,
          message: { ...fixture.user.message, __openclaw: fixture.metadata },
        },
      },
      {
        seq: 3,
        event: {
          type: "custom",
          id: "changed-checkpoint",
          parentId: "answer",
          customType: "openclaw.system-prompt",
          data: {
            ...fixture.checkpoint,
            restart: false,
            renderedPrefix: fixture.renderedPrefix,
            prefix: fixture.renderedPrefix,
            hash: hash(fixture.renderedPrefix),
          },
        },
      },
    ]);
  }
}, 150_000);
