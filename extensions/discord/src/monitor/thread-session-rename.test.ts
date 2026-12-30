import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  consumePendingDiscordThreadName,
  renameDiscordThreadSessions,
} from "./thread-session-rename.js";

type ResolveStorePath = typeof import("openclaw/plugin-sdk/session-store-runtime").resolveStorePath;

const hoisted = vi.hoisted(() => ({
  listSessionEntriesByKeyAsync:
    vi.fn<
      typeof import("openclaw/plugin-sdk/session-store-runtime").listSessionEntriesByKeyAsync
    >(),
  prepareSessionEntryPatch:
    vi.fn<typeof import("openclaw/plugin-sdk/session-store-runtime").prepareSessionEntryPatch>(),
  resolveStorePath: vi.fn<ResolveStorePath>(() => "/tmp/openclaw-sessions.json"),
}));

vi.mock("openclaw/plugin-sdk/session-store-runtime", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
    "openclaw/plugin-sdk/session-store-runtime",
  );
  return { ...actual, ...hoisted };
});

type Entry = { topicName?: string; groupChannel?: string; space?: string };

function setupStore(store: Record<string, Entry>) {
  hoisted.listSessionEntriesByKeyAsync.mockImplementation(async ({ keySelection }) =>
    Object.entries(store).flatMap(([sessionKey, entry]) =>
      keySelection.kind === "segment" &&
      sessionKey.split(":").slice(1).includes(keySelection.segment)
        ? [{ sessionKey, entry: { ...entry, sessionId: "", updatedAt: 1 } }]
        : [],
    ),
  );
  hoisted.prepareSessionEntryPatch.mockImplementation(async ({ sessionKey, prepare }) => {
    const entry = store[sessionKey];
    if (!entry) {
      return null;
    }
    const patch = await prepare({ ...entry, sessionId: "", updatedAt: 1 }, {});
    if (!patch) {
      return { ...entry, sessionId: "", updatedAt: 1 };
    }
    Object.assign(entry, patch);
    return { ...entry, sessionId: "", updatedAt: 1 };
  });
}

const THREAD_ID = "999";
const MATCHED_KEY = `agent:main:discord:channel:${THREAD_ID}`;
const rename = (threadName: string, threadId = THREAD_ID, cfg: OpenClawConfig = {}) =>
  renameDiscordThreadSessions({ cfg, threadId, threadName });

describe("renameDiscordThreadSessions", () => {
  beforeEach(() => {
    hoisted.listSessionEntriesByKeyAsync.mockReset();
    hoisted.prepareSessionEntryPatch.mockReset();
    hoisted.resolveStorePath.mockReset().mockReturnValue("/tmp/openclaw-sessions.json");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("saves the thread name as topicName without touching channel identity fields", async () => {
    const store: Record<string, Entry> = {
      [MATCHED_KEY]: { groupChannel: "#general", space: "1578088371077644418" },
      "agent:main:discord:channel:111": { groupChannel: "#general" },
    };
    setupStore(store);

    expect(await rename("Slow nightly backup")).toBe(1);
    expect(store[MATCHED_KEY]).toEqual({
      groupChannel: "#general",
      space: "1578088371077644418",
      topicName: "Slow nightly backup",
    });
    expect(store["agent:main:discord:channel:111"].topicName).toBeUndefined();
    expect(hoisted.prepareSessionEntryPatch).toHaveBeenCalledWith(
      expect.objectContaining({ preserveActivity: true }),
    );
  });

  it("updates the title on a later manual rename", async () => {
    const store: Record<string, Entry> = { [MATCHED_KEY]: { topicName: "Old name" } };
    setupStore(store);

    expect(await rename("New name")).toBe(1);
    expect(store[MATCHED_KEY].topicName).toBe("New name");
  });

  it("remembers the name when the rename arrives before the first session write", async () => {
    setupStore({});
    expect(await rename("Slow nightly backup")).toBe(0);
    expect(hoisted.prepareSessionEntryPatch).not.toHaveBeenCalled();
    expect(consumePendingDiscordThreadName(THREAD_ID)).toBe("Slow nightly backup");
    expect(consumePendingDiscordThreadName(THREAD_ID)).toBeUndefined();
  });

  it("does not write for empty or unchanged names", async () => {
    const store: Record<string, Entry> = { [MATCHED_KEY]: { topicName: "Same" } };
    setupStore(store);

    expect(await rename("   ")).toBe(0);
    expect(hoisted.listSessionEntriesByKeyAsync).not.toHaveBeenCalled();
    expect(await rename("Same")).toBe(1);
    expect(store[MATCHED_KEY].topicName).toBe("Same");
  });

  it("renames the bound fork session row that has no thread segment", async () => {
    const store: Record<string, Entry> = {
      "agent:main:fork:abc": { topicName: "Old name" },
    };
    setupStore(store);

    expect(
      await renameDiscordThreadSessions({
        cfg: {},
        threadId: THREAD_ID,
        threadName: "Fork title",
        boundSessionKey: "agent:main:fork:abc",
        boundAgentId: "main",
      }),
    ).toBe(1);
    expect(store["agent:main:fork:abc"].topicName).toBe("Fork title");
  });

  it("settles the latest name after the first session write commits", async () => {
    vi.useFakeTimers();
    const store: Record<string, Entry> = {};
    setupStore(store);

    expect(await rename("Renamed by hand", "1000")).toBe(0);
    store["agent:main:discord:channel:1000"] = { topicName: "Initial name" };
    await vi.advanceTimersByTimeAsync(2_000);

    expect(store["agent:main:discord:channel:1000"].topicName).toBe("Renamed by hand");
    expect(consumePendingDiscordThreadName("1000")).toBeUndefined();
  });

  it("does not let a generated name overwrite a manual rename", async () => {
    const pendingStore: Record<string, Entry> = {};
    setupStore(pendingStore);
    expect(await rename("Manual name", "1001")).toBe(0);
    expect(
      await renameDiscordThreadSessions({
        cfg: {},
        threadId: "1001",
        threadName: "Generated name",
        onlyReplaceNames: ["Initial name"],
      }),
    ).toBe(1);
    expect(consumePendingDiscordThreadName("1001")).toBe("Manual name");

    const store: Record<string, Entry> = {
      "agent:main:discord:channel:1002": { topicName: "Manual name" },
    };
    setupStore(store);
    expect(
      await renameDiscordThreadSessions({
        cfg: {},
        threadId: "1002",
        threadName: "Generated name",
        onlyReplaceNames: ["Initial name"],
      }),
    ).toBe(1);
    expect(store["agent:main:discord:channel:1002"].topicName).toBe("Manual name");
  });
});
