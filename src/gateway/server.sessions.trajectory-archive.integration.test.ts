import { expect, onTestFinished, test, vi } from "vitest";
import { closeGatewayTestWebSocket } from "../../test/helpers/gateway-websocket.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import * as logs from "../trajectory/runtime-log.js";
import {
  appendSqliteTrajectoryRuntimeEvents,
  createTrajectoryEvent,
} from "../trajectory/runtime-store.test-support.js";
import { connectReq, openWs, withGatewayServer } from "./server.auth.test-helpers.js";
import { installGatewayTestHooks, rpcReq, testState } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

test("acknowledges a registered cursor and reports the next run without reading unrelated logs", async () => {
  const agentId = "main";
  const storePath = resolveOpenClawAgentSqlitePath({ agentId });
  const previous = testState.sessionConfig;
  onTestFinished(() => {
    testState.sessionConfig = previous;
  });
  testState.sessionConfig = { maintenance: { trajectoryArchiveGuard: true } };
  const first = Date.now() - 4 * 60 * 60 * 1_000;
  const sessions = ["target", "next", "unrelated"];
  for (const [index, sessionId] of sessions.entries()) {
    const at = first + index * 60_000;
    await upsertSessionEntryCore(
      { agentId, storePath, sessionKey: "agent:main:" + sessionId },
      { sessionId, updatedAt: at },
    );
    appendSqliteTrajectoryRuntimeEvents({ agentId, storePath, sessionId }, [
      createTrajectoryEvent({ type: "session.ended", sessionId, ts: new Date(at).toISOString() }),
    ]);
  }
  await withGatewayServer(async ({ port }) => {
    const ws = await openWs(port);
    try {
      expect((await connectReq(ws)).ok).toBe(true);
      const status = await rpcReq(ws, "sessions.trajectoryArchive.status", { agentId });
      expect(status, status.error?.message).toMatchObject({
        ok: true,
        payload: { registeredThrough: 3, acknowledgedThrough: 0 },
      });
      using visits = vi.spyOn(logs, "visitTrajectoryLog");
      const before = Date.now();
      const ack = await rpcReq<{ oldestUnacknowledgedAgeMs: number }>(
        ws,
        "sessions.trajectoryArchive.ack",
        { agentId, cursor: 1 },
      );
      expect(ack, ack.error?.message).toMatchObject({
        ok: true,
        payload: { acknowledgedThrough: 1 },
      });
      const nextAt = first + 60_000;
      expect(ack.payload?.oldestUnacknowledgedAgeMs).toBeGreaterThanOrEqual(before - nextAt);
      expect(ack.payload?.oldestUnacknowledgedAgeMs).toBeLessThanOrEqual(Date.now() - nextAt);
      expect(visits.mock.calls.map(([file]) => file).toSorted()).toEqual(
        sessions
          .slice(0, 2)
          .map((id) => logs.trajectoryLogPath(storePath, id))
          .toSorted(),
      );
    } finally {
      await closeGatewayTestWebSocket(ws);
    }
  });
});
