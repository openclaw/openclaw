import { deserialize } from "node:v8";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import * as brokerReply from "../../infra/sqlite-worker-broker-reply.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import { REQUEST as SESSION } from "./placement-dispatch-test-fixtures.js";
import {
  FORCED_WORKER_ABANDONMENT_ERROR,
  type WorkerSessionPlacementRecord,
} from "./placement-record.js";
import { usePlacementStoreFixture } from "./placement-store-fixture.test-support.js";
import {
  journalOwner,
  placementClaim,
  placementSource,
  placementTransition,
} from "./placement-suite.test-support.js";
import {
  advancePlacementFixtureToActive,
  writePlacementEnvironmentFixture,
} from "./placement-test-fixtures.js";
import { workspaceJournal } from "./workspace-manifest-fixtures.test-support.js";

const fixture = usePlacementStoreFixture();

it("continues a committed dispatch after its real worker reply is corrupted", async () => {
  const { store } = fixture;
  const receive = brokerReply.receiveSqliteWorkerReply;
  let corrupted = 0;
  vi.spyOn(brokerReply, "receiveSqliteWorkerReply").mockImplementation((slot, reply, owner) => {
    if (slot.current?.request.type === "execute" && reply.ok && !reply.transfer && !reply.input) {
      const value: unknown = deserialize(reply.value);
      if (
        isRecord(value) &&
        value.sessionId === SESSION.sessionId &&
        isRecord(value.placement) &&
        value.placement.state === "requested"
      ) {
        corrupted += 1;
        return receive(slot, { ...reply, value: new Uint8Array([0]) }, owner);
      }
    }
    return receive(slot, reply, owner);
  });
  const placement = await store.startDispatch(SESSION);
  expect(corrupted).toBe(1);
  expect(placement).toEqual(store.get(SESSION.sessionId));
  expect(
    await store.transition({
      sessionId: SESSION.sessionId,
      from: "requested",
      to: "provisioning",
      expectedGeneration: placement.generation,
      patch: { environmentId: "environment-after-lost-reply" },
    }),
  ).toMatchObject({ state: "provisioning", generation: placement.generation + 1 });
});

it.each(["replaced", "cleanup", "claim", "move"] as const)(
  "rechecks the complete %s source in the redispatch transaction",
  async (scenario) => {
    const { store, database } = fixture;
    const request = {
      ...SESSION,
      executionMode: scenario === "claim" ? ("remote-exec" as const) : ("worker-turn" as const),
    };
    const active = await advancePlacementFixtureToActive(store, database, request);
    const owner = placementTransition(active);
    if (scenario === "claim") {
      await store.claimTurn(placementClaim(active, "previous"));
      runOpenClawStateWriteTransaction(
        ({ db }) => {
          db.prepare(`UPDATE worker_session_placements SET state = 'failed',
              transition_generation = transition_generation + 3,
              recovery_error = 'previous worker failure', terminal_reason = 'previous worker failure',
              terminal_at_ms = 1 WHERE session_id = ?`).run(SESSION.sessionId);
        },
        { database },
      );
    } else {
      if (scenario === "move") {
        await store.beginPlacementMove({
          sessionId: SESSION.sessionId,
          source: placementSource(active),
          target: { kind: "gateway" },
        });
      }
      const draining =
        scenario === "move" ? store.get(SESSION.sessionId) : await store.startDrain(owner);
      if (draining?.state !== "draining") {
        throw new Error("expected draining worker placement");
      }
      const reconciling = await store.startReconcile({
        ...owner,
        expectedGeneration: draining.generation,
      });
      await store.fail({
        sessionId: SESSION.sessionId,
        expectedGeneration: reconciling.generation,
        recoveryError: "worker stopped",
      });
    }
    const { placement: failed } = await store.getWithMoveAsync(SESSION.sessionId);
    if (failed?.state !== "failed") {
      throw new Error("expected failed worker placement");
    }
    writePlacementEnvironmentFixture(database, {
      environmentId: active.environmentId,
      state: scenario === "cleanup" ? "destroying" : "destroyed",
      ownerEpoch: active.activeOwnerEpoch + 1,
      attachedSessionIds: [],
    });
    if (scenario === "replaced") {
      const replacement = await store.startDispatch(request);
      await store.fail({
        sessionId: SESSION.sessionId,
        expectedGeneration: replacement.generation,
        recoveryError: "replacement failed",
      });
    }
    const before = store.get(SESSION.sessionId);
    const dispatch = store.startDispatch({
      ...request,
      executionMode: "remote-exec",
      expectedPlacement: failed,
    });
    await expect(dispatch).rejects.toThrow(
      scenario === "replaced" || scenario === "claim"
        ? "changed before redispatch"
        : scenario === "cleanup"
          ? "still requires recovery"
          : "pending workspace recovery",
    );
    expect(store.get(SESSION.sessionId)).toEqual(before);
  },
);

it.each(["reclaimed", "failed"] as const)(
  "keeps the old mode of a %s chat until the write that assigns its new machine",
  async (state) => {
    const { store, database } = fixture;
    const stored = () =>
      runOpenClawStateWriteTransaction(
        ({ db }) =>
          db
            .prepare(
              "SELECT state, execution_mode, environment_id FROM worker_session_placements WHERE session_id = ?",
            )
            .get(SESSION.sessionId),
        { database },
      );
    const active = await advancePlacementFixtureToActive(store, database, {
      ...SESSION,
      executionMode: "worker-turn",
    });
    const owner = placementTransition(active);
    const draining = await store.startDrain(owner);
    const { generation: expectedGeneration } = await store.startReconcile({
      ...owner,
      expectedGeneration: draining.generation,
    });
    const { sessionId } = SESSION;
    await (state === "failed"
      ? store.fail({ sessionId, expectedGeneration, recoveryError: "worker stopped" })
      : store.transition({ sessionId, from: "reconciling", to: state, expectedGeneration }));
    writePlacementEnvironmentFixture(database, {
      environmentId: active.environmentId,
      state: "destroyed",
      ownerEpoch: active.activeOwnerEpoch + 1,
      attachedSessionIds: [],
    });
    const finished = store.get(sessionId);
    if (finished?.state !== state) {
      throw new Error("expected a finished chat");
    }
    expect(finished.executionMode).toBe("remote-exec");
    expect(stored()).toEqual({
      state,
      execution_mode: "worker-turn",
      environment_id: active.environmentId,
    });

    await store.startDispatch({
      ...SESSION,
      executionMode: finished.executionMode,
      expectedPlacement: finished,
    });
    expect(stored()).toEqual({
      state: "requested",
      execution_mode: "remote-exec",
      environment_id: null,
    });
  },
);

type PreviousJournal = "applied" | "unapplied" | "forced" | "pending";

async function failPlacementWithJournal(journalState: PreviousJournal) {
  const { store, database } = fixture;
  const active = await advancePlacementFixtureToActive(store, database, SESSION, {
    environmentId: "provider-a-environment",
  });
  const owner = journalOwner(active);
  const claim = await store.claimTurn(placementClaim(active, "previous-result"));
  await store.markWorkspaceResultPending(claim);
  const journal = workspaceJournal(active.workspaceBaseManifestRef, `sha256:${"d".repeat(64)}`);
  await store.beginWorkspaceReconciliation(owner, journal);
  if (journalState !== "unapplied") {
    await store.updateWorkspaceBaseManifest({ claim, manifestRef: journal.currentManifestRef });
  }
  if (journalState === "pending") {
    runOpenClawStateWriteTransaction(
      ({ db }) => {
        db.prepare(`UPDATE worker_session_placements SET state = 'failed',
            transition_generation = transition_generation + 3, turn_claim_owner = NULL,
            turn_claim_id = NULL, turn_claim_run_id = NULL, turn_claim_generation = NULL,
            turn_claim_owner_epoch = NULL, recovery_error = 'previous worker failure',
            terminal_reason = 'previous worker failure', terminal_at_ms = 1
            WHERE session_id = ?`).run(SESSION.sessionId);
      },
      { database },
    );
  } else {
    const [pending] = await store.listPendingWorkspaceResultsAsync(SESSION.sessionId);
    await store.failWorkspaceResultAndReleaseTurn(
      pending!,
      new Error(
        journalState === "forced"
          ? FORCED_WORKER_ABANDONMENT_ERROR
          : "Cloud workspace changed during final reconciliation",
      ),
    );
  }
  writePlacementEnvironmentFixture(database, {
    environmentId: active.environmentId,
    state: "destroyed",
    ownerEpoch: active.activeOwnerEpoch + 1,
    attachedSessionIds: [],
  });
  const { placement: failed } = await store.getWithMoveAsync(SESSION.sessionId);
  if (failed?.state !== "failed") {
    throw new Error("expected failed worker placement");
  }
  return { failed, owner, journal };
}

function replacementIdentity(
  route: "fresh" | "redispatch",
  failed: Extract<WorkerSessionPlacementRecord, { state: "failed" }>,
) {
  return route === "fresh"
    ? SESSION
    : { ...SESSION, executionMode: failed.executionMode, expectedPlacement: failed };
}

it.each(["fresh", "redispatch"] as const)(
  "settles a superseded applied journal when %s dispatch admits another provider",
  async (route) => {
    const { store, database } = fixture;
    const previous = await failPlacementWithJournal("applied");
    const active = await advancePlacementFixtureToActive(
      store,
      database,
      replacementIdentity(route, previous.failed),
      { environmentId: "provider-b-environment", ownerEpoch: 11 },
    );
    const owner = journalOwner(active);
    expect(await store.loadWorkspaceReconciliation(owner)).toBeUndefined();
    expect(await store.listWorkspaceReconciliationOwners()).toEqual([]);

    const claim = await store.claimTurn(placementClaim(active, "replacement-result"));
    await store.markWorkspaceResultPending(claim);
    const journal = workspaceJournal(active.workspaceBaseManifestRef, `sha256:${"e".repeat(64)}`);
    await store.beginWorkspaceReconciliation(owner, journal);
    await store.updateWorkspaceBaseManifest({ claim, manifestRef: journal.currentManifestRef });
    await expect(store.acceptWorkspaceResult(claim)).resolves.toBeUndefined();
    expect(await store.loadWorkspaceReconciliation(owner)).toBeUndefined();

    await expect(store.loadWorkspaceReconciliation(previous.owner)).rejects.toThrow(
      "Cannot reconcile stale worker workspace",
    );
    await expect(
      store.beginWorkspaceReconciliation(previous.owner, previous.journal),
    ).rejects.toThrow("Cannot reconcile stale worker workspace");
    expect(await store.listWorkspaceReconciliationOwners()).toEqual([]);
  },
);

it.each([
  ["unapplied", "fresh"],
  ["unapplied", "redispatch"],
  ["forced", "fresh"],
  ["forced", "redispatch"],
  ["pending", "fresh"],
  ["pending", "redispatch"],
] as const)("keeps a recoverable %s journal blocking %s dispatch", async (journalState, route) => {
  const { store } = fixture;
  const previous = await failPlacementWithJournal(journalState);
  const before = {
    placement: store.get(SESSION.sessionId),
    journals: await store.listWorkspaceReconciliationOwners(),
    pending: await store.listPendingWorkspaceResultsAsync(SESSION.sessionId),
  };
  expect(before.journals).toEqual([previous.owner]);
  await expect(store.startDispatch(replacementIdentity(route, previous.failed))).rejects.toThrow(
    "still has pending workspace recovery",
  );
  expect({
    placement: store.get(SESSION.sessionId),
    journals: await store.listWorkspaceReconciliationOwners(),
    pending: await store.listPendingWorkspaceResultsAsync(SESSION.sessionId),
  }).toEqual(before);
});
