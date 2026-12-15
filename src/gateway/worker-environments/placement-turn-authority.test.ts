import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BoundAgentRunSessionTarget } from "../../agents/run-session-target.types.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { requireOpenClawStateDatabaseIdentity } from "../../state/openclaw-state-db-cache.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { placementTurnOwner, type WorkerSessionPlacementIdentity } from "./placement-record.js";
import {
  createWorkerSessionPlacementStore,
  type WorkerSessionPlacementStore,
} from "./placement-store.js";
import {
  advancePlacementFixtureToActive,
  createPlacementTurnClaimFixtureOps,
} from "./placement-test-fixtures.js";
import {
  isPlacementTurnToolAuthorized,
  stagePlacementTurnClaimWorkerPublication,
  stagePlacementTurnToolWorkerPublication,
} from "./placement-turn-authority.js";
import { createPlacementWorkspaceResultOps } from "./placement-workspace-result.js";

const SESSION: WorkerSessionPlacementIdentity = {
  sessionId: "session-placement-claim-close",
  agentId: "main",
  sessionKey: "agent:main:placement-claim-close",
};
let root: string;
let database: OpenClawStateDatabase;
let store: WorkerSessionPlacementStore;
let sessionTarget: BoundAgentRunSessionTarget;

beforeEach(async () => {
  root = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "openclaw-placement-authority-"),
  );
  database = openOpenClawStateDatabase({ env: { OPENCLAW_STATE_DIR: root } });
  store = createWorkerSessionPlacementStore({ database });
  sessionTarget = { ...SESSION, storePath: path.join(root, "sessions.json") };
});
afterEach(async () => {
  await closeStateDatabaseForTest();
  await fs.rm(root, { recursive: true, force: true });
});
function advanceToActive(executionMode: "worker-turn" | "remote-exec" = "worker-turn") {
  return advancePlacementFixtureToActive(store, database, { ...SESSION, executionMode });
}

function workerClaimInput(name: string, active: Awaited<ReturnType<typeof advanceToActive>>) {
  return {
    ...SESSION,
    claimId: `claim-${name}`,
    runId: `run-${name}`,
    owner: placementTurnOwner(active),
  };
}

it("publishes native pending-result postimages before observers and rolls back tentative changes", async () => {
  const active = await advanceToActive();
  const claim = await store.claimTurn(workerClaimInput("native-result", active));
  await store.markWorkspaceResultPending(claim);
  const pending = store.preparedWorkspaceResult(claim)!;
  const results = createPlacementWorkspaceResultOps({
    path: database.path,
    instanceId: pending.gatewayInstanceId,
    now: () => 9_000,
    read: () => database.db,
    write: (write) => runOpenClawStateWriteTransaction(({ db }) => write(db), { database }),
  });
  const observed: Array<number | null | undefined> = [];
  const unsubscribe = sessionChanges.subscribe(() => {
    observed.push(store.preparedWorkspaceResult(claim)?.recoveryRequestedAtMs);
  });
  try {
    expect(() =>
      runOpenClawStateWriteTransaction(
        () => {
          results.handoffWorkspaceResultRecovery(claim);
          throw new Error("rollback native result");
        },
        { database },
      ),
    ).toThrow("rollback native result");
    expect(store.preparedWorkspaceResult(claim)).toBe(pending);
    expect(observed).toEqual([]);
    results.handoffWorkspaceResultRecovery(claim);
    expect(store.preparedWorkspaceResult(claim)?.recoveryRequestedAtMs).toBe(9_000);
    expect(observed).toEqual([9_000]);
    expect(pending.recoveryRequestedAtMs).toBeNull();
    results.abandonWorkspaceResult(store.preparedWorkspaceResult(claim)!);
    expect(store.preparedWorkspaceResult(claim)).toBeUndefined();
    expect(observed).toEqual([9_000, undefined]);
  } finally {
    unsubscribe();
  }
});

it("fences pending tool revocation and cannot revive grants after claim release", async () => {
  const active = await advanceToActive();
  const claim = await store.claimTurn({
    ...SESSION,
    claimId: "tool-publication",
    runId: "tool-publication-run",
    owner: placementTurnOwner(active),
  });
  const identity = requireOpenClawStateDatabaseIdentity({ db: database.db });
  const grant = () =>
    stagePlacementTurnToolWorkerPublication(identity, { claim, toolNames: ["sessions_send"] });
  const authorized = () => isPlacementTurnToolAuthorized(identity, claim, "sessions_send");
  grant().commit();
  expect(authorized()).toBe(true);
  expect(
    isPlacementTurnToolAuthorized(
      identity,
      { ...claim, owner: { kind: "local" } },
      "sessions_send",
    ),
  ).toBe(false);
  const refused = stagePlacementTurnToolWorkerPublication(identity, { claim, toolNames: null });
  expect(authorized()).toBe(false);
  refused.rollback();
  expect(authorized()).toBe(true);
  const delayed = grant();
  await store.releaseTurn(claim);
  expect(authorized()).toBe(false);
  delayed.commit();
  expect(authorized()).toBe(false);
});

it.each([
  { settlement: "commit", replace: true },
  { settlement: "invalidate", replace: true },
  { settlement: "invalidate", replace: false },
] as const)(
  "settles dispatch $settlement authority without revoking a replacement (replace: $replace)",
  async ({ settlement, replace }) => {
    const predecessor = await store.claimTurn({
      ...SESSION,
      claimId: "local-predecessor",
      runId: "local-run",
      owner: { kind: "local" },
    });
    const predecessorAuthority = await store.prepareTurnClaimAuthority(predecessor);
    const previous = store.get(SESSION.sessionId);
    if (!previous) {
      throw new Error("expected local predecessor placement");
    }
    const publication = stagePlacementTurnClaimWorkerPublication(
      requireOpenClawStateDatabaseIdentity({ db: database.db }),
      { ...previous, state: "requested" },
    );
    expect(predecessorAuthority.isCurrent()).toBe(true);
    if (!replace) {
      try {
        const revoked = vi.fn();
        predecessorAuthority.onRevoked(revoked);
        publication.invalidate();
        expect(predecessorAuthority.isCurrent()).toBe(false);
        expect(revoked).toHaveBeenCalledOnce();
        publication.commit();
        expect(predecessorAuthority.isCurrent()).toBe(false);
        expect(revoked).toHaveBeenCalledOnce();
      } finally {
        predecessorAuthority.release();
      }
      return;
    }
    await store.releaseTurn(predecessor);
    const active = await advanceToActive();
    const successor = await store.claimTurn({
      ...SESSION,
      claimId: "worker-successor",
      runId: "worker-run",
      owner: placementTurnOwner(active),
    });
    const successorAuthority = await store.prepareTurnClaimAuthority(successor);
    try {
      publication[settlement]();
      expect(predecessorAuthority.isCurrent()).toBe(false);
      expect(successorAuthority.isCurrent()).toBe(true);
      expect(store.validateTurnClaim(successor)).toBe(true);
    } finally {
      predecessorAuthority.release();
      successorAuthority.release();
    }
  },
);

it.each([
  { mode: "local", failed: false },
  { mode: "worker-turn", failed: false },
  { mode: "remote-exec", failed: false },
  { mode: "remote-exec", failed: true },
] as const)(
  "retains prepared $mode claims across compatible transitions (persisted failed: $failed)",
  async ({ mode, failed }) => {
    const active = mode === "local" ? undefined : await advanceToActive(mode);
    const claim = await store.claimTurn({
      ...SESSION,
      claimId: "claim-prepared-continuity",
      runId: "run-prepared-continuity",
      owner: active ? placementTurnOwner(active) : { kind: "local" },
    });
    if (failed) {
      runOpenClawStateWriteTransaction(
        ({ db }) => {
          db.prepare(`UPDATE worker_session_placements SET state = 'failed',
          recovery_error = 'previous worker failure', terminal_reason = 'previous worker failure',
          terminal_at_ms = 1 WHERE session_id = ?`).run(claim.sessionId);
        },
        { database },
      );
    }
    const authority = await store.prepareTurnClaimAuthority(claim);
    try {
      if (failed) {
        expect(authority.isCurrent()).toBe(true);
        await store.fail({ sessionId: claim.sessionId, recoveryError: "cleanup is still pending" });
      } else if (active) {
        if (claim.owner.kind === "worker") {
          await store.updateAckCursors({ claim, liveEvent: 2 });
          expect(authority.isCurrent()).toBe(true);
          await store.startWorkspaceResultDrain(claim);
        } else {
          await store.startDrain({
            sessionId: claim.sessionId,
            environmentId: active.environmentId,
            ownerEpoch: active.activeOwnerEpoch,
            expectedGeneration: active.generation,
          });
        }
      } else {
        await store.startDispatch(SESSION);
        expect(authority.isCurrent()).toBe(true);
        await store.fail({
          sessionId: claim.sessionId,
          recoveryError: "synthetic dispatch failure",
        });
      }
      expect(authority.isCurrent()).toBe(true);
      if (failed) {
        await store.releaseTurn(claim);
        expect(authority.isCurrent()).toBe(false);
      }
    } finally {
      authority.release();
    }
  },
);

it("rejects a prepared reader reply after an identical claim was released and readmitted", async () => {
  const active = await advanceToActive();
  const input = workerClaimInput("delayed-preparation", active);
  const claim = await store.claimTurn(input);
  const read = store.readProjection.bind(store);
  const observed = createDeferredCore();
  const resume = createDeferredCore();
  vi.spyOn(store, "readProjection").mockImplementationOnce(async (...args) => {
    const result = await read(...args);
    observed.resolve();
    await resume.promise;
    return result;
  });
  const preparing = store.prepareTurnClaimAuthority(claim);
  try {
    await observed.promise;
    await store.releaseTurn(claim);
    const replacement = await store.claimTurn(input);
    resume.resolve();
    await expect(preparing).rejects.toThrow("turn ended");
    const current = await store.prepareTurnClaimAuthority(replacement);
    expect(current.isCurrent()).toBe(true);
    current.release();
  } finally {
    resume.resolve();
    await Promise.allSettled([preparing]);
  }
});

it("keeps authority revoked when COMMIT succeeds but its outcome is lost", async () => {
  const active = await advanceToActive();
  const claim = await store.claimTurn(workerClaimInput("lost-commit", active));
  const authority = await store.prepareTurnClaimAuthority(claim);
  const exec = database.db.exec.bind(database.db);
  const failure = new Error("synthetic lost placement COMMIT outcome");
  const intercepted = vi.spyOn(database.db, "exec").mockImplementation((sql) => {
    exec(sql);
    if (sql === "COMMIT") {
      throw failure;
    }
  });
  try {
    expect(() => createPlacementTurnClaimFixtureOps(database).releaseTurn(claim)).toThrow(failure);
    expect(authority.isCurrent()).toBe(false);
    const persisted = new DatabaseSync(database.path, { readOnly: true });
    try {
      expect(
        persisted
          .prepare("SELECT turn_claim_id FROM worker_session_placements WHERE session_id = ?")
          .get(claim.sessionId),
      ).toMatchObject({ turn_claim_id: null });
    } finally {
      persisted.close();
    }
  } finally {
    intercepted.mockRestore();
    authority.release();
  }
});

it("shares local and worker claim revocation across database aliases", async () => {
  const active = await advanceToActive();
  const worker = await store.claimTurn(workerClaimInput("shared-facade", active));
  const local = await store.claimTurn({
    sessionId: "session-local-restart",
    agentId: "main",
    sessionKey: "agent:main:local-restart",
    claimId: "claim-local-restart",
    runId: "run-local-restart",
    owner: { kind: "local" },
  });
  const workerAuthority = await store.prepareTurnClaimAuthority(worker);
  const localAuthority = await store.prepareTurnClaimAuthority(local);
  const alias = path.join(root, "placement-alias.sqlite");
  await fs.symlink(database.path, alias);
  const facade = createWorkerSessionPlacementStore({
    database: openOpenClawStateDatabase({ path: alias }),
  });
  try {
    expect((await facade.getAsync(local.sessionId))?.turnClaim?.claimId).toBe(local.claimId);
    expect(localAuthority.isCurrent()).toBe(true);
    await facade.releaseTurn(local);
    expect(localAuthority.isCurrent()).toBe(false);
    expect(workerAuthority.isCurrent()).toBe(true);
    await facade.retireSessionPlacementAsync({
      sessionId: local.sessionId,
      expectedState: "local",
      expectedGeneration: local.placementGeneration,
    });
    await facade.authorizeWorkerTurnTools(worker, ["sessions_send"]);
    expect(workerAuthority.isCurrent()).toBe(true);
    await facade.releaseTurn(worker);
    expect(workerAuthority.isCurrent()).toBe(false);
  } finally {
    workerAuthority.release();
    localAuthority.release();
  }
});

it("does not adopt an identical claim from a replacement database", async () => {
  const active = await advanceToActive();
  const input = workerClaimInput("replaced-database", active);
  const original = await store.claimTurn(input);
  const authority = await store.prepareTurnClaimAuthority(original);
  const pathname = database.path;
  await closeStateDatabaseForTest();
  await fs.rename(pathname, `${pathname}.retired`);
  database = openOpenClawStateDatabase({ path: pathname });
  store = createWorkerSessionPlacementStore({ database });
  const replacementPlacement = await advanceToActive();
  const replacement = await store.claimTurn({
    ...input,
    owner: placementTurnOwner(replacementPlacement),
  });
  const next = await store.prepareTurnClaimAuthority(replacement);
  try {
    expect(replacement).toEqual(original);
    expect(authority.isCurrent()).toBe(false);
    expect(next.isCurrent()).toBe(true);
  } finally {
    authority.release();
    next.release();
  }
});
