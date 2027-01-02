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
