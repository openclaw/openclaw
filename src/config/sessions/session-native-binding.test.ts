import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { readSessionArchiveText } from "../../../test/helpers/session-archive.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import {
  createNativeSessionCommitFinalizer,
  getNativeSessionDeletionParticipant,
} from "../../agents/harness/native-session/deletion-participant.js";
import { withDoctorSqliteMaintenanceLock } from "../../commands/doctor-sqlite-maintenance-lock.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-error.js";
import * as admission from "../../infra/sqlite-worker-operation-admission.js";
import { preparePluginStateRead } from "../../plugin-sdk/plugin-state-runtime.js";
import { capturePluginStateNativeBindingFacts } from "../../plugin-state/plugin-state-native-binding-facts.js";
import { createPluginStateKeyedStoreV2 } from "../../plugin-state/plugin-state-store.js";
import { capturePluginStateNativeBindingStore } from "../../plugin-state/plugin-state-store.native-binding.js";
import * as workerClient from "../../plugin-state/plugin-state-worker-client.js";
import { markPluginRegistryRetired } from "../../plugins/registry-lifecycle.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { onSessionIdentityMutation } from "../../sessions/session-lifecycle-events.js";
import * as execution from "../../state/openclaw-agent-execution.js";
import { replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import { applySessionEntryLifecycleMutation } from "./session-accessor.sqlite-projection.js";
import * as native from "./session-native-binding.execution.test-support.js";
import {
  createNativeBindingFixture,
  withNativeBindingFixture,
} from "./session-native-binding.test-support.js";

afterEach(() => vi.restoreAllMocks());
type Fixture = Parameters<Parameters<typeof withNativeBindingFixture>[1]>[0];
const withCodex = (run: (fixture: Fixture) => Promise<void>, mode?: "worker" | "legacy") =>
  withNativeBindingFixture("codex", run, mode);

it.each(["sibling", "retired", "absent", "stale"] as const)(
  "handles a %s Codex binding through the host worker",
  (condition) =>
    withCodex(async ({ bindingKey, bindingStore, readEntry, readBinding, remove, scope }) => {
      const [entry, binding] = [readEntry(), readBinding()] as const;
      const successor = { ...binding, sessionId: "new-generation" };
      const siblingKey = `${bindingKey}:sibling`;
      if (condition === "absent") {
        bindingStore.delete(bindingKey);
      } else {
        const value = {
          retired: { version: 1, state: "cleared", sessionId: scope.sessionId, retired: true },
          stale: successor,
          sibling: binding!,
        }[condition];
        bindingStore.register(condition === "sibling" ? siblingKey : bindingKey, value);
      }
      if (condition === "stale") {
        await expect(remove()).rejects.toThrow("generation changed");
      } else {
        await expect(remove()).resolves.toMatchObject({ deleted: true });
      }
      expect([readEntry(), readBinding()]).toEqual(
        condition === "stale" ? [entry, successor] : [undefined, undefined],
      );
      if (condition === "sibling") {
        expect(bindingStore.lookup(siblingKey)).toEqual(binding);
      }
    }),
);

it("uses each installed plugin owner's packaged codec during real binding deletion", () =>
  withCodex(async ({ registry, database, readEntry, readBinding, remove }) => {
    const before = [readEntry(), readBinding()];
    for (const generation of ["first", "second"]) {
      const rootDir = path.join(path.dirname(database.path), `installed-${generation}`);
      mkdirSync(path.join(rootDir, "dist"), { recursive: true });
      writeFileSync(path.join(rootDir, "package.json"), '{"type":"module"}');
      const message = `synthetic installed ${generation} codec refusal`;
      writeFileSync(
        path.join(rootDir, "dist", "native-session-binding-api.js"),
        `export function readNativeSessionBindingRecord() { throw new Error(${JSON.stringify(message)}); }`,
      );
      Object.assign(registry.plugins[0]!, {
        rootDir,
        source: path.join(rootDir, "dist", "index.js"),
        origin: "global",
      });
      await expect(remove()).rejects.toMatchObject({
        code: "PLUGIN_STATE_WRITE_FAILED",
        cause: { message },
      });
      expect([readEntry(), readBinding()]).toEqual(before);
    }
  }));

it("keeps archive bytes and identity publication equivalent with a legacy cleanup companion", async () => {
  const outcomes: unknown[] = [];
  for (const mode of ["legacy", "worker"] as const) {
    await withCodex(async ({ scope, readEntry, readBinding, remove, events }) => {
      const notifications: unknown[] = [];
      const unsubscribe = onSessionIdentityMutation((event) => {
        if (event.kind === "delete" && event.previous.sessionKeys.includes(scope.sessionKey)) {
          notifications.push({ kind: event.kind, previous: event.previous });
        }
      });
      const sql = observeHostDataSql();
      try {
        const result = await remove({ archiveTranscript: true });
        expect(native.bindingWrites(sql.queries)).toEqual([]);
        expect(result.deleted).toBe(true);
        expect(result.archivedTranscripts).toHaveLength(1);
        const bytes = readSessionArchiveText(result.archivedTranscripts[0]!.archivedPath);
        const transcript = bytes
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(transcript).toEqual(events);
        outcomes.push({ bytes, notifications, entry: readEntry(), binding: readBinding() });
      } finally {
        sql.restore();
        unsubscribe();
      }
    }, mode);
  }
  expect(outcomes[1]).toEqual(outcomes[0]);
});

it("restores the exact removed Codex row after A fails", () =>
  withCodex(async ({ bindingStore, bindingKey, readEntry, readBinding, remove }) => {
    const before = readEntry();
    const failure = new Error("synthetic agent COMMIT refusal");
    let removed: Record<string, unknown> | undefined;
    let restored: Record<string, unknown> | undefined;
    let agentCommit = false;
    let fixtureWrite = false;
    native.observeNativeGrants(admission, (request, facts) => {
      if (facts.kind === "native-binding-ready") {
        removed = { ...readBinding(), ignoredByCodec: { keep: ["exact", 7] } };
        fixtureWrite = true;
        try {
          bindingStore.register(bindingKey, removed);
        } finally {
          fixtureWrite = false;
        }
      }
      if (request.stage === "commit" && facts.kind === "session-native-binding") {
        agentCommit = true;
        expect(readBinding()).toBeUndefined();
        throw failure;
      }
    });
    native.spyAgentExecutions(execution, (worker) => ({
      execute: async (command, options) => {
        try {
          return await worker.execute(command, options);
        } finally {
          if (command.type === "session.nativeBindings.delete") {
            restored = readBinding();
          }
        }
      },
    }));
    const measured: string[] = [];
    await native.withHostDataSql(
      async () => {
        await expect(remove()).rejects.toBe(failure);
        expect(agentCommit).toBe(true);
        expect(native.bindingWrites(measured)).toEqual([]);
      },
      (query) => {
        if (!fixtureWrite) {
          measured.push(query);
        }
      },
    );
    expect(readEntry()).toEqual(before);
    assert(removed && restored);
    const { lease: originalLease, ...originalValue } = removed;
    const { lease: restoredLease, ...restoredValue } = restored;
    expect(restoredValue).toEqual(originalValue);
    assert(isRecord(originalLease) && typeof originalLease.expiresAt === "number");
    assert(isRecord(restoredLease) && typeof restoredLease.expiresAt === "number");
    expect(restoredLease).toMatchObject({ token: originalLease.token });
    expect(restoredLease.expiresAt).toBeGreaterThanOrEqual(originalLease.expiresAt);
  }));

it.each(["absent", "expired lease"] as const)(
  "rechecks the %s predicate inside the executing worker before deleting the binding",
  (condition) =>
    withNativeBindingFixture(
      "agentsapi",
      async ({ bindingStore, bindingKey, readEntry, readBinding, remove }) => {
        const before = readEntry();
        const binding = readBinding();
        expect(binding).toBeDefined();
        if (condition === "absent") {
          bindingStore.delete(bindingKey);
        }
        let checked = false;
        let current: Record<string, unknown> | undefined;
        native.observeNativeGrants(admission, (_request, facts) => {
          if (facts.kind !== "native-binding-ready" || checked) {
            return;
          }
          checked = true;
          const held = readBinding();
          current =
            condition === "absent"
              ? { ...binding, sessionId: "successor-created-after-preparation" }
              : { ...held, lease: { ...(isRecord(held?.lease) ? held.lease : {}), expiresAt: 1 } };
          bindingStore.register(bindingKey, current);
        });
        await expect(remove()).rejects.toThrow("binding changed before session deletion");
        expect({ checked, entry: readEntry() }).toEqual({ checked: true, entry: before });
        if (condition === "absent") {
          expect(readBinding()).toEqual(current);
        } else {
          expect(readBinding()).toMatchObject(binding!);
        }
      },
    ),
);

it.each([
  { acp: true, rollback: false },
  { acp: true, rollback: true },
  { acp: false, rollback: false },
  { acp: false, rollback: true },
])("settles acknowledged deletion (ACP: $acp, rollback: $rollback)", ({ acp, rollback }) =>
  withNativeBindingFixture(
    "agentsapi",
    async ({ scope, bindingStore, bindingKey, harness, readEntry, readBinding, remove }) => {
      const legacy = {
        sessionId: "synthetic-agentsapi-session",
        authFingerprint: "3c26b68488ce497a69d2c9fce9ee19c461fa67a3d959b0dc3bafe5718c56119d",
      };
      const finalized = vi.fn();
      const rolledBack = vi.fn();
      let authority: Awaited<ReturnType<typeof capturePluginStateNativeBindingFacts>> | undefined;
      if (acp) {
        bindingStore.delete(bindingKey);
        harness.withSessionDeletion = (_params, run) =>
          run(createNativeSessionCommitFinalizer({ commit: finalized, rollback: rolledBack }));
      } else {
        bindingStore.register(bindingKey, legacy);
        const store = createPluginStateKeyedStoreV2(
          "agentsapi",
          {
            namespace: "agentsapi-sessions",
            maxEntries: 100_000,
            overflowPolicy: "reject-new",
            env: scope.env,
          },
          { assertCurrent() {} },
        );
        authority = await capturePluginStateNativeBindingFacts(
          capturePluginStateNativeBindingStore(store)!,
          bindingKey,
          true,
        );
        expect(authority.read()).toEqual(legacy);
      }
      const before = readEntry();
      const failure = new Error("synthetic deletion COMMIT refusal");
      const commitSeen = native.observeNativeCommit(admission, () => {
        if (acp) {
          expect(finalized).not.toHaveBeenCalled();
        } else {
          expect(readBinding()).toBeUndefined();
          expect(() => authority!.read()).toThrow("authority is unavailable");
        }
        if (rollback) {
          throw failure;
        }
      });
      const sql = observeHostDataSql();
      try {
        if (rollback) {
          await expect(remove()).rejects.toBe(failure);
        } else {
          await expect(remove()).resolves.toMatchObject({ deleted: true });
        }
        expect(commitSeen).toHaveBeenCalled();
        expect(native.bindingWrites(sql.queries)).toEqual([]);
        expect(readEntry()).toEqual(rollback ? before : undefined);
        if (acp) {
          expect(finalized).toHaveBeenCalledTimes(rollback ? 0 : 1);
          expect(rolledBack).toHaveBeenCalledTimes(rollback ? 1 : 0);
        } else {
          expect([authority!.read(), readBinding()]).toEqual(
            rollback ? [legacy, legacy] : [undefined, undefined],
          );
        }
      } finally {
        authority?.release();
        sql.restore();
      }
    },
  ),
);

it("keeps other sessions' binding authority readable while one session's deletion settles", () =>
  withCodex(async ({ bindingKey, bindingStore, readBinding, readEntry, remove }) => {
    const siblingKey = `${bindingKey}:sibling`;
    const sibling = { ...readBinding(), sessionId: "sibling-session" };
    bindingStore.register(siblingKey, sibling);
    const store = createPluginStateKeyedStoreV2(
      "codex",
      { namespace: "app-server-thread-bindings", maxEntries: 50_000, overflowPolicy: "reject-new" },
      { assertCurrent() {} },
    );
    const reads: Array<Promise<unknown>> = [];
    native.observeNativeGrants(admission, (_request, facts) => {
      if (facts.kind !== "native-binding-ready" || reads.length > 0) {
        return;
      }
      reads.push(
        preparePluginStateRead(store, siblingKey).then((read) => {
          try {
            return read?.read();
          } finally {
            read?.release();
          }
        }),
        preparePluginStateRead(store, bindingKey).then(
          () => "read",
          (error: unknown) => String(error),
        ),
      );
    });
    await expect(remove()).resolves.toMatchObject({ deleted: true });
    expect(reads).toHaveLength(2);
    await expect(Promise.all(reads)).resolves.toEqual([
      sibling,
      "Error: Plugin state authority is unavailable",
    ]);
    expect([readEntry(), readBinding(), bindingStore.lookup(siblingKey)]).toEqual([
      undefined,
      undefined,
      sibling,
    ]);
  }));

it.each([
  ["codex", "committed"],
  ["codex", "rolled back"],
  ["agentsapi", "committed"],
  ["agentsapi", "rolled back"],
  ["codex", "uncertain"],
] as const)(
  "settles a %s binding with its %s session deletion during offline maintenance",
  async (kind, outcome) => {
    await withNativeBindingFixture(kind, async (fixture) => {
      const [entry, binding] = [fixture.readEntry(), fixture.readBinding()];
      expect(binding).toBeDefined();
      const refusal = new Error("synthetic later owner refusal");
      // A later companion with no binding: its rollback must still run, and before the binding is touched.
      const laterRollbackSaw: unknown[] = [];
      if (outcome !== "committed") {
        fixture.registry.agentHarnesses.push({
          pluginId: "core",
          source: "runtime",
          harness: {
            ...fixture.harness,
            withSessionDeletion: async (_params, run) =>
              run({
                commit() {
                  expect(fixture.readBinding()).toBeUndefined();
                  if (outcome === "rolled back") {
                    throw refusal;
                  }
                },
                rollback() {
                  laterRollbackSaw.push(fixture.readBinding());
                },
              }),
          },
        });
      }
      if (outcome === "uncertain") {
        // The agent database COMMIT becomes durable and still reports failure, and ROLLBACK fails, so the
        // transaction outcome is unknown.
        const prototype: { exec: (this: DatabaseSync, sql: string) => void } =
          DatabaseSync.prototype;
        const exec = prototype.exec;
        let committed = false;
        vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
          this: DatabaseSync,
          sql: string,
        ) {
          const agentDatabase = this.location() === fixture.database.path;
          if (agentDatabase && sql === "COMMIT" && !committed) {
            exec.call(this, sql);
            committed = true;
            throw refusal;
          }
          if (agentDatabase && sql === "ROLLBACK" && committed) {
            throw refusal;
          }
          exec.call(this, sql);
        });
      }
      const removal = withDoctorSqliteMaintenanceLock({
        operation: "sessions cleanup",
        protectedPaths: [fixture.database.path],
        run: () => fixture.remove(),
      });
      if (outcome === "committed") {
        await expect(removal).resolves.toMatchObject({ deleted: true });
        expect([fixture.readEntry(), fixture.readBinding()]).toEqual([undefined, undefined]);
      } else if (outcome === "rolled back") {
        await expect(removal).rejects.toBe(refusal);
        expect(laterRollbackSaw).toEqual([undefined]);
        expect([fixture.readEntry(), fixture.readBinding()]).toEqual([entry, binding]);
      } else {
        // Unknown outcome: the binding is not restored (the session row may be gone); the companion still rolls back.
        await expect(removal).rejects.toThrow(refusal.message);
        expect(laterRollbackSaw).toEqual([undefined]);
        expect(fixture.readBinding()).toBeUndefined();
      }
    });
  },
);

it.each(["entry deletion", "lifecycle removal"] as const)(
  "joins a lease renewal accepted after preparation before offline maintenance commits the %s",
  (route) =>
    withCodex(async (fixture) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        const deleteInSession = fixture.harness.withSessionDeletion!;
        const pendingAtPreparation: boolean[] = [];
        fixture.harness.withSessionDeletion = (params, run) =>
          deleteInSession(params, (mutation) => {
            // All preparation is done: fire the binding owner's heartbeat so a real renewal is in flight when
            // the cleanup reaches its synchronous transaction (before the fix the commit refused it).
            vi.advanceTimersByTime(30_000);
            pendingAtPreparation.push(
              getNativeSessionDeletionParticipant(mutation)!.renewalPending(),
            );
            return run(mutation);
          });
        await expect(
          withDoctorSqliteMaintenanceLock({
            operation: "sessions cleanup",
            protectedPaths: [fixture.database.path],
            // Both routes the offline cleanup uses: entry deletion, and the lifecycle projection that
            // `sessions cleanup --fix-missing` takes for its removals.
            run: async (): Promise<unknown> =>
              route === "entry deletion"
                ? await fixture.remove()
                : await withPluginRuntimeRegistryScope(fixture.registry, () =>
                    applySessionEntryLifecycleMutation({
                      ...fixture.scope,
                      skipMaintenance: true,
                      removals: [{ sessionKey: fixture.scope.sessionKey }],
                    }),
                  ),
          }),
        ).resolves.toBeDefined();
        expect(pendingAtPreparation).toEqual([true]);
        expect([fixture.readEntry(), fixture.readBinding()]).toEqual([undefined, undefined]);
      } finally {
        vi.useRealTimers();
      }
    }),
);

it("restores both bindings when the offline session transaction fails", () =>
  withCodex(async (fixture) => {
    // A second bound session in the same state; the first fixture's Codex harness owns both bindings.
    const second = await createNativeBindingFixture(
      "codex",
      "worker",
      fixture.scope.env,
      "native-binding-second",
    );
    try {
      const before = {
        entries: [fixture.readEntry(), second.readEntry()],
        bindings: [fixture.readBinding(), second.readBinding()],
      };
      expect(before.bindings).not.toContain(undefined);
      // A later owner refuses inside the session transaction, after both bindings were deleted: the session
      // transaction rolls back, so both bindings must come back.
      const refusal = new Error("synthetic session transaction refusal");
      const injected: unknown[][] = [];
      fixture.registry.agentHarnesses.push({
        pluginId: "core",
        source: "runtime",
        harness: {
          ...fixture.harness,
          withSessionDeletion: async (_params, run) =>
            run({
              commit() {
                injected.push([fixture.readBinding(), second.readBinding()]);
                throw refusal;
              },
              rollback() {},
            }),
        },
      });
      const outcome = await withDoctorSqliteMaintenanceLock({
        operation: "sessions cleanup",
        protectedPaths: [fixture.database.path],
        run: () =>
          withPluginRuntimeRegistryScope(fixture.registry, () =>
            applySessionEntryLifecycleMutation({
              ...fixture.scope,
              skipMaintenance: true,
              removals: [
                { sessionKey: fixture.scope.sessionKey },
                { sessionKey: second.scope.sessionKey },
              ],
            }),
          ),
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      // The refusal is the injected one, seen while both bindings were already deleted.
      expect(outcome).toBe(refusal);
      expect(injected[0]).toEqual([undefined, undefined]);
      expect({
        entries: [fixture.readEntry(), second.readEntry()],
        bindings: [fixture.readBinding(), second.readBinding()],
      }).toEqual(before);
    } finally {
      markPluginRegistryRetired(second.registry);
      await second.harness.dispose?.();
    }
  }));

it("never overwrites a newer binding when the offline session transaction fails", () =>
  withCodex(async (fixture) => {
    const entry = fixture.readEntry();
    const newer = {
      version: 1,
      state: "active",
      sessionId: fixture.scope.sessionId,
      binding: { threadId: "newer-codex-thread", cwd: "/synthetic/workspace" },
    };
    const refusal = new Error("synthetic session transaction refusal");
    fixture.registry.agentHarnesses.push({
      pluginId: "core",
      source: "runtime",
      harness: {
        ...fixture.harness,
        withSessionDeletion: async (_params, run) =>
          run({
            commit() {
              // Someone writes a newer binding after ours was deleted, then the session transaction fails.
              expect(fixture.readBinding()).toBeUndefined();
              fixture.bindingStore.register(fixture.bindingKey, newer);
              throw refusal;
            },
            rollback() {},
          }),
      },
    });
    const outcome = await withDoctorSqliteMaintenanceLock({
      operation: "sessions cleanup",
      protectedPaths: [fixture.database.path],
      run: () => fixture.remove(),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Error);
    expect(fixture.readEntry()).toEqual(entry);
    expect(fixture.readBinding()).toMatchObject({ binding: newer.binding });
    // The failed compensation is unresolved: a retry through the same harness, without the refusing owner, is refused
    // and leaves the newer binding and the session as they are.
    fixture.registry.agentHarnesses.pop();
    await expect(
      withDoctorSqliteMaintenanceLock({
        operation: "sessions cleanup",
        protectedPaths: [fixture.database.path],
        run: () => fixture.remove(),
      }),
    ).rejects.toThrow();
    expect(fixture.readEntry()).toEqual(entry);
    expect(fixture.readBinding()).toMatchObject({ binding: newer.binding });
  }));

it.each([false, true])(
  "keeps the binding of a row offline maintenance skipped because it changed (changed: %s)",
  (changed) =>
    withCodex(async (fixture) => {
      const before = fixture.readEntry();
      assert(before);
      const binding = fixture.readBinding();
      const successor = { ...before, label: "updated after maintenance planning" };
      if (changed) {
        replaceSessionEntrySync(fixture.scope, successor);
      }
      await expect(
        withDoctorSqliteMaintenanceLock({
          operation: "sessions cleanup",
          protectedPaths: [fixture.database.path],
          run: () => fixture.maintain(before),
        }),
      ).resolves.toMatchObject({ pruned: changed ? 0 : 1 });
      // A committed batch that skipped the changed row must put that row's binding back.
      expect([fixture.readEntry(), fixture.readBinding()]).toEqual(
        changed ? [successor, binding] : [undefined, undefined],
      );
    }),
);

it("keeps the session when an offline binding delete lands but reports an unknown outcome", () =>
  withCodex(async (fixture) => {
    const entry = fixture.readEntry();
    expect(fixture.readBinding()).toBeDefined();
    // The shared-state worker deletes the binding, then reports that the outcome is unknown, as when a COMMIT
    // becomes durable and still reports failure.
    const deleteInWorker = workerClient.comparePluginStateDeleteInWorker;
    const failure = new SqliteWorkerError(
      "synthetic durable delete reported failure",
      "outcome-unknown",
    );
    let injected = 0;
    vi.spyOn(workerClient, "comparePluginStateDeleteInWorker").mockImplementation(
      async (...args) => {
        await deleteInWorker(...args);
        injected += 1;
        throw failure;
      },
    );
    const cleanup = () =>
      withDoctorSqliteMaintenanceLock({
        operation: "sessions cleanup",
        protectedPaths: [fixture.database.path],
        run: () => fixture.remove(),
      });
    const outcome = await cleanup().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(injected).toBe(1);
    expect(outcome).toBe(failure);
    // The session write never ran: the session is kept; the binding delete had landed and is not restored.
    expect([fixture.readEntry(), fixture.readBinding()]).toEqual([entry, undefined]);
    // Within the same process the binding stays unresolved, so another cleanup of it is refused.
    vi.mocked(workerClient.comparePluginStateDeleteInWorker).mockRestore();
    await expect(cleanup()).rejects.toThrow();
    expect(fixture.readEntry()).toEqual(entry);
  }));
