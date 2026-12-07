import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  loadSessionEntry,
  patchSessionEntryCore,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { clearSessionStoreCacheForTest } from "../../config/sessions/store-writer-state.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { persistAgentSession } from "./attempt-execution.shared.js";

const conflictInjection = vi.hoisted(() => ({ remaining: 0 }));
// mock-isolation: lets a test land a real competing commit inside the patch window.
vi.mock("../../config/sessions/session-accessor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/sessions/session-accessor.js")>();
  return {
    ...actual,
    patchSessionEntryCore: vi.fn(
      (
        scope: Parameters<typeof actual.patchSessionEntryCore>[0],
        update: Parameters<typeof actual.patchSessionEntryCore>[1],
        options: Parameters<typeof actual.patchSessionEntryCore>[2],
      ) =>
        actual.patchSessionEntryCore(
          scope,
          async (entry, context) => {
            const patch = await update(entry, context);
            if (conflictInjection.remaining > 0) {
              conflictInjection.remaining -= 1;
              // A real competing writer commits after the patch snapshot was captured,
              // so the data layer's compare-and-swap check fails at commit time.
              await actual.replaceSessionEntry(scope, {
                ...entry,
                updatedAt: (entry.updatedAt ?? 0) + 1,
              });
            }
            return patch;
          },
          options,
        ),
    ),
  };
});

afterEach(clearSessionStoreCacheForTest);
afterEach(() => {
  conflictInjection.remaining = 0;
  vi.mocked(patchSessionEntryCore).mockClear();
});
const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-session-store-");
const sessionKey = "agent:main:main";

function fixture(initialEntry: SessionEntry = { sessionId: "session-1", updatedAt: 1 }) {
  const scope = {
    agentId: "main",
    sessionKey,
    storePath: path.join(sessionDirs.make(), "sessions.json"),
  };
  const sessionStore: Record<string, SessionEntry> = { [sessionKey]: initialEntry };
  return {
    sessionStore,
    seed: (entry: SessionEntry) => replaceSessionEntry(scope, entry),
    read: () => loadSessionEntry({ ...scope, readConsistency: "latest" }),
    write: (overrides: Partial<Parameters<typeof persistAgentSession>[0]> = {}) =>
      persistAgentSession({
        ...scope,
        sessionStore,
        initialEntry,
        entry: initialEntry,
        ...overrides,
      }),
  };
}

it.each([false, true])(
  "stamps required creation only for a new authoritative row (existing=%s)",
  async (existing) => {
    const entry = { sessionId: "session-1", updatedAt: 1 };
    const { sessionStore, seed, read, write } = fixture(entry);
    delete sessionStore[sessionKey];
    if (existing) {
      await seed(entry);
    }
    const persisted = await write({
      shouldPersist: () => true,
      creation: {
        via: "run",
        actor: { type: "human", source: "profile", id: "sandbox-creator" },
        sandbox: "required",
      },
    });
    const stored = read();
    expect(stored).toEqual(persisted);
    expect(sessionStore[sessionKey]).toEqual(stored);
    expect([stored?.sandbox, stored?.createdActor]).toEqual(
      existing
        ? [undefined, undefined]
        : ["required", { type: "human", source: "profile", id: "sandbox-creator" }],
    );
    if (!existing) {
      expect(stored?.createdVia).toBe("run");
    }
  },
);

it("does not create a session after authority is revoked during preparation", async () => {
  const { sessionStore, read, write } = fixture();
  delete sessionStore[sessionKey];
  let authorized = true;
  await expect(
    write({
      shouldPersist: () => {
        authorized = false;
        return true;
      },
      assertCommitAllowed: () => {
        if (!authorized) {
          throw new Error("operator authority revoked");
        }
      },
      creation: { via: "run", sandbox: "required" },
    }),
  ).rejects.toThrow("operator authority revoked");
  expect(read()).toBeUndefined();
});

it("does not restore policy fields revoked during an active turn", async () => {
  const initialEntry: SessionEntry = {
    sessionId: "session-1",
    updatedAt: 100,
    model: "gpt-5.4",
    elevatedLevel: "full",
    inheritedToolAllow: ["exec"],
    sendPolicy: "allow",
  };
  const { seed, read, write } = fixture(initialEntry);
  await seed({ sessionId: "session-1", updatedAt: 400, model: "gpt-5.4", sendPolicy: "deny" });
  const persisted = await write({ entry: { ...initialEntry, model: "gpt-5.5", updatedAt: 250 } });
  expect(persisted).toMatchObject({
    sessionId: "session-1",
    model: "gpt-5.5",
    sendPolicy: "deny",
    updatedAt: 400,
  });
  expect([persisted?.elevatedLevel, persisted?.inheritedToolAllow]).toEqual([undefined, undefined]);
  expect(read()).toEqual(persisted);
});

it("keeps rejecting repeated stale writes after clearing local memory", async () => {
  const entry = { sessionId: "deleted-session", updatedAt: 1 };
  const { sessionStore, read, write } = fixture(entry);
  expect(await write()).toBeUndefined();
  expect(await write({ entry: { ...entry, updatedAt: 2 } })).toBeUndefined();
  expect(sessionStore[sessionKey]).toBeUndefined();
  expect(read()).toBeUndefined();
});

describe("session-entry patch conflict recovery", () => {
  it("re-reads and retries once when a concurrent writer wins the patch race", async () => {
    const { seed, read, write } = fixture();
    await seed({ sessionId: "session-1", updatedAt: 1 });
    conflictInjection.remaining = 1;
    const persisted = await write({
      entry: { sessionId: "session-1", updatedAt: 5, label: "turn-update" },
    });
    expect(vi.mocked(patchSessionEntryCore)).toHaveBeenCalledTimes(2);
    expect(persisted).toMatchObject({ sessionId: "session-1", label: "turn-update" });
    expect(read()).toEqual(persisted);
  });

  it("fails only after the retry also conflicts", async () => {
    const { seed, write } = fixture();
    await seed({ sessionId: "session-1", updatedAt: 1 });
    conflictInjection.remaining = 2;
    await expect(write()).rejects.toThrow(
      "SQLite session state changed while preparing session-entry.patch",
    );
    expect(vi.mocked(patchSessionEntryCore)).toHaveBeenCalledTimes(2);
  });

  it("does not retry non-conflict patch failures", async () => {
    const { seed, write } = fixture();
    await seed({ sessionId: "session-1", updatedAt: 1 });
    await expect(
      write({
        shouldPersist: () => {
          throw new Error("prepare failed for an unrelated reason");
        },
      }),
    ).rejects.toThrow("prepare failed for an unrelated reason");
    expect(vi.mocked(patchSessionEntryCore)).toHaveBeenCalledTimes(1);
  });

  it("does not retry after cancellation", async () => {
    const { seed, write } = fixture();
    await seed({ sessionId: "session-1", updatedAt: 1 });
    conflictInjection.remaining = 1;
    const controller = new AbortController();
    controller.abort();
    await expect(write({ signal: controller.signal })).rejects.toThrow(
      "SQLite session state changed while preparing session-entry.patch",
    );
    expect(vi.mocked(patchSessionEntryCore)).toHaveBeenCalledTimes(1);
  });
});
