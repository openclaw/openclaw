import { expect, onTestFinished, test } from "vitest";
import { closeGatewayTestWebSocket } from "../../test/helpers/gateway-websocket.js";
import { getGatewayContextResolver } from "../plugins/runtime/gateway-context-binding.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { getGatewayLifecycleRuntime } from "./server-lifecycle-runtime-context.js";
import { rpcReq, writeSessionStore } from "./test-helpers.js";
import {
  sessionStoreEntry,
  setupGatewaySessionsTestHarness,
} from "./test/server-sessions.test-helpers.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";
import {
  placementClaim,
  placementSource,
  sessionIdentity,
} from "./worker-environments/placement-suite.test-support.js";
import { advancePlacementFixtureToActive } from "./worker-environments/placement-test-fixtures.js";

const { createSessionStoreDir, openClient } = setupGatewaySessionsTestHarness();

test.each([
  ["move", /retry after the move completes/i],
  ["pending-result", /workspace result is pending/i],
] as const)("process list explains a worker %s", async (scenario, message) => {
  await createSessionStoreDir();
  const session = sessionIdentity(`process-list-${scenario}`);
  await writeSessionStore({
    entries: { [session.sessionKey]: sessionStoreEntry(session.sessionId) },
  });
  const database = openOpenClawStateDatabase();
  const placements = createWorkerSessionPlacementStore({ database });
  const active = await advancePlacementFixtureToActive(placements, database, session, {
    environmentId: `environment-${scenario}`,
  });
  if (scenario === "move") {
    await placements.beginPlacementMove({
      sessionId: session.sessionId,
      source: placementSource(active),
      target: { kind: "gateway" },
    });
  } else {
    const claim = await placements.claimTurn(placementClaim(active, "pending"));
    await placements.markWorkspaceResultPending(claim);
  }

  const { ws } = await openClient();
  onTestFinished(() => closeGatewayTestWebSocket(ws));
  const runtime = getGatewayLifecycleRuntime();
  const context = runtime && getGatewayContextResolver(runtime)?.();
  if (!context) {
    throw new Error("Suite Gateway context is unavailable");
  }
  const original = context.workerSessionPlacementService;
  context.workerSessionPlacementService = placements;
  onTestFinished(() => {
    context.workerSessionPlacementService = original;
  });

  const response = await rpcReq(ws, "sessions.processes.list", { key: session.sessionKey });
  expect(response).toMatchObject({
    ok: false,
    error: { code: "UNAVAILABLE", message: expect.stringMatching(message) },
  });
});
