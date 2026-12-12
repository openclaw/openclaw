import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionCatalogTranscriptItem as TranscriptItem } from "../../packages/gateway-protocol/src/schema/sessions-catalog.js";
import { retainLegacyDefaultAgentId } from "../config/legacy.default-agent-owner.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginRuntime } from "./runtime/types.js";
import {
  importSessionCatalogHistory,
  readBoundedSessionCatalogHistory,
} from "./session-catalog-history-import.js";
import { listAdoptedSessionCatalogSessions, listSessionCatalogEntries } from "./session-catalog.js";
import { catalogReader, readHistory } from "./session-catalog.test-support.js";

const transcript = vi.hoisted(() => ({
  messages: [] as Array<Record<string, unknown>>,
  lockCalls: 0,
}));

// mock-isolation: Exercise catalog import ordering without opening the SQLite transcript owner.
vi.mock("../plugin-sdk/session-transcript-lock-runtime.js", () => ({
  withSessionTranscriptWrite: async (
    _params: unknown,
    run: (context: {
      appendMessage: (params: { message: Record<string, unknown> }) => Promise<void>;
    }) => Promise<void>,
  ) => {
    transcript.lockCalls += 1;
    await run({
      appendMessage: async ({ message }) => {
        transcript.messages.push(message);
      },
    });
  },
}));

function item(id: string, type: TranscriptItem["type"], text?: string): TranscriptItem {
  return { id, type, text };
}

function importHistory(
  items: TranscriptItem[],
  options: {
    maxPageSize?: number;
    read?: ReturnType<typeof catalogReader>;
  } = {},
) {
  return importSessionCatalogHistory({
    catalogId: "pi",
    threadId: "thread-1",
    read: options.read ?? catalogReader(items, options.maxPageSize),
    sessionId: "session-1",
    sessionKey: "agent:main:catalog-adopt",
    agentId: "main",
    config: {},
  });
}

function messageText(message: Record<string, unknown>): string | undefined {
  if (typeof message.content === "string") {
    return message.content;
  }
  const content = Array.isArray(message.content) ? message.content[0] : undefined;
  return content && typeof content === "object" && "text" in content
    ? String(content.text)
    : undefined;
}

describe("listSessionCatalogEntries", () => {
  it.each([
    retainLegacyDefaultAgentId(
      {
        agents: { entries: { alpha: {}, beta: {} } },
      } as OpenClawConfig,
      "beta",
    ),
    {
      agents: {
        ownership: "explicit",
        entries: { alpha: {}, beta: {} },
      },
    } satisfies OpenClawConfig,
  ])("requires and scopes an explicit owner (policy %#)", (config) => {
    const listSessionEntries = vi.fn((_params: { agentId: string }) => []);
    const runtime = { agent: { session: { listSessionEntries } } } as unknown as PluginRuntime;

    expect(() => listSessionCatalogEntries({ config, runtime })).toThrow(
      "session agent resolution has no explicit owner",
    );
    expect(listSessionEntries).not.toHaveBeenCalled();
    const caller = { agentId: "beta", sessionKey: "agent:alpha:unrelated", config, runtime };
    expect(listSessionCatalogEntries(caller)).toEqual([]);
    expect(listSessionEntries).toHaveBeenCalledWith({
      agentId: "beta",
      readOnly: true,
      projection: "list",
    });
  });
});

describe("listAdoptedSessionCatalogSessions", () => {
  it("resolves duplicate bindings by binary session key regardless of enumeration order", () => {
    const rows = ["agent:main:z", "agent:main:a", "agent:main:é"].map((sessionKey) => ({
      agentId: "main",
      sessionKey,
      entry: { sessionId: sessionKey, updatedAt: 1, pluginOwnerId: "fixture" },
    }));
    for (const entries of [rows, rows.toReversed(), [rows[1]!, rows[2]!, rows[0]!]]) {
      const adopted = listAdoptedSessionCatalogSessions({
        config: {},
        pluginId: "fixture",
        runtime: {} as PluginRuntime,
        sessionEntries: { entriesForAgent: () => entries, entriesForCatalog: () => entries },
        sourceFromEntry: () => ({ hostId: "local", threadId: "shared" }),
      });
      expect([...adopted]).toEqual([["local\0shared", "agent:main:é"]]);
    }
  });

  it.each([true, false])("parses only completed plugin-owned entries (snapshot=%s)", (snapshot) => {
    const config: OpenClawConfig = {
      agents: { ownership: "explicit", entries: { alpha: {}, beta: {} } },
    };
    const sessionRow = (sessionKey: string, entry: Partial<SessionEntry>, agentId = "beta") => ({
      agentId,
      sessionKey,
      entry: { sessionId: sessionKey, updatedAt: 1, ...entry },
    });
    const rows = [
      sessionRow("foreign-agent", { pluginOwnerId: "acpx" }, "alpha"),
      sessionRow("unowned", {}),
      sessionRow("other-plugin", { pluginOwnerId: "other" }),
      sessionRow("pending", { pluginOwnerId: "acpx", initializationPending: true }),
      sessionRow("adopted", { pluginOwnerId: "acpx" }),
    ];
    const entriesForAgent = (agentId: string) => rows.filter((row) => row.agentId === agentId);
    const runtime = {
      agent: {
        session: {
          listSessionEntries: ({ agentId }: { agentId: string }) => entriesForAgent(agentId),
        },
      },
    } as unknown as PluginRuntime;
    const sourceFromEntry = vi.fn((entry: SessionEntry) => ({
      hostId: "local",
      threadId: entry.sessionId,
    }));
    const adopted = listAdoptedSessionCatalogSessions({
      agentId: "beta",
      config,
      pluginId: "acpx",
      runtime,
      sessionEntries: snapshot ? { entriesForAgent, entriesForCatalog: () => rows } : undefined,
      sourceFromEntry,
    });
    expect([...adopted]).toEqual([["local\0adopted", "adopted"]]);
    expect(sourceFromEntry.mock.calls.map(([entry]) => entry.sessionId)).toEqual(["adopted"]);
  });
});

describe("importSessionCatalogHistory", () => {
  beforeEach(() => {
    transcript.messages.length = 0;
    transcript.lockCalls = 0;
  });

  it("imports newest-first pages in source order regardless of timestamps with native provenance", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-25T12:00:00.000Z"));
    try {
      await importHistory(
        [
          { ...item("u-1", "userMessage", "repeat me"), timestamp: "not-a-date" },
          { ...item("u-2", "userMessage", "numeric year"), timestamp: "2026" },
          { ...item("u-3", "userMessage", "numeric zero"), timestamp: "0" },
          item("r-empty", "reasoning"),
          { ...item("r-1", "reasoning", "careful"), timestamp: "1969-12-31T23:59:59.000Z" },
          {
            ...item("a-1", "agentMessage", "answer"),
            model: "anthropic/claude",
            raw: "x".repeat(600 * 1024),
          },
          item("t-1", "toolCall", "bash"),
          item("o-1", "other", "checkpoint"),
        ],
        { maxPageSize: 2 },
      );
    } finally {
      vi.useRealTimers();
    }

    expect(transcript.messages.map(messageText)).toEqual([
      "repeat me",
      "numeric year",
      "numeric zero",
      "Thinking\n\ncareful",
      "answer",
      "Tool call\n\nbash",
      "Other\n\ncheckpoint",
    ]);
    expect(transcript.messages[0]?.["__openclaw"]).toEqual({
      mirrorOrigin: "pi-catalog-import",
      catalogDisplay: { type: "userMessage" },
    });
    expect(transcript.messages.slice(0, 4).map((message) => message.timestamp)).toEqual([
      Date.parse("2026-07-25T12:00:00.000Z"),
      Date.parse("2026"),
      Date.parse("0"),
      -1_000,
    ]);
    expect(transcript.messages[4]?.model).toBe("anthropic/claude");
    expect(transcript.messages.map((message) => message.idempotencyKey)).toEqual(
      ["u-1", "u-2", "u-3", "r-1", "a-1", "t-1", "o-1"].map((id) => `pi-catalog:thread-1:${id}`),
    );
  });

  it("keeps only the most recent 200 items and returns them oldest-first", async () => {
    await importHistory(
      Array.from({ length: 205 }, (_, index) =>
        item(`item-${index}`, "agentMessage", `message-${index}`),
      ),
    );
    expect(transcript.messages).toHaveLength(200);
    expect(messageText(transcript.messages[0]!)).toBe("message-5");
    expect(messageText(transcript.messages.at(-1)!)).toBe("message-204");
  });

  it("keeps the recent suffix within the 512 KiB serialized-item budget", async () => {
    const items = Array.from({ length: 10 }, (_, index) =>
      item(`item-${index}`, "agentMessage", `${index}${"x".repeat(100 * 1024)}`),
    );

    await importHistory(items, { maxPageSize: 2 });

    expect(transcript.messages).toHaveLength(5);
    expect(messageText(transcript.messages[0]!)?.startsWith("5")).toBe(true);
    expect(messageText(transcript.messages.at(-1)!)?.startsWith("9")).toBe(true);
  });

  it("truncates a newest item that alone exceeds the byte budget", async () => {
    await importHistory([item("oversized", "toolResult", "x".repeat(600 * 1024))]);

    const text = messageText(transcript.messages[0]!);
    expect(text).toMatch(/^Tool result\n\n/u);
    expect(text).toMatch(/…$/u);
    expect(Buffer.byteLength(text ?? "", "utf8")).toBeLessThan(512 * 1024);
  });

  it("does not open the transcript write lock when a paged read fails", async () => {
    const read = vi
      .fn<Parameters<typeof importSessionCatalogHistory>[0]["read"]>()
      .mockResolvedValueOnce({
        hostId: "gateway",
        threadId: "thread-1",
        items: [item("a-1", "agentMessage", "latest")],
        nextCursor: "older",
      })
      .mockRejectedValueOnce(new Error("catalog read failed"));

    await expect(importHistory([], { read })).rejects.toThrow("catalog read failed");
    expect(transcript.lockCalls).toBe(0);
    expect(transcript.messages).toEqual([]);
  });
});

describe("readBoundedSessionCatalogHistory", () => {
  it.each([
    ["cycle", [" A/+=? ", "B#/%", " A/+=? "]],
    ["repeated cursor", ["A", "A"]],
  ])("stops a %s after retaining its final page in source order", async (_name, cursors) => {
    const pages = cursors.map((nextCursor, index) => ({
      hostId: "gateway",
      threadId: "thread-1",
      items: [item(String(index), "userMessage", String(index))],
      nextCursor,
    }));
    let requests = 0;
    const read = vi.fn<Parameters<typeof readBoundedSessionCatalogHistory>[0]["read"]>(
      async ({ cursor }) => {
        const index = requests++;
        const page = pages[index];
        if (!page) {
          throw new Error("read past the repeated cursor");
        }
        expect(cursor).toBe(index === 0 ? undefined : cursors[index - 1]);
        return page;
      },
    );

    const history = await readBoundedSessionCatalogHistory({
      read,
      limits: { maxItems: 10, maxBytes: 10_000 },
    });

    expect(history).toEqual({
      items: pages.flatMap((page) => page.items).toReversed(),
      totalItems: pages.length,
      complete: false,
    });
  });

  it.each([
    { terminal: false, finalItems: [] },
    { terminal: false, finalItems: [item("last", "userMessage", "last page")] },
    { terminal: true, finalItems: [item("last", "userMessage", "last page")] },
  ])("bounds sparse pages and reports completeness: %j", async ({ terminal, finalItems }) => {
    let requests = 0;
    const read = vi.fn(async () => {
      const count = ++requests;
      if (count > 3) {
        throw new Error("read past the request budget");
      }
      return {
        hostId: "gateway",
        threadId: "thread-1",
        items: count === 3 ? finalItems : [],
        ...(count === 3 && terminal ? {} : { nextCursor: `page-${count}` }),
      };
    });

    const history = await readBoundedSessionCatalogHistory({
      read,
      limits: { maxItems: 3, maxBytes: 10_000 },
    });

    expect(read).toHaveBeenCalledTimes(3);
    expect(history).toEqual({
      items: finalItems,
      totalItems: finalItems.length,
      complete: terminal,
    });
  });

  it("retains the import ceiling independently from the continuation seed and reports older history", async () => {
    const items: TranscriptItem[] = Array.from({ length: 50_001 }, (_, index) => ({
      type: "agentMessage",
      text: String(index),
    }));
    const history = await readHistory(items);

    expect(history.items).toHaveLength(50_000);
    expect(history.items[0]?.text).toBe("1");
    expect(history.items.at(-1)?.text).toBe("50000");
    expect(history.totalItems).toBe(50_000);
    expect(history.complete).toBe(false);
  });

  it("counts fetched items past a byte cutoff and distinguishes an exactly complete page", async () => {
    const items: TranscriptItem[] = [
      { type: "userMessage", text: "older" },
      { type: "userMessage", text: "newer" },
    ];
    const itemBytes = Buffer.byteLength(JSON.stringify(items[0]), "utf8");
    expect(await readHistory(items, 2, 2 * itemBytes - 1)).toEqual({
      items: [items[1]],
      totalItems: 2,
      complete: false,
    });
    expect(await readHistory(items, 2, 2 * itemBytes)).toEqual({
      items,
      totalItems: 2,
      complete: true,
    });
  });

  it("retains transcript text when optional display input exceeds the remaining import budget", async () => {
    const history = await readHistory(
      [
        { type: "toolResult", text: "older result", toolInput: { input: "x".repeat(1000) } },
        { type: "agentMessage", text: "newer answer" },
      ],
      10,
      200,
    );
    expect(history).toEqual({
      items: [
        { type: "toolResult", text: "older result", toolInputOmitted: true },
        { type: "agentMessage", text: "newer answer" },
      ],
      totalItems: 2,
      complete: false,
    });
  });

  it("reports when the newest item itself must be truncated to fit", async () => {
    const history = await readHistory([{ type: "toolResult", text: "🙂".repeat(100) }], 10, 100);

    expect(history).toMatchObject({ totalItems: 1, complete: false });
    expect(history.items).toHaveLength(1);
    expect(history.items[0]).toMatchObject({ type: "toolResult", truncated: true });
    expect(history.items[0]?.text).toMatch(/🙂…$/u);
    expect(Buffer.byteLength(JSON.stringify(history.items[0]), "utf8")).toBeLessThanOrEqual(100);
  });
});
