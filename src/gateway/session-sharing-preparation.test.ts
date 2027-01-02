import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it as baseIt, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import {
  replaceSessionEntry,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.js";
import { publishSessionEntryCacheInvalidation } from "../config/sessions/session-accessor.sqlite-entry-cache.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import * as entryReads from "../config/sessions/session-entry-read-runtime.js";
import { addSessionMember, removeSessionMember } from "../config/sessions/session-sharing-store.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import * as workerResources from "../config/sessions/session-transcript-worker-resources.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readDatabaseIdentityBirthtime } from "../infra/sqlite-worker-identity.js";
import * as worker from "../infra/sqlite-worker-store.js";
import { DEFAULT_WORKER_PENDING_TASKS } from "../infra/worker-task-capacity.js";
import * as logging from "../logging/logger.js";
import { sessionChanges, type SessionRowChange } from "../sessions/session-row-changes.js";
import { prepareOpenClawAgentDatabaseRegistrySnapshotRead } from "../state/openclaw-agent-db-registry-listing.js";
import {
  registerOpenClawAgentDatabase,
  unregisterOpenClawAgentDatabase,
} from "../state/openclaw-agent-db-registry.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
  resolveOpenClawAgentSqlitePath,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { prepareOpenClawAgentDatabaseExecution } from "../state/openclaw-agent-execution.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { authorizePreparedSessionMutation } from "./session-sharing-policy.js";
import {
  prepareSessionMutationFacts,
  SessionMutationFactsUnavailableError,
  SessionSharingDiscoveryInvalidatedError,
} from "./session-sharing-preparation.js";
import { captureSessionMutationRouting } from "./session-sharing-routing.js";
import { rolePolicyConfig, sharingPolicyClient } from "./session-sharing.test-utils.js";
import * as routing from "./session-store-key.js";

afterEach(() => vi.restoreAllMocks());

const unavailableMessage =
  "Session access facts are unavailable; retry after session storage is ready.";

const it = baseIt.extend<{ state: OpenClawTestState; harness: ReturnType<typeof sharingHarness> }>({
  state: async ({ task: _task }, use) => withOpenClawTestState({ scenario: "minimal" }, use),
  harness: async ({ state }, use) => {
    const storePath = state.statePath("sessions.sqlite");
    const cfg = {
      ...rolePolicyConfig(),
      agents: { entries: { main: {} } },
      session: { store: storePath },
    };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    await use(sharingHarness(cfg, "agent:main:sharing", storePath));
  },
});

function releasing<T extends { release(): void }>(facts: T) {
  return Object.assign(facts, { [Symbol.dispose]: () => facts.release() });
}

it("reuses a published routing revision and rejects a same-object route change after yielding", async ({
  harness,
}) => {
  const { cfg, sessionKey } = harness;
  const reads = vi.spyOn(routing, "readSessionRoutingFacts");
  const assertCurrent = captureSessionMutationRouting(cfg, undefined, [
    { sessionKey, agentId: "main" },
  ]);
  const initialReads = reads.mock.calls.length;
  for (let i = 0; i < 10; i++) {
    assertCurrent(cfg);
  }
  expect(reads).toHaveBeenCalledTimes(initialReads);
  await Promise.resolve();
  cfg.session!.store = `${cfg.session!.store}.replacement`;
  setRuntimeConfigSnapshot(cfg);
  expect(() => assertCurrent(cfg)).toThrow(unavailableMessage);
});

function sharingHarness(
  cfg: OpenClawConfig,
  sessionKey: string,
  storePath: string,
  agentId = "main",
) {
  const scope = { agentId, sessionKey, storePath };
  const request = { cfg, sessionKey, agentId };
  const transaction = (run: Parameters<typeof runOpenClawAgentWriteTransaction>[0]) =>
    runOpenClawAgentWriteTransaction(run, { agentId, path: storePath });
  return {
    cfg,
    sessionKey,
    storePath,
    scope,
    prepare: () => prepareSessionMutationFacts(request),
    prepareMissing: () => prepareSessionMutationFacts({ ...request, allowMissing: true }),
    write: (entry: SessionEntry) => replaceSessionEntrySync(scope, entry),
    transaction,
    commit: (...entries: SessionEntry[]) =>
      transaction((database) => {
        for (const entry of entries) {
          writeSessionEntry(database, sessionKey, entry);
        }
      }),
    authorize: (facts: Parameters<typeof authorizePreparedSessionMutation>[1]) =>
      authorizePreparedSessionMutation(
        { ...request, client: sharingPolicyClient({ user: "requester" }) },
        facts,
        {
          policy: { ...cfg.gateway!.roles!.definitions.view!, sandbox: "required" },
          aliases: new Set(["requester"]),
        },
      ),
  };
}

function restrictedEntry(sessionId: string, lifecycleRevision: string): SessionEntry {
  return {
    sessionId,
    lifecycleRevision,
    updatedAt: 1,
    visibility: "read-only",
    sandbox: "required",
    createdActor: { type: "human", source: "profile", id: "creator" },
  };
}

it("diagnoses pending and committed authorization changes once without disclosing fact values", async ({
  harness,
}) => {
  logging.setLoggerOverride({ level: "warn", file: `${harness.storePath}.diagnostics.log` });
  using _ = { [Symbol.dispose]: () => logging.resetLogger() };
  const warnings: Array<Record<string, unknown>> = [];
  logging.getLogger().attachTransport((record) => {
    const values = Object.values(record);
    const metadata = values.find((value) => isRecord(value) && "changes" in value);
    if (
      values.some(
        (value) => typeof value === "string" && value === "Session authorization facts changed",
      ) &&
      isRecord(metadata)
    ) {
      warnings.push(metadata);
    }
  });
  const { cfg, sessionKey } = harness;
  const original = {
    ...restrictedEntry("private-session-id", "private-revision"),
    label: "private message content",
  };
  harness.write(original);
  using pending = releasing(await harness.prepare());
  harness.transaction((database) => {
    writeSessionEntry(database, sessionKey, { ...original, visibility: "draft" });
    expect(() => pending.readCurrent(cfg)).toThrow(unavailableMessage);
    expect(() => pending.readCurrent(cfg)).toThrow(unavailableMessage);
    expect(warnings).toHaveLength(1);
    const warning = expectDefined(warnings[0], "pending authorization warning");
    expect(warning).toMatchObject({ publicationState: "pending" });
    expect(JSON.parse(String(warning.changes))).toEqual(
      expect.arrayContaining([
        {
          field: "visibility",
          before: expect.stringMatching(/^[a-f0-9]{64}$/),
          after: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      ]),
    );
  });
  using committed = releasing(await harness.prepare());
  harness.commit({ ...original, visibility: "draft", lifecycleRevision: "private-successor" });
  expect(() => committed.readCurrent(cfg)).toThrow(unavailableMessage);
  expect(() => committed.readCurrent(cfg)).toThrow(unavailableMessage);
  expect(warnings).toHaveLength(2);
  const warning = expectDefined(warnings[1], "committed authorization warning");
  expect(warning).toMatchObject({ publicationState: "committed" });
  expect(JSON.parse(String(warning.changes))).toEqual(
    expect.arrayContaining([
      {
        field: "lifecycleRevision",
        before: expect.stringMatching(/^[a-f0-9]{64}$/),
        after: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    ]),
  );
  const serialized = JSON.stringify(warnings);
  for (const value of [
    original.sessionId,
    original.lifecycleRevision,
    original.label,
    "private-successor",
    "read-only",
    "draft",
  ]) {
    expect(serialized).not.toContain(value);
  }
});

function expectWithoutHostSql(action: () => void) {
  const sql = observeHostDataSql();
  const stat = vi.spyOn(fs, "statSync");
  const fstat = vi.spyOn(fs, "fstatSync");
  syncBuiltinESMExports();
  try {
    action();
    for (const call of [...sql.calls, stat, fstat]) {
      expect(call).not.toHaveBeenCalled();
    }
  } finally {
    stat.mockRestore();
    fstat.mockRestore();
    syncBuiltinESMExports();
    sql.restore();
  }
}

it("joins an already-opening first-use creator before capturing its registry witness", async ({
  state,
  harness,
  signal,
  task,
}) => {
  const { cfg, storePath } = harness;
  expect(fs.existsSync(storePath)).toBe(false);
  const entered = createDeferred();
  const release = createDeferred();
  const open = worker.openAgentDatabaseSqliteWorkerStore;
  vi.spyOn(worker, "openAgentDatabaseSqliteWorkerStore").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    return open(...args);
  });
  const opening = prepareOpenClawAgentDatabaseExecution(
    { agentId: "main", path: storePath, env: state.env },
    () => {},
  );
  let facts: ReturnType<typeof harness.prepareMissing> | undefined;
  try {
    await withinTest(entered.promise, signal);
    facts = harness.prepareMissing();
    void facts.catch(() => {});
    release.resolve();
    const acquired = await facts.catch((error: unknown) => {
      const outer = error instanceof Error ? error : undefined;
      const cause = outer?.cause instanceof Error ? outer.cause : undefined;
      Object.assign(task.meta, {
        registryFailureProvenance: {
          outer: outer?.name === "SessionMutationFactsUnavailableError",
          cause: cause?.name === "AgentDatabaseRegistryChangedError",
          owner: outer?.stack?.includes("session-sharing-preparation.ts") === true,
          registry: cause?.stack?.includes("openclaw-agent-db-registry-listing.ts") === true,
        },
      });
      throw error;
    });
    using prepared = releasing(acquired);
    expect(prepared.readCurrent(cfg).target).toBeNull();
    expect(fs.existsSync(storePath)).toBe(true);
  } finally {
    release.resolve();
    await opening;
    await facts?.then(
      (prepared) => prepared.release(),
      () => {},
    );
  }
});

it("discovers sharing facts after an already-opening writer publishes registration", async ({
  state,
  harness,
  signal,
}) => {
  const { cfg, storePath } = harness;
  harness.write({ sessionId: "opening-writer", updatedAt: 1 });
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  await closeStateDatabaseForTest();
  const entered = createDeferred();
  const release = createDeferred();
  const open = worker.openAgentDatabaseSqliteWorkerStore;
  vi.spyOn(worker, "openAgentDatabaseSqliteWorkerStore").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    return open(...args);
  });
  const opening = prepareOpenClawAgentDatabaseExecution(
    { agentId: "main", path: storePath, env: state.env },
    () => {},
  );
  try {
    await withinTest(entered.promise, signal);
    const facts = harness.prepare();
    release.resolve();
    using prepared = releasing(await facts);
    expect(prepared.readCurrent(cfg).target.entry.sessionId).toBe("opening-writer");
  } finally {
    release.resolve();
    await opening;
  }
});

it("qualifies a cold registration that begins after inventory preparation", async ({
  state,
  harness,
  signal,
  task,
}) => {
  const { cfg, storePath } = harness;
  harness.write({ sessionId: "late-cold-writer", updatedAt: 1 });
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  await closeStateDatabaseForTest();
  await prepareOpenClawAgentDatabaseRegistrySnapshotRead({ env: state.env }).read();
  const entered = createDeferred();
  const release = createDeferred();
  const discover = workerResources.prepareSessionStoreCandidatesInWorker;
  vi.spyOn(workerResources, "prepareSessionStoreCandidatesInWorker").mockImplementationOnce(
    async (...args) => {
      const result = await discover(...args);
      entered.resolve();
      await release.promise;
      return result;
    },
  );
  const pending = harness.prepare();
  void pending.catch(() => {});
  let opening: ReturnType<typeof prepareOpenClawAgentDatabaseExecution> | undefined;
  try {
    await withinTest(entered.promise, signal);
    opening = prepareOpenClawAgentDatabaseExecution(
      { agentId: "main", path: storePath, env: state.env },
      () => {},
    );
    await opening;
    release.resolve();
    const acquired = await pending.catch((error: unknown) => {
      const outer = error instanceof Error ? error : undefined;
      const cause = outer?.cause instanceof Error ? outer.cause : undefined;
      Object.assign(task.meta, {
        registryFailureProvenance: {
          outer: outer?.name === "SessionMutationFactsUnavailableError",
          cause: cause?.name === "AgentDatabaseRegistryChangedError",
          owner: outer?.stack?.includes("session-sharing-preparation.ts") === true,
          registry: cause?.stack?.includes("openclaw-agent-db-registry-listing.ts") === true,
        },
      });
      throw error;
    });
    using prepared = releasing(acquired);
    expect(prepared.readCurrent(cfg).target.entry.sessionId).toBe("late-cold-writer");
  } finally {
    release.resolve();
    await opening;
    await pending.then(
      (prepared) => prepared.release(),
      () => {},
    );
  }
});

it("prepares access facts on the reserved lane while bulk reads fill the session store pool", async ({
  harness,
  signal,
}) => {
  harness.write(restrictedEntry("under-load", "original"));
  const run = vi.spyOn(sessionStoreLane.pool, "run");
  const held = createDeferred<never>();
  const bulk = Array.from({ length: DEFAULT_WORKER_PENDING_TASKS }, () =>
    sessionStoreLane.pool.run(() => held.promise, { diagnosticOperation: "synthetic-bulk" }),
  );
  try {
    await expect(sessionStoreLane.pool.run(() => held.promise, {})).rejects.toMatchObject({
      code: "overloaded",
      message: expect.stringContaining("worker task capacity reached"),
    });
    using prepared = releasing(await withinTest(harness.prepare(), signal));
    expect(prepared.readCurrent(harness.cfg).target.entry.sessionId).toBe("under-load");
    expect(run).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ pointRead: true }),
    );
  } finally {
    held.reject(new Error("synthetic bulk released"));
    await Promise.allSettled(bulk);
  }
});

it.for(["runtime", "automation"])(
  "retains sharing facts across metadata but invalidates broad %s changes",
  async (scope, { harness }) => {
    const { cfg } = harness;
    harness.write(restrictedEntry("metadata-sharing", "first"));
    using prepared = releasing(await harness.prepare());
    sessionChanges.emit({ all: true, scope: "profiles" });
    expect(prepared.readCurrent(cfg).target.entry.sessionId).toBe("metadata-sharing");
    sessionChanges.emit({ all: true, scope });
    expect(() => prepared.readCurrent(cfg)).toThrow(unavailableMessage);
  },
);

it("retains selected committed sharing facts across a broad sessions notification", async ({
  harness,
}) => {
  const { cfg, scope } = harness;
  harness.write(restrictedEntry("broad-survivor", "original"));
  await addSessionMember(scope, { identityId: "requester", addedBy: "creator" });
  using prepared = releasing(await harness.prepare());
  sessionChanges.emit({ all: true, scope: "sessions" });
  const current = prepared.readCurrent(cfg);
  expect(prepared.readCurrent(cfg)).toBe(current);
  expect(current.target.entry.sessionId).toBe("broad-survivor");
  expect(current.membership.has("requester")).toBe(true);
  expect(harness.authorize(current)).toBeNull();
});

it.for([
  { all: true, scope: "sessions", factsInvalidated: true },
  { all: true, scope: "sessions", runtimeSession: { sessionId: "guarded" } },
  { all: true, scope: "stores" },
  { all: true, scope: { agentId: "main" } },
  { all: true, scope: { storePath: "selected" } },
  { all: true, scope: { topology: true } },
  { all: true, scope: "future-unknown-scope" },
] satisfies SessionRowChange[])(
  "keeps nonallowlisted publication closed: %j",
  async (change, { harness }) => {
    harness.write(restrictedEntry("guarded", "original"));
    using prepared = releasing(await harness.prepare());
    sessionChanges.emit(change);
    sessionChanges.emit({ all: true, scope: "sessions" });
    expect(() => prepared.readCurrent(harness.cfg)).toThrow(unavailableMessage);
  },
);

it.for(["released", "absent", "sessionId", "lifecycle", "unknown"] as const)(
  "does not revive %s facts after a broad sessions notification",
  async (condition, { harness }) => {
    const entry = restrictedEntry("guarded", "original");
    if (condition !== "absent") {
      harness.write(entry);
    }
    using prepared = releasing(await harness.prepareMissing());
    const publish = () => sessionChanges.emit({ all: true, scope: "sessions" });
    if (condition === "released") {
      prepared.release();
    } else if (condition === "sessionId") {
      harness.write({ ...entry, sessionId: "replacement" });
    } else if (condition === "lifecycle") {
      harness.write({ ...entry, lifecycleRevision: "replacement" });
    } else if (condition === "unknown") {
      harness.transaction((database) =>
        publishSessionEntryCacheInvalidation(database, { sessionKey: harness.sessionKey }),
      );
    }
    publish();
    expect(() => prepared.readCurrent(harness.cfg)).toThrow(unavailableMessage);
  },
);

it("restores exact committed facts after rollback without reviving a refused admission", async ({
  harness,
}) => {
  const entry = restrictedEntry("rollback-sharing", "original");
  harness.write(entry);
  await addSessionMember(harness.scope, { identityId: "requester", addedBy: "creator" });
  using prepared = releasing(await harness.prepare());
  const before = prepared.readCurrent(harness.cfg);
  const committedEntry = structuredClone(before.target.entry);
  const committedMembers = [...before.membership];
  const assertSource = () => {
    const denied = harness.authorize(prepared.readCurrent(harness.cfg));
    if (denied) {
      throw new Error(denied.message);
    }
  };
  const admission = prepareSystemAgentRunAdmission(
    harness.cfg,
    "pending-rollback-admission",
    "main",
    "pending-rollback",
    assertSource,
  );
  const publish = () => sessionChanges.emit({ all: true, scope: "sessions" });
  try {
    await admission.admit("plugin-harness", "rollback-harness");
    expect(harness.authorize(before)).toBeNull();
    expect(() => admission.assertSourceCurrent()).not.toThrow();
    expect(() =>
      harness.transaction((database) => {
        writeSessionEntry(database, harness.sessionKey, { ...entry, visibility: "draft" });
        publish();
        expect(() => prepared.readCurrent(harness.cfg)).toThrow(unavailableMessage);
        expect(() => admission.assertSourceCurrent()).toThrow(unavailableMessage);
        throw new Error("candidate rollback");
      }),
    ).toThrow("candidate rollback");
    publish();
    const after = prepared.readCurrent(harness.cfg);
    expect(after.target.entry).toEqual(committedEntry);
    expect([...after.membership]).toEqual(committedMembers);
    expect(after.target.entry.visibility).toBe("read-only");
    expect(after.membership.has("requester")).toBe(true);
    expect(harness.authorize(after)).toBeNull();
    expect(() => admission.assertSourceCurrent()).toThrow(
      "This agent run is no longer active. Start a new turn to retry.",
    );
  } finally {
    admission.close();
  }
});

it("refuses a worker sharing result whose captured birthtime differs from its retained source", async ({
  harness,
}) => {
  const { storePath } = harness;
  harness.write({ sessionId: "original", updatedAt: 1 });
  const file = fs.statSync(storePath, { bigint: true });
  const readEntries = entryReads.readSessionEntriesFromStoreInWorker;
  let forged = false;
  vi.spyOn(entryReads, "readSessionEntriesFromStoreInWorker").mockImplementation(
    async (...args) => {
      const [input] = args;
      const loaded = await readEntries(...args);
      if (input.projection !== "full" || !input.includeAuthorization || !loaded.databaseIdentity) {
        return loaded;
      }
      forged = true;
      return {
        ...loaded,
        databaseIdentity: {
          ...loaded.databaseIdentity,
          birthtime: (BigInt(readDatabaseIdentityBirthtime(file)) + 1n).toString(),
        },
      };
    },
  );
  await expect(
    harness.prepare().then((read) => {
      read.release();
    }),
  ).rejects.toThrow(unavailableMessage);
  expect(forged).toBe(true);
});

it.for([
  ["per-agent", "main"],
  ["per-agent", "other"],
  ["shared", "main"],
  ["shared", "ops"],
  ["shared", "other"],
] as const)(
  "qualifies %s acquisition when %s becomes ready",
  async ([kind, readyAgentId], { state, signal }) => {
    const storePath =
      kind === "per-agent"
        ? resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env })
        : state.statePath("shared-acquisition.sqlite");
    const agentId = kind === "shared" ? "ops" : "main";
    if (kind === "shared") {
      openOpenClawAgentDatabase({ agentId: "main", path: storePath, env: state.env });
    }
    const cfg = {
      agents: { entries: { main: {}, ops: {}, other: {} } },
      ...(kind === "shared" ? { session: { store: storePath } } : {}),
    };
    const harness = sharingHarness(cfg, `agent:${agentId}:acquiring`, storePath, agentId);
    harness.write(restrictedEntry("acquiring", "first"));
    const entered = createDeferred();
    const release = createDeferred();
    const readEntries = entryReads.readSessionEntriesFromStoreInWorker;
    vi.spyOn(entryReads, "readSessionEntriesFromStoreInWorker").mockImplementation(
      async (...args) => {
        const result = await readEntries(...args);
        if (args[0].projection === "full" && args[0].includeAuthorization) {
          entered.resolve();
          await release.promise;
        }
        return result;
      },
    );
    const pending = harness.prepare();
    void pending.catch(() => {});
    try {
      await withinTest(entered.promise, signal);
      sessionChanges.emit({ all: true, scope: { agentId: readyAgentId, topology: true } });
      release.resolve();
      if (readyAgentId === "other") {
        using prepared = releasing(await pending);
        const facts = prepared.readCurrent(cfg);
        expect(facts.target.entry.sessionId).toBe("acquiring");
        expect(facts.target.agentId).toBe(agentId);
        expect(facts.sourceAgentId).toBe("main");
      } else {
        await expect(pending).rejects.toThrow(unavailableMessage);
      }
    } finally {
      release.resolve();
      await pending.then(
        (prepared) => prepared.release(),
        () => {},
      );
    }
  },
);

it.for(["unknown", "rollback", "other", "ops", "main"] as const)(
  "applies %s topology publications to retained sharing facts",
  async (change, { state }) => {
    const storePath = state.statePath("shared.sqlite");
    const registration = { agentId: "main", path: storePath, env: state.env };
    openOpenClawAgentDatabase(registration);
    const cfg = { agents: { entries: { ops: {} } }, session: { store: storePath } };
    const harness = sharingHarness(cfg, "agent:ops:registry-sharing", storePath, "ops");
    harness.write(restrictedEntry("registry-sharing", "first"));
    using prepared = releasing(await harness.prepare());
    if (change === "unknown") {
      sessionChanges.emit({ all: true, scope: "stores" });
    } else if (change === "rollback") {
      expect(() =>
        runOpenClawStateWriteTransaction(
          () => {
            unregisterOpenClawAgentDatabase(registration);
            throw new Error("Synthetic registry rollback");
          },
          { env: state.env },
        ),
      ).toThrow("Synthetic registry rollback");
    } else {
      sessionChanges.emit({ all: true, scope: { agentId: change, topology: true } });
    }
    if (change === "rollback" || change === "other") {
      expect(prepared.readCurrent(cfg).target.entry.sessionId).toBe("registry-sharing");
    } else {
      expect(() => prepared.readCurrent(cfg)).toThrow(unavailableMessage);
    }
  },
);

it("retains missing-session facts through empty database creation, but not a new session", async ({
  state,
}) => {
  const cfg = { agents: { entries: { main: {} } } };
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
  const harness = sharingHarness(cfg, "agent:main:first-chat", storePath);
  using prepared = releasing(await harness.prepareMissing());
  expect(prepared.readCurrent(cfg).target).toBeNull();
  await prepareOpenClawAgentDatabaseExecution(
    { agentId: "main", path: storePath, env: state.env },
    () => {},
  );
  expect(prepared.readCurrent(cfg).target).toBeNull();
  harness.write(restrictedEntry("new-session", "new-generation"));
  expect(() => prepared.readCurrent(cfg)).toThrow(unavailableMessage);
});

it("keeps the first global turn bound to its database when another agent becomes ready", async ({
  state,
}) => {
  const cfg: OpenClawConfig = {
    agents: { ownership: "explicit", entries: { main: {}, work: {} } },
    session: { scope: "global" },
  };
  const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
  openOpenClawAgentDatabase({ agentId: "main", path: storePath, env: state.env });
  using prepared = releasing(await sharingHarness(cfg, "global", storePath).prepareMissing());
  sessionChanges.emit({ all: true, scope: { agentId: "work", topology: true } });
  expect(prepared.readCurrent(cfg)).toMatchObject({ sourceAgentId: "main", target: null });
  sessionChanges.emit({ all: true, scope: { agentId: "main", topology: true } });
  expect(() => prepared.readCurrent(cfg)).toThrow(unavailableMessage);
});

it("invalidates absent shared-store facts when another physical owner becomes available", async ({
  state,
}) => {
  const storePath = state.statePath("missing-shared.sqlite");
  const cfg = { agents: { entries: { ops: {} } }, session: { store: storePath } };
  const harness = sharingHarness(cfg, "agent:ops:missing", storePath, "ops");
  using prepared = releasing(await harness.prepareMissing());
  expect(prepared.readCurrent(cfg).target).toBeNull();
  sessionChanges.emit({ all: true, scope: { agentId: "main", topology: true } });
  expect(() => prepared.readCurrent(cfg)).toThrow(unavailableMessage);
});

it("does not discover registry-only retired stores outside captured roots", async ({ state }) => {
  const storePath = state.statePath("external-retired.sqlite");
  const registration = { agentId: "retired", path: storePath, env: state.env };
  openOpenClawAgentDatabase(registration);
  const cfg = { agents: { entries: { main: {} } } };
  const harness = sharingHarness(cfg, "agent:retired:external", storePath, "retired");
  harness.write(restrictedEntry("external-retired", "first"));
  using prepared = releasing(await harness.prepareMissing());
  expect(prepared.readCurrent(cfg).target).toBeNull();
  unregisterOpenClawAgentDatabase(registration);
  expect(prepared.readCurrent(cfg).target).toBeNull();
});

it.for(["main", "research"])(
  "retains %s mutation facts across agent roster publications",
  async (agentId, { state }) => {
    const storePath = resolveOpenClawAgentSqlitePath({ agentId, env: state.env });
    const cfg = { agents: { entries: { [agentId]: {} } } };
    const harness = sharingHarness(cfg, `agent:${agentId}:roster-sharing`, storePath, agentId);
    harness.write(restrictedEntry("unaffected", "first"));
    setRuntimeConfigSnapshot(cfg);
    using prepared = releasing(await harness.prepare());
    const added = { agents: { entries: { [agentId]: {}, other: {} } } };
    for (const current of [added, cfg]) {
      setRuntimeConfigSnapshot(current);
      expect(prepared.readCurrent(current).target.entry.sessionId).toBe("unaffected");
    }
    const removed = { ...cfg, agents: { entries: { other: {} } } };
    setRuntimeConfigSnapshot(removed);
    expect(() => prepared.readCurrent(removed)).toThrow(unavailableMessage);
  },
);

it("publishes durable sharing facts before observers", async ({ harness }) => {
  const { cfg, sessionKey, storePath: databasePath, scope } = harness;
  const entry = restrictedEntry("sharing-session", "sharing-generation");
  harness.write(entry);
  await addSessionMember(scope, { identityId: "requester", addedBy: "creator" });
  let prepared: Awaited<ReturnType<typeof prepareSessionMutationFacts>> | undefined;
  const observed: Array<{ visibility: SessionEntry["visibility"]; member: boolean }> = [];
  const observationErrors: unknown[] = [];
  const stop = sessionChanges.subscribe((change) => {
    if (
      prepared &&
      "sessionKey" in change &&
      change.sessionKey === sessionKey &&
      change.storePath === databasePath
    ) {
      try {
        const current = prepared.readCurrent(cfg);
        observed.push({
          visibility: current.target.entry.visibility,
          member: current.membership.has("requester"),
        });
      } catch (error) {
        observationErrors.push(error);
      }
    }
  });
  try {
    prepared = await harness.prepare();
    const read = prepared;
    harness.write({
      ...entry,
      archivedAt: 2,
      label: "cosmetic change",
      updatedAt: 2,
    });
    expect(read.readCurrent(cfg).target.entry.archivedAt).toBe(2);
    expect(observed.at(-1)).toEqual({ visibility: "read-only", member: true });
    await removeSessionMember(scope, "requester");
    expect(observed.at(-1)).toEqual({ visibility: "read-only", member: false });
    observed.length = 0;
    const target = read.readCurrent(cfg).target;
    harness.transaction((database) => {
      writeSessionEntry(database, sessionKey, {
        ...target.entry,
        visibility: "shared",
        updatedAt: 3,
      });
      expect(() => read.readCurrent(cfg)).toThrow(unavailableMessage);
      writeSessionEntry(database, sessionKey, {
        ...target.entry,
        visibility: "draft",
        updatedAt: 4,
      });
    });
    expect(observed).toEqual([
      { visibility: "draft", member: false },
      { visibility: "draft", member: false },
    ]);
    expect(observationErrors).toEqual([]);
    harness.commit({
      ...target.entry,
      sessionId: "replacement-session",
      lifecycleRevision: "replacement-generation",
      updatedAt: 5,
    });
    expect(observationErrors).toEqual([expect.objectContaining({ message: unavailableMessage })]);
    using replacementRead = releasing(await harness.prepare());
    expect(replacementRead.readCurrent(cfg).target.entry.sessionId).toBe("replacement-session");
    await closeOpenClawAgentDatabaseByPathAsync(databasePath, target.agentId);
    expect(() => replacementRead.readCurrent(cfg)).toThrow(unavailableMessage);
    read.release();
    read.release();
  } finally {
    stop();
    prepared?.release();
  }
});

it.for([
  "worker-metadata",
  "visibility",
  "membership",
  "lifecycle",
  "replacement",
  "retirement",
  "unknown",
  "rollback",
] as const)(
  "reconciles a stale sharing worker return across %s publication",
  async (change, { harness }) => {
    const { cfg, sessionKey, storePath, scope } = harness;
    const entry = restrictedEntry("acquiring-session", "original");
    harness.write(entry);
    await addSessionMember(scope, { identityId: "requester", addedBy: "creator" });
    const originalRead = entryReads.readSessionEntriesFromStoreInWorker;
    let publications = 0;
    vi.spyOn(entryReads, "readSessionEntriesFromStoreInWorker").mockImplementation(
      async (...args) => {
        const snapshot = await originalRead(...args);
        if (!publications && snapshot.entries.some((row) => row.sessionKey === sessionKey)) {
          publications++;
          if (change === "unknown") {
            harness.transaction((database) => {
              publishSessionEntryCacheInvalidation(database, { sessionKey });
            });
          } else if (change === "rollback") {
            const rollback = new Error("Synthetic sharing rollback");
            expect(() =>
              harness.transaction((database) => {
                writeSessionEntry(database, sessionKey, {
                  ...entry,
                  visibility: "draft",
                  updatedAt: 2,
                });
                throw rollback;
              }),
            ).toThrow(rollback);
          } else if (change === "membership") {
            await removeSessionMember(scope, "requester");
          } else if (change === "retirement") {
            await closeOpenClawAgentDatabaseByPathAsync(storePath, "main");
          } else if (change === "lifecycle" || change === "replacement") {
            harness.commit(
              {
                ...entry,
                ...(change === "lifecycle"
                  ? { lifecycleRevision: "replacement" }
                  : { sessionId: "replacement-session" }),
                updatedAt: 2,
              },
              entry,
            );
          } else if (change === "worker-metadata") {
            await replaceSessionEntry(scope, { ...entry, updatedAt: 2, label: "worker metadata" });
          } else {
            harness.write({
              ...entry,
              updatedAt: 2,
              visibility: "draft",
            });
          }
        }
        return snapshot;
      },
    );
    const pending = harness.prepare();
    if (
      change === "lifecycle" ||
      change === "replacement" ||
      change === "retirement" ||
      change === "unknown"
    ) {
      await expect(pending).rejects.toThrow(unavailableMessage);
    } else {
      using read = releasing(await pending);
      expectWithoutHostSql(() => {
        const facts = read.readCurrent(cfg);
        expect(facts.target.entry.updatedAt).toBe(
          change === "membership" || change === "rollback" ? 1 : 2,
        );
        expect(facts.membership.has("requester")).toBe(change !== "membership");
        expect(harness.authorize(facts) === null).toBe(
          change === "worker-metadata" || change === "rollback",
        );
      });
      read.release();
      expect(() => read.readCurrent(cfg)).toThrow(unavailableMessage);
    }
    expect(publications).toBe(1);
  },
);

it("rejects unavailable durable metadata", async ({ harness }) => {
  fs.writeFileSync(harness.storePath, "");
  await expect(harness.prepare()).rejects.toThrow(unavailableMessage);
});

it("requires an existing session before preparing sharing facts", async ({ harness }) => {
  const { cfg, storePath } = harness;
  await expect(harness.prepare()).rejects.toThrow(unavailableMessage);
  {
    using missingDatabase = releasing(await harness.prepareMissing());
    expect(missingDatabase.readCurrent(cfg).target).toBeNull();
    sessionChanges.emit({ all: true, scope: "catalog" });
    expect(missingDatabase.readCurrent(cfg).target).toBeNull();
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: "agent:main:existing", storePath },
      { sessionId: "existing", updatedAt: 1 },
    );
  }
  await expect(harness.prepare()).rejects.toThrow(unavailableMessage);
  {
    using missingEntry = releasing(await harness.prepareMissing());
    sessionChanges.emit({ all: true, scope: "catalog" });
    expect(missingEntry.readCurrent(cfg).target).toBeNull();
    harness.write({
      ...restrictedEntry("new-restricted-session", "new-restricted-generation"),
      visibility: "draft",
      createdActor: { type: "human", source: "profile", id: "other" },
    });
    expect(() => missingEntry.readCurrent(cfg)).toThrow(unavailableMessage);
  }
  using prepared = releasing(await harness.prepare());
  const facts = prepared.readCurrent(cfg);
  expect(facts.target.entry.sessionId).toBe("new-restricted-session");
  expect(harness.authorize(facts)?.message).toContain("session is draft");
});

it.for(["pending", "prepared"] as const)(
  "does not transfer %s sharing facts through a same-path replacement",
  async (phase, { state, harness }) => {
    const { cfg, sessionKey, storePath: original } = harness;
    const replacement = state.statePath("replacement.sqlite");
    for (const storePath of [original, replacement]) {
      replaceSessionEntrySync(
        { agentId: "main", sessionKey, storePath },
        restrictedEntry("identical", "same"),
      );
      await closeOpenClawAgentDatabaseByPathAsync(storePath, "main");
    }
    const ready = createDeferred();
    const pending = prepareSessionMutationFacts({
      cfg,
      sessionKey,
      agentId: "main",
      storageReady: phase === "pending" ? ready.promise : undefined,
    });
    using prepared = phase === "prepared" ? releasing(await pending) : undefined;
    if (prepared) {
      expect(prepared.readCurrent(cfg).target.entry.sessionId).toBe("identical");
    }
    fs.renameSync(original, state.statePath("retired.sqlite"));
    fs.renameSync(replacement, original);
    registerOpenClawAgentDatabase({ agentId: "main", path: original, env: state.env });
    ready.resolve();
    if (prepared) {
      expect(() => prepared.readCurrent(cfg)).toThrow(unavailableMessage);
    } else {
      await expect(pending.then((read) => read.release())).rejects.toThrow(unavailableMessage);
    }
  },
);

it("distinguishes pre-bind discovery invalidation from post-bind invalidation", async ({
  harness,
}) => {
  const { cfg, sessionKey } = harness;
  harness.write({ sessionId: "pre-bind-check", updatedAt: 1 });
  const ready = createDeferred();
  const pending = prepareSessionMutationFacts({
    cfg,
    sessionKey,
    agentId: "main",
    storageReady: ready.promise,
  });
  const caughtPromise = pending.then(
    (read) => {
      read.release();
      return null;
    },
    (error: unknown) => error,
  );
  sessionChanges.emit({ all: true, scope: "sessions" });
  ready.resolve();
  const caught = await caughtPromise;
  expect(caught).toBeInstanceOf(SessionSharingDiscoveryInvalidatedError);
  expect(caught).toBeInstanceOf(SessionMutationFactsUnavailableError);
});
