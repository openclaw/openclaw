import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { buildRuntimeContextCustomMessage } from "../agents/embedded-agent-runner/run/runtime-context-prompt.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { TranscriptEvent } from "../config/sessions/session-accessor.js";
import { readSessionTranscriptBoundedMessageTailPage } from "../config/sessions/session-accessor.sqlite-active-events.js";
import { readTranscriptEventRows } from "../config/sessions/session-accessor.sqlite-read.js";
import { appendTranscriptEventsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import * as coldOwner from "../config/sessions/session-cold-storage.js";
import { waitForSessionTranscriptIndexReconcile } from "../config/sessions/session-transcript-reconcile.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { retireSqliteDatabaseAdmissionForPath } from "../infra/sqlite-database-admission.js";
import * as backupOwner from "../infra/sqlite-index-recovery.js";
import { createSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker-context.js";
import * as snapshots from "../infra/sqlite-snapshot-source.js";
import * as workerCpu from "../infra/worker-cpu.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import * as agentWriteOwner from "../state/openclaw-agent-db.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { repairSessionLegacyWorkerPrompts } from "./doctor-session-legacy-worker-prompts.js";
import { createLegacyWorkerPromptFixture } from "./doctor-session-legacy-worker-prompts.test-support.js";
import { ReadOnlySqliteTranscriptReader } from "./doctor-session-sqlite-transcript-readers.js";
import * as scanOwner from "./doctor-session-transcript-scan.js";
import { planDoctorStartupMigrations } from "./doctor-startup-migrations.js";

afterEach(() => vi.restoreAllMocks());

function promptInspectionBoot(data: unknown) {
  if (!isRecord(data)) {
    return undefined;
  }
  if (data.operation === "archive-session" && isRecord(data.inspection)) {
    const source = data.inspection;
    if (
      typeof source.location !== "string" ||
      typeof source.sourceStorePath !== "string" ||
      !isRecord(source.admission) ||
      typeof source.admission.identity !== "string" ||
      typeof source.admission.canonicalPath !== "string"
    ) {
      throw new Error("Invalid observed inspection source");
    }
    return {
      mode: "scoped" as const,
      location: source.location,
      sourceStorePath: source.sourceStorePath,
      admission: {
        identity: source.admission.identity,
        canonicalPath: source.admission.canonicalPath,
      },
      sessionIds: [] as string[],
    };
  }
  if (
    data.operation === "legacy-worker-prompt-snapshot" &&
    typeof data.snapshotPath === "string" &&
    typeof data.sourceStorePath === "string" &&
    Array.isArray(data.sessionIds) &&
    data.sessionIds.every((id): id is string => typeof id === "string")
  ) {
    return {
      mode: "one-shot" as const,
      location: data.snapshotPath,
      sourceStorePath: data.sourceStorePath,
      admission: undefined,
      sessionIds: data.sessionIds,
    };
  }
  return undefined;
}

function promptInspectionReplies(
  boot: NonNullable<ReturnType<typeof promptInspectionBoot>>,
  message: unknown,
): string[] {
  if (!isRecord(message)) {
    return [];
  }
  if (boot.mode === "scoped") {
    return message.type === "legacy-prompt-snapshot" && typeof message.sessionId === "string"
      ? [message.sessionId]
      : [];
  }
  return message.type === "done" && Array.isArray(message.results)
    ? message.results.flatMap((result) =>
        isRecord(result) && typeof result.sessionId === "string" ? [result.sessionId] : [],
      )
    : [];
}

it("repairs saved worker instructions through startup with a backup and a fresh history generation", async () => {
  await withOpenClawTestState(
    { label: "legacy-worker-prompts", layout: "state-only" },
    async (state) => {
      const cfg = { agents: { entries: { main: {}, other: {} } }, plugins: { enabled: false } };
      setRuntimeConfigSnapshot(cfg);
      const scope = {
        agentId: "main",
        sessionId: "legacy-worker",
        sessionKey: "agent:main:legacy-worker",
        env: state.env,
      };
      const database = openOpenClawAgentDatabase(scope);
      const fixture = createLegacyWorkerPromptFixture({
        text: "Describe the attachment.",
        imageData: "a".repeat(2048),
      });
      const { checkpoint, metadata, user } = fixture;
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
      const otherScope = {
        ...scope,
        agentId: "other",
        sessionId: "other-session",
        sessionKey: "agent:other:other-session",
      };
      const otherDatabase = openOpenClawAgentDatabase(otherScope);
      runOpenClawAgentWriteTransaction(
        (writer) =>
          appendTranscriptEventsInTransaction(writer, otherScope, [
            {
              type: "message",
              id: "other-user",
              parentId: null,
              message: { role: "user", content: "Keep the other store" },
            },
          ]),
        otherScope,
      );
      await waitForSessionTranscriptIndexReconcile(scope);
      await waitForSessionTranscriptIndexReconcile(unaffectedScope);
      await waitForSessionTranscriptIndexReconcile(otherScope);
      const otherOriginal = readTranscriptEventRows(otherDatabase, otherScope.sessionId);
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
      let applying = false;
      let observedLastReply = false;
      let observationFailure: unknown;
      const requests: string[] = [];
      const replies: string[] = [];
      const boots: Array<
        NonNullable<ReturnType<typeof promptInspectionBoot>> & { exited: boolean }
      > = [];
      const createWorker = workerCpu.createCpuTrackedWorker;
      vi.spyOn(workerCpu, "createCpuTrackedWorker").mockImplementation((...args) => {
        const boot = promptInspectionBoot(args[1]?.workerData);
        const worker = createWorker(...args);
        if (boot) {
          const observed = { ...boot, exited: false };
          boots.push(observed);
          requests.push(...boot.sessionIds);
          const post = worker.postMessage.bind(worker);
          vi.spyOn(worker, "postMessage").mockImplementation((...values) => {
            const request: unknown = values[0];
            if (
              isRecord(request) &&
              request.type === "archive-operation" &&
              request.operation === "legacy-worker-prompt-snapshot" &&
              typeof request.sessionId === "string"
            ) {
              requests.push(request.sessionId);
            }
            return post(...values);
          });
          worker.on("message", (message: unknown) => {
            for (const sessionId of promptInspectionReplies(boot, message)) {
              replies.push(sessionId);
              if (applying && sessionId === otherScope.sessionId) {
                observedLastReply = true;
                try {
                  expect(storage()).toEqual(originalStorage);
                  expect(backups()).toEqual([]);
                } catch (error) {
                  observationFailure = error;
                }
              }
            }
          });
          worker.once("exit", () => {
            observed.exited = true;
          });
        }
        return worker;
      });
      const inspections = () => requests.slice();
      const verifyWorkers = () => {
        expect(boots.map((boot) => boot.mode)).toEqual(["scoped", "scoped"]);
        expect(boots.map((boot) => boot.sourceStorePath)).toEqual([
          database.path,
          otherDatabase.path,
        ]);
        expect(boots.every((boot) => boot.exited)).toBe(true);
        expect(replies).toEqual(requests);
        expect(observationFailure).toBeUndefined();
      };
      const resetInspections = () => {
        requests.length = 0;
        replies.length = 0;
        boots.length = 0;
      };
      const owners = await withArtifactPreservingStateReads(() =>
        planDoctorStartupMigrations({ cfg, env: state.env }),
      );
      const owner = owners.find((entry) => entry.id === "session-legacy-worker-prompts")!;
      expect(inspections()).toEqual([
        scope.sessionId,
        unaffectedScope.sessionId,
        otherScope.sessionId,
      ]);
      verifyWorkers();
      resetInspections();
      expect(owner.pending).toBe("work");
      expect(owner.databasePaths).toEqual([database.path, otherDatabase.path]);
      expect(readTranscriptEventRows(database, scope.sessionId)).toEqual(original);
      expect(backups()).toEqual([]);
      applying = true;
      const result = await owner.apply();
      applying = false;
      expect(observedLastReply).toBe(true);
      expect(inspections()).toEqual([
        scope.sessionId,
        unaffectedScope.sessionId,
        otherScope.sessionId,
      ]);
      verifyWorkers();
      resetInspections();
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
        renderedPrefix: checkpoint.prefix,
        restart: false,
      });
      expect(storage().map(({ seq, created_at }) => ({ seq, created_at }))).toEqual(
        originalStorage.map(({ seq, created_at }) => ({ seq, created_at })),
      );
      const repeated = await planDoctorStartupMigrations({ cfg, env: state.env });
      expect(inspections()).toEqual([
        scope.sessionId,
        unaffectedScope.sessionId,
        otherScope.sessionId,
      ]);
      verifyWorkers();
      expect(repeated.find((entry) => entry.id === owner.id)?.pending).toBe("none");
      expect(readTranscriptEventRows(database, scope.sessionId)).toEqual(repaired);
      expect(readTranscriptEventRows(database, unaffectedScope.sessionId)).toEqual(unaffected);
      expect(readTranscriptEventRows(otherDatabase, otherScope.sessionId)).toEqual(otherOriginal);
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

it("preserves header-shaped hook bytes after current framed replay without another backup or rewrite", async () => {
  await withOpenClawTestState(
    { label: "legacy-hook-current-replay", layout: "state-only" },
    async (state) => {
      const cfg = { agents: { entries: { main: {} } }, plugins: { enabled: false } };
      setRuntimeConfigSnapshot(cfg);
      const scope = {
        agentId: "main",
        sessionId: "hook-replay",
        sessionKey: "agent:main:hook-replay",
        env: state.env,
      };
      const text = "Keep the attachment.";
      const fixture = createLegacyWorkerPromptFixture({
        text,
        imageData: "image-bytes",
        rule: "Rule B.",
      });
      const projection = fixture.user.message["__openclaw"].modelPromptProjection;
      const suffix = projection.text.slice(text.length);
      projection.text += suffix;
      const database = openOpenClawAgentDatabase(scope);
      runOpenClawAgentWriteTransaction(
        (writer) => appendTranscriptEventsInTransaction(writer, scope, fixture.events),
        scope,
      );
      await waitForSessionTranscriptIndexReconcile(scope);
      const backups = () =>
        fs
          .readdirSync(path.dirname(database.path))
          .filter((name) => name.startsWith("openclaw-transcript-directives-recovery-"))
          .toSorted();
      const history = () =>
        readSessionTranscriptBoundedMessageTailPage(scope, {
          maxMessages: 20,
          maxBytes: 100_000,
          offset: 0,
        });
      const first = await repairSessionLegacyWorkerPrompts({
        cfg,
        env: state.env,
        shouldRepair: true,
      });
      expect(first.failed).toBe(false);
      expect(first.foundEvents).toBe(2);
      expect(first.warnings).toEqual([]);
      await waitForSessionTranscriptIndexReconcile(scope);
      const repaired = readTranscriptEventRows(database, scope.sessionId);
      const retainedUser = repaired
        .map((row) => JSON.parse(row.eventJson))
        .find((event) => event.id === "legacy-user");
      expect(retainedUser).toEqual({
        ...fixture.user,
        message: {
          ...fixture.user.message,
          __openclaw: {
            ...fixture.user.message["__openclaw"],
            modelPromptProjection: { version: 1, text: text + suffix },
          },
        },
      });
      expect(JSON.parse(repaired.at(-1)!.eventJson).data).toEqual({
        ...fixture.checkpoint,
        restart: false,
        renderedPrefix: fixture.checkpoint.prefix,
      });
      const backupNames = backups();
      expect(backupNames).toHaveLength(1);
      const generation = history().snapshot.generation;
      expect(
        await repairSessionLegacyWorkerPrompts({ cfg, env: state.env, shouldRepair: true }),
      ).toMatchObject({
        failed: false,
        foundEvents: 0,
        changes: [],
        warnings: [],
      });
      expect(readTranscriptEventRows(database, scope.sessionId)).toEqual(repaired);
      expect(history().snapshot.generation).toBe(generation);
      expect(backups()).toEqual(backupNames);

      const frame = buildRuntimeContextCustomMessage(suffix.trimStart(), [
        {
          kind: "runtime-instruction",
          text: suffix.trimStart(),
        },
      ]);
      if (!frame) {
        throw new Error("Expected current runtime frame");
      }
      const commitKey = (id: string) =>
        "worker-commit-" + createHash("sha256").update(id).digest("base64url");
      const current: TranscriptEvent[] = [
        {
          ...fixture.user,
          id: "current-user",
          parentId: "changed-checkpoint",
          message: {
            ...fixture.user.message,
            __openclaw: {
              ...fixture.metadata,
              modelPromptProjection: { version: 1, text: text + suffix },
            },
          },
        },
        {
          type: "custom_message",
          id: "current-frame",
          parentId: "current-user",
          timestamp: "2026-12-12T12:01:00.000Z",
          customType: frame.customType,
          content: frame.content,
          details: frame.details,
          display: false,
        },
        {
          type: "message",
          id: "current-answer",
          parentId: "current-frame",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "OK" }],
            timestamp: 200,
            provider: "provider",
            model: "model",
            api: "api",
            stopReason: "stop",
            idempotencyKey: commitKey("current-answer"),
            __openclaw: { runId: "current-worker-turn" },
          },
        },
        {
          type: "custom",
          id: "current-checkpoint",
          parentId: "current-answer",
          customType: "openclaw.system-prompt",
          data: { ...fixture.checkpoint, restart: false, renderedPrefix: fixture.renderedPrefix },
        },
      ];
      runOpenClawAgentWriteTransaction(
        (writer) => appendTranscriptEventsInTransaction(writer, scope, current),
        scope,
      );
      await waitForSessionTranscriptIndexReconcile(scope);
      const before = readTranscriptEventRows(database, scope.sessionId);
      const beforeGeneration = history().snapshot.generation;
      const afterCurrent = await repairSessionLegacyWorkerPrompts({
        cfg,
        env: state.env,
        shouldRepair: true,
      });
      expect(afterCurrent).toMatchObject({
        failed: false,
        foundEvents: 0,
        changes: [],
        pending: "undecidable",
      });
      expect(afterCurrent.warnings).toHaveLength(1);
      expect(readTranscriptEventRows(database, scope.sessionId)).toEqual(before);
      expect(history().snapshot.generation).toBe(beforeGeneration);
      expect(backups()).toEqual(backupNames);
    },
  );
});

it.each([
  "owner-while-worker",
  "retired-source",
  "replaced-source",
  "owner-after-backup",
  "snapshot-cleanup-after-backup",
  "cancel-before",
  "cancel-active",
  "cancel-between",
  "cancel-after-planning",
  "native-close-after-last-reply",
  "unexpected-inspection",
  "worker-read-error",
] as const)("handoff refuses terminal %s without later repair effects", async (failure) => {
  await withOpenClawTestState(
    { label: `legacy-handoff-${failure}`, layout: "state-only" },
    async (state) => {
      const cfg = { agents: { entries: { main: {}, other: {} } }, plugins: { enabled: false } };
      setRuntimeConfigSnapshot(cfg);
      const fixture = createLegacyWorkerPromptFixture({
        text: "Retain original bytes.",
        imageData: "attachment",
      });
      const stores = ["main", "other"].map((agentId) => {
        const options = {
          agentId,
          sessionId: `${agentId}-legacy`,
          sessionKey: `agent:${agentId}:legacy`,
          env: state.env,
        };
        const database = openOpenClawAgentDatabase(options);
        runOpenClawAgentWriteTransaction(
          (writer) => appendTranscriptEventsInTransaction(writer, options, fixture.events),
          options,
        );
        return { options, database };
      });
      for (const store of stores) {
        await waitForSessionTranscriptIndexReconcile(store.options);
      }
      const before = stores.map(({ options, database }) =>
        readTranscriptEventRows(database, options.sessionId),
      );
      const saveBackup = backupOwner.backupDoctorSqliteRepair;
      const backup = vi.spyOn(backupOwner, "backupDoctorSqliteRepair");
      const restore = vi.spyOn(coldOwner, "restoreSessionColdTranscript");
      const write = vi.spyOn(agentWriteOwner, "runOpenClawAgentWriteTransaction");
      const controller = new AbortController();
      const refusal = new Error(`handoff ${failure}`);
      let valid = true;
      let triggered = false;
      let launches = 0;
      let exits = 0;
      let completions = 0;
      const dispatched: string[] = [];
      let preparedSource = false;
      let inspected = false;
      let cleanupJoined = false;
      let cleanupRemoved = false;
      let cleanupRoot: string | undefined;
      let terminalError: unknown;
      const cleanupEntered = createDeferredCore();
      const releaseCleanup = createDeferredCore();
      const nativeCloseMarker = state.statePath("inspection-native-close-observed");
      const nativeReadMarker = state.statePath("inspection-native-read-observed");
      let triggerFailure: unknown;
      const stateOwnerPath = resolveOpenClawStateSqlitePath(state.env);
      const maintenance = createOpenClawDatabaseMaintenanceScope({
        assertOwnerCurrent: () => {
          if (!valid) {
            throw refusal;
          }
        },
        assertDatabaseAccess: (databasePath) => {
          if (!valid) {
            throw refusal;
          }
          if (databasePath !== stateOwnerPath) {
            throw new Error("Unexpected fixture state database");
          }
        },
      });
      const inspection = createSqliteReadOnlyWorkerScope({
        signal: controller.signal,
        deadlineOwnedByCaller: true,
      });
      const createWorker = workerCpu.createCpuTrackedWorker;
      vi.spyOn(workerCpu, "createCpuTrackedWorker").mockImplementation((...args) => {
        const boot = promptInspectionBoot(args[1]?.workerData);
        const isOther = boot?.sourceStorePath === stores[1]!.database.path;
        const entry = typeof args[0] === "string" ? pathToFileURL(args[0]).href : args[0].href;
        const worker =
          ["native-close-after-last-reply", "worker-read-error"].includes(failure) &&
          isOther &&
          boot
            ? createWorker(
                `const { DatabaseSync } = require("node:sqlite");
               if (${JSON.stringify(failure)} === "worker-read-error") {
                 const prepare = DatabaseSync.prototype.prepare;
                 DatabaseSync.prototype.prepare = function (sql, ...values) {
                   if (this.isOpen && this.location() === ${JSON.stringify(boot.admission?.canonicalPath ?? boot.location)}
                     && sql.includes('"event_json", "navigation_json", "seq"')
                     && sql.includes('from "transcript_events"')) {
                     require("node:fs").writeFileSync(${JSON.stringify(nativeReadMarker)}, "read");
                     throw new Error("synthetic transcript inspection read failure");
                   }
                   return Reflect.apply(prepare, this, [sql, ...values]);
                 };
               } else {
                 for (const method of ["close", Symbol.dispose]) {
                   const close = DatabaseSync.prototype[method];
                   if (typeof close !== "function") { continue; }
                   DatabaseSync.prototype[method] = function (...values) {
                     const selected = this.isOpen && this.location() === ${JSON.stringify(boot.admission?.canonicalPath ?? boot.location)};
                     const result = Reflect.apply(close, this, values);
                     if (selected) {
                       require("node:fs").writeFileSync(${JSON.stringify(nativeCloseMarker)}, "closed");
                       throw new Error("synthetic inspection native close failure");
                     }
                     return result;
                   };
                 }
               }
               import(${JSON.stringify(entry)}).catch((error) => { setImmediate(() => { throw error; }); });`,
                { ...args[1], eval: true },
                args[2],
              )
            : createWorker(...args);
        if (boot) {
          launches += 1;
          dispatched.push(...boot.sessionIds);
          worker.once("exit", () => {
            exits += 1;
          });
          const post = worker.postMessage.bind(worker);
          vi.spyOn(worker, "postMessage").mockImplementation((...values) => {
            const request: unknown = values[0];
            if (
              isRecord(request) &&
              request.type === "archive-operation" &&
              request.operation === "legacy-worker-prompt-snapshot" &&
              typeof request.sessionId === "string"
            ) {
              dispatched.push(request.sessionId);
            }
            return post(...values);
          });
          worker.on("message", (message: unknown) => {
            for (const sessionId of promptInspectionReplies(boot, message)) {
              completions += 1;
              if (
                failure === "unexpected-inspection" &&
                sessionId === stores[0]!.options.sessionId
              ) {
                vi.spyOn(
                  ReadOnlySqliteTranscriptReader.prototype,
                  "userPromptRepairSnapshots",
                ).mockRejectedValue(refusal);
                triggered = true;
              }
              if (failure === "cancel-between" && completions === 1) {
                triggered = true;
                controller.abort(refusal);
              }
              if (
                failure === "native-close-after-last-reply" &&
                sessionId === stores[1]!.options.sessionId
              ) {
                triggered = true;
              }
            }
          });
          if (
            isOther &&
            ["owner-while-worker", "retired-source", "replaced-source", "cancel-active"].includes(
              failure,
            )
          ) {
            const selected = boot.location;
            preparedSource = selected !== stores[1]!.database.path && !selected.startsWith("file:");
            if (failure === "replaced-source") {
              fs.renameSync(selected, `${selected}.retired`);
              fs.copyFileSync(`${selected}.retired`, selected);
              triggered = true;
            } else {
              worker.once("online", () => {
                triggered = true;
                try {
                  if (failure === "owner-while-worker") {
                    valid = false;
                  } else if (failure === "retired-source") {
                    retireSqliteDatabaseAdmissionForPath(selected);
                  } else {
                    controller.abort(refusal);
                  }
                } catch (error) {
                  triggerFailure = error;
                }
              });
            }
          }
        }
        return worker;
      });
      if (failure === "owner-after-backup") {
        backup.mockImplementation(async (...args) => {
          const result = await saveBackup(...args);
          triggered = true;
          valid = false;
          return result;
        });
      }
      if (failure === "snapshot-cleanup-after-backup") {
        let activeBackup: string | undefined;
        backup.mockImplementation(async (...args) => {
          expect(inspected).toBe(true);
          activeBackup = args[0];
          try {
            return await saveBackup(...args);
          } catch (error) {
            terminalError = error;
            throw error;
          } finally {
            activeBackup = undefined;
          }
        });
        const prepare = snapshots.prepareSqliteReadOnlyLocation;
        vi.spyOn(snapshots, "prepareSqliteReadOnlyLocation").mockImplementation(async (...args) => {
          const prepared = await prepare(...args);
          if (activeBackup === stores[0]!.database.path && args[0] === activeBackup) {
            cleanupRoot = prepared.cleanupRoot ?? path.dirname(prepared.location);
            const cleanup = prepared.cleanupAsync.bind(prepared);
            prepared.cleanupAsync = async () => {
              triggered = true;
              cleanupEntered.resolve();
              await releaseCleanup.promise;
              cleanupRemoved = await cleanup();
              cleanupJoined = true;
              throw refusal;
            };
          }
          return prepared;
        });
      }
      const scan = scanOwner.scanDoctorSessionTranscripts;
      vi.spyOn(scanOwner, "scanDoctorSessionTranscripts").mockImplementation(async (...args) => {
        await withArtifactPreservingStateReads(() => scan(...args), { agentDatabases: true });
        inspected = true;
        if (failure === "cancel-after-planning") {
          triggered = true;
          controller.abort(refusal);
        }
      });
      if (failure === "cancel-before") {
        triggered = true;
        controller.abort(refusal);
      }
      try {
        const operation = maintenance.run(() =>
          inspection.run(() =>
            repairSessionLegacyWorkerPrompts({ cfg, env: state.env, shouldRepair: true }),
          ),
        );
        let settled = false;
        const completed = operation
          .then(
            () => ({ rejected: false }),
            (error: unknown) => ({ rejected: true, error }),
          )
          .finally(() => {
            settled = true;
          });
        if (failure === "snapshot-cleanup-after-backup") {
          await Promise.race([
            cleanupEntered.promise,
            completed.then(() => {
              throw new Error("Prepared backup cleanup was not reached");
            }),
          ]);
          expect(settled).toBe(false);
          expect(inspected).toBe(true);
          expect(completions).toBe(2);
          expect(exits).toBe(launches);
          expect(backup).toHaveBeenCalledTimes(1);
          expect(restore).not.toHaveBeenCalled();
          expect(write).not.toHaveBeenCalled();
          expect(cleanupJoined).toBe(false);
          releaseCleanup.resolve();
        }
        const outcome = await completed;
        if (failure === "snapshot-cleanup-after-backup") {
          expect(triggered).toBe(true);
          expect(cleanupJoined).toBe(true);
          expect(cleanupRemoved).toBe(true);
          expect(fs.existsSync(cleanupRoot!)).toBe(false);
          expect(terminalError).toBeInstanceOf(Error);
          expect(terminalError).toMatchObject({ cause: refusal });
          expect.soft(backup).toHaveBeenCalledTimes(1);
          expect.soft(write).not.toHaveBeenCalled();
          expect("error" in outcome && outcome.error).toBe(terminalError);
        }
        if (failure === "worker-read-error") {
          expect(fs.readFileSync(nativeReadMarker, "utf8")).toBe("read");
          triggered = true;
        }
        expect(triggerFailure).toBeUndefined();
        expect(outcome.rejected).toBe(true);
        expect(triggered).toBe(true);
        expect(exits).toBe(launches);
        if (failure === "unexpected-inspection") {
          expect("error" in outcome && outcome.error).toBe(refusal);
          expect(dispatched).toEqual([stores[0]!.options.sessionId]);
          expect(completions).toBe(1);
          expect(valid).toBe(true);
        }
        if (failure === "worker-read-error") {
          expect("error" in outcome && String(outcome.error)).toContain(
            "synthetic transcript inspection read failure",
          );
          expect(dispatched).toEqual(stores.map(({ options }) => options.sessionId));
          expect(completions).toBe(1);
          expect(valid).toBe(true);
        }
        if (failure === "cancel-between") {
          expect(dispatched).toEqual([stores[0]!.options.sessionId]);
          expect(completions).toBe(1);
        }
        if (failure === "native-close-after-last-reply") {
          expect(fs.readFileSync(nativeCloseMarker, "utf8")).toBe("closed");
          expect(dispatched).toEqual(stores.map(({ options }) => options.sessionId));
          expect(completions).toBe(2);
        }
        if (failure === "cancel-before") {
          expect(launches).toBe(0);
        } else {
          expect(launches).toBeGreaterThan(0);
        }
        if (
          ["owner-while-worker", "retired-source", "replaced-source", "cancel-active"].includes(
            failure,
          )
        ) {
          expect(preparedSource).toBe(true);
          expect(completions).toBeGreaterThanOrEqual(1);
        }
        expect(restore).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        if (!["owner-after-backup", "snapshot-cleanup-after-backup"].includes(failure)) {
          expect(backup).not.toHaveBeenCalled();
        }
        if (!failure.startsWith("cancel-")) {
          expect(controller.signal.aborted).toBe(false);
        }
      } finally {
        releaseCleanup.resolve();
        valid = true;
        await inspection.close();
        await maintenance.close();
      }
      for (const [index, { options, database }] of stores.entries()) {
        expect(readTranscriptEventRows(database, options.sessionId)).toEqual(before[index]);
        const backups = fs
          .readdirSync(path.dirname(database.path))
          .filter((name) => name.startsWith("openclaw-transcript-directives-recovery-"));
        expect(backups).toHaveLength(
          ["owner-after-backup", "snapshot-cleanup-after-backup"].includes(failure) && index === 0
            ? 1
            : 0,
        );
      }
    },
  );
});

it("handoff keeps ordinary unreadable-session results compatible with healthy repair", async () => {
  await withOpenClawTestState(
    { label: "legacy-handoff-data-failure", layout: "state-only" },
    async (state) => {
      const cfg = { agents: { entries: { main: {} } }, plugins: { enabled: false } };
      setRuntimeConfigSnapshot(cfg);
      const fixture = createLegacyWorkerPromptFixture({
        text: "Retain healthy history.",
        imageData: "A".repeat(16 * 1024),
      });
      const good = {
        agentId: "main",
        sessionId: "healthy",
        sessionKey: "agent:main:healthy",
        env: state.env,
      };
      const bad = { ...good, sessionId: "unreadable", sessionKey: "agent:main:unreadable" };
      const compressed = {
        ...good,
        sessionId: "unreadable-compressed",
        sessionKey: "agent:main:unreadable-compressed",
      };
      const database = openOpenClawAgentDatabase(good);
      for (const options of [good, bad, compressed]) {
        runOpenClawAgentWriteTransaction(
          (writer) => appendTranscriptEventsInTransaction(writer, options, fixture.events),
          options,
        );
        await waitForSessionTranscriptIndexReconcile(options);
      }
      runOpenClawAgentWriteTransaction(({ db }) => {
        db.prepare(
          "UPDATE transcript_events SET event_json = '{', event_zstd = NULL WHERE session_id = ? AND seq = 1",
        ).run(bad.sessionId);
      }, bad);
      runOpenClawAgentWriteTransaction(({ db }) => {
        const changed = db
          .prepare(
            "UPDATE transcript_events SET event_zstd = ? WHERE session_id = ? AND seq = 1 AND event_json IS NULL AND event_zstd IS NOT NULL",
          )
          .run(Buffer.from([0]), compressed.sessionId);
        expect(changed.changes).toBe(1);
      }, compressed);
      const badRows = database.db
        .prepare(
          "SELECT * FROM transcript_events WHERE session_id IN (?, ?) ORDER BY session_id, seq",
        )
        .all(bad.sessionId, compressed.sessionId);
      const result = await repairSessionLegacyWorkerPrompts({
        cfg,
        env: state.env,
        shouldRepair: true,
      });
      expect(result.failed).toBe(true);
      expect(result.warnings).toHaveLength(2);
      expect(result.foundSessions).toBe(1);
      expect(
        result.changes.some((line) => line.includes("Removed obsolete generated instructions")),
      ).toBe(true);
      expect(
        database.db
          .prepare(
            "SELECT * FROM transcript_events WHERE session_id IN (?, ?) ORDER BY session_id, seq",
          )
          .all(bad.sessionId, compressed.sessionId),
      ).toEqual(badRows);
      expect(
        JSON.parse(readTranscriptEventRows(database, good.sessionId).at(-1)!.eventJson).data,
      ).toEqual({
        ...fixture.checkpoint,
        restart: false,
        renderedPrefix: fixture.checkpoint.prefix,
      });
    },
  );
});
