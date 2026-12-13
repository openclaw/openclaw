import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import {
  collectNestedErrorCandidates,
  extractErrorCode,
} from "@openclaw/normalization-core/error-coercion";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { listDirectoryTreeStrictSync } from "../../infra/directory-walk.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import { revokeSqliteDatabaseAdmissionsForPath } from "../../infra/sqlite-database-admission.js";
import * as integrity from "../../infra/sqlite-integrity-worker.js";
import type { SqliteWorkerRequest } from "../../infra/sqlite-worker-contract.js";
import * as writerQueue from "../../shared/store-writer-queue.js";
import { closeCachedOpenClawAgentDatabase } from "../../state/openclaw-agent-db-lifecycle.js";
import { invalidateOpenClawAgentDatabaseValidation } from "../../state/openclaw-agent-db-validation-cache.js";
import {
  closeOpenClawAgentDatabaseByPath,
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  getOpenClawAgentDatabaseIfOpen,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../config.js";
import { resolveStateDir } from "../paths.js";
import {
  loadSessionEntry,
  onSessionIdentityMutation,
  patchSessionEntryCore,
  createSessionEntryWithTranscript,
} from "./session-accessor.js";
import {
  patchSessionEntryTarget,
  replaceSessionEntry,
  replaceSessionEntrySync,
} from "./session-accessor.sqlite-entry.js";
import { createWorkerSqliteIntegrityGate } from "./session-accessor.sqlite-integrity-counter.test-support.js";
import { observeNativeSqliteIntegrityChecks } from "./session-accessor.sqlite-native-integrity.test-support.js";
import {
  resolveSqliteScope,
  runExclusiveSqliteSessionWrite,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";

const roots = createTempDirTracker();
const worker = vi.hoisted(() => ({
  gate: undefined as ReturnType<typeof createWorkerSqliteIntegrityGate> | undefined,
}));
vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  const { observeWorkerSqliteIntegrity } =
    await import("./session-accessor.sqlite-integrity-counter.test-support.js");
  return {
    ...actual,
    Worker: observeWorkerSqliteIntegrity(actual.Worker, () => worker.gate),
  };
});
const pending: Promise<unknown>[] = [];
const releases: Array<() => void> = [];
let queued = vi.spyOn(writerQueue, "runQueuedStoreWrite");

beforeEach(() => {
  resetConfigRuntimeState();
  setRuntimeConfigSnapshot({}, {});
  queued = vi.spyOn(writerQueue, "runQueuedStoreWrite");
});

afterEach(async () => {
  for (const release of releases.splice(0)) {
    release();
  }
  await Promise.allSettled(pending.splice(0));
  let joined = -1;
  while (joined !== queued.mock.results.length) {
    joined = queued.mock.results.length;
    await Promise.allSettled(
      queued.mock.results.flatMap((result) => (result.type === "return" ? [result.value] : [])),
    );
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  memorySessionActorOwners.reset();
  if (worker.gate) {
    expect([...worker.gate.workers].every((observed) => observed.threadId === -1)).toBe(true);
    worker.gate = undefined;
  }
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetConfigRuntimeState();
  roots.cleanup();
});

function own<T>(promise: Promise<T>): Promise<T> {
  pending.push(promise);
  void promise.catch(() => {});
  return promise;
}

function fixture(sessionKey = "agent:main:admission") {
  const root = roots.make("session-patch-admission-");
  const env = { OPENCLAW_STATE_DIR: root };
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  const scope = { agentId: "main", env, sessionKey };
  replaceSessionEntrySync(scope, { sessionId: "original", updatedAt: 1 });
  const database = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope)));
  return { root, env, scope, database, databasePath: database.path };
}

async function memoryFixture() {
  const root = roots.make("session-memory-patch-admission-");
  const env = { OPENCLAW_STATE_DIR: root };
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  const scope = { agentId: "main", env, sessionKey: "agent:main:dashboard:incognito-admission" };
  await createSessionEntryWithTranscript(scope, () => ({
    ok: true,
    entry: { sessionId: "original", updatedAt: 1, incognito: true },
  }));
  return { root, env, scope };
}

function evictHandle(databasePath: string) {
  const database = getOpenClawAgentDatabaseIfOpen({ agentId: "main", path: databasePath });
  if (!database) {
    throw new Error("Fixture lost its cached handle before eviction");
  }
  closeCachedOpenClawAgentDatabase(database);
  expect(database.db.isOpen).toBe(false);
}

function closeCold(f: ReturnType<typeof fixture>) {
  evictHandle(f.databasePath);
  invalidateOpenClawAgentDatabaseValidation(f.databasePath, "a maintenance write");
  revokeSqliteDatabaseAdmissionsForPath(f.databasePath);
}

function requireSchemaRepair(databasePath: string) {
  using database = openNodeSqliteDatabase(databasePath);
  database.exec("DROP INDEX idx_agent_transcript_message_idempotency");
}

function nativeChecks(databasePath: string) {
  let parentChecks = 0;
  observeNativeSqliteIntegrityChecks(databasePath, () => {
    parentChecks += 1;
  });
  return () => parentChecks;
}

function holdWorkerValidation(databasePath: string) {
  const gate = createWorkerSqliteIntegrityGate(databasePath);
  worker.gate = gate;
  gate.arm();
  releases.push(gate.release);
  return { entered: { promise: gate.entered }, release: { resolve: gate.release } };
}

// SQLite locks the open file on Windows. Pause after capturing its identity,
// before the worker opens it, so the test can still replace the actual file.
function holdWorkerOpen(databasePath: string) {
  const observed = createWorkerSqliteIntegrityGate(databasePath);
  worker.gate = observed;
  const entered = createDeferred();
  let send: (() => void) | undefined;
  // oxlint-disable-next-line typescript/unbound-method -- Preserve the intercepted Worker receiver.
  const post = Worker.prototype.postMessage;
  const spy = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
    this: Worker,
    request: SqliteWorkerRequest,
    transferList,
  ) {
    if (request?.type === "open" && request.databasePath === databasePath) {
      spy.mockRestore();
      observed.workers.add(this);
      send = () => post.call(this, request, transferList);
      entered.resolve();
      return;
    }
    return post.call(this, request, transferList);
  });
  const release = () => {
    const dispatch = send;
    send = undefined;
    dispatch?.();
  };
  releases.push(release);
  return { entered, release: { resolve: release } };
}

async function expectAdmission(
  gate: ReturnType<typeof holdWorkerValidation>,
  operation: Promise<unknown>,
) {
  const entered = await Promise.race([
    gate.entered.promise.then(() => true),
    operation.then(
      () => false,
      () => false,
    ),
  ]);
  expect(entered, "cold patch settled before a pending native admission could be observed").toBe(
    true,
  );
}

it.each(["sessions.json", "custom.json"])(
  "keeps concurrent first writes in one custom store (%s)",
  async (filename) => {
    const root = roots.make("session-patch-first-writes-");
    const env = { OPENCLAW_STATE_DIR: root };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const storePath = path.join(root, "custom-store", filename);
    const entries = ["first", "second", "third"].map((name) => ({
      sessionKey: `agent:main:${name}`,
      entry: {
        sessionId: `session-${name}`,
        updatedAt: Date.now(),
      },
    }));
    await Promise.all(
      entries.map(({ sessionKey, entry }) =>
        own(replaceSessionEntry({ env, storePath, sessionKey }, entry)),
      ),
    );
    expect(
      entries.map(({ sessionKey }) => loadSessionEntry({ env, storePath, sessionKey })?.sessionId),
    ).toEqual(entries.map(({ entry }) => entry.sessionId));
    expect(
      fs.readdirSync(path.dirname(storePath)).filter((entryName) => entryName.endsWith(".sqlite")),
    ).toHaveLength(1);
  },
);

it.each([
  ["target", "preparation"],
  ["entry", "commit"],
] as const)("keeps %s %s integrity checks off the caller thread", async (kind, phase) => {
  const f = fixture();
  if (phase === "preparation") {
    closeCold(f);
  }
  const parentChecks = nativeChecks(f.databasePath);
  const update = () => {
    if (phase === "commit") {
      closeCold(f);
    }
    return { label: "updated" };
  };
  const operation = own(
    kind === "entry"
      ? patchSessionEntryCore(f.scope, update, { skipMaintenance: true })
      : patchSessionEntryTarget(
          {
            agentId: "main",
            storePath: f.databasePath,
            target: { canonicalKey: f.scope.sessionKey, storeKeys: [f.scope.sessionKey] },
          },
          update,
          { skipMaintenance: true },
        ),
  );
  await expect(operation).resolves.toMatchObject({ sessionId: "original", label: "updated" });
  expect(loadSessionEntry(f.scope)).toMatchObject({ sessionId: "original", label: "updated" });
  expect(parentChecks()).toBe(0);
});

it.each(["worker", "legacy callback", "incognito"] as const)(
  "admits %s updater invocation through its owner",
  async (mode) => {
    const f = mode === "incognito" ? await memoryFixture() : fixture();
    const native = vi.spyOn(integrity, "assertSqliteIntegrityInWorker");
    let called = false;
    const operation = own(
      patchSessionEntryCore(
        f.scope,
        () => {
          called = true;
          return { label: mode };
        },
        {
          skipMaintenance: true,
          assertCommitAllowed: mode === "legacy callback" ? () => {} : undefined,
        },
      ),
    );
    await expect(operation).resolves.toMatchObject({ label: mode });
    expect(called).toBe(true);
    expect(native).not.toHaveBeenCalled();
    if (mode === "incognito") {
      expect(fs.readdirSync(f.root)).toEqual([]);
    }
  },
);

it("returns an accepted unchanged patch receipt without publishing a new source", async () => {
  const f = fixture();
  const options = { skipMaintenance: true, preserveActivity: true };
  await patchSessionEntryCore(f.scope, () => ({}), options);
  const onCommitted = vi.fn();
  const onCommittedSource = vi.fn();
  const committed = await patchSessionEntryCore(f.scope, () => ({}), {
    ...options,
    onCommitted,
    onCommittedSource,
  });
  expect(committed).toMatchObject({ sessionId: "original", updatedAt: 1 });
  expect(onCommitted).toHaveBeenCalledExactlyOnceWith(committed);
  expect(onCommittedSource).not.toHaveBeenCalled();
  expect(loadSessionEntry(f.scope)).toEqual(committed);
});

it.each([true])(
  "captures the queued state owner before admission (ambient=%s)",
  async (ambient) => {
    const f = fixture();
    const original = { ...f.scope, env: { ...f.env } };
    const successor = roots.make("session-patch-successor-");
    const release = createDeferred();
    releases.push(() => release.resolve());
    const blocker = own(
      runExclusiveSqliteSessionWrite(
        resolveSqliteScope(original),
        async () => {
          await release.promise;
        },
        "session.transcript.batch",
      ),
    );
    const scope = ambient ? { agentId: "main", sessionKey: original.sessionKey } : f.scope;
    const operation = own(
      patchSessionEntryCore(
        scope,
        () => {
          expect(
            getOpenClawAgentDatabaseIfOpen({ agentId: "main", path: f.databasePath }),
          ).toBeUndefined();
          return { label: "original owner" };
        },
        { skipMaintenance: true },
      ),
    );
    if (ambient) {
      vi.stubEnv("OPENCLAW_STATE_DIR", successor);
    } else {
      f.env.OPENCLAW_STATE_DIR = successor;
    }
    evictHandle(f.databasePath);
    release.resolve();
    await blocker;
    await expect(operation).resolves.toMatchObject({
      sessionId: "original",
      label: "original owner",
    });
    expect(loadSessionEntry(original)).toMatchObject({ label: "original owner" });
    expect(fs.readdirSync(successor)).toEqual([]);
  },
);

it("keeps the physical database owner for logical rows in a shared store", async () => {
  const f = fixture();
  const storePath = path.join(f.root, "shared.sqlite");
  openOpenClawAgentDatabase({ agentId: "main", env: f.env, path: storePath });
  const main = { ...f.scope, storePath, sessionKey: "agent:main:kept" };
  const secondary = { ...main, agentId: "secondary", sessionKey: "agent:secondary:shared" };
  replaceSessionEntrySync(main, { sessionId: "kept", updatedAt: 1 });
  replaceSessionEntrySync(secondary, { sessionId: "secondary", updatedAt: 1 });
  evictHandle(storePath);
  await expect(
    own(
      patchSessionEntryCore(
        secondary,
        () => {
          expect(
            getOpenClawAgentDatabaseIfOpen({ agentId: "main", path: storePath }),
          ).toBeUndefined();
          return { label: "shared owner" };
        },
        { skipMaintenance: true },
      ),
    ),
  ).resolves.toMatchObject({ sessionId: "secondary", label: "shared owner" });
  expect(loadSessionEntry(main)).toMatchObject({ sessionId: "kept" });
  expect(
    openOpenClawAgentDatabase({ agentId: "main", env: f.env, path: storePath })
      .db.prepare("SELECT agent_id FROM schema_meta")
      .get(),
  ).toMatchObject({ agent_id: "main" });
  expect(
    fs.existsSync(path.join(f.root, "agents", "secondary", "agent", "openclaw-agent.sqlite")),
  ).toBe(false);
});

it("retains FIFO, caller context and publication across cold admission", async () => {
  const f = fixture();
  closeOpenClawAgentDatabaseByPath(f.databasePath);
  invalidateOpenClawAgentDatabaseValidation(f.databasePath, "a maintenance write");
  revokeSqliteDatabaseAdmissionsForPath(f.databasePath);
  requireSchemaRepair(f.databasePath);
  const gate = holdWorkerValidation(f.databasePath);
  const contexts = new AsyncLocalStorage<string>();
  const order: string[] = [];
  const updateRelease = createDeferred();
  releases.push(() => updateRelease.resolve());
  const enteredUpdater = createDeferred();
  let holdUpdater = false;
  const unsubscribe = onSessionIdentityMutation((mutation) => {
    if (mutation.kind !== "delete" && mutation.current.sessionKeys.includes(f.scope.sessionKey)) {
      order.push(`published:${mutation.current.sessionId}`);
    }
  });
  try {
    const first = own(
      contexts.run("first", () =>
        patchSessionEntryCore(
          f.scope,
          async () => {
            order.push(`update:${contexts.getStore()}`);
            enteredUpdater.resolve();
            if (holdUpdater) {
              await updateRelease.promise;
            }
            return { sessionId: "first" };
          },
          { skipMaintenance: true, onCommitted: () => order.push(`commit:${contexts.getStore()}`) },
        ),
      ),
    );
    await expectAdmission(gate, first);
    holdUpdater = true;
    const second = own(
      contexts.run("second", () =>
        patchSessionEntryCore(
          f.scope,
          (entry) => {
            order.push(`update:${contexts.getStore()}:${entry.sessionId}`);
            return { sessionId: "second" };
          },
          { skipMaintenance: true, onCommitted: () => order.push(`commit:${contexts.getStore()}`) },
        ),
      ),
    );
    expect(order).toEqual([]);
    gate.release.resolve();
    await enteredUpdater.promise;
    expect(order).toEqual(["update:first"]);
    updateRelease.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual([
      "update:first",
      "commit:first",
      "published:first",
      "update:second:first",
      "commit:second",
      "published:second",
    ]);
    expect(loadSessionEntry(f.scope)?.sessionId).toBe("second");
  } finally {
    unsubscribe();
    gate.release.resolve();
    updateRelease.resolve();
  }
});

it.each(["dispose", "physical replacement"] as const)(
  "rejects %s before updater admission and recovers the lane",
  async (mode) => {
    const f = fixture();
    closeCold(f);
    requireSchemaRepair(f.databasePath);
    const windowsReplacement = process.platform === "win32" && mode === "physical replacement";
    const gate = windowsReplacement
      ? holdWorkerOpen(f.databasePath)
      : holdWorkerValidation(f.databasePath);
    const update = vi.fn(() => ({ label: "must not commit" }));
    const committed = vi.fn();
    const operation = own(
      patchSessionEntryCore(f.scope, update, { skipMaintenance: true, onCommitted: committed }),
    );
    try {
      await expectAdmission(gate, operation);
      expect(update).not.toHaveBeenCalled();
      if (mode === "dispose") {
        closeOpenClawAgentDatabaseByPath(f.databasePath);
      } else {
        const replacementPath = `${f.databasePath}.replacement`;
        fs.copyFileSync(f.databasePath, replacementPath);
        if (windowsReplacement) {
          // A retained descriptor can move, but Windows refuses overwriting it.
          fs.renameSync(f.databasePath, `${f.databasePath}.previous`);
        }
        fs.renameSync(replacementPath, f.databasePath);
      }
      gate.release.resolve();
      await expect(operation).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof Error &&
          (/closed|revoked|replaced|changed/.test(error.message) ||
            collectNestedErrorCandidates(error).some(
              (cause) =>
                cause instanceof Error &&
                cause.name === "SqliteWorkerError" &&
                extractErrorCode(cause) === "closed",
            )),
      );
      expect(update).not.toHaveBeenCalled();
      expect(committed).not.toHaveBeenCalled();
      expect(loadSessionEntry(f.scope)).not.toHaveProperty("label");
      await expect(
        own(
          patchSessionEntryCore(f.scope, () => ({ label: "successor" }), { skipMaintenance: true }),
        ),
      ).resolves.toMatchObject({ label: "successor" });
    } finally {
      gate.release.resolve();
    }
  },
);

it.each(["cancel", "revoke"] as const)(
  "rechecks %s authority after cold commit admission",
  async (mode) => {
    const f = fixture();
    const gate = holdWorkerValidation(f.databasePath);
    let allowed = true;
    const revoked = new Error("authority revoked during commit admission");
    const committed = vi.fn();
    const operation = own(
      patchSessionEntryCore(
        f.scope,
        () => {
          closeCold(f);
          requireSchemaRepair(f.databasePath);
          return { sessionId: "uncommitted" };
        },
        {
          skipMaintenance: true,
          shouldCommit: () => mode !== "cancel" || allowed,
          assertCommitAllowed: () => {
            if (!allowed && mode === "revoke") {
              throw revoked;
            }
          },
          onCommitted: committed,
        },
      ),
    );
    try {
      await expectAdmission(gate, operation);
      allowed = false;
      gate.release.resolve();
      if (mode === "cancel") {
        await expect(operation).resolves.toBeNull();
      } else {
        await expect(operation).rejects.toBe(revoked);
      }
      expect(committed).not.toHaveBeenCalled();
      expect(loadSessionEntry(f.scope)?.sessionId).toBe("original");
      expect(
        getOpenClawAgentDatabaseIfOpen({ agentId: "main", env: f.env })?.db.isTransaction,
      ).toBe(false);
    } finally {
      gate.release.resolve();
    }
  },
);

it.each(["relative native reopen"] as const)(
  "pins the selected root for %s patch work",
  async () => {
    const home = roots.make("session-patch-root-selection-");
    const ownerRoot = path.join(home, "state");
    const successor = path.join(home, "next-cwd");
    fs.mkdirSync(ownerRoot);
    fs.mkdirSync(successor);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(home);
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      OPENCLAW_HOME: home,
      OPENCLAW_CONFIG_PATH: path.join(ownerRoot, "openclaw.json"),
      OPENCLAW_STATE_DIR: "state",
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", ownerRoot);
    const scope = { agentId: "main", env, sessionKey: "agent:main:root-selection" };
    const original = { ...scope, env: { ...env, OPENCLAW_STATE_DIR: ownerRoot } };
    expect(resolveStateDir(env)).toBe(ownerRoot);
    replaceSessionEntrySync(original, { sessionId: "original", updatedAt: 1 });
    const database = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(original)));
    const selectedPath = database.path;
    const shiftOwner = () => {
      cwd.mockReturnValue(successor);
    };
    const updaterEntered = createDeferred();
    const operation = own(
      patchSessionEntryCore(
        scope,
        () => {
          evictHandle(selectedPath);
          shiftOwner();
          updaterEntered.resolve();
          return { label: "retained selected root" };
        },
        {
          skipMaintenance: true,
          assertCommitAllowed: () => {},
        },
      ),
    );
    await awaitGateBeforeSettlement(
      updaterEntered.promise,
      operation,
      "Patch settled before its root-selection updater",
    );
    expect(resolveStateDir(env)).toBe(path.join(successor, "state"));
    await expect(operation).resolves.toMatchObject({
      sessionId: "original",
      label: "retained selected root",
    });
    expect(loadSessionEntry(original)).toMatchObject({
      sessionId: "original",
      label: "retained selected root",
    });
    expect(env.OPENCLAW_STATE_DIR).toBe("state");
    expect(listDirectoryTreeStrictSync(successor).map((entry) => entry.relativePath)).toEqual([]);
  },
);
