import path from "node:path";
import { expect, test, vi } from "vitest";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { createReadService } from "./server-methods/cron-read.test-support.js";
import { rpcReq, writeSessionStore } from "./test-helpers.js";
import {
  browserSessionTabMocks,
  directSessionReq,
  setupGatewaySessionsTestHarness,
} from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir, openClient } = setupGatewaySessionsTestHarness();

test("a write-scoped archive skips active and disabled automation bindings independently", async () => {
  const { storePath } = await createSessionStoreDir();
  const targets = ["free", "enabled", "disabled", "replaced", "racing", "untouched"].map((id) => ({
    key: `agent:main:topic-${id}`,
    expectedSessionId: id,
  }));
  await writeSessionStore({
    storePath,
    agentId: "main",
    entries: Object.fromEntries(
      targets.map(({ key, expectedSessionId }) => [
        key,
        { sessionId: expectedSessionId, updatedAt: Date.now() },
      ]),
    ),
  });
  const { ws: admin } = await openClient({ scopes: ["operator.admin"] });
  const { ws: writer } = await openClient({ scopes: ["operator.write"] });
  try {
    const jobs = [];
    for (const [index, enabled] of [
      [1, true],
      [2, false],
    ] as const) {
      const result = await rpcReq<{ id: string }>(admin, "cron.add", {
        agentId: "main",
        name: targets[index]!.expectedSessionId,
        enabled,
        wakeMode: "next-heartbeat",
        schedule: { kind: "every", everyMs: 86400000 },
        sessionTarget: "session:" + targets[index]!.key,
        payload: { kind: "agentTurn", message: "Scheduled check" },
        delivery: { mode: "none" },
      });
      expect(result.ok, result.error?.message).toBe(true);
      jobs.push({ id: result.payload!.id, enabled, index });
    }
    const result = await rpcReq<{ outcomes: { ok: boolean }[] }>(writer, "sessions.patchMany", {
      targets: [...targets.slice(0, 3), { key: targets[3]!.key, expectedSessionId: "previous" }],
      patch: { archived: true, archiveIfNoAutomation: true },
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload?.outcomes.map(({ ok }) => ok)).toEqual([true, false, false, false]);
    const readRow = (index: number) =>
      loadSessionEntry({ storePath, agentId: "main", sessionKey: targets[index]!.key });
    expect(readRow(0)?.archivedAt).toEqual(expect.any(Number));
    for (const index of [1, 2, 3]) {
      expect(readRow(index)?.sessionId).toBe(targets[index]!.expectedSessionId);
      expect(readRow(index)?.archivedAt).toBeUndefined();
    }
    const archivedTarget = "session:" + targets[0]!.key;
    const afterArchive = await rpcReq(admin, "cron.add", {
      agentId: "main",
      name: "new destination",
      enabled: false,
      wakeMode: "next-heartbeat",
      schedule: { kind: "every", everyMs: 86400000 },
      sessionTarget: archivedTarget,
      payload: { kind: "agentTurn", message: "Scheduled check" },
      delivery: { mode: "none" },
    });
    expect(afterArchive.ok).toBe(false);
    expect(afterArchive.error?.message).toContain("archived conversation");
    const afterRetarget = await rpcReq(admin, "cron.update", {
      id: jobs[0]!.id,
      patch: { sessionTarget: archivedTarget },
    });
    expect(afterRetarget.ok).toBe(false);
    expect(afterRetarget.error?.message).toContain("archived conversation");
    const [archive, retarget] = await Promise.all([
      rpcReq(writer, "sessions.patch", {
        ...targets[4],
        archived: true,
        archiveIfNoAutomation: true,
      }),
      rpcReq(admin, "cron.update", {
        id: jobs[0]!.id,
        patch: { sessionTarget: "session:" + targets[4]!.key },
      }),
    ]);
    expect([archive.ok, retarget.ok].filter(Boolean)).toHaveLength(1);
    expect(readRow(4)?.archivedAt !== undefined).toBe(archive.ok);
    for (const job of jobs) {
      const { payload } = await rpcReq<{ enabled: boolean; sessionTarget: string }>(
        admin,
        "cron.get",
        { id: job.id },
      );
      const destination = job.index === 1 && retarget.ok ? 4 : job.index;
      expect(payload).toMatchObject({
        enabled: job.enabled,
        sessionTarget: "session:" + targets[destination]!.key,
      });
    }
    expect(readRow(5)).toMatchObject({ sessionId: targets[5]!.expectedSessionId });
    expect(readRow(5)?.archivedAt).toBeUndefined();
  } finally {
    writer.close();
    admin.close();
  }
});

test("an unavailable automation store refuses before lifecycle effects", async () => {
  const { dir, storePath } = await createSessionStoreDir();
  const key = "agent:main:topic-unavailable";
  await writeSessionStore({
    storePath,
    agentId: "main",
    entries: { [key]: { sessionId: "same", updatedAt: 1, label: "Before" } },
  });
  const absent = path.join(dir, "absent-cron-state");
  const cron = createReadService({
    env: { OPENCLAW_STATE_DIR: absent },
    storePath: path.join(absent, "cron", "jobs.json"),
    cronEnabled: false,
    enqueueSystemEvent: vi.fn(),
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
  });
  try {
    const response = await directSessionReq(
      "sessions.patch",
      {
        key,
        expectedSessionId: "same",
        archived: true,
        archiveIfNoAutomation: true,
        label: "After",
      },
      { context: { cron } },
    );
    expect(response).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(browserSessionTabMocks.closeTrackedBrowserTabsForSessions).not.toHaveBeenCalled();
    const row = loadSessionEntry({ storePath, agentId: "main", sessionKey: key });
    expect(row?.archivedAt).toBeUndefined();
    expect(row?.label).toBe("Before");
  } finally {
    cron.stop();
  }
});
