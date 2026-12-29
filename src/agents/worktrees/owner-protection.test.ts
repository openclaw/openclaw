import "../../test-utils/prepare-compiled-subprocesses.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import * as sessionReads from "../../config/sessions/session-accessor.entry-read-runtime.js";
import { stageSessionPendingInput } from "../../config/sessions/session-accessor.pending-inputs.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.sqlite-entry.js";
import type { ResolvedSessionEntryStoreTarget } from "../../config/sessions/session-accessor.types.js";
import { createUserPendingInput } from "../../config/sessions/session-pending-input.test-support.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createWorkerSessionPlacementStore } from "../../gateway/worker-environments/placement-store.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import {
  createAgentDatabaseDeletionRefusal,
  createAgentDatabaseHeldRefusal,
  createAgentDatabaseInspectionRefusal,
  recordAgentDatabaseAdmissions,
} from "../../state/agent-database-admission.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import { createManagedWorktreeOwnerPolicy } from "./owner-protection.js";
import { IDLE_GC_MS } from "./retention.js";
import { ManagedWorktreeService } from "./service.js";
import {
  materializeManagedWorktreeFixture,
  useManagedWorktreeTestRepository,
} from "./service.test-support.js";
import type { ManagedWorktreeRecord } from "./types.js";

const mocks = vi.hoisted(() => ({
  placementService: vi.fn(),
  isSessionControllerWorkActive: vi.fn(),
  isSessionMutationActive: vi.fn(),
  runSessionMutation: vi.fn(),
}));

const readOwnersInWorker = sessionReads.readResolvedSessionStoreTargetsInWorker;
const readOwners = vi.spyOn(sessionReads, "readResolvedSessionStoreTargetsInWorker");

const cleanupRecord = {
  id: "worktree",
  name: "archived",
  repoFingerprint: "repository",
  repoRoot: "/repository",
  path: "/worktree",
  branch: "archived",
  baseRef: "main",
  ownerKind: "session",
  ownerId: "agent:main:archived",
  createdAt: 1,
  lastActiveAt: 1,
} satisfies ManagedWorktreeRecord;
const key = cleanupRecord.ownerId;
let policy: ReturnType<typeof createManagedWorktreeOwnerPolicy>;
function ownerEntry(entry?: SessionEntry) {
  readOwners.mockResolvedValue(new Map([[key, { ...target(), entry }]]));
}
const emptyPlacementService = {
  listAsync: async () => [],
  prepareMaintenancePlacements: async () => ({
    placements: [],
    assertCurrent: () => {},
    release: () => {},
  }),
  prepareSessionPlacement: async () => ({
    prepareRead: () => undefined,
    current: () => undefined,
    release: () => {},
  }),
};

// mock-isolation: Tests select the real placement owner or an explicitly empty inventory.
vi.mock("../../gateway/session-worker-placement-context.js", () => ({
  resolveSessionWorkerPlacementContext: () => ({
    workerSessionPlacementService: mocks.placementService(),
  }),
}));
// mock-isolation: Select GC activity and mutation facts; retain real maintenance protection.
vi.mock("../../sessions/session-controller.lifecycle.js", async () => {
  const {
    collectSessionControllerTargets,
    collectSessionMutationIdentities,
    observeSessionControllerProtectionReleases,
  } = await import("../../sessions/session-controller.lifecycle-projections.js");
  return {
    collectSessionControllerTargets,
    collectSessionMutationIdentities,
    observeSessionControllerProtectionReleases,
    isSessionControllerWorkActive: mocks.isSessionControllerWorkActive,
    isSessionMutationActive: mocks.isSessionMutationActive,
    runSessionMutation: mocks.runSessionMutation,
  };
});

function target(
  sessionKey = cleanupRecord.ownerId,
  entry?: SessionEntry,
): ResolvedSessionEntryStoreTarget {
  return {
    agentId: "main",
    canonicalKey: sessionKey,
    requestedKey: sessionKey,
    storeKey: sessionKey,
    storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    entry: entry ?? { sessionId: sessionKey, updatedAt: 1, archivedAt: 1 },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  setRuntimeConfigSnapshot({});
  mocks.placementService.mockReturnValue(emptyPlacementService);
  mocks.isSessionControllerWorkActive.mockReturnValue(false);
  mocks.isSessionMutationActive.mockReturnValue(false);
  mocks.runSessionMutation.mockImplementation(({ run }: { run: () => Promise<unknown> }) => run());
  readOwners.mockImplementation(({ sessionKeys }: { sessionKeys: readonly string[] }) =>
    Promise.resolve(new Map(sessionKeys.map((sessionKey) => [sessionKey, target(sessionKey)]))),
  );
  policy = createManagedWorktreeOwnerPolicy({});
});

afterEach(() => {
  vi.clearAllMocks();
  clearRuntimeConfigSnapshot();
});
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);

function placementStore(prefix: string) {
  const env = { ...process.env, OPENCLAW_STATE_DIR: tempDirs.make(prefix) };
  const store = createWorkerSessionPlacementStore({
    database: openOpenClawStateDatabase({ env }),
  });
  mocks.placementService.mockReturnValue(store);
  return store;
}
const dispatch = (
  store: ReturnType<typeof placementStore>,
  sessionKey: string,
  agentId = "main",
  sessionId = sessionKey,
) => store.startDispatch({ sessionId, sessionKey, agentId });
const localTurn = (sessionId = key, prefix = "cleanup-local") => ({
  sessionId,
  sessionKey: key,
  agentId: "main",
  claimId: `${prefix}-claim`,
  runId: `${prefix}-run`,
  owner: { kind: "local" as const },
});
const mutateOwner = (run: () => Promise<void>) =>
  policy.withOwnerCleanup(cleanupRecord, (withOwnerMutation) => withOwnerMutation(run));
const expectState = (state: ReturnType<typeof policy.readOwnerState>, ownerId = key) =>
  expect(policy.readOwnerState("session", ownerId)).toBe(state);
const expectCleanupState = (state: ReturnType<typeof policy.readOwnerState>) =>
  policy.withOwnerCleanup(cleanupRecord, async () => expectState(state));
const emitRemoval = (sessionKey: string) =>
  sessionChanges.emit({ sessionKey, scope: "session-entry", facts: { kind: "removed" } });

it("skips owner reads when the census has no live session owners", async () => {
  const listPlacements = vi.fn(emptyPlacementService.listAsync);
  mocks.placementService.mockReturnValue({ ...emptyPlacementService, listAsync: listPlacements });
  for (const records of [
    [],
    [
      { ...cleanupRecord, removedAt: 2 },
      { ...cleanupRecord, ownerKind: "manual" as const },
    ],
  ]) {
    const census = await policy.prepareOwners(records);
    expect(census.readOwnerState?.("session", key)).toBe("active");
    expect(census.readOwnerState?.("manual", key)).toBe("other");
  }
  expect(readOwners).not.toHaveBeenCalled();
  expect(listPlacements).not.toHaveBeenCalled();

  const populated = await policy.prepareOwners([cleanupRecord]);
  expect(populated.readOwnerState?.("session", key)).toBe("retired");
  expect(listPlacements).toHaveBeenCalledOnce();
  ownerEntry();
  const absent = await policy.prepareOwners([cleanupRecord]);
  expect(absent.readOwnerState?.("session", key)).toBe("retired");
});

it("uses the worker for cleanup facts and invalidates them after an in-process write", async () => {
  const stateDir = tempDirs.make("worktree-owner-worker-");
  readOwners.mockImplementation(readOwnersInWorker);
  await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
    const scope = { agentId: "main", sessionKey: key };
    await replaceSessionEntry(scope, { sessionId: "real-owner", updatedAt: 1, archivedAt: 1 });
    const sql = observeHostDataSql();
    try {
      await policy.withOwnerCleanup(cleanupRecord, async () => {
        expectState("retired");
        expect(sql.queries).toEqual([]);
        sql.restore();
        await replaceSessionEntry(scope, { sessionId: "real-owner", updatedAt: Date.now() });
        expectState("active");
      });
    } finally {
      sql.restore();
      await cleanupSessionStateForTest({ stateDir });
    }
  });
});

it("classifies a large census off thread and allows archived cleanup until a placement write", async () => {
  const store = placementStore("worktree-owner-census-");
  const records = Array.from({ length: 609 }, (_, index) => ({
    ...cleanupRecord,
    id: `worktree-${index}`,
    ownerId: `agent:main:census-${index}`,
  }));
  const live = records[0]!.ownerId;
  await dispatch(store, live);
  const sql = observeHostDataSql();
  try {
    const census = await policy.prepareOwners(records);
    expect(records.map(({ ownerId }) => census.readOwnerState?.("session", ownerId))).toEqual([
      "active",
      ...Array.from({ length: records.length - 1 }, () => "retired"),
    ]);
    expect(sql.queries).toEqual([]);
    const archived = records[1]!;
    await policy.withOwnerCleanup(archived, (withOwnerMutation) =>
      withOwnerMutation(async () => {
        expectState("retired", archived.ownerId);
        await dispatch(store, archived.ownerId);
        expectState("active", archived.ownerId);
      }),
    );
    expect(sql.queries).toEqual([]);
  } finally {
    sql.restore();
  }
});

const initializeRepository = useManagedWorktreeTestRepository();
it("keeps worktrees of missing chats only while an agent database is unavailable", async () => {
  const stateDir = tempDirs.make("worktree-owner-refused-database-");
  readOwners.mockImplementation(readOwnersInWorker);
  await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
    const repoRoot = await initializeRepository(stateDir);
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const create = (name: string, ownerId = `agent:main:${name}`) =>
      materializeManagedWorktreeFixture({
        env,
        stateDir,
        repoRoot,
        name,
        ownerKind: "session",
        ownerId,
        now: Date.now(),
      });
    const service = new ManagedWorktreeService({ env, getConfig: () => ({}) });
    const refused = createAgentDatabaseInspectionRefusal({
      agentId: "former",
      paths: [`${stateDir}/agents/writer/agent/openclaw-agent.sqlite`],
      reason: "Owner differs",
    });
    try {
      const missing = await create("missing");
      const archived = await create("archived");
      const incognito = await create("private", "agent:main:dashboard:incognito-missing");
      await replaceSessionEntry(
        { agentId: "main", sessionKey: "agent:main:archived", sessionId: "archived" },
        { sessionId: "archived", updatedAt: 1, archivedAt: 1 },
      );
      recordAgentDatabaseAdmissions([refused]);
      const { removed } = await service.gc(createManagedWorktreeOwnerPolicy({}));
      expect(removed.toSorted()).toEqual([archived.id, incognito.id].toSorted());
      recordAgentDatabaseAdmissions([
        createAgentDatabaseDeletionRefusal(refused),
        createAgentDatabaseHeldRefusal("held", refused.paths),
      ]);
      expect((await service.gc(createManagedWorktreeOwnerPolicy({}))).removed).toEqual([
        missing.id,
      ]);
    } finally {
      recordAgentDatabaseAdmissions([]);
      await cleanupSessionStateForTest({ stateDir });
    }
  });
});

it("rechecks refused databases before removing a prepared worktree", async () => {
  ownerEntry();
  await policy.prepareOwners([cleanupRecord]);
  await mutateOwner(async () => {
    expectState("retired");
    recordAgentDatabaseAdmissions([
      createAgentDatabaseInspectionRefusal({ agentId: "former", paths: ["/former"], reason: "x" }),
    ]);
    try {
      expectState("active");
    } finally {
      recordAgentDatabaseAdmissions([]);
    }
  });
});

it.each([
  ["recent interaction", 2 * 3_600_000, false, false, false],
  ["expired interaction", IDLE_GC_MS + 3_600_001, false, false, true],
  ["recent registry", IDLE_GC_MS + 3_600_001, false, false, false],
  ["archived", 2 * 3_600_000, true, false, true],
  ["live or queued", IDLE_GC_MS + 3_600_001, false, true, false],
] as const)(
  "retains resumable finished owners through the idle window (%s)",
  async (_case, age, archived, active, removed) => {
    const stateDir = tempDirs.make("worktree-owner-terminal-history-");
    readOwners.mockImplementation(readOwnersInWorker);
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      const repoRoot = await initializeRepository(stateDir);
      const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
      const now = Date.now();
      const record = await materializeManagedWorktreeFixture({
        env,
        stateDir,
        repoRoot,
        name: "dashboard",
        ownerKind: "session",
        ownerId: key,
        now: archived || _case === "recent registry" ? now : now - IDLE_GC_MS - 3_600_001,
      });
      const service = new ManagedWorktreeService({ env, getConfig: () => ({}) });
      const scope = { agentId: "main", sessionKey: key, sessionId: "finished-owner" };
      await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
      for (let index = 0; index < 7; index++) {
        const receipt = await stageSessionPendingInput(
          scope,
          createUserPendingInput(`input-${index}`, "synthetic input", `user-${index}`),
        );
        receipt!.finish(index === 6 ? "cancelled" : "interrupted", "failed");
        await receipt!.settled?.();
      }
      try {
        await replaceSessionEntry(scope, {
          sessionId: scope.sessionId,
          updatedAt: Date.now() - IDLE_GC_MS - 3_600_001,
          lastInteractionAt: Date.now() - age,
          status: "done",
          ...(archived ? { archivedAt: Date.now() } : {}),
        });
        mocks.isSessionControllerWorkActive.mockReturnValue(active);
        expect((await service.gc(policy)).removed).toEqual(removed ? [record.id] : []);
      } finally {
        await cleanupSessionStateForTest({ stateDir });
      }
    });
  },
);

it("protects an archived owner when an in-process local turn starts after cleanup preparation", async () => {
  const store = placementStore("worktree-owner-local-");
  await mutateOwner(async () => {
    expectState("retired");
    await store.claimTurn(localTurn());
    expectState("active");
  });
});

it.each(["canonical-key", "shared-key", "session-id"])(
  "protects a remote placement matched by %s",
  async (match) => {
    const store = placementStore("worktree-owner-missing-");
    ownerEntry(
      match === "session-id"
        ? { sessionId: "remote-session", updatedAt: 1, archivedAt: 1 }
        : undefined,
    );
    await dispatch(
      store,
      match === "session-id" ? `${key}:previous` : key,
      "other",
      "remote-session",
    );
    if (match === "shared-key") {
      const claim = await store.claimTurn(localTurn("local-session", "finished-local"));
      await store.releaseTurn(claim);
    }
    const census = await policy.prepareOwners([cleanupRecord]);
    expect(census.readOwnerState?.("session", key)).toBe("active");
    await mutateOwner(async () => expectState("active"));
  },
);

it("cancels queued cleanup before the preceding session mutation finishes", async ({ signal }) => {
  const lifecycle = await vi.importActual<
    typeof import("../../sessions/session-controller.lifecycle.js")
  >("../../sessions/session-controller.lifecycle.js");
  mocks.runSessionMutation.mockImplementation(lifecycle.runSessionMutation);
  const sessionId = "queued-cleanup-session";
  ownerEntry({ sessionId, updatedAt: 1, archivedAt: 1 });
  const cfg = { session: { store: "/worktree-cleanup-policy/sessions.json" } };
  const gate = createEnteredGate();
  const blocker = lifecycle.runSessionMutation({
    policy: "wait",
    scope: resolveSessionStorePathCore(cfg.session.store, { agentId: "main" }),
    identities: [key, sessionId],
    run: gate.wait,
  });
  const remove = vi.fn(async () => {});
  const abort = new AbortController();
  const reason = new Error("worktree maintenance stopped");
  let pending: Promise<void> | undefined;
  try {
    await withinTest(gate.entered, signal);
    pending = createManagedWorktreeOwnerPolicy(cfg).withOwnerCleanup(
      cleanupRecord,
      (withOwnerMutation) => withOwnerMutation(remove),
      abort.signal,
    );
    abort.abort(reason);
    await expect(withinTest(pending, signal)).rejects.toBe(reason);
    expect(remove).not.toHaveBeenCalled();
  } finally {
    gate.release();
    await Promise.allSettled([blocker, pending]);
  }
});

it("uses one worker owner read through cleanup and refuses committed changes before deletion", async () => {
  await mutateOwner(async () => {
    expectState("retired");
    emitRemoval(`${key}:unrelated`);
    expectState("retired");
    emitRemoval(key);
    expectState("active");
  });
  expect(readOwners).toHaveBeenCalledTimes(1);
  expectState("active");
  await expectCleanupState("retired");
});

it("exempts its own cleanup fence while preserving new work admission", async () => {
  mocks.isSessionMutationActive.mockReturnValue(true);
  await policy.withOwnerCleanup(cleanupRecord, async (withOwnerMutation) => {
    expectState("active");
    await withOwnerMutation(async () => {
      expectState("retired");
      expectState("active", `${key}:other`);
      mocks.isSessionControllerWorkActive.mockReturnValue(true);
      expectState("active");
    });
  });
});

it("defers an owner that became active after the census", async () => {
  const census = await policy.prepareOwners([cleanupRecord]);
  expect(census.readOwnerState?.("session", key)).toBe("retired");
  ownerEntry({ sessionId: key, updatedAt: Date.now() });
  await expectCleanupState("active");
});

it.each([
  ["failed", () => readOwners.mockRejectedValue(new Error("unavailable session store"))],
  ["missing", () => readOwners.mockResolvedValue(new Map())],
] as const)("defers unreadable or missing cleanup preparation (%s)", async (_result, arrange) => {
  arrange();
  const census = await policy.prepareOwners([cleanupRecord]);
  expect(census.readOwnerState?.("session", cleanupRecord.ownerId)).toBe("active");
  await expect(policy.withOwnerCleanup(cleanupRecord, async () => {})).rejects.toThrow();
});

it("defers cleanup when placement preparation is unavailable", async () => {
  mocks.placementService.mockReturnValue({
    ...emptyPlacementService,
    prepareMaintenancePlacements: async () => {
      throw new Error("unreadable placement");
    },
  });
  const remove = vi.fn(async () => {});
  await expect(mutateOwner(remove)).rejects.toThrow("unreadable placement");
  expect(remove).not.toHaveBeenCalled();
});
