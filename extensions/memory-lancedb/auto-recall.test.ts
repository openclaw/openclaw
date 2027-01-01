import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, describe, expect, test, vi } from "vitest";
import memoryPlugin from "./index.js";
import { MemoryDB } from "./lancedb-store.js";
import { installTmpDirHarness } from "./test-helpers.js";

const embed = vi.hoisted(() => vi.fn(async () => [0.1, 0.2, 0.3]));
vi.mock("./embeddings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./embeddings.js")>()),
  createEmbeddings: () => ({ embed, start() {} }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  embed.mockClear();
});

describe("stored reply retries", () => {
  const { getDbPath } = installTmpDirHarness({ prefix: "openclaw-memory-retries-" });

  test("recall looks past them and exact saves still match", async () => {
    const retry =
      '[System] Your previous reply was not delivered because you did not call message(action=send). Your reply text was: "I\'ll remember that.". If the user should see a reply, send it now with message(action=send). If no reply is needed, answer exactly NO_REPLY.';
    const own = "I prefer window seats.";
    const seeded = new MemoryDB(getDbPath(), 3);
    const row = { importance: 0.7, category: "fact" as const };
    for (let index = 0; index < 11; index++) {
      await seeded.store("main", { ...row, text: retry, vector: [0.1, 0.2, 0.3] });
    }
    await seeded.store("main", { ...row, text: own, vector: [0.1, 0.2, 0.4] });
    await seeded.close();

    const pluginConfig = {
      embedding: { provider: "openai", model: "synthetic-test-embedding", dimensions: 3 },
      dbPath: getDbPath(),
      autoRecall: true,
    };
    const config = { plugins: { entries: { "memory-lancedb": { config: pluginConfig } } } };
    const on = vi.fn();
    const registerTool = vi.fn();
    const registerService = vi.fn();
    const runtime = createPluginRuntimeMock();
    runtime.config.current = () => config;
    memoryPlugin.register(
      createTestPluginApi({ pluginConfig, config, runtime, on, registerTool, registerService }),
    );
    const tool = (name: string) =>
      registerTool.mock.calls.find(([, options]) => options?.name === name)?.[0]({
        agentId: "main",
        config,
      });
    const hook = on.mock.calls.find(([name]) => name === "before_prompt_build")?.[1];
    try {
      const recalled = await tool("memory_recall").execute("recall", { query: "seats", limit: 1 });
      expect(recalled.details.memories).toMatchObject([{ text: own }]);
      const injected = await hook(
        { prompt: "which seat should I book?", messages: [] },
        {
          agentId: "main",
          sessionKey: "agent:main:main",
          toolAuthority: {
            fingerprint: "synthetic-memory-authority",
            allows: () => true,
            assertActive: () => undefined,
          },
        },
      );
      expect(injected?.prependContext).toContain(own);
      expect(injected?.prependContext).not.toContain("not delivered");
      const saved = await tool("memory_store").execute("save", { text: retry });
      expect(saved.details).toMatchObject({ action: "already_present" });
    } finally {
      await registerService.mock.calls[0]?.[0].stop();
    }
  });
});

describe("automatic memory recall privacy", () => {
  test.each([
    { sessionKey: "agent:main:dashboard:incognito-recall", expectedCalls: 0 },
    { sessionKey: "agent:main:dashboard:ordinary-recall", expectedCalls: 1 },
  ])("limits embedding and search for $sessionKey", async ({ sessionKey, expectedCalls }) => {
    const search = vi.spyOn(MemoryDB.prototype, "search").mockResolvedValue([]);
    const pluginConfig = {
      embedding: { provider: "openai", model: "synthetic-test-embedding", dimensions: 3 },
      autoRecall: true,
      autoCapture: false,
      captureMaxChars: 500,
      recallMaxChars: 1000,
    };
    const config = { plugins: { entries: { "memory-lancedb": { config: pluginConfig } } } };
    const on = vi.fn();
    const runtime = createPluginRuntimeMock();
    runtime.config.current = () => config;
    memoryPlugin.register(createTestPluginApi({ pluginConfig, config, runtime, on }));
    const hook = on.mock.calls.find(([name]) => name === "before_prompt_build")?.[1];
    expect(hook).toBeTypeOf("function");

    await expect(
      hook(
        { prompt: "SYNTHETIC_INCOGNITO_EMBEDDING_SENTINEL", messages: [] },
        {
          agentId: "main",
          sessionKey,
          toolAuthority: {
            fingerprint: "synthetic-memory-authority",
            allows: (toolName: string) => toolName === "memory_recall",
            assertActive: () => undefined,
          },
        },
      ),
    ).resolves.toBeUndefined();
    expect(embed).toHaveBeenCalledTimes(expectedCalls);
    expect(search).toHaveBeenCalledTimes(expectedCalls);
  });
});

const ownerChat = { kind: "owner-private", agentId: "main" };
const groupChat = {
  kind: "conversation",
  agentId: "main",
  sessionKey: "agent:main:telegram:group:synthetic",
  sessionId: "synthetic-session",
};
const allowed = { refused: [false, false], embeds: 2, searches: 2, deletes: 1 };
const refused = { refused: [true, true], embeds: 0, searches: 0, deletes: 0 };
const allowRecall = {
  fingerprint: "synthetic-memory-authority",
  allows: (toolName: string) => toolName === "memory_recall",
  assertActive: () => undefined,
};
const isRefused = (result: { details?: { reason?: unknown } }) =>
  result.details?.reason === "owner_private_memory";

function registerMemoryPlugin(params: { ownerOnly?: boolean; live?: () => boolean | undefined }) {
  const pluginConfig = {
    embedding: { provider: "openai", model: "synthetic-test-embedding", dimensions: 3 },
    autoRecall: true,
    autoCapture: false,
    ...(params.ownerOnly === undefined ? {} : { ownerOnly: params.ownerOnly }),
  };
  const config = { plugins: { entries: { "memory-lancedb": { config: pluginConfig } } } };
  const on = vi.fn();
  const registerTool = vi.fn();
  const runtime = createPluginRuntimeMock();
  runtime.config.current = () => {
    const ownerOnly = params.live?.();
    const live = ownerOnly === undefined ? pluginConfig : { ...pluginConfig, ownerOnly };
    return { plugins: { entries: { "memory-lancedb": { config: live } } } };
  };
  memoryPlugin.register(createTestPluginApi({ pluginConfig, config, runtime, on, registerTool }));
  return {
    prepareTool: (name: string, audience: unknown) =>
      registerTool.mock.calls.find(([, options]) => options?.name === name)?.[0]?.({
        agentId: "main",
        config,
        memoryAudience: audience,
      }),
    hook: on.mock.calls.find(([name]) => name === "before_prompt_build")?.[1],
  };
}

async function runTurn(
  plugin: ReturnType<typeof registerMemoryPlugin>,
  audience: unknown,
  afterPrepare?: () => void,
) {
  const search = vi.spyOn(MemoryDB.prototype, "search").mockResolvedValue([]);
  const remove = vi.spyOn(MemoryDB.prototype, "delete").mockResolvedValue(false);
  const recallTool = plugin.prepareTool("memory_recall", audience);
  const forgetTool = plugin.prepareTool("memory_forget", audience);
  afterPrepare?.();
  const recall = await recallTool.execute("recall", { query: "synthetic query" });
  const forget = await forgetTool.execute("forget", {
    memoryId: "00000000-0000-4000-8000-000000000000",
  });
  await plugin.hook(
    { prompt: "synthetic automatic recall prompt", messages: [] },
    {
      agentId: "main",
      sessionKey: "agent:main:synthetic",
      memoryAudience: audience,
      toolAuthority: allowRecall,
    },
  );
  return {
    recall,
    forget,
    summary: {
      refused: [isRefused(recall), isRefused(forget)],
      embeds: embed.mock.calls.length,
      searches: search.mock.calls.length,
      deletes: remove.mock.calls.length,
    },
  };
}

describe("stored memory access by session audience", () => {
  test.each([
    { name: "the default allows a group chat", audience: groupChat, expected: allowed },
    {
      name: "the default allows a session with no audience",
      audience: undefined,
      expected: allowed,
    },
    {
      name: "ownerOnly allows the owner's direct chat",
      ownerOnly: true,
      audience: ownerChat,
      expected: allowed,
    },
    {
      name: "ownerOnly refuses a group chat",
      ownerOnly: true,
      audience: groupChat,
      expected: refused,
    },
    {
      name: "ownerOnly refuses a session with no audience",
      ownerOnly: true,
      audience: undefined,
      expected: refused,
    },
    {
      name: "ownerOnly refuses another agent's owner chat",
      ownerOnly: true,
      audience: { kind: "owner-private", agentId: "other" },
      expected: refused,
    },
  ])("$name", async (row) => {
    const turn = await runTurn(registerMemoryPlugin({ ownerOnly: row.ownerOnly }), row.audience);

    expect(turn.summary).toEqual(row.expected);
  });

  test.each([
    { tool: "memory_recall", params: { query: "synthetic query" }, action: "search" },
    { tool: "memory_forget", params: { query: "synthetic query" }, action: "delete" },
  ])("$tool explains a refusal without help from the host", async ({ tool, params, action }) => {
    const refusedTool = registerMemoryPlugin({ ownerOnly: true }).prepareTool(tool, groupChat);

    await expect(refusedTool.execute("refused", params)).resolves.toEqual({
      content: [
        {
          type: "text",
          text: expect.stringMatching(
            new RegExp(`^OpenClaw did not ${action} stored memories\\. .+ Ask the owner .+\\.$`),
          ),
        },
      ],
      details: { status: "blocked", reason: "owner_private_memory" },
    });
  });

  test.each([
    { change: "turned on", registered: false, live: true, expected: allowed },
    { change: "turned off", registered: true, live: false, expected: refused },
  ])("ownerOnly $change leaves a prepared turn alone", async (row) => {
    let live: boolean | undefined;
    const plugin = registerMemoryPlugin({ ownerOnly: row.registered, live: () => live });

    const turn = await runTurn(plugin, groupChat, () => {
      live = row.live;
    });

    expect(turn.summary).toEqual(row.expected);
  });

  test.each([
    { name: "ownerOnly hides saved rows from a group chat's save", ownerOnly: true },
    { name: "ownerOnly names the saved row to the owner", ownerOnly: true, audience: ownerChat },
    { name: "the default names the saved row to a group chat" },
  ])("$name", async ({ ownerOnly, audience = groupChat }) => {
    const row = {
      id: "00000000-0000-4000-8000-000000000001",
      text: "I prefer green tea",
      vector: [0, 0, 0],
      importance: 0.7,
      category: "preference" as const,
      createdAt: 1,
    };
    const search = vi.spyOn(MemoryDB.prototype, "search").mockResolvedValue([]);
    const store = vi.spyOn(MemoryDB.prototype, "store").mockResolvedValue(row);
    const saveTool = registerMemoryPlugin({ ownerOnly }).prepareTool("memory_store", audience);
    const fresh = await saveTool.execute("new", { text: row.text });
    search.mockResolvedValue([{ entry: row, score: 1 }]);
    const repeated = await saveTool.execute("duplicate", { text: row.text });

    const restricted = ownerOnly && audience === groupChat;
    const stored = (details: object) => ({
      content: [{ type: "text", text: 'Stored: "I prefer green tea..."' }],
      details,
    });
    expect({ fresh, repeated, writes: store.mock.calls.length }).toEqual({
      fresh: stored(restricted ? { action: "created" } : { action: "created", id: row.id }),
      repeated: restricted
        ? stored({ action: "created" })
        : {
            content: [{ type: "text", text: 'Already stored: "I prefer green tea"' }],
            details: { action: "already_present", existingId: row.id, existingText: row.text },
          },
      writes: 1,
    });
  });

  test.each([
    { name: "ownerOnly stops auto-recall on a stale audience", ownerOnly: true, calls: 0 },
    { name: "the default recalls whatever the audience", ownerOnly: undefined, calls: 1 },
  ])("$name", async ({ ownerOnly, calls }) => {
    const search = vi.spyOn(MemoryDB.prototype, "search").mockResolvedValue([]);
    const { hook } = registerMemoryPlugin({ ownerOnly });

    const result = await hook(
      { prompt: "what tea do I like?", messages: [] },
      {
        agentId: "main",
        sessionKey: "agent:main:synthetic",
        memoryAudience: ownerChat,
        assertMemoryAudienceCurrent: () => {
          throw new Error("synthetic stale memory audience");
        },
        toolAuthority: allowRecall,
      },
    );

    expect({ result, embeds: embed.mock.calls.length, searches: search.mock.calls.length }).toEqual(
      {
        result: undefined,
        embeds: calls,
        searches: calls,
      },
    );
  });
});
