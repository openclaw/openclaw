import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getCurrentConfigObject,
  installConfigWriteGatewayHooks,
  sendConfigApply,
} from "../../test/helpers/gateway/config-rpc-gateway.js";
import { resolveDefaultAgentDir } from "../agents/agent-scope.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import {
  loadSqliteTrajectoryRuntimeEvents,
  type SqliteTrajectoryRuntimeScope,
} from "../trajectory/runtime-store.sqlite.js";
import {
  appendSqliteTrajectoryRuntimeEvents,
  createTrajectoryEvent,
} from "../trajectory/runtime-store.test-support.js";
import { createTrajectoryRuntimeRecorder } from "../trajectory/runtime.js";

const sweeps = vi.hoisted(() => ({ pending: [] as (Promise<void> | undefined)[] }));

vi.mock("../trajectory/runtime-retention.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../trajectory/runtime-retention.js")>();
  return {
    ...actual,
    scheduleSqliteTrajectoryRuntimeRetention: (
      ...args: Parameters<typeof actual.scheduleSqliteTrajectoryRuntimeRetention>
    ) => {
      const pending = actual.scheduleSqliteTrajectoryRuntimeRetention(...args);
      sweeps.pending.push(pending);
      return pending;
    },
  };
});

afterEach(() => {
  sweeps.pending.length = 0;
});

async function drainSweeps(): Promise<(Promise<void> | undefined)[]> {
  const drained: (Promise<void> | undefined)[] = [];
  for (;;) {
    const batch = sweeps.pending.splice(0);
    if (batch.length === 0) {
      return drained;
    }
    drained.push(...batch);
    await Promise.all(batch);
  }
}

function target(sessionId: string): SqliteTrajectoryRuntimeScope & {
  agentId: string;
  sessionKey: string;
  storePath: string;
} {
  return {
    agentId: "main",
    sessionId,
    sessionKey: `agent:main:${sessionId}`,
    storePath: path.join(resolveDefaultAgentDir({}), "openclaw-agent.sqlite"),
  };
}

async function eventTypes(scope: SqliteTrajectoryRuntimeScope) {
  return (await loadSqliteTrajectoryRuntimeEvents(scope)).map((event) => event.type);
}

describe("gateway-applied trajectory retention config", () => {
  installConfigWriteGatewayHooks();

  it("sweeps a seven-day-old run once the Gateway applies trajectoryMaxAge", async () => {
    const current = target("trajectory-gateway");
    const history = target("trajectory-history");
    await replaceSessionEntry(current, { sessionId: current.sessionId, updatedAt: 1 });
    await replaceSessionEntry(history, { sessionId: history.sessionId, updatedAt: 1 });
    appendSqliteTrajectoryRuntimeEvents(history, [
      createTrajectoryEvent({
        type: "historical",
        sessionId: history.sessionId,
        ts: new Date(Date.now() - 7 * 86_400_000).toISOString(),
        payloadSize: 64,
      }),
    ]);
    expect(await eventTypes(history)).toEqual(["historical"]);

    const recorder = await createTrajectoryRuntimeRecorder({
      sessionId: current.sessionId,
      sessionKey: current.sessionKey,
      sessionTarget: current,
    });
    expect(recorder).not.toBeNull();
    recorder!.recordEvent("before-apply");
    await recorder!.flush();
    const defaultSweeps = await drainSweeps();
    expect(defaultSweeps.length).toBeGreaterThan(0);
    expect(defaultSweeps.every((pending) => pending !== undefined)).toBe(true);
    expect(await eventTypes(history)).toEqual(["historical"]);

    const original = await getCurrentConfigObject();
    const applied = await sendConfigApply(
      {
        raw: JSON.stringify({
          ...original.config,
          session: { maintenance: { trajectoryMaxAge: "3d" } },
        }),
        baseHash: original.hash,
      },
      45_000,
    );
    expect(applied.ok).toBe(true);
    expect(getRuntimeConfigSnapshot()?.session?.maintenance?.trajectoryMaxAge).toBe("3d");

    recorder!.recordEvent("after-apply");
    await recorder!.flush();
    const appliedSweeps = await drainSweeps();
    expect(appliedSweeps.length).toBeGreaterThan(0);
    expect(appliedSweeps.every((pending) => pending !== undefined)).toBe(true);

    expect(await eventTypes(history)).toEqual([]);
    expect(await eventTypes(current)).toEqual(["before-apply", "after-apply"]);
  });
});
