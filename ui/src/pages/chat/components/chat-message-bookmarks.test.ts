import { describe, expect, it, vi } from "vitest";
import {
  SAVED_MESSAGES_MAX,
  SAVED_MESSAGE_SNIPPET_MAX,
  isMessageSaved,
  loadSavedMessages,
  normalizeSavedMessages,
  removeSavedMessage,
  savedMessageKey,
  savedMessageSnippet,
  toggleSavedMessage,
  writeSavedMessages,
  type SavedMessage,
} from "./chat-message-bookmarks.ts";

const session = "agent:main:main";

function entry(messageId: string, overrides: Partial<SavedMessage> = {}) {
  return {
    sessionKey: session,
    messageId,
    role: "assistant",
    timestamp: 1_700_000_000_000,
    snippet: "hello",
    ...overrides,
  };
}

function stored(messageId: string, savedAt: number): SavedMessage {
  return { ...entry(messageId), savedAt };
}

describe("savedMessageSnippet", () => {
  it("compacts newlines and repeated whitespace", () => {
    expect(savedMessageSnippet("first\n\nsecond   third ")).toBe("first second third");
  });

  it("bounds long text with an ellipsis", () => {
    const snippet = savedMessageSnippet("x".repeat(SAVED_MESSAGE_SNIPPET_MAX + 40));
    expect(snippet).toHaveLength(SAVED_MESSAGE_SNIPPET_MAX);
    expect(snippet.endsWith("…")).toBe(true);
  });

  it("treats missing text as empty", () => {
    expect(savedMessageSnippet(undefined)).toBe("");
  });
});

describe("normalizeSavedMessages", () => {
  it("drops entries without a session or message id", () => {
    expect(
      normalizeSavedMessages([
        { messageId: "a" },
        { sessionKey: session },
        { sessionKey: session, messageId: "b", savedAt: 5 },
      ]),
    ).toEqual([
      {
        sessionKey: session,
        messageId: "b",
        role: "assistant",
        timestamp: 0,
        savedAt: 5,
        snippet: "",
      },
    ]);
  });

  it("keeps the newest copy of a duplicate and sorts newest first", () => {
    const list = normalizeSavedMessages([stored("a", 10), stored("b", 30), { ...stored("a", 20) }]);
    expect(list.map((item) => [item.messageId, item.savedAt])).toEqual([
      ["b", 30],
      ["a", 20],
    ]);
  });

  it("bounds the list to the preference budget", () => {
    const list = normalizeSavedMessages(
      Array.from({ length: SAVED_MESSAGES_MAX + 5 }, (_, index) => stored(`m${index}`, index + 1)),
    );
    expect(list).toHaveLength(SAVED_MESSAGES_MAX);
    expect(list[0]?.messageId).toBe(`m${SAVED_MESSAGES_MAX + 4}`);
  });

  it("ignores non-list input", () => {
    expect(normalizeSavedMessages({ entries: [] })).toEqual([]);
  });
});

describe("toggleSavedMessage", () => {
  it("adds an entry at the front", () => {
    const { list, saved } = toggleSavedMessage([stored("a", 1)], entry("b"), 42);
    expect(saved).toBe(true);
    expect(list.map((item) => item.messageId)).toEqual(["b", "a"]);
    expect(list[0]?.savedAt).toBe(42);
  });

  it("removes when the message is already saved", () => {
    const { list, saved } = toggleSavedMessage([stored("a", 1), stored("b", 2)], entry("a"));
    expect(saved).toBe(false);
    expect(list.map((item) => item.messageId)).toEqual(["b"]);
  });
});

describe("removeSavedMessage", () => {
  it("keeps other sessions' messages", () => {
    const list = [stored("a", 1), { ...stored("a", 2), sessionKey: "agent:work:ops" }];
    expect(removeSavedMessage(list, session, "a")).toEqual([
      { ...stored("a", 2), sessionKey: "agent:work:ops" },
    ]);
  });
});

describe("isMessageSaved", () => {
  it("matches on session and message id", () => {
    expect(isMessageSaved([stored("a", 1)], session, "a")).toBe(true);
    expect(isMessageSaved([stored("a", 1)], "agent:work:ops", "a")).toBe(false);
    expect(savedMessageKey(session, "a")).not.toBe(savedMessageKey("agent:work:ops", "a"));
  });
});

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).toSorted(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function clientWith(initial: SavedMessage[] = [], status = "ok") {
  const store = new Map<string, unknown>();
  if (initial.length) {
    store.set("ui.savedMessages", initial);
  }
  const request = vi.fn(async (method: string, params?: unknown) => {
    const record = (params ?? {}) as Record<string, Record<string, unknown>>;
    if (method === "users.prefs.get") {
      return { status: "ok", entries: Object.fromEntries(store) };
    }
    for (const [key, expected] of Object.entries(record.expectedEntries ?? {})) {
      const current = store.get(key) ?? null;
      if (stableJson(current) !== stableJson(expected)) {
        return { status: "conflict" };
      }
    }
    for (const [key, value] of Object.entries(record.entries ?? {})) {
      if (value === null) {
        store.delete(key);
      } else {
        store.set(key, value);
      }
    }
    return { status };
  });
  return { request, store };
}

describe("loadSavedMessages", () => {
  it("reads the stored list", async () => {
    const { request } = clientWith([stored("a", 5)]);
    await expect(loadSavedMessages({ request })).resolves.toEqual([stored("a", 5)]);
    expect(request).toHaveBeenCalledWith("users.prefs.get", { keys: ["ui.savedMessages"] });
  });

  it("returns an empty list when the profile has no durable identity", async () => {
    const request = vi.fn(async () => ({ status: "no_durable_identity" }));
    await expect(loadSavedMessages({ request })).resolves.toEqual([]);
  });
});

describe("writeSavedMessages", () => {
  it("writes with the read list as the precondition", async () => {
    const { request, store } = clientWith([stored("a", 5)]);
    await expect(
      writeSavedMessages({ request }, [stored("a", 5), stored("b", 6)]),
    ).resolves.toEqual({ list: [stored("b", 6), stored("a", 5)], saved: true });
    expect(store.get("ui.savedMessages")).toEqual([stored("b", 6), stored("a", 5)]);
  });

  it("retries once the precondition is refreshed after a conflict", async () => {
    const { request, store } = clientWith([stored("a", 5)]);
    store.set("ui.savedMessages", [stored("peer", 9)]);
    await expect(writeSavedMessages({ request }, [stored("b", 6)])).resolves.toEqual({
      list: [stored("b", 6)],
      saved: true,
    });
    expect(store.get("ui.savedMessages")).toEqual([stored("b", 6)]);
  });

  it("reports a failed write without dropping the stored list", async () => {
    const request = vi.fn(async (method: string) =>
      method === "users.prefs.get"
        ? { status: "ok", entries: { "ui.savedMessages": [stored("a", 5)] } }
        : { status: "no_durable_identity" },
    );
    await expect(writeSavedMessages({ request }, [stored("b", 6)])).resolves.toEqual({
      list: [stored("a", 5)],
      saved: false,
    });
  });
});
