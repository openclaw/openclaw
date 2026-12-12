import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";

const { fakeSessionOwner, fakeSessionGenerationModule, fakeSessionEntryReadModule } =
  await vi.hoisted(() => import("../../../plugins/memory-audience.test-support.js"));

const mocks = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }));

// mock-isolation: the fake session owner replaces SQLite generation facts.
vi.mock(
  "../../../config/sessions/session-delivery-generation.js",
  () => fakeSessionGenerationModule,
);
// mock-isolation: the fake session owner replaces worker-thread session reads.
vi.mock("../../../config/sessions/session-entry-read-runtime.js", () => fakeSessionEntryReadModule);
// mock-isolation: captures the attempt's log levels without emitting them.
vi.mock("../logger.js", () => ({ log: { warn: mocks.warn, info: mocks.info, debug: vi.fn() } }));

import { resolveEmbeddedAttemptMemoryAudience } from "./attempt-memory-audience.js";

const ROOT_KEY = "agent:main:root";
const CHILD_KEY = "agent:main:subagent:child";
const STORE_PATH = "/tmp/openclaw-attempt-memory-audience/main.sqlite";
const entry = () => ({ sessionId: randomUUID(), lifecycleRevision: randomUUID(), updatedAt: 1 });

const attempt = {
  agentId: "main",
  sessionKey: CHILD_KEY,
  sessionId: "child-session",
  run: { senderIsOwner: false },
  admission: { entry: { sessionId: "child-session", updatedAt: 1 }, storePath: STORE_PATH },
};

// A spawned child whose receipt names its parent's incarnation at spawn time.
function spawnedChildAttempt(kind: "current" | "stale" | "unverified") {
  const parent = { ...entry(), chatType: "direct" as const };
  const child = {
    ...entry(),
    spawnedBy: ROOT_KEY,
    parentSessionKey: ROOT_KEY,
    spawnedBySessionId: parent.sessionId,
    parentSessionLifecycleRevision: parent.lifecycleRevision,
    spawnedBySenderIsOwner: true,
  };
  fakeSessionOwner.rows.set(ROOT_KEY, parent);
  fakeSessionOwner.rows.set(CHILD_KEY, child);
  if (kind === "stale") {
    fakeSessionOwner.rows.delete(ROOT_KEY);
  } else if (kind === "unverified") {
    fakeSessionOwner.pendingKeys.add(ROOT_KEY);
  }
  return {
    ...attempt,
    sessionId: child.sessionId,
    admission: { entry: child, storePath: STORE_PATH },
  };
}

beforeEach(() => {
  mocks.warn.mockReset();
  mocks.info.mockReset();
  fakeSessionOwner.reset();
});

// No memory provider is loaded here: plugin tools receive the audience whichever
// provider owns the slot.
it("gives a spawned child its root audience", async () => {
  const resolved = await resolveEmbeddedAttemptMemoryAudience(spawnedChildAttempt("current"));
  expect(resolved.memoryAudience).toMatchObject({ kind: "owner-private", agentId: "main" });
  resolved.release();
  expect(fakeSessionOwner.activeLeases).toBe(0);
});

it.each(["unstamped", "stale", "unverified"] as const)(
  "denies %s lineage with the appropriate repair log",
  async (kind) => {
    const params = kind === "unstamped" ? attempt : spawnedChildAttempt(kind);
    const resolved = await resolveEmbeddedAttemptMemoryAudience(params);
    expect(resolved.memoryAudience).toBeUndefined();
    expect(mocks.warn).toHaveBeenCalledTimes(kind === "stale" ? 1 : 0);
    if (kind === "stale") {
      const [message] = mocks.warn.mock.calls[0] as [string];
      expect(message).toContain(`session ${CHILD_KEY} has stale lineage`);
      expect(message).toContain("Respawn it from a current session");
    }
    if (kind === "unstamped") {
      expect(fakeSessionOwner.workerReads).toEqual([]);
    }
    if (kind !== "stale") {
      expect(fakeSessionOwner.activeLeases).toBe(0);
    }
    if (kind === "unverified") {
      expect(mocks.info).toHaveBeenCalledWith(
        expect.stringContaining("could not verify the lineage"),
        expect.objectContaining({ kind: "unverified", sessionKey: CHILD_KEY }),
      );
    }
  },
);
