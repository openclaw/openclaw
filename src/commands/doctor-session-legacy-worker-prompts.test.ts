import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { TranscriptEvent } from "../config/sessions/session-accessor.js";
import { readSessionTranscriptBoundedMessageTailPage } from "../config/sessions/session-accessor.sqlite-active-events.js";
import * as archiveWorker from "../config/sessions/session-accessor.sqlite-archive.js";
import { readTranscriptEventRows } from "../config/sessions/session-accessor.sqlite-read.js";
import { appendTranscriptEventsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { waitForSessionTranscriptIndexReconcile } from "../config/sessions/session-transcript-reconcile.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { repairSessionLegacyWorkerPrompts } from "./doctor-session-legacy-worker-prompts.js";
import { createLegacyWorkerPromptFixture } from "./doctor-session-legacy-worker-prompts.test-support.js";
import { planDoctorStartupMigrations } from "./doctor-startup-migrations.js";

afterEach(() => vi.restoreAllMocks());

it("repairs saved worker instructions through startup with a backup and a fresh history generation", async () => {
  await withOpenClawTestState(
    { label: "legacy-worker-prompts", layout: "state-only" },
    async (state) => {
      const cfg = { agents: { entries: { main: {} } }, plugins: { enabled: false } };
      setRuntimeConfigSnapshot(cfg);
      const scope = {
        agentId: "main",
        sessionId: "legacy-worker",
        sessionKey: "agent:main:legacy-worker",
        env: state.env,
      };
      const database = openOpenClawAgentDatabase(scope);
      const hash = (text: string) => createHash("sha256").update(text).digest("hex");
      const fixture = createLegacyWorkerPromptFixture({
        text: "Describe the attachment.",
        imageData: "a".repeat(2048),
      });
      const { checkpoint, metadata, user, renderedPrefix: changed } = fixture;
      const events: TranscriptEvent[] = [
        { type: "session", version: 3, id: scope.sessionId, timestamp: "2026-12-12T12:00:00.000Z" },
        ...fixture.events,
      ];
      runOpenClawAgentWriteTransaction(
        (writer) => appendTranscriptEventsInTransaction(writer, scope, events),
        scope,
      );
      const unaffectedScope = {
        ...scope,
        sessionId: "unaffected",
        sessionKey: "agent:main:unaffected",
      };
      runOpenClawAgentWriteTransaction(
        (writer) =>
          appendTranscriptEventsInTransaction(writer, unaffectedScope, [
            {
              type: "message",
              id: "ordinary-user",
              parentId: null,
              message: { role: "user", content: "Keep this history" },
            },
          ]),
        unaffectedScope,
      );
      await waitForSessionTranscriptIndexReconcile(scope);
      await waitForSessionTranscriptIndexReconcile(unaffectedScope);
      const unaffected = readTranscriptEventRows(database, unaffectedScope.sessionId);
      const original = readTranscriptEventRows(database, scope.sessionId);
      const storage = () =>
        database.db.prepare("SELECT * FROM transcript_events ORDER BY session_id, seq").all();
      const originalStorage = storage();
      expect(originalStorage.some((row) => row.event_zstd instanceof Uint8Array)).toBe(true);
      expect(originalStorage.some((row) => typeof row.event_json === "string")).toBe(true);
      const history = () =>
        readSessionTranscriptBoundedMessageTailPage(scope, {
          maxMessages: 10,
          maxBytes: 100_000,
          offset: 0,
        });
      const before = history();
      const backups = () =>
        fs
          .readdirSync(path.dirname(database.path))
          .filter((name) => name.startsWith("openclaw-transcript-directives-recovery-"));
      const worker = vi.spyOn(archiveWorker, "runSqliteTranscriptArchiveWorkerOperation");
      const inspections = () =>
        worker.mock.calls.flatMap(([request]) => {
          const data: unknown = request.workerData;
          return isRecord(data) && data.operation === "legacy-worker-prompt-snapshot"
            ? [data.sessionIds]
            : [];
        });
      const owners = await withArtifactPreservingStateReads(() =>
        planDoctorStartupMigrations({ cfg, env: state.env }),
      );
      const owner = owners.find((entry) => entry.id === "session-legacy-worker-prompts")!;
      expect(inspections()).toEqual([[scope.sessionId, unaffectedScope.sessionId]]);
      worker.mockClear();
      expect(owner.pending).toBe("work");
      expect(owner.databasePaths).toEqual([database.path]);
      expect(readTranscriptEventRows(database, scope.sessionId)).toEqual(original);
      expect(backups()).toEqual([]);
      const result = await owner.apply();
      expect(inspections()).toEqual([[scope.sessionId, unaffectedScope.sessionId]]);
      worker.mockClear();
      expect(result.warnings).toEqual([]);
      expect(result.changes.length).toBeGreaterThan(0);
      expect(backups()).toHaveLength(1);
      {
        using backup = openNodeSqliteDatabase(
          path.join(path.dirname(database.path), backups()[0]!, "database.sqlite"),
          { readOnly: true },
        );
        expect(
          backup.prepare("SELECT * FROM transcript_events ORDER BY session_id, seq").all(),
        ).toEqual(originalStorage);
      }
      await waitForSessionTranscriptIndexReconcile(scope);
      const after = history();
      expect(after.snapshot.generation).not.toBe(before.snapshot.generation);
      expect(
        after.events.find(({ event }) => isRecord(event) && event.id === user.id)?.event,
      ).toEqual({
        ...user,
        message: { ...user.message, __openclaw: metadata },
      });
      const repaired = readTranscriptEventRows(database, scope.sessionId);
      expect(JSON.parse(repaired.at(-1)!.eventJson).data).toEqual({
        ...checkpoint,
        prefix: changed,
        renderedPrefix: changed,
        hash: hash(changed),
        restart: false,
      });
      expect(storage().map(({ seq, created_at }) => ({ seq, created_at }))).toEqual(
        originalStorage.map(({ seq, created_at }) => ({ seq, created_at })),
      );
      const repeated = await planDoctorStartupMigrations({ cfg, env: state.env });
      expect(inspections()).toEqual([[scope.sessionId, unaffectedScope.sessionId]]);
      expect(repeated.find((entry) => entry.id === owner.id)?.pending).toBe("none");
      expect(readTranscriptEventRows(database, scope.sessionId)).toEqual(repaired);
      expect(readTranscriptEventRows(database, unaffectedScope.sessionId)).toEqual(unaffected);
      expect(history().snapshot.generation).toBe(after.snapshot.generation);
      expect(backups()).toHaveLength(1);
    },
  );
});

it("reports unsupported canonical-only projections without modifying data or failing startup", async () => {
  await withOpenClawTestState(
    { label: "legacy-worker-unknown", layout: "state-only" },
    async (state) => {
      const cfg = { agents: { entries: { main: {} } }, plugins: { enabled: false } };
      setRuntimeConfigSnapshot(cfg);
      const scope = {
        agentId: "main",
        sessionId: "unknown",
        sessionKey: "agent:main:unknown",
        env: state.env,
      };
      const database = openOpenClawAgentDatabase(scope);
      const fixture = createLegacyWorkerPromptFixture({ text: "Keep this message" });
      const projections = [
        { version: 2, text: "Hook instructions" },
        { version: 1, text: null },
      ];
      const events: TranscriptEvent[] = [fixture.events[0]!];
      for (const [index, projection] of projections.entries()) {
        events.push({
          ...fixture.user,
          id: `unknown-${index}`,
          parentId: index === 0 ? "base-checkpoint" : `unknown-${index - 1}`,
          message: {
            ...fixture.user.message,
            __openclaw: { ...fixture.metadata, modelPromptProjection: projection },
          },
        });
      }
      runOpenClawAgentWriteTransaction(
        (writer) => appendTranscriptEventsInTransaction(writer, scope, events),
        scope,
      );
      await waitForSessionTranscriptIndexReconcile(scope);
      const original = readTranscriptEventRows(database, scope.sessionId);
      const plans = await withArtifactPreservingStateReads(() =>
        planDoctorStartupMigrations({ cfg, env: state.env }),
      );
      expect(plans.find((plan) => plan.id === "session-legacy-worker-prompts")?.pending).toBe(
        "undecidable",
      );
      for (const shouldRepair of [false, true, true]) {
        const result = await repairSessionLegacyWorkerPrompts({
          cfg,
          env: state.env,
          shouldRepair,
        });
        expect(result).toMatchObject({
          pending: "undecidable",
          foundEvents: 0,
          failed: false,
          changes: [],
        });
        expect(result.warnings).toHaveLength(1);
        expect(readTranscriptEventRows(database, scope.sessionId)).toEqual(original);
      }
      expect(
        fs
          .readdirSync(path.dirname(database.path))
          .filter((name) => name.startsWith("openclaw-transcript-directives-recovery-")),
      ).toEqual([]);
    },
  );
});
