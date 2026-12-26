import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
});
