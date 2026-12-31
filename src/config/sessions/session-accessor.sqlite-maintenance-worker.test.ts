import { AsyncLocalStorage } from "node:async_hooks";
import { statSync, symlinkSync } from "node:fs";
import path from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readSessionArchiveText } from "../../../test/helpers/session-archive.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import * as mcpCleanup from "../../agents/agent-bundle-mcp-manager-cleanup.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import * as workerCpu from "../../infra/worker-cpu.js";
import * as logging from "../../logging/logger.js";
import {
  beginSessionEffect,
  runSessionMutation,
} from "../../sessions/session-controller.lifecycle.js";
import {
  onSessionIdentityMutation,
  type SessionIdentityMutation,
} from "../../sessions/session-lifecycle-events.js";
import { sessionChanges, type SessionRowChange } from "../../sessions/session-row-changes.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  openOpenClawAgentDatabase,
  resolveOpenClawAgentSqlitePath,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import * as databaseExecution from "../../state/openclaw-agent-execution.js";
import { observeMainThreadFs } from "../../test-utils/main-thread-fs-spies.test-support.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
  withOpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { drainSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { loadSessionEntry, replaceSessionEntrySync } from "./session-accessor.js";
import type { SqliteSessionReclamationDiagnostics } from "./session-accessor.sqlite-contract.js";
import * as deletion from "./session-accessor.sqlite-deletion.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { patchSessionEntryCore } from "./session-accessor.sqlite-entry.js";
import type {
  SessionEntryMaintenancePlan,
  SessionEntryMaintenanceResult,
} from "./session-accessor.sqlite-lifecycle-types.js";
import { observeSessionMaintenanceCompletion } from "./session-accessor.sqlite-maintenance-completion.test-support.js";
import * as maintenanceKick from "./session-accessor.sqlite-maintenance-kick.js";
import { registerSessionMaintenancePreparationTests } from "./session-accessor.sqlite-maintenance-preparation.test-support.js";
import { registerSessionMaintenanceProtectionTests } from "./session-accessor.sqlite-maintenance-protection.test-support.js";
import * as maintenance from "./session-accessor.sqlite-maintenance.js";
import {
  maintenanceFixture,
  maintenancePolicy,
  observeSessionMaintenancePlanningWorker,
} from "./session-accessor.sqlite-maintenance.test-support.js";
import * as reclamationRun from "./session-accessor.sqlite-reclamation-run.js";
import * as reclamation from "./session-accessor.sqlite-reclamation.js";
import { replaceTranscriptEventsSync } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { readRetainedSessionColdFiles } from "./session-cold-storage-reset-files.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import { runSessionColdStorageMaintenance } from "./session-cold-storage.js";
import {
  maintenanceConfig as coldStorageConfig,
  setTranscriptActivity,
} from "./session-cold-storage.test-support.js";
import { registerSessionMaintenancePreserveKeysProvider } from "./store-maintenance-preserve.js";

afterEach(() => vi.restoreAllMocks());

function cleanup(...callbacks: Array<() => void>) {
  return { [Symbol.dispose]: () => callbacks.forEach((callback) => callback()) };
}

function withMaintenanceFixture(
  run: (fixture: ReturnType<typeof maintenanceFixture>) => Promise<void>,
) {
  return withOpenClawTestState({ scenario: "minimal" }, (state) => run(maintenanceFixture(state)));
}

function observeMaintenance(
  accept: (result: SessionEntryMaintenancePlan | SessionEntryMaintenanceResult) => boolean = () =>
    true,
) {
  return observeSessionMaintenanceCompletion(resolveOpenClawAgentSqlitePath({ agentId: "main" }), {
    accept,
  });
}

async function maintain(
  target: Parameters<typeof patchSessionEntryCore>[0],
  label: string,
  maintenanceConfig: NonNullable<Parameters<typeof patchSessionEntryCore>[2]>["maintenanceConfig"],
  options: NonNullable<Parameters<typeof patchSessionEntryCore>[2]> = {},
  accept?: Parameters<typeof observeMaintenance>[0],
) {
  const completed = observeMaintenance(accept);
  await patchSessionEntryCore(target, () => ({ label }), { maintenanceConfig, ...options });
  return completed;
}

it("reclaims expired sessions when writes reach the same database through two directories", async ({
  signal,
}) => {
  await withMaintenanceFixture(async ({ state, seed, databaseOptions }) => {
    const first = seed("agent:main:first", "first");
    const second = seed("agent:main:second", "second");
    const locked = seed("agent:main:locked", "locked", 1);
    const keys = Array.from(
      { length: 70 },
      (_, i) => `agent:main:expired-${String(i).padStart(2, "0")}`,
    );
    runOpenClawAgentWriteTransaction((database) => {
      for (const sessionKey of keys) {
        writeSessionEntry(database, sessionKey, { sessionId: sessionKey.slice(11), updatedAt: 1 });
      }
    }, databaseOptions);
    first.storePath = resolveOpenClawAgentSqlitePath(databaseOptions);
    const alias = path.join(state.root, "alias");
    symlinkSync(path.dirname(first.storePath), alias, "junction");
    second.storePath = path.join(alias, path.basename(first.storePath));
    const real = statSync(first.storePath, { bigint: true });
    const linked = statSync(second.storePath, { bigint: true });
    expect([real.dev, real.ino]).toEqual([linked.dev, linked.ino]);
    const protection = await beginSessionEffect({
      scope: second.storePath,
      identities: [locked.sessionKey, "locked"],
    });
    const logger = logging.getChildLogger({ subsystem: "session-sqlite" });
    vi.spyOn(logging, "getChildLogger").mockReturnValue(logger);
    const warn = vi.spyOn(logger, "warn");
    const releases = vi.spyOn(maintenance, "releaseSessionEntryMaintenanceExecution");
    const captures = vi.spyOn(databaseExecution, "captureOpenClawAgentDatabaseExecutionAsync");
    const settled = createDeferredCore();
    const options = { workerGuard: {}, maintenanceConfig: maintenancePolicy("7d") };
    let aliasWritten = false;
    observeSessionMaintenancePlanningWorker({
      async afterPrepare() {
        if (!aliasWritten) {
          aliasWritten = true;
          await patchSessionEntryCore(second, () => ({ label: "alias write" }), options);
          const beforeImmediate = captures.mock.calls.length;
          await yieldToEventLoop();
          if (
            captures.mock.calls
              .slice(beforeImmediate)
              .some(([o, c]) => o.path === second.storePath && c?.expectedIdentity)
          ) {
            await racePromiseWithAbortSignal(settled.promise, signal);
          }
        }
      },
      afterExecute: () => settled.resolve(),
    });
    try {
      await patchSessionEntryCore(first, () => ({ label: "direct write" }), options);
      const archived = () =>
        keys.filter(
          (sessionKey) =>
            loadSessionEntry({ storePath: first.storePath, sessionKey })?.archiveReason ===
            "age-retention",
        ).length;
      const failures = () =>
        warn.mock.calls.filter(
          ([message]) => message === "SQLite automatic session maintenance failed",
        );
      await vi.waitFor(
        () => {
          expect(releases.mock.calls.some(([pathname]) => pathname === first.storePath)).toBe(true);
          if (failures().length === 0) {
            expect(
              loadSessionEntry({ storePath: first.storePath, sessionKey: keys[keys.length - 1]! })
                ?.archiveReason,
            ).toBe("age-retention");
          }
        },
        { timeout: 30_000 },
      );
      expect(failures()).toEqual([]);
      expect(archived()).toBe(keys.length);
      expect(loadSessionEntry(locked)).toMatchObject({ sessionId: "locked" });
      expect(loadSessionEntry(locked)?.archivedAt).toBeUndefined();
      expect(loadSessionEntry(first)?.label).toBe("direct write");
      expect(loadSessionEntry(second)?.label).toBe("alias write");
    } finally {
      protection.release();
      settled.resolve();
    }
  });
}, 60_000);

it.for(["cold", "warm-cap", "removal"] as const)(
  "runs automatic maintenance row planning off-thread (%s)",
  async (scenario, { signal }) => {
    const remove = scenario === "removal" || scenario === "warm-cap";
    await withMaintenanceFixture(async ({ state, scope, seed }) => {
      const active = seed("agent:main:maintenance-worker-active", "active");
      let databasePath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
      const stale = scope("agent:main:subagent:maintenance-worker-stale");
      const locked = scope("agent:main:maintenance-worker-locked");
      const protectedEntry = scope("agent:main:maintenance-worker-protected");
      const staleEvent = { type: "session", id: "stale", content: "synthetic maintenance archive" };
      const seedStale = (updatedAt: number) => {
        replaceSessionEntrySync(stale, { sessionId: "stale", updatedAt });
        replaceTranscriptEventsSync({ ...stale, sessionId: "stale" }, [staleEvent]);
      };
      if (scenario === "removal") {
        seedStale(1);
        const alias = path.join(state.root, "agent-alias");
        symlinkSync(path.dirname(databasePath), alias, "junction");
        databasePath = path.join(alias, path.basename(databasePath));
        active.storePath = databasePath;
      }
      const policy = maintenancePolicy("1h", { maxEntries: scenario === "warm-cap" ? 3 : 100 });
      if (scenario === "warm-cap") {
        await maintain(active, "warm", policy, { workerGuard: {} });
        vi.restoreAllMocks();
        seed(locked.sessionKey, "locked", Date.now() - 3, { modelSelectionLocked: true });
        seed(protectedEntry.sessionKey, "protected", Date.now() - 2);
        seedStale(Date.now() - 1);
      }
      const planningPhases: string[] = [];
      const workerThreadIds: number[] = [];
      const writeOutcomes: { kind: "committed" | "not-committed"; admitted: boolean }[] = [];
      let writeAdmitted = false;
      let foregroundProgressed = false;
      observeSessionMaintenancePlanningWorker({
        async afterPrepare() {
          planningPhases.push("prepared");
          if (scenario === "warm-cap" && !foregroundProgressed) {
            await racePromiseWithAbortSignal(
              patchSessionEntryCore(active, () => ({ label: "foreground progressed" }), {
                skipMaintenance: true,
                workerGuard: {},
              }),
              signal,
            );
            foregroundProgressed = true;
          }
        },
        beforeExecute: () => planningPhases.push("planning"),
        beforeAdmission: (request) => {
          writeAdmitted ||= request.stage === "transaction";
        },
        afterExecute: (result) => {
          workerThreadIds.push(result.workerThreadId);
          writeOutcomes.push({ kind: result.kind, admitted: writeAdmitted });
        },
      });
      const spawned = vi.spyOn(workerCpu, "createCpuTrackedWorker");
      const completed = observeSessionMaintenanceCompletion(databasePath);
      const observation = new AsyncLocalStorage<boolean>();
      const kick = maintenanceKick.kickSessionEntryMaintenanceAfterWrite;
      vi.spyOn(maintenanceKick, "kickSessionEntryMaintenanceAfterWrite").mockImplementation(
        (request) => observation.run(true, () => kick(request)),
      );
      const parentSql: string[] = [];
      const sql = observeHostDataSql((query) => {
        if (observation.getStore()) {
          parentSql.push(query);
        }
      });
      const unregister = registerSessionMaintenancePreserveKeysProvider(async () => ({
        capture: () => (scenario === "warm-cap" ? [protectedEntry.sessionKey] : []),
        dispose() {},
      }));
      using filesystem = observeMainThreadFs();
      let result: Awaited<typeof completed>;
      try {
        await patchSessionEntryCore(active, () => ({ label: "updated" }), {
          maintenanceConfig: policy,
          workerGuard: {},
        });
        result = await racePromiseWithAbortSignal(completed, signal);
      } finally {
        unregister();
        sql.restore();
      }
      expect(
        parentSql.filter((query) =>
          /(?:from|update|into) "(?:session_nodes|session_transcript_archives)"/iu.test(query),
        ),
      ).toEqual([]);
      if (!remove) {
        expect(parentSql).toEqual([]);
      }
      expect(planningPhases).toEqual(remove ? ["prepared", "planning"] : ["prepared"]);
      expect(workerThreadIds[0]).toBeGreaterThan(0);
      expect(writeOutcomes).toEqual([
        { kind: remove ? "committed" : "not-committed", admitted: remove },
      ]);
      const expectedLabel = scenario === "warm-cap" ? "foreground progressed" : "updated";
      expect(loadSessionEntry(active)?.label).toBe(expectedLabel);
      if (scenario === "warm-cap") {
        expect(foregroundProgressed).toBe(true);
        expect(loadSessionEntry(locked)?.sessionId).toBe("locked");
        expect(loadSessionEntry(protectedEntry)?.sessionId).toBe("protected");
      }
      if (remove) {
        if (!("archivedTranscripts" in result)) {
          throw new Error("Session removals did not complete maintenance finalization");
        }
        expect(scenario === "warm-cap" ? result.capped : result.pruned).toBe(1);
        expect(loadSessionEntry(stale)).toBeUndefined();
        expect(result.archivedTranscripts).toHaveLength(1);
        const archived = readSessionArchiveText(result.archivedTranscripts[0]!.archivedPath);
        expect(archived.trim()).toBe(JSON.stringify(staleEvent));
        const archiveStarts = spawned.mock.calls.filter(([, options]) => {
          const data: unknown = options?.workerData;
          return isRecord(data) && data.operation === "materialize";
        });
        expect(archiveStarts).toHaveLength(0);
      }
      const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
      await closeOpenClawAgentDatabaseByPathAsync(database.path);
      expect(loadSessionEntry(active)?.label).toBe(expectedLabel);
      if (remove) {
        expect(loadSessionEntry(stale)).toBeUndefined();
      }
      const maintenanceFilesystemCalls = filesystem.stacks().filter(({ stack }) => {
        const owner = stack
          .replaceAll("\\", "/")
          .split("\n")
          .find(
            (frame) =>
              frame.includes("/src/") &&
              !/\/(?:sqlite-worker-identity|main-thread-fs-spies\.test-support)\.[cm]?[jt]s:/u.test(
                frame,
              ),
          );
        return /\/session-accessor\.sqlite-(?:maintenance-kick|reclamation-run)\.[cm]?[jt]s:/u.test(
          owner ?? "",
        );
      });
      expect(maintenanceFilesystemCalls).toEqual([]);
    });
  },
);

describe("automatic worker planning protections", () => {
  let state: OpenClawTestState;

  beforeAll(async () => {
    state = await createOpenClawTestState({ scenario: "minimal" });
  });

  afterEach(async () => {
    await drainSessionStateForTest({ stateDir: state.stateDir, rootPath: state.root });
  });

  afterAll(async () => {
    await state.cleanup();
  });

  it.each([
    "registry",
    "resume-marker",
    "provider",
    "work-key",
    "work-id",
    "lifecycle-key",
    "lifecycle-id",
    "ancestor",
  ] as const)("preserves %s protection through automatic worker planning", async (protection) => {
    const { storePath, seed, scope } = maintenanceFixture(state);
    const active = seed(
      `agent:main:maintenance-protection-active-${protection}`,
      `active-${protection}`,
    );
    const protectedKey =
      protection === "resume-marker"
        ? `agent:main:hook:maintenance-protected-${protection}`
        : `agent:main:subagent:maintenance-protected-${protection}`;
    const protectedId = `maintenance-protected-id-${protection}`;
    const aliasKey = `agent:main:subagent:maintenance-protected-alias-${protection}`;
    const sibling = `agent:main:subagent:maintenance-unprotected-${protection}`;
    seed(protectedKey, protectedId, 1);
    if (protection === "resume-marker") {
      seed(protectedKey, protectedId, 1, { resumeAfterRestart: {} });
    }
    if (protection.endsWith("-id")) {
      seed(aliasKey, protectedId, 1);
    }
    seed(sibling, `unprotected-${protection}`, 1);
    const run = async () => {
      const completed = observeMaintenance();
      await patchSessionEntryCore(
        active,
        () => ({
          label: "protected",
          ...(protection === "ancestor" ? { parentSessionKey: protectedKey } : {}),
        }),
        {
          maintenanceConfig: maintenancePolicy(),
        },
      );
      await completed;
      expect(loadSessionEntry(scope(protectedKey))?.sessionId).toBe(protectedId);
      expect(loadSessionEntry(scope(sibling))).toBeUndefined();
      if (protection.endsWith("-id")) {
        expect(loadSessionEntry(scope(aliasKey))?.sessionId).toBe(protectedId);
      }
    };
    if (protection.startsWith("lifecycle")) {
      await runSessionMutation({
        scope: storePath,
        identities: [protection.endsWith("-key") ? protectedKey : protectedId],
        run,
      });
      return;
    }
    let release = () => {};
    if (protection === "provider") {
      let reverse = false;
      release = registerSessionMaintenancePreserveKeysProvider(async () => ({
        capture: () => {
          reverse = !reverse;
          const keys = [protectedKey.toUpperCase(), active.sessionKey];
          return reverse ? keys.toReversed() : keys;
        },
        dispose() {},
      }));
    } else if (protection === "registry") {
      registerAgentRunContext("maintenance-live-run", {
        agentId: "main",
        sessionKey: protectedKey,
        sessionId: protectedId,
        projectSessionActive: true,
      });
      release = () => clearAgentRunContext("maintenance-live-run");
    } else if (protection.startsWith("work")) {
      const lease = await beginSessionEffect({
        scope: storePath,
        identities: [protection.endsWith("-key") ? protectedKey : protectedId],
        assertAllowed: () => {},
      });
      release = () => lease.release();
    }
    using _ = cleanup(release);
    await run();
  });
});

it("rolls back archive metadata when a run registers at planning commit", async () => {
  await withMaintenanceFixture(async ({ seed, scope }) => {
    const active = seed("agent:main:maintenance-live-protection", "active");
    const protectedKey = "agent:main:maintenance-newly-protected";
    const staleKey = "agent:main:maintenance-still-stale";
    seed(protectedKey, "protected", 1);
    seed(staleKey, "stale", 1);
    let protectedNow = false;
    observeSessionMaintenancePlanningWorker({
      beforeAdmission(request) {
        const facts = request.facts;
        if (
          request.stage === "commit" &&
          isRecord(facts) &&
          isRecord(facts.publication) &&
          Array.isArray(facts.publication.changedKeys) &&
          facts.publication.changedKeys.includes(protectedKey)
        ) {
          protectedNow = true;
          registerAgentRunContext("maintenance-live-run", {
            agentId: "main",
            sessionKey: protectedKey,
            projectSessionActive: true,
          });
        }
      },
    });
    using _ = cleanup(() => clearAgentRunContext("maintenance-live-run"));
    await maintain(active, "updated", maintenancePolicy());
    expect(protectedNow).toBe(true);
    expect(loadSessionEntry(scope(protectedKey))?.archivedAt).toBeUndefined();
    expect(loadSessionEntry(scope(staleKey))?.archivedAt).toEqual(expect.any(Number));
  });
});

it.each([
  { mutation: "backdate", boundary: "before-authorization" },
  { mutation: "restore", boundary: "after-result" },
  { mutation: "backdate", boundary: "cold-after-result" },
] as const)(
  "keeps $mutation authority at $boundary across real Worker planning",
  async ({ mutation, boundary }) => {
    await withMaintenanceFixture(async ({ seed }) => {
      const policy = maintenancePolicy("1s", { maxEntries: 1, preserveRecent: "1h" });
      seed("agent:main:age-worker-pressure", "pressure");
      const active = seed("agent:main:age-worker-active", "active");
      const victim = seed(
        "agent:main:age-worker-victim",
        "victim",
        mutation === "restore" ? 1 : Date.now(),
        mutation === "restore" ? { archivedAt: 2, archiveReason: "age-retention" } : {},
      );
      const warm = boundary !== "cold-after-result";
      let warmWorkerThreadId: number | undefined;
      if (warm) {
        const reclaim = reclamationRun.runSqliteSessionReclamation;
        vi.spyOn(reclamationRun, "runSqliteSessionReclamation").mockImplementation(
          async (params) => {
            const result = await reclaim(params);
            if (result.kind === "maintenance-plan") {
              warmWorkerThreadId = params.diagnostics?.workerThreadId;
            }
            return result;
          },
        );
        await maintain(active, "warm", policy, { workerGuard: {} });
        expect(warmWorkerThreadId).toBeGreaterThan(0);
        vi.restoreAllMocks();
      }
      let changed = false;
      const mutate = () => {
        changed = true;
        replaceSessionEntrySync(victim, { sessionId: "victim", updatedAt: 1 });
      };
      const workerThreadIds: number[] = [];
      observeSessionMaintenancePlanningWorker({
        afterPrepare() {
          if (boundary === "before-authorization" && !changed) {
            mutate();
          }
        },
        afterExecute(result) {
          workerThreadIds.push(result.workerThreadId);
          if (boundary !== "before-authorization" && result.kind === "not-committed" && !changed) {
            mutate();
          }
        },
      });
      await maintain(
        active,
        "change during planning",
        policy,
        { workerGuard: {} },
        (result) => result.archived === 1,
      );
      expect(changed).toBe(true);
      expect(workerThreadIds[0]).toBeGreaterThan(0);
      expect(new Set(workerThreadIds).size).toBe(1);
      if (warm) {
        expect(workerThreadIds[0]).toBe(warmWorkerThreadId);
      }
      if (boundary !== "before-authorization") {
        expect(workerThreadIds.length).toBeGreaterThanOrEqual(2);
      }
      expect(loadSessionEntry(victim)).toMatchObject({
        archivedAt: expect.any(Number),
        archiveReason: "age-retention",
      });
    });
  },
);

it("retains a managed backdate during synchronous maintenance publication reentry", async () => {
  await withMaintenanceFixture(async ({ state, seed }) => {
    const active = seed("agent:main:age-publication-active", "active");
    const victim = seed("agent:main:age-publication-victim", "victim");
    const stale = seed("agent:main:age-publication-stale", "stale", 1);
    const policy = maintenancePolicy("1d");
    const databasePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
    let reentered = false;
    const observed: Array<{ before: number | undefined; after: number | undefined }> = [];
    const unsubscribe = sessionChanges.subscribe((change) => {
      if (
        reentered ||
        !("sessionKey" in change) ||
        change.sessionKey !== stale.sessionKey ||
        change.storePath !== databasePath
      ) {
        return;
      }
      reentered = true;
      const before = loadSessionEntry(victim)?.archivedAt;
      replaceSessionEntrySync(victim, { sessionId: "victim", updatedAt: 1 });
      observed.push({ before, after: loadSessionEntry(victim)?.updatedAt });
    });
    using _ = cleanup(unsubscribe);
    await maintain(
      active,
      "publish",
      policy,
      {},
      (result) => result.archived === 1 && loadSessionEntry(victim)?.archivedAt !== undefined,
    );
    expect(observed).toEqual([{ before: undefined, after: 1 }]);
    expect(loadSessionEntry(victim)?.archivedAt).toEqual(expect.any(Number));
    expect(loadSessionEntry(stale)?.archivedAt).toEqual(expect.any(Number));
  });
});

it("publishes exact archived keys without worktrees after Worker planning", async () => {
  await withMaintenanceFixture(async ({ seed, databaseOptions, plan }) => {
    const active = seed("agent:main:keyed-active", "active");
    const stale = seed("agent:main:keyed-stale", "stale", 1);
    const database = openOpenClawAgentDatabase(databaseOptions);
    const published: SessionRowChange[] = [];
    const unsubscribe = sessionChanges.subscribe((change) => published.push(change));
    const diagnostics = {};
    try {
      const result = await reclamationRun.runSqliteSessionReclamation({
        diagnostics,
        plan: plan(active.sessionKey, maintenancePolicy()),
      });
      expect(diagnostics).toMatchObject({ workerThreadId: expect.any(Number) });
      expect(result).toMatchObject({
        kind: "maintenance-plan",
        value: {
          archived: 1,
          archivedEntries: [{ sessionKey: stale.sessionKey, sessionId: "stale" }],
          entryRemovals: [],
        },
      });
      expect(published).toEqual([
        {
          agentId: "main",
          storePath: database.path,
          sessionKey: stale.sessionKey,
          scope: "session-entry",
        },
      ]);
      expect(loadSessionEntry(stale)).toMatchObject({ archivedAt: expect.any(Number) });
      expect(loadSessionEntry(stale)?.worktree).toBeUndefined();
      expect(loadSessionEntry(active)?.archivedAt).toBeUndefined();
    } finally {
      unsubscribe();
    }
  });
});

it("publishes only committed removal keys after Worker finalization", async () => {
  await withMaintenanceFixture(async ({ seed, databaseOptions }) => {
    const removed = seed("agent:main:keyed-removed", "removed", 1);
    const changed = seed("agent:main:keyed-changed", "changed", 1);
    const database = openOpenClawAgentDatabase(databaseOptions);
    const entries = [
      { sessionKey: removed.sessionKey, expectedEntry: loadSessionEntry(removed) },
      { sessionKey: changed.sessionKey, expectedEntry: loadSessionEntry(changed) },
    ];
    const plan = reclamation.createSessionMaintenanceFinalizationOperation({
      agentId: "main",
      databaseOptions,
      entries,
      materializedPlans: [],
    });
    replaceSessionEntrySync(changed, {
      sessionId: "changed",
      updatedAt: 1,
      label: "changed after planning",
    });
    const published: SessionRowChange[] = [];
    const unsubscribe = sessionChanges.subscribe((change) => published.push(change));
    const identities: SessionIdentityMutation[] = [];
    const unsubscribeIdentities = onSessionIdentityMutation((change) => identities.push(change));
    // oxlint-disable-next-line typescript/unbound-method
    const postMessage = Worker.prototype.postMessage;
    let mutated = false;
    const dispatch = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
      this: Worker,
      ...args
    ) {
      const result = postMessage.apply(this, args);
      const message: unknown = args[0];
      if (
        isRecord(message) &&
        message.type === "reclaim" &&
        isRecord(message.plan) &&
        message.plan.kind === "maintenance-finalize" &&
        isRecord(message.plan.databaseOptions) &&
        message.plan.databaseOptions.path === database.path
      ) {
        entries[0]!.sessionKey = "agent:main:mutated-after-dispatch";
        entries[0]!.expectedEntry!.sessionId = "mutated-after-dispatch";
        entries.reverse();
        mutated = true;
      }
      return result;
    });
    const diagnostics = {};
    try {
      const result = await reclamationRun.runSqliteSessionReclamation({
        diagnostics,
        plan,
      });
      expect(diagnostics).toMatchObject({ workerThreadId: expect.any(Number) });
      expect(mutated).toBe(true);
      expect(result).toMatchObject({
        kind: "maintenance-finalize",
        value: { committedEntryIndices: [0] },
      });
      expect(published).toEqual([
        { agentId: "main", storePath: database.path, sessionKey: removed.sessionKey },
      ]);
      expect(identities).toEqual([
        expect.objectContaining({
          kind: "delete",
          agentId: "main",
          previous: { sessionId: "removed", sessionKeys: [removed.sessionKey] },
        }),
      ]);
      expect(loadSessionEntry(removed)).toBeUndefined();
      expect(loadSessionEntry(changed)?.label).toBe("changed after planning");
    } finally {
      dispatch.mockRestore();
      unsubscribeIdentities();
      unsubscribe();
    }
  });
});

it("retires the committed MCP generation after a deletion companion rejects", async () => {
  await withMaintenanceFixture(async ({ seed, databaseOptions }) => {
    const removed = seed("agent:main:postcommit-mcp", "postcommit-mcp", 1);
    const database = openOpenClawAgentDatabase(databaseOptions);
    const source = readOpenClawAgentDatabaseIdentity(database);
    let companionReleased = false;
    let drainedAfterCompanion = false;
    const retire = vi.fn(async () => {
      drainedAfterCompanion = companionReleased;
    });
    vi.spyOn(mcpCleanup, "captureSessionMaintenanceMcpRuntimes").mockReturnValue({
      sessionIds: ["postcommit-mcp"],
      retire,
    });
    const original = deletion.withSqliteSessionDeletions;
    const companion = vi
      .spyOn(deletion, "withSqliteSessionDeletions")
      .mockImplementation(async (...args) => {
        await original(...args);
        companionReleased = true;
        throw new Error("companion failed after committed deletion");
      });
    await maintenance.finalizeSessionEntryMaintenancePlansAfterWriterReleaseBestEffort(
      { ...databaseOptions, path: database.path },
      [
        {
          archived: 0,
          capArchived: 0,
          capped: 0,
          pruned: 0,
          modelRunPruned: 0,
          archivedEntries: [],
          stateDeletePlans: [],
          entryRemovals: [
            { sessionKey: removed.sessionKey, expectedEntry: loadSessionEntry(removed) },
          ],
        },
      ],
    );
    expect(companion).toHaveBeenCalledOnce();
    expect(drainedAfterCompanion).toBe(true);
    expect(retire).toHaveBeenCalledExactlyOnceWith(["postcommit-mcp"], {
      agentId: "main",
      databaseIdentity: source.identity,
      databaseBirthtime: source.birthtime,
    });
    expect(loadSessionEntry(removed)).toBeUndefined();
  });
});

it("preserves committed statistics and Worker reuse after a retired predicate", async () => {
  await withMaintenanceFixture(async ({ seed, databaseOptions }) => {
    seed("agent:main:statistics-first", "first");
    const database = openOpenClawAgentDatabase(databaseOptions);
    database.db.exec("ANALYZE; PRAGMA analysis_limit = 37;");
    const readStatistics = () =>
      database.db
        .prepare("SELECT stat FROM sqlite_stat1 WHERE idx = ?")
        .get("idx_agent_session_nodes_updated_at");
    const readWindowStatistics = () =>
      database.db
        .prepare("SELECT stat FROM sqlite_stat1 WHERE idx = ?")
        .get("idx_agent_session_windows_updated_at");
    const readTranscriptStatistics = () =>
      database.db.prepare("SELECT stat FROM sqlite_stat1 WHERE tbl = ?").get("transcript_events");
    expect(readStatistics()).toEqual({ stat: expect.stringMatching(/^1\b/u) });
    expect(readWindowStatistics()).toEqual({ stat: expect.stringMatching(/^1\b/u) });
    expect(readTranscriptStatistics()).toBeUndefined();
    seed("agent:main:statistics-second", "second");
    database.db
      .prepare(
        "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)",
      )
      .run("second", 0, '{"type":"session","id":"second"}', Date.now());
    let current = true;
    const fault = new Error("synthetic post-commit retired predicate");
    const reload = vi.spyOn(database.db, "exec");
    const first: SqliteSessionReclamationDiagnostics = {};
    const result = await reclamationRun.runSqliteSessionReclamation({
      assertCommitAllowed: () => {
        if (!current) {
          throw fault;
        }
      },
      diagnostics: first,
      onWorkerResult: () => {
        current = false;
      },
      plan: reclamation.createSessionMaintenanceStatisticsOperation(databaseOptions),
    });
    expect(result).toEqual({ kind: "maintenance-statistics", value: true });
    expect(first.workerThreadId).toEqual(expect.any(Number));
    expect(readStatistics()).toEqual({ stat: expect.stringMatching(/^2\b/u) });
    expect(readWindowStatistics()).toEqual({ stat: expect.stringMatching(/^2\b/u) });
    expect(readTranscriptStatistics()).toBeUndefined();
    expect(reload.mock.calls).toEqual([]);
    expect(database.db.prepare("PRAGMA analysis_limit").get()).toEqual({ analysis_limit: 37 });
    reload.mockRestore();
    const second: SqliteSessionReclamationDiagnostics = {};
    await expect(
      reclamationRun.runSqliteSessionReclamation({
        diagnostics: second,
        plan: reclamation.createSessionMaintenanceStatisticsOperation(databaseOptions),
      }),
    ).resolves.toEqual({ kind: "maintenance-statistics", value: true });
    expect(second.workerThreadId).toBe(first.workerThreadId);
  });
});

it("invalidates the retained maintenance age when a worker commits a backdate", async () => {
  await withMaintenanceFixture(async ({ seed }) => {
    const active = seed("agent:main:age-recheck-active", "active");
    const managedVictim = seed("agent:main:age-recheck-managed", "managed");
    const policy = maintenancePolicy("1d");
    const observeDeadline = () => {
      const settled = createDeferredCore<number | undefined>();
      const reclaim = reclamationRun.runSqliteSessionReclamation;
      vi.spyOn(reclamationRun, "runSqliteSessionReclamation").mockImplementation(async (params) => {
        const result = await reclaim(params);
        if (result.kind === "maintenance-plan" || result.kind === "maintenance-age") {
          settled.resolve(result.nextAt);
        }
        return result;
      });
      return settled.promise;
    };
    const warmDeadline = observeDeadline();
    await maintain(active, "warm", policy);
    const initialDeadline = await warmDeadline;
    expect(initialDeadline).toEqual(expect.any(Number));
    expect(initialDeadline).toBeGreaterThan(Date.now());
    vi.restoreAllMocks();
    await patchSessionEntryCore(managedVictim, () => ({ sessionId: "managed", updatedAt: 1 }), {
      replaceEntry: true,
      workerGuard: {},
      skipMaintenance: true,
    });
    await maintain(active, "after managed backdate", policy, {}, (result) => result.archived === 1);
    expect(loadSessionEntry(managedVictim)?.archivedAt).toEqual(expect.any(Number));
    expect(loadSessionEntry(active)?.archivedAt).toBeUndefined();
  });
});

it("reclaims a stale synthetic session whose transcript is in cold storage", async () => {
  await withMaintenanceFixture(async ({ seed, scope, databaseOptions }) => {
    const active = seed("agent:main:cold-maintenance-active", "active");
    const stale = scope("agent:main:subagent:cold-maintenance-stale");
    replaceSessionEntrySync(stale, { sessionId: "cold-stale", updatedAt: 1 });
    replaceTranscriptEventsSync({ ...stale, sessionId: "cold-stale" }, [
      { type: "session", id: "cold-stale", content: "synthetic cold maintenance" },
    ]);
    setTranscriptActivity(databaseOptions, "cold-stale");
    await expect(
      runSessionColdStorageMaintenance({ config: coldStorageConfig(active.storePath) }),
    ).resolves.toMatchObject({ archivedTranscripts: 1 });
    const database = openOpenClawAgentDatabase(databaseOptions);
    const coldFile = readSessionColdTranscript(database.db, "cold-stale");
    expect(coldFile?.storage).toBe("file");

    await maintain(
      active,
      "updated",
      maintenancePolicy("1h"),
      {},
      (completed) => "archivedTranscripts" in completed,
    );

    expect(
      database.db
        .prepare("SELECT session_key FROM session_nodes WHERE session_key = ?")
        .all(stale.sessionKey),
    ).toEqual([]);
    expect(readSessionColdTranscript(database.db, "cold-stale")).toBeUndefined();
    expect(readRetainedSessionColdFiles(database)).toEqual([
      expect.objectContaining({ archive_name: coldFile?.archive_name }),
    ]);
  });
});

it("defers a busy session and its linked transcript cleanup without aborting later batches", async () => {
  await withMaintenanceFixture(async ({ storePath, seed, databaseOptions, plan }) => {
    const active = seed("agent:main:defer-active", "defer-active");
    const busySessionId = "defer-busy";
    const busy = seed("agent:main:cron:223360-busy", busySessionId, 1);
    const siblingSessionId = "defer-idle-sibling";
    const sibling = seed("agent:main:subagent:223360-idle-sibling", siblingSessionId, 1);
    replaceTranscriptEventsSync({ ...busy, sessionId: busySessionId }, [
      { type: "session", id: busySessionId, content: "busy transcript" },
    ]);
    replaceTranscriptEventsSync({ ...sibling, sessionId: siblingSessionId }, [
      { type: "session", id: siblingSessionId, content: "sibling transcript" },
    ]);
    const fillerIds = Array.from(
      { length: 64 },
      (_, index) => `defer-filler-${String(index).padStart(2, "0")}`,
    );
    const fillers = fillerIds.map((sessionId) =>
      seed(`agent:main:subagent:${sessionId}`, sessionId, 1),
    );
    const planned = await reclamationRun.runSqliteSessionReclamation({
      plan: plan(active.sessionKey, maintenancePolicy("1s", { maxEntries: 100 })),
    });
    expect(planned.kind).toBe("maintenance-plan");
    if (planned.kind !== "maintenance-plan") {
      throw new Error("Expected a maintenance plan");
    }
    const maintenancePlan = planned.value;
    expect(maintenancePlan.entryRemovals).toHaveLength(66);
    expect(maintenancePlan.entryRemovals[0]?.sessionKey).toBe(busy.sessionKey);
    expect(
      maintenancePlan.stateDeletePlans.some((deletePlan) => deletePlan.sessionId === busySessionId),
    ).toBe(true);
    const database = openOpenClawAgentDatabase(databaseOptions);
    const logger = logging.getChildLogger({ subsystem: "session-sqlite" });
    vi.spyOn(logging, "getChildLogger").mockReturnValue(logger);
    const info = vi.spyOn(logger, "info");
    const warn = vi.spyOn(logger, "warn");
    const deletions = vi.spyOn(deletion, "withSqliteSessionDeletions");
    const busyEffect = await beginSessionEffect({
      producer: "cron-session",
      scope: storePath,
      identities: [busy.sessionKey, busySessionId],
    });
    try {
      await maintenance.finalizeSessionEntryMaintenancePlansAfterWriterReleaseBestEffort(
        { ...databaseOptions, path: database.path },
        [maintenancePlan],
      );
    } finally {
      busyEffect.release();
    }
    const transcriptCount = (sessionId: string) =>
      database.db
        .prepare("SELECT COUNT(*) AS count FROM transcript_events WHERE session_id = ?")
        .get(sessionId);
    expect(loadSessionEntry(busy)).toMatchObject({ sessionId: busySessionId });
    expect(transcriptCount(busySessionId)).toEqual({ count: 1 });
    expect(loadSessionEntry(sibling)).toBeUndefined();
    expect(transcriptCount(siblingSessionId)).toEqual({ count: 0 });
    for (const filler of fillers) {
      expect(loadSessionEntry(filler)).toBeUndefined();
    }
    const deferredLogs = info.mock.calls.filter(
      ([message]) => message === "SQLite session maintenance deferred busy entries",
    );
    expect(deferredLogs).toHaveLength(1);
    expect(deferredLogs[0]?.[1]).toMatchObject({
      sessionKeys: [busy.sessionKey],
      sessionIds: expect.arrayContaining([busySessionId]),
      count: expect.any(Number),
    });
    expect(
      warn.mock.calls.filter(
        ([message]) => message === "SQLite session maintenance cleanup failed",
      ),
    ).toEqual([]);
    expect(deletions).toHaveBeenCalledTimes(3);
  });
}, 60_000);

it("counts deferred batch work items from the retained groups, not from the flat lists", async () => {
  await withMaintenanceFixture(async ({ storePath, seed, databaseOptions, plan }) => {
    const active = seed("agent:main:groups-active", "groups-active");
    const busySessionId = "groups-busy";
    const busy = seed("agent:main:cron:223360-groups-busy", busySessionId, 1);
    const siblingA = seed("agent:main:subagent:223360-groups-a", "groups-a", 1);
    const siblingB = seed("agent:main:subagent:223360-groups-b", "groups-b", 1);
    replaceTranscriptEventsSync({ ...busy, sessionId: busySessionId }, [
      { type: "session", id: busySessionId, content: "busy transcript" },
    ]);
    const database = openOpenClawAgentDatabase(databaseOptions);
    const logger = logging.getChildLogger({ subsystem: "session-sqlite" });
    vi.spyOn(logging, "getChildLogger").mockReturnValue(logger);
    const info = vi.spyOn(logger, "info");
    const planned = await reclamationRun.runSqliteSessionReclamation({
      plan: plan(active.sessionKey, maintenancePolicy("1s", { maxEntries: 100 })),
    });
    expect(planned.kind).toBe("maintenance-plan");
    if (planned.kind !== "maintenance-plan") {
      throw new Error("Expected a maintenance plan");
    }
    const maintenancePlan = planned.value;
    const busyEffect = await beginSessionEffect({
      producer: "cron-session",
      scope: storePath,
      identities: [busy.sessionKey, busySessionId],
    });
    try {
      await maintenance.finalizeSessionEntryMaintenancePlansAfterWriterReleaseBestEffort(
        { ...databaseOptions, path: database.path },
        [maintenancePlan],
      );
    } finally {
      busyEffect.release();
    }
    const deferredLogs = info.mock.calls.filter(
      ([message]) => message === "SQLite session maintenance deferred busy entries",
    );
    expect(deferredLogs).toHaveLength(1);
    const payload = deferredLogs[0]?.[1] as
      | { count?: number; entryCount?: number; stateDeletePlanCount?: number }
      | undefined;
    // Der aufgeschobene Anteil wird gemeldet; der Rest muss weiterlaufen.
    expect(payload?.entryCount).toBeGreaterThan(0);
    expect(payload?.stateDeletePlanCount).toBeGreaterThan(0);
    // Die Geschwister werden trotz des Aufschubs abgearbeitet.
    expect(loadSessionEntry(siblingA)).toBeUndefined();
    expect(loadSessionEntry(siblingB)).toBeUndefined();
    // Der Aufgeschobene selbst bleibt unangetastet.
    expect(loadSessionEntry(busy)).toMatchObject({ sessionId: busySessionId });
    const transcriptCount = database.db
      .prepare("SELECT COUNT(*) AS count FROM transcript_events WHERE session_id = ?")
      .get(busySessionId);
    expect(transcriptCount).toEqual({ count: 1 });
  });
}, 60_000);

it("derives the remaining work items from the retained groups, not from the flat lists", () => {
  // Gruppe A: zwei Entrags-Entfernungen, die eine State-ID teilen -> 2 Einheiten.
  // Gruppe B: eine Entfernung, zwei State-IDs -> 2 Einheiten.
  // buildSessionMaintenanceBatches summiert die group.workItems: zusammen 4.
  // Das flache Maximum ueber die Listen liefert 3 und unterzaehlt.
  const removal = (sessionKey: string, sessionIds: string[]) =>
    ({
      sessionKey,
      expectedEntry: { sessionId: sessionIds[0] ?? sessionKey, sessionKey },
    }) as unknown as SessionEntryMaintenancePlan["entryRemovals"][number];
  const statePlan = (sessionId: string) =>
    ({
      sessionId,
      snapshot: { sessionKey: sessionId },
    }) as unknown as SessionEntryMaintenancePlan["stateDeletePlans"][number];

  const groupA = {
    archiveBytes: 0,
    entryRemovals: [removal("group-a-1", ["shared-state"]), removal("group-a-2", ["shared-state"])],
    stateDeletePlans: [statePlan("shared-state")],
    workItems: 2,
  };
  const groupB = {
    archiveBytes: 0,
    entryRemovals: [removal("group-b-1", ["state-b-1"])],
    stateDeletePlans: [statePlan("state-b-1"), statePlan("state-b-2")],
    workItems: 2,
  };
  const busyGroup = {
    archiveBytes: 0,
    entryRemovals: [removal("busy-1", ["busy-state"])],
    stateDeletePlans: [statePlan("busy-state")],
    workItems: 1,
  };

  const batch = {
    archiveBytes: 0,
    entryRemovals: [...groupA.entryRemovals, ...groupB.entryRemovals, ...busyGroup.entryRemovals],
    stateDeletePlans: [
      ...groupA.stateDeletePlans,
      ...groupB.stateDeletePlans,
      ...busyGroup.stateDeletePlans,
    ],
    workItems: 5,
    groups: [groupA, groupB, busyGroup],
  } as unknown as Parameters<typeof maintenance.deferCompetingSessionBatchWork>[0];

  const deferred = maintenance.deferCompetingSessionBatchWork(batch, {
    sessionKey: "busy-1",
    sessionId: "busy-state",
  } as unknown as Parameters<typeof maintenance.deferCompetingSessionBatchWork>[1]);

  // Die busy-Gruppe wandert komplett in den Aufschub.
  expect(deferred.remaining.groups.map((group) => group.workItems)).toEqual([2, 2]);
  // Die Rest-Arbeit wird als SUMME der Gruppen-WorkItems gezaehlt (2 + 2 = 4),
  // nicht als flaches Maximum ueber die Listen (3).
  expect(deferred.remaining.workItems).toBe(4);
  // Kontrolle: die flache Formel waere kleiner.
  const flatMaximum = Math.max(
    deferred.remaining.entryRemovals.length,
    new Set(deferred.remaining.stateDeletePlans.map((plan) => plan.sessionId)).size,
  );
  expect(flatMaximum).toBe(3);
  expect(deferred.remaining.workItems).toBeGreaterThan(flatMaximum);
});

it("defers a busy session when competing work starts at the deletion commit recheck", async () => {
  await withMaintenanceFixture(async ({ storePath, seed, databaseOptions, plan }) => {
    const active = seed("agent:main:recheck-active", "recheck-active");
    const busySessionId = "recheck-busy";
    const busy = seed("agent:main:cron:223360-recheck-busy", busySessionId, 1);
    const siblingSessionId = "recheck-sibling";
    const sibling = seed("agent:main:subagent:223360-recheck-sibling", siblingSessionId, 1);
    replaceTranscriptEventsSync({ ...busy, sessionId: busySessionId }, [
      { type: "session", id: busySessionId, content: "busy transcript" },
    ]);
    const planned = await reclamationRun.runSqliteSessionReclamation({
      plan: plan(active.sessionKey, maintenancePolicy("1s", { maxEntries: 100 })),
    });
    expect(planned.kind).toBe("maintenance-plan");
    if (planned.kind !== "maintenance-plan") {
      throw new Error("Expected a maintenance plan");
    }
    const maintenancePlan = planned.value;
    const database = openOpenClawAgentDatabase(databaseOptions);
    const logger = logging.getChildLogger({ subsystem: "session-sqlite" });
    vi.spyOn(logging, "getChildLogger").mockReturnValue(logger);
    const info = vi.spyOn(logger, "info");
    const warn = vi.spyOn(logger, "warn");
    const originalReclamation = reclamationRun.runSqliteSessionReclamation;
    let busyEffect: Awaited<ReturnType<typeof beginSessionEffect>> | undefined;
    vi.spyOn(reclamationRun, "runSqliteSessionReclamation").mockImplementation(async (params) => {
      if (params.plan.kind === "maintenance-finalize" && !busyEffect) {
        busyEffect = await beginSessionEffect({
          producer: "cron-session",
          scope: storePath,
          identities: [busy.sessionKey, busySessionId],
        });
      }
      return originalReclamation(params);
    });
    try {
      await maintenance.finalizeSessionEntryMaintenancePlansAfterWriterReleaseBestEffort(
        { ...databaseOptions, path: database.path },
        [maintenancePlan],
      );
    } finally {
      busyEffect?.release();
    }
    expect(loadSessionEntry(busy)).toMatchObject({ sessionId: busySessionId });
    expect(loadSessionEntry(sibling)).toBeUndefined();
    expect(
      info.mock.calls.filter(
        ([message]) => message === "SQLite session maintenance deferred busy entries",
      ),
    ).toHaveLength(1);
    expect(
      warn.mock.calls.filter(
        ([message]) => message === "SQLite session maintenance cleanup failed",
      ),
    ).toEqual([]);
  });
}, 60_000);

it("keeps genuine deletion failures fatal and stops following maintenance batches", async () => {
  await withMaintenanceFixture(async ({ seed, databaseOptions, plan }) => {
    const active = seed("agent:main:failure-active", "failure-active");
    const victims = Array.from({ length: 66 }, (_, index) => {
      const sessionId = `failure-victim-${String(index).padStart(2, "0")}`;
      return seed(`agent:main:subagent:${sessionId}`, sessionId, 1);
    });
    const planned = await reclamationRun.runSqliteSessionReclamation({
      plan: plan(active.sessionKey, maintenancePolicy("1s", { maxEntries: 100 })),
    });
    expect(planned.kind).toBe("maintenance-plan");
    if (planned.kind !== "maintenance-plan") {
      throw new Error("Expected a maintenance plan");
    }
    const maintenancePlan = planned.value;
    expect(maintenancePlan.entryRemovals).toHaveLength(66);
    const database = openOpenClawAgentDatabase(databaseOptions);
    const logger = logging.getChildLogger({ subsystem: "session-sqlite" });
    vi.spyOn(logging, "getChildLogger").mockReturnValue(logger);
    const info = vi.spyOn(logger, "info");
    const warn = vi.spyOn(logger, "warn");
    const failure = new Error("synthetic maintenance deletion failure");
    const deletions = vi
      .spyOn(deletion, "withSqliteSessionDeletions")
      .mockRejectedValueOnce(failure);
    await maintenance.finalizeSessionEntryMaintenancePlansAfterWriterReleaseBestEffort(
      { ...databaseOptions, path: database.path },
      [maintenancePlan],
    );
    const failureLogs = warn.mock.calls.filter(
      ([message]) => message === "SQLite session maintenance cleanup failed",
    );
    expect(failureLogs).toHaveLength(1);
    expect(failureLogs[0]?.[1]).toMatchObject({ error: failure });
    expect(deletions).toHaveBeenCalledTimes(1);
    expect(
      info.mock.calls.filter(
        ([message]) => message === "SQLite session maintenance deferred busy entries",
      ),
    ).toEqual([]);
    for (const victim of victims) {
      expect(loadSessionEntry(victim)).toBeDefined();
    }
  });
}, 60_000);

registerSessionMaintenanceProtectionTests();
registerSessionMaintenancePreparationTests();
