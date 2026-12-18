import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as legacyWorkerPromptUpdates from "../config/sessions/legacy-worker-prompt-updates.js";
import type { SessionColdChunkMetadata } from "../config/sessions/session-accessor.sqlite-archive-types.js";
import { hashSessionColdChunks } from "../config/sessions/session-cold-storage-chunks.js";
import { resolveSessionColdArchivePath } from "../config/sessions/session-cold-storage-codec.js";
import { prepareTranscriptPayload } from "../config/sessions/transcript-payload.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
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

async function verifyMemory({
  candidateHeavy,
  apply,
}: {
  candidateHeavy: boolean;
  apply: boolean;
}) {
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
    let repairedSha256 = sha256;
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
    const append = (event: Record<string, unknown>, repaired = event) => {
      const eventJson = JSON.stringify({ ...event, parentId });
      sha256 = hash(JSON.stringify([sha256, seq, seq, eventJson]));
      if (candidateHeavy) {
        repairedSha256 = hash(
          JSON.stringify([repairedSha256, seq, seq, JSON.stringify({ ...repaired, parentId })]),
        );
      }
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
    if (candidate && !candidateHeavy) {
      for (const event of legacyTurn) {
        if (!isRecord(event)) {
          throw new Error("Expected a legacy transcript entry");
        }
        append(event);
      }
    }
    for (let index = 0; index < rowsPerSession; index++) {
      if (candidateHeavy && candidate) {
        const turn = createLegacyWorkerPromptFixture({
          text: "Keep the attachment.",
          imageData: payload,
          rule: index % 2 === 0 ? "Rule A." : "Rule B.",
        });
        const user = {
          ...turn.user,
          id: `candidate-${index}`,
          message: {
            ...turn.user.message,
            content: [
              ...turn.user.message.content,
              { type: "image", data: "second-image", mimeType: "image/png" },
            ],
          },
        };
        append(user, { ...user, message: { ...user.message, __openclaw: turn.metadata } });
        append({
          type: "message",
          id: `answer-${index}`,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "OK" }],
            provider: "provider",
            model: "model",
            api: "worker-local-api",
            stopReason: "stop",
            idempotencyKey: `worker-commit-${createHash("sha256").update(String(index)).digest("base64url")}`,
            __openclaw: { runId: `run-${index}` },
          },
        });
        const point = {
          type: "custom",
          id: `checkpoint-${index}`,
          customType: "openclaw.system-prompt",
          unrelated: { keep: index },
          data: {
            ...turn.checkpoint,
            renderedPrefix: turn.renderedPrefix,
            restart: false,
            tools: [{ name: "large-tool", inputSchema: { type: "object", description: payload } }],
          },
        };
        append(point, {
          ...point,
          data: { ...point.data, renderedPrefix: point.data.prefix },
        });
        continue;
      }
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
    return {
      snapshot: { count: seq, lastSeq: seq - 1, sha256 },
      repairedSnapshot: { count: seq, lastSeq: seq - 1, sha256: repairedSha256 },
      chunks,
    };
  };
  database.db.exec("BEGIN");
  const unaffected = candidateHeavy ? undefined : seed("unaffected", true, false);
  const cold = seed("cold", true, true);
  const hot = seed("hot", false, true);
  database.db.exec("COMMIT");
  const databasePath = database.path;
  const lastChunk = (unaffected ?? cold).chunks.at(-1);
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
    import { readLegacyWorkerPromptRepairSnapshot } from "./src/config/sessions/session-cold-storage-read.worker.ts";
    import { isLegacyWorkerPromptUpdateCandidate as candidate, planLegacyWorkerPromptUpdates as planner }
      from "./src/config/sessions/legacy-worker-prompt-updates.ts";
    const mark = (phase) => console.error(JSON.stringify({ phase, seconds: process.uptime() }));
    if (${!apply}) {
      const database = openNodeSqliteDatabase(${JSON.stringify(databasePath)}, { readOnly: true });
      mark("planning");
      try {
        const snapshot = (sessionId, planner) => readLegacyWorkerPromptRepairSnapshot(
          database, sessionId, ${JSON.stringify(databasePath)}, candidate, planner,
        );
        const unaffected = ${candidateHeavy} ? undefined : snapshot("unaffected", planner);
        const cold = snapshot("cold", planner);
        const hot = snapshot("hot", planner);
        assert.throws(() => snapshot("cold", () => ({})), /did not consume the complete history/);
        const archive = fs.readFileSync(${JSON.stringify(corruptPath)});
        fs.appendFileSync(${JSON.stringify(corruptPath)}, "corrupted tail");
        assert.equal(snapshot(${JSON.stringify(candidateHeavy ? "cold" : "unaffected")}, planner).ok, false);
        if (${candidateHeavy}) {
          assert.equal(database.prepare("SELECT COUNT(*) AS n FROM transcript_events WHERE session_id = 'cold'").get().n, 0);
          fs.writeFileSync(${JSON.stringify(corruptPath)}, archive);
          assert.equal(cold.ok, true);
          assert.equal(hot.ok, true);
          assert.equal(cold.plan.updates.length, ${2 * rowsPerSession});
          assert.equal(hot.plan.updates.length, ${2 * rowsPerSession});
          assert.equal(cold.plan.preservedIntervals, 0);
          assert.equal(hot.plan.preservedIntervals, 0);
          assert.deepEqual(cold.snapshot, ${JSON.stringify(cold.snapshot)});
          assert.deepEqual(hot.snapshot, ${JSON.stringify(hot.snapshot)});
        } else {
          process.stdout.write(JSON.stringify({ unaffected, cold, hot }));
        }
      } finally { database.close(); }
      mark("planned");
    }
    if (${apply}) {
      const { repairSessionLegacyWorkerPrompts } = await import("./src/commands/doctor-session-legacy-worker-prompts.ts");
      const { setRuntimeConfigSnapshot } = await import("./src/config/runtime-snapshot.ts");
      const { openOpenClawAgentDatabase } = await import("./src/state/openclaw-agent-db.ts");
      const { readTranscriptEventRowsDigest } = await import("./src/config/sessions/session-accessor.sqlite-read.ts");
      const { readTranscriptGenerationInTransaction } = await import("./src/config/sessions/session-accessor.sqlite-transcript-state.ts");
      const { closeOpenClawAgentDatabasesAsync } = await import("./src/state/openclaw-agent-db-lifecycle.ts");
      const { closeOpenClawStateDatabaseAsync } = await import("./src/state/openclaw-state-db.ts");
      const cfg = { agents: { entries: { main: {} } }, plugins: { enabled: false } };
      setRuntimeConfigSnapshot(cfg);
      try {
        mark("repair");
        const result = await repairSessionLegacyWorkerPrompts({ cfg, env: process.env, shouldRepair: true });
        mark("repaired");
        assert.equal(result.failed, false);
        assert.deepEqual(result.warnings, []);
        assert.equal(result.foundSessions, 2);
        assert.equal(result.foundEvents, ${4 * rowsPerSession});
        const owner = openOpenClawAgentDatabase({ agentId: "main", env: process.env });
        const snapshots = ["cold", "hot"].map((sessionId) => readTranscriptEventRowsDigest(owner, sessionId));
        assert.deepEqual(snapshots, ${JSON.stringify([cold.repairedSnapshot, hot.repairedSnapshot])});
        const generations = ["cold", "hot"].map((sessionId) => readTranscriptGenerationInTransaction(owner, sessionId));
        assert.ok(generations.every(Boolean));
        mark("repeat");
        const repeated = await repairSessionLegacyWorkerPrompts({ cfg, env: process.env, shouldRepair: true });
        mark("repeated");
        assert.equal(repeated.failed, false);
        assert.equal(repeated.foundEvents, 0);
        assert.deepEqual(repeated.warnings, []);
        assert.deepEqual(["cold", "hot"].map((sessionId) => readTranscriptEventRowsDigest(owner, sessionId)), snapshots);
        assert.deepEqual(["cold", "hot"].map((sessionId) => readTranscriptGenerationInTransaction(owner, sessionId)), generations);
        process.stdout.write(JSON.stringify({ foundEvents: result.foundEvents, snapshots, repeated: repeated.pending }));
      } finally {
        await closeOpenClawAgentDatabasesAsync();
        await closeOpenClawStateDatabaseAsync();
      }
    }
  `,
    {
      execArgv: ["--max-old-space-size=256"],
      imports: ["tsx"],
      env,
      timeout: 120_000,
      maxBuffer: 1024 * 1024,
    },
  );
  expect(
    result.status,
    JSON.stringify({ stderr: result.stderr, signal: result.signal, error: result.error?.message }),
  ).toBe(0);
  const planned = JSON.parse(result.stdout);
  if (apply) {
    expect(planned).toEqual({
      foundEvents: 4 * rowsPerSession,
      snapshots: [cold.repairedSnapshot, hot.repairedSnapshot],
      repeated: "none",
    });
    return;
  }
  using plannedDatabase = openNodeSqliteDatabase(databasePath, { readOnly: true });
  expect(
    plannedDatabase
      .prepare("SELECT COUNT(*) AS n FROM transcript_events WHERE session_id = 'cold'")
      .get()?.n,
  ).toBe(0);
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
      planned[name].plan.updates.map(
        (update: legacyWorkerPromptUpdates.LegacyWorkerPromptUpdate) => ({
          seq: update.seq,
          event: JSON.parse(
            legacyWorkerPromptUpdates.applyLegacyWorkerPromptUpdate(
              structuredClone(fixture.events[update.seq]),
              update,
            ),
          ),
        }),
      ),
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
            renderedPrefix: fixture.checkpoint.prefix,
          },
        },
      },
    ]);
  }
}

it.each([
  { name: "sparse planning", candidateHeavy: false, apply: false },
  { name: "candidate-heavy repair and repeat", candidateHeavy: true, apply: true },
])("verifies 320 MiB histories under a 256 MiB heap ($name)", verifyMemory, 150_000);
