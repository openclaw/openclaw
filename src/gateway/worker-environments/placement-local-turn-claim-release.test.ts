import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  resetAgentEventsForTest,
  rotateAgentEventLifecycleGeneration,
} from "../../infra/agent-events.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../../infra/agent-run-registry.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { useStateDatabaseTempDirs } from "../../test-utils/state-database-temp-dirs.js";
import type { WorkerSessionPlacementIdentity } from "./placement-record.js";
import { ensureLocal, query, turnClaimValues } from "./placement-row-codec.js";
import {
  createWorkerSessionPlacementStore,
  type WorkerSessionPlacementStore,
} from "./placement-store.js";
import { ActiveTurnClaimError } from "./placement-turn-claims.js";

const SESSION: WorkerSessionPlacementIdentity = {
  sessionId: "session-leaked-local-claim",
  agentId: "main",
  sessionKey: "agent:main:leaked-local-claim",
};

describe("leaked local turn claims", () => {
  const tempDirs = useStateDatabaseTempDirs();
  let root: string;
  let database: OpenClawStateDatabase;
  let store: WorkerSessionPlacementStore;

  function open() {
    database = openOpenClawStateDatabase({ env: { OPENCLAW_STATE_DIR: root } });
    store = createWorkerSessionPlacementStore({ database, now: () => 1_000 });
  }

  beforeEach(() => {
    resetAgentEventsForTest({ preserveListeners: true });
    root = tempDirs.make("openclaw-leaked-claim-");
    open();
  });

  afterEach(() => {
    resetAgentEventsForTest({ preserveListeners: true });
  });

  const deliver = (runId: string) =>
    store.claimTurn({ ...SESSION, owner: { kind: "local" }, claimId: `claim-${runId}`, runId });

  function startRun(runId: string) {
    const ownerToken = claimAgentRunContext(
      runId,
      { sessionKey: SESSION.sessionKey, sessionId: SESSION.sessionId, agentId: SESSION.agentId },
      { trackOwner: true },
    );
    return () => releaseAgentRunContext(runId, ownerToken);
  }

  it("admits the next delivery after a restart drops a durable local claim", async () => {
    // A row persisted by an earlier Gateway process whose turn never released.
    runOpenClawStateWriteTransaction(
      ({ db }) => {
        ensureLocal(db, SESSION, 1_000);
        executeSqliteQuerySync(
          db,
          query(db)
            .updateTable("worker_session_placements")
            .set(
              turnClaimValues({
                owner: "local",
                ownerEpoch: null,
                generation: 0,
                claimId: "claim-dead-process",
                runId: "run-dead-process",
              }),
            )
            .where("session_id", "=", SESSION.sessionId),
        );
      },
      { database },
    );
    await closeStateDatabaseForTest();
    open();

    expect(await store.clearLocalTurnClaimsAfterRestartAsync()).toBe(1);
    const next = await deliver("run-after-restart");
    expect(store.validateTurnClaim(next)).toBe(true);
  });

  it("admits the next delivery after the process holding an in-memory local claim is gone", async () => {
    await deliver("run-before-restart");
    await closeStateDatabaseForTest();
    open();

    await store.clearLocalTurnClaimsAfterRestartAsync();
    const next = await deliver("run-after-restart");
    expect(store.validateTurnClaim(next)).toBe(true);
  });

  it("releases a local claim left by an earlier Gateway epoch on the next delivery", async () => {
    const endRun = startRun("run-earlier-epoch");
    const leaked = await deliver("run-earlier-epoch");
    // An in-process Gateway restart retires every owner of the previous lifecycle.
    rotateAgentEventLifecycleGeneration();
    endRun();

    const next = await deliver("run-current-epoch");
    expect(store.validateTurnClaim(next)).toBe(true);
    expect(store.validateTurnClaim(leaked)).toBe(false);
  });

  it("releases a local claim left by an earlier Gateway epoch at startup", async () => {
    const leaked = await deliver("run-untracked-earlier-epoch");
    rotateAgentEventLifecycleGeneration();

    expect(await store.clearLocalTurnClaimsAfterRestartAsync()).toBe(1);
    expect(store.validateTurnClaim(leaked)).toBe(false);
    expect((await store.getAsync(SESSION.sessionId))?.turnClaim ?? null).toBeNull();
    const next = await deliver("run-after-startup");
    expect(store.validateTurnClaim(next)).toBe(true);
  });

  it("releases a local claim whose run ended without releasing it", async () => {
    const endRun = startRun("run-died-mid-turn");
    const leaked = await deliver("run-died-mid-turn");
    // The run registry is clean while the claim is not: the incident's signature.
    endRun();

    const next = await deliver("run-next-delivery");
    expect(store.validateTurnClaim(next)).toBe(true);
    expect(store.validateTurnClaim(leaked)).toBe(false);
    await store.releaseTurn(next);
  });

  it("keeps a local claim that a live run still holds", async () => {
    const endRun = startRun("run-still-live");
    const live = await deliver("run-still-live");

    await expect(deliver("run-competing")).rejects.toBeInstanceOf(ActiveTurnClaimError);
    expect(await store.clearLocalTurnClaimsAfterRestartAsync()).toBe(0);
    expect(store.validateTurnClaim(live)).toBe(true);

    endRun();
    await store.releaseTurn(live);
    const next = await deliver("run-after-live");
    expect(store.validateTurnClaim(next)).toBe(true);
  });

  it("keeps a current-epoch local claim whose holder has no run to prove it dead", async () => {
    const held = await deliver("run-without-context");

    await expect(deliver("run-competing")).rejects.toBeInstanceOf(ActiveTurnClaimError);
    expect(store.validateTurnClaim(held)).toBe(true);
  });
});
