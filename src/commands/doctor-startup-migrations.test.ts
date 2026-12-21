import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry, type TranscriptEvent } from "../config/sessions/session-accessor.js";
import * as archive from "../config/sessions/session-accessor.sqlite-archive.js";
import { readTranscriptEventRows } from "../config/sessions/session-accessor.sqlite-read.js";
import { appendTranscriptEventsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { waitForSessionTranscriptIndexReconcile } from "../config/sessions/session-transcript-reconcile.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { saveCronJobsStore } from "../cron/store.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { listExistingAgentDatabaseTargets } from "../infra/session-sqlite-migration-readers.js";
import { buildUpdateRehearsalPathEnv } from "../infra/update-rehearsal-paths.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import * as workerPrompts from "./doctor-session-legacy-worker-prompts.js";
import { noteSessionTranscriptHealth } from "./doctor-session-transcripts.js";
import { planDoctorStartupMigrations } from "./doctor-startup-migrations.js";

afterEach(() => vi.restoreAllMocks());

it.each(["legacy-source", "archived-session"] as const)(
  "converges every registered startup owner on unchanged %s input",
  async (fixture) => {
    await withOpenClawTestState(
      { label: "startup-owner-contract", env: { OPENAI_API_KEY: "synthetic-offline-key" } },
      async (state) => {
        const cfg = {
          agents: {
            entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
            defaults: { model: "openai/gpt-5.5" },
          },
          plugins: { enabled: false },
        };
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline contract"));
        if (fixture === "legacy-source") {
          const source = state.statePath("cron", "jobs-quarantine.json");
          fs.mkdirSync(path.dirname(source), { recursive: true });
          fs.writeFileSync(source, JSON.stringify({ version: 1, jobs: [] }));
        } else {
          await saveCronJobsStore(state.statePath("cron", "jobs.json"), {
            version: 1,
            jobs: [makeCronJob({ id: "archived-job", enabled: false })],
          });
          await replaceSessionEntry(
            { agentId: "main", sessionKey: "agent:main:cron:archived-job" },
            { sessionId: "archived-job", updatedAt: 1, archivedAt: 1 },
          );
        }
        const owners = await planDoctorStartupMigrations({ cfg, env: state.env });
        if (fixture === "legacy-source") {
          expect(owners.some((owner) => owner.pending === "work")).toBe(true);
        }
        for (const owner of owners) {
          if (owner.pending !== "work") {
            continue;
          }
          const result = await owner.apply();
          expect(
            result.changes.length,
            `${owner.id} must write when it plans work`,
          ).toBeGreaterThan(0);
          const next = await planDoctorStartupMigrations({ cfg, env: state.env });
          expect(next.find((entry) => entry.id === owner.id)?.pending, owner.id).toBe("none");
        }
      },
    );
  },
);

it("keeps worker instruction repair off startup and update paths and leaves it to Doctor", async () => {
  await withOpenClawTestState({ label: "legacy-worker", layout: "state-only" }, async (state) => {
    const cfg = { agents: { entries: { main: {} } }, plugins: { enabled: false } };
    setRuntimeConfigSnapshot(cfg);
    const scope = {
      agentId: "main",
      sessionId: "legacy-worker",
      sessionKey: "agent:main:legacy-worker",
      env: state.env,
    };
    let database = openOpenClawAgentDatabase(scope);
    const plan = () =>
      workerPrompts.planLegacyWorkerPrompts({
        env: state.env,
        targets: listExistingAgentDatabaseTargets(cfg, state.env),
      });
    const prefix = "## Rules\nInitial rule.";
    const renderedPrefix = "## Rules\nOld rule.";
    const suffix = `\n\nSystem prompt update. The sections below replace their earlier versions; everything else in the system prompt is unchanged.\n\n${renderedPrefix}`;
    const checkpoint = {
      prefix,
      renderedPrefix: prefix,
      hash: sha256Hex(prefix),
      routeKey: JSON.stringify([
        "provider",
        "model",
        "api",
        null,
        false,
        null,
        "openclaw",
        "direct",
      ]),
      historyId: null,
      restart: true,
    };
    const canonical = `Explain this example:${suffix}`;
    const metadata = { media: [{ path: "/attachment.png" }], unrelated: "keep" };
    const message = {
      role: "user",
      content: [
        { type: "text", text: canonical },
        { type: "image", mimeType: "image/png", data: "a".repeat(2048) },
        { type: "text", text: "More context." },
      ],
      __openclaw: { ...metadata, modelPromptProjection: { version: 1, text: canonical + suffix } },
    };
    const base = {
      type: "custom",
      customType: "openclaw.system-prompt",
      id: "pin",
      parentId: null,
      data: checkpoint,
    };
    const events: TranscriptEvent[] = [
      { type: "session", version: 3, id: scope.sessionId, timestamp: "2026-12-12T12:00:00.000Z" },
      base,
      { type: "message", id: "user", parentId: "pin", message },
      {
        type: "message",
        id: "reply",
        parentId: "user",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "OK" }],
          stopReason: "stop",
          provider: "provider",
          model: "model",
          api: "api",
          idempotencyKey: `worker-commit-${"a".repeat(43)}`,
          __openclaw: { runId: "worker-turn" },
        },
      },
      {
        ...base,
        id: "update",
        parentId: "reply",
        data: { ...checkpoint, restart: false, renderedPrefix },
      },
    ];
    const other = { ...scope, sessionId: "ambiguous", sessionKey: "agent:main:ambiguous" };
    runOpenClawAgentWriteTransaction((writer) => {
      appendTranscriptEventsInTransaction(writer, scope, events);
      appendTranscriptEventsInTransaction(writer, other, [
        { type: "session", version: 3, id: other.sessionId, timestamp: "2026-12-12T12:00:00.000Z" },
        ...events.slice(1, -1),
        {
          ...base,
          id: "update",
          parentId: "reply",
          data: { ...checkpoint, restart: false, renderedPrefix: "## Rules\nDifferent rule." },
        },
      ]);
    }, scope);
    await waitForSessionTranscriptIndexReconcile(scope);
    await waitForSessionTranscriptIndexReconcile(other);
    const original = readTranscriptEventRows(database, scope.sessionId);
    const unchanged = readTranscriptEventRows(database, other.sessionId);
    const inspections = vi.spyOn(archive, "runSqliteTranscriptArchiveWorkerOperation");
    const startup = await planDoctorStartupMigrations({ cfg, env: state.env });
    expect(startup.map((owner) => owner.id)).not.toContain("session-legacy-worker-prompts");
    expect(inspections).not.toHaveBeenCalled();
    const planner = vi.spyOn(workerPrompts, "planLegacyWorkerPrompts");
    const stateDir = state.env.OPENCLAW_STATE_DIR!;
    for (const env of [
      { ...state.env, OPENCLAW_UPDATE_IN_PROGRESS: "1" },
      {
        ...state.env,
        ...buildUpdateRehearsalPathEnv(stateDir),
        OPENCLAW_UPDATE_IN_PROGRESS: "0",
        OPENCLAW_SERVICE_REPAIR_POLICY: "external",
        OPENCLAW_UPDATE_PARENT_ALLOWS_GATEWAY_SERVICE_REPAIR: "0",
        OPENCLAW_UPDATE_PARENT_ALLOWS_GATEWAY_ACTIVATION: "0",
      },
    ]) {
      await noteSessionTranscriptHealth({ cfg, env, shouldRepair: true });
    }
    expect(planner).not.toHaveBeenCalled();
    // Doctor maintenance closes cached agent handles when it finishes.
    database = openOpenClawAgentDatabase(scope);
    expect(readTranscriptEventRows(database, scope.sessionId)).toEqual(original);
    const stale = await plan();
    const current = await plan();
    expect(current.pending).toBe("work");
    await current.apply();
    const repaired = readTranscriptEventRows(database, scope.sessionId).map((row) =>
      JSON.parse(row.eventJson),
    );
    expect(repaired[2].message).toEqual({ ...message, __openclaw: metadata });
    expect(repaired.at(-1).data).toEqual({ ...checkpoint, restart: false });
    expect(readTranscriptEventRows(database, other.sessionId)).toEqual(unchanged);
    expect((await plan()).pending).toBe("none");
    const directory = path.dirname(database.path);
    const backups = fs
      .readdirSync(directory)
      .filter((name) => name.startsWith("openclaw-transcript-directives-recovery-"));
    expect(backups).toHaveLength(1);
    using db = openNodeSqliteDatabase(path.join(directory, backups[0]!, "database.sqlite"), {
      readOnly: true,
    });
    expect(readTranscriptEventRows({ db }, scope.sessionId)).toEqual(original);
    await expect(stale.apply()).rejects.toThrow(
      /Transcript changed[\s\S]*Saved pre-repair SQLite backup: .*database\.sqlite/,
    );
  });
});
