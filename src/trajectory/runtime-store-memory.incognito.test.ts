import { afterEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { SessionActorStorage } from "../config/sessions/session-actor-contract.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import { runWithSessionActorStorage } from "../config/sessions/session-actor-storage-binding.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { createTrajectoryEvent } from "./runtime-store.test-support.js";
import { createTrajectoryRuntimeRecorder } from "./runtime.js";

vi.mock("node:sqlite", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:sqlite")>()),
  DatabaseSync: vi.fn(function () {
    throw new Error("Incognito trajectory opened SQLite");
  }),
}));
vi.mock("node:worker_threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:worker_threads")>()),
  Worker: vi.fn(function () {
    throw new Error("Incognito trajectory allocated a worker");
  }),
}));

const authority = { assertCurrent() {}, assertReadable() {}, authorize() {} };
const lifetime = { assertCurrent() {}, assertReadable() {} };
const DAY_MS = 24 * 60 * 60 * 1000;

afterEach(() => {
  clearRuntimeConfigSnapshot();
  memorySessionActorOwners.reset();
});

async function rowsFor(storage: SessionActorStorage, sessionId: string) {
  const rows = await storage.read(
    { type: "session.trajectory.rows", input: { sessionId } },
    authority,
  );
  return rows.map((row) => row.event.runId);
}

it("retains and then sweeps another incognito session's aged run through the memory actor", async () => {
  const stateDir = "/synthetic/incognito-trajectory";
  const storePath = resolveIncognitoOpenClawAgentSqlitePath({
    agentId: "main",
    env: { OPENCLAW_STATE_DIR: stateDir },
  });
  const writerKey = "agent:main:dashboard:incognito-trajectory-writer";
  const siblingKey = "agent:main:dashboard:incognito-trajectory-sibling";
  const writerSessionId = "writer-session";
  const siblingSessionId = "sibling-session";

  const owner = memorySessionActorOwners.get({ agentId: "main", path: storePath });
  const writer = await owner.acquire({ database: owner.identity, sessionKey: writerKey }, lifetime);
  const sibling = await owner.acquire(
    { database: owner.identity, sessionKey: siblingKey },
    lifetime,
  );
  for (const [actor, sessionId] of [
    [writer, writerSessionId],
    [sibling, siblingSessionId],
  ] as const) {
    const created = await actor.storage!.mutate(
      {
        type: "session.entry.create",
        input: { entry: { sessionId, updatedAt: Date.now(), incognito: true } },
      },
      authority,
    );
    expect(created.kind).toBe("committed");
  }

  const sevenDaysAgo = new Date(Date.now() - 7 * DAY_MS).toISOString();
  const seeded = await sibling.storage!.mutate(
    {
      type: "session.trajectory.append",
      input: {
        sessionId: siblingSessionId,
        events: [
          createTrajectoryEvent({ type: "seeded-old", runId: "run-old", ts: sevenDaysAgo }),
        ].map((event) => ({ runId: event.runId, ts: event.ts, line: JSON.stringify(event) })),
        maxRuntimeBytes: 1024 * 1024,
      },
    },
    authority,
  );
  expect(seeded.kind).toBe("committed");
  expect(await rowsFor(sibling.storage!, siblingSessionId)).toEqual(["run-old"]);

  const binding = { actor: writer, authority, agentId: "main", path: storePath };
  const recorder = await runWithSessionActorStorage(binding, () =>
    createTrajectoryRuntimeRecorder({
      env: { OPENCLAW_STATE_DIR: stateDir },
      sessionId: writerSessionId,
      sessionKey: writerKey,
      sessionTarget: {
        agentId: "main",
        sessionId: writerSessionId,
        sessionKey: writerKey,
        storePath,
      },
    }),
  );
  expect(recorder).not.toBeNull();
  recorder!.recordEvent("writer-default");
  await recorder!.flush();
  expect(await rowsFor(writer.storage!, writerSessionId)).toHaveLength(1);
  expect(await rowsFor(sibling.storage!, siblingSessionId)).toEqual(["run-old"]);

  setRuntimeConfigSnapshot({ session: { maintenance: { trajectoryMaxAge: "3d" } } });
  const tightened = await runWithSessionActorStorage(binding, () =>
    createTrajectoryRuntimeRecorder({
      env: { OPENCLAW_STATE_DIR: stateDir },
      sessionId: writerSessionId,
      sessionKey: writerKey,
      sessionTarget: {
        agentId: "main",
        sessionId: writerSessionId,
        sessionKey: writerKey,
        storePath,
      },
    }),
  );
  expect(tightened).not.toBeNull();
  tightened!.recordEvent("writer-tightened");
  await tightened!.flush();

  expect(await rowsFor(sibling.storage!, siblingSessionId)).toEqual([]);
  const writerRows = await rowsFor(writer.storage!, writerSessionId);
  expect(writerRows.length).toBeGreaterThan(0);
  const writerEntry = await writer.storage!.read(
    { type: "session.entry.read", input: {} },
    authority,
  );
  expect(writerEntry?.sessionId).toBe(writerSessionId);
});
