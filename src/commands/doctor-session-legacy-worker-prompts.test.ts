import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { TranscriptEvent } from "../config/sessions/session-accessor.js";
import { readSessionTranscriptBoundedMessageTailPage } from "../config/sessions/session-accessor.sqlite-active-events.js";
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
import { createLegacyWorkerPromptFixture } from "./doctor-session-legacy-worker-prompts.test-support.js";
import { planDoctorStartupMigrations } from "./doctor-startup-migrations.js";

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
      await waitForSessionTranscriptIndexReconcile(scope);
      const original = readTranscriptEventRows(database, scope.sessionId);
      const storage = () =>
        database.db.prepare("SELECT * FROM transcript_events ORDER BY seq").all();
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
      const owners = await withArtifactPreservingStateReads(() =>
        planDoctorStartupMigrations({ cfg, env: state.env }),
      );
      const owner = owners.find((entry) => entry.id === "session-legacy-worker-prompts")!;
      expect(owner.pending).toBe("work");
      expect(owner.databasePaths).toEqual([database.path]);
      expect(readTranscriptEventRows(database, scope.sessionId)).toEqual(original);
      expect(backups()).toEqual([]);
      const result = await owner.apply();
      expect(result.warnings).toEqual([]);
      expect(result.changes.length).toBeGreaterThan(0);
      expect(backups()).toHaveLength(1);
      {
        using backup = openNodeSqliteDatabase(
          path.join(path.dirname(database.path), backups()[0]!, "database.sqlite"),
          { readOnly: true },
        );
        expect(backup.prepare("SELECT * FROM transcript_events ORDER BY seq").all()).toEqual(
          originalStorage,
        );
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
      expect(repeated.find((entry) => entry.id === owner.id)?.pending).toBe("none");
      expect(readTranscriptEventRows(database, scope.sessionId)).toEqual(repaired);
      expect(history().snapshot.generation).toBe(after.snapshot.generation);
      expect(backups()).toHaveLength(1);
    },
  );
});
