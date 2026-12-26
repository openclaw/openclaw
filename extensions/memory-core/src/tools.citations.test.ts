import fs from "node:fs/promises";
import { MEMORY_SEARCH_DEADLINE_CONTROL } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  clearMemoryPluginState,
  registerMemoryCorpusSupplement,
} from "openclaw/plugin-sdk/memory-host-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getMemorySearchManagerMockCalls,
  getReadAgentMemoryFileMockCalls,
  resetMemoryToolMockState,
  setMemoryReadFileImpl,
  setMemorySearchImpl,
  setMemoryWorkspaceDir,
} from "./memory-tool-manager.test-mocks.js";
import { createMemoryCoreTestHarness } from "./test-helpers.js";
import {
  createMemoryGetTool,
  createMemorySearchTool,
  testing as memoryToolsTesting,
} from "./tools.js";
import {
  asOpenClawConfig,
  createMemoryGetToolOrThrow,
  createMemorySearchToolOrThrow,
} from "./tools.test-helpers.js";

const { createTempWorkspace } = createMemoryCoreTestHarness();

function memoryHit(path = "MEMORY.md", score = 0.9, snippet = "Assistant: noted") {
  return {
    path,
    startLine: 1,
    endLine: 2,
    score,
    snippet,
    source: "memory" as const,
  };
}

function wikiHit(path: string, score = 4) {
  return { corpus: "wiki" as const, path, score, snippet: "Wiki entry" };
}

beforeEach(() => {
  clearMemoryPluginState();
  memoryToolsTesting.resetMemorySearchToolCooldowns();
  resetMemoryToolMockState({
    searchImpl: async () => [memoryHit()],
  });
});

describe("memory tools", () => {
  it("reports a failed memory read without disabling memory", async () => {
    setMemoryReadFileImpl(async () => {
      throw Object.assign(new Error("memory file unreadable"), { code: "EACCES" });
    });
    const result = await createMemoryGetToolOrThrow().execute("read-error", {
      path: "memory/NOPE.md",
    });
    expect(result.details).toEqual({
      path: "memory/NOPE.md",
      text: "",
      status: "error",
      code: "EACCES",
      error: "memory file unreadable",
    });
  });

  it("revokes retained memory tools when live config disables memory", async () => {
    const startupConfig = asOpenClawConfig({
      agents: { entries: { main: {} } },
    });
    let liveConfig = startupConfig;
    const getConfig = () => liveConfig;
    const searchTool = createMemorySearchTool({ config: startupConfig, getConfig });
    const getTool = createMemoryGetTool({ config: startupConfig, getConfig });
    if (!searchTool || !getTool) {
      throw new Error("memory tools missing");
    }

    liveConfig = asOpenClawConfig({
      agents: {
        entries: { main: { memory: { search: { enabled: false } } } },
      },
    });
    const disabledMessage =
      "Memory is disabled for this agent. Enable memory search for this agent, then retry.";
    await expect(
      searchTool.execute("revoked-search", { query: "private preference" }),
    ).rejects.toThrow(disabledMessage);
    await expect(getTool.execute("revoked-get", { path: "MEMORY.md" })).rejects.toThrow(
      disabledMessage,
    );
    expect(getMemorySearchManagerMockCalls()).toBe(0);
    expect(getReadAgentMemoryFileMockCalls()).toBe(0);
  });

  it("caps supplement results after giving regular hits priority over partial wiki hits", async () => {
    registerMemoryCorpusSupplement("memory-wiki", {
      search: async () => [{ ...wikiHit("partial.md", 0.625), fallbackOnly: true }],
      get: async () => null,
    });
    registerMemoryCorpusSupplement("other", {
      search: async () => [wikiHit("regular.md", 0.4)],
      get: async () => null,
    });
    const tool = createMemorySearchToolOrThrow({
      config: asOpenClawConfig({ agents: { entries: { main: {} } } }),
    });
    const result = await tool.execute("supplements", {
      query: "定时任务没发消息为什么",
      corpus: "wiki",
      maxResults: 1,
    });
    expect(result.details).toMatchObject({ results: [{ path: "regular.md" }] });
  });

  it("keeps both memory hits before filling spare slots with partial wiki results", async () => {
    setMemorySearchImpl(async () => [memoryHit(), memoryHit("memory/jobs.md", 0.8)]);
    registerMemoryCorpusSupplement("memory-wiki", {
      search: async () => [{ ...wikiHit("jobs.md", 0.45), fallbackOnly: true }],
      get: async () => null,
    });
    const tool = createMemorySearchToolOrThrow({
      config: asOpenClawConfig({ agents: { entries: { main: {} } } }),
    });
    const search = (maxResults: number) =>
      tool.execute("mixed", { query: "定时任务没发消息为什么", corpus: "all", maxResults });
    const hits = [{ path: "MEMORY.md" }, { path: "memory/jobs.md" }];
    expect((await search(2)).details).toMatchObject({ results: hits });
    expect((await search(3)).details).toMatchObject({ results: [...hits, { path: "jobs.md" }] });
  });

  it("formats citations for surfaced memory results without changing wiki results", async () => {
    const workspaceDir = await createTempWorkspace("memory-tools-recall-");
    try {
      setMemoryWorkspaceDir(workspaceDir);
      const primary = Object.freeze(
        memoryHit(
          "memory/2026-04-03.md",
          0.95,
          "  Move backups to S3 Glacier. <!-- importance: 8 -->",
        ),
      );
      const hidden = Object.freeze(
        memoryHit("memory/2026-04-04.md", 0.8, "Keep archived backups."),
      );
      const wiki = Object.freeze(wikiHit("summary.md", 0.5));
      setMemorySearchImpl(async () => [primary, hidden]);
      registerMemoryCorpusSupplement("memory-wiki", {
        search: async () => [wiki],
        get: async () => null,
      });

      const tool = createMemorySearchToolOrThrow({
        config: asOpenClawConfig({
          memory: { citations: "on" },
          agents: { entries: { main: {} } },
        }),
      });
      const result = await tool.execute("call_recall_persist", {
        query: "glacier backup",
        corpus: "all",
        maxResults: 2,
      });
      expect(result.details).toMatchObject({
        results: [
          {
            corpus: "memory",
            path: "memory/2026-04-03.md",
            snippet: "  Move backups to S3 Glacier.\n\nSource: memory/2026-04-03.md#L1-L2",
            citation: "memory/2026-04-03.md#L1-L2",
          },
          wiki,
        ],
      });
    } finally {
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it("forwards the effective agent and sandbox context to wiki search", async () => {
    const search = vi.fn(async () => [wikiHit("entities/alpha.md")]);
    registerMemoryCorpusSupplement("memory-wiki", {
      search,
      get: async () => null,
    });
    const config = asOpenClawConfig({
      agents: { entries: { "marketing-agent": {} } },
    });
    const tool = createMemorySearchTool({
      config,
      agentId: " Marketing Agent ",
      agentSessionKey: "agent:marketing-agent:main",
      sandboxed: true,
    });
    if (!tool) {
      throw new Error("expected memory_search tool");
    }

    await tool.execute("wiki-search", {
      query: "alpha",
      maxResults: 3,
      corpus: "wiki",
    });

    expect(search).toHaveBeenCalledWith({
      query: "alpha",
      maxResults: 3,
      agentId: "marketing-agent",
      agentSessionKey: "agent:marketing-agent:main",
      sandboxed: true,
    });
  });

  it.each([
    {
      name: "backfills spare memory quota without starving memory (#77337)",
      memory: [memoryHit("memory/note-a.md")],
      wiki: Array.from({ length: 5 }, (_, index) => wikiHit(`w${index + 1}.md`, 50 - index * 10)),
      limit: 5,
      paths: ["w1.md", "w2.md", "w3.md", "w4.md", "memory/note-a.md"],
      memoryCount: 1,
    },
  ])("$name", async ({ memory, wiki, limit, paths, memoryCount }) => {
    setMemorySearchImpl(async () => memory);
    registerMemoryCorpusSupplement("memory-wiki", {
      search: async () => wiki,
      get: async () => null,
    });
    const result = await createMemorySearchToolOrThrow().execute("balanced", {
      query: "foo.md",
      corpus: "all",
      maxResults: limit,
    });
    const details = result.details as { results: Array<{ corpus: string; path: string }> };
    expect(details.results.map((entry) => entry.path)).toEqual(paths);
    expect(details.results.filter((entry) => entry.corpus === "memory")).toHaveLength(memoryCount);
    expect(details.results.filter((entry) => entry.corpus === "wiki")).toHaveLength(
      limit - memoryCount,
    );
  });

  it("surfaces a warning when an unregistered wiki corpus is explicitly requested", async () => {
    const tool = createMemorySearchToolOrThrow();
    const result = await tool.execute("call_wiki_without_registration", {
      query: "alpha",
      corpus: "wiki",
    });

    expect(result.details).toMatchObject({
      results: [],
      corpora: [{ corpus: "wiki", outcome: "not-registered" }],
      warning: "Wiki corpus is not registered; results do not cover that requested corpus.",
    });
  });

  it.each(["memory", "wiki"] as const)(
    "isolates results and allows retry when %s stalls",
    async (stalled) => {
      vi.useFakeTimers();
      const search = vi.fn(async () =>
        stalled === "memory" ? await new Promise<never>(() => {}) : [memoryHit()],
      );
      setMemorySearchImpl(search);
      const wikiSearch = vi.fn(async () =>
        stalled === "wiki" ? await new Promise<never>(() => {}) : [wikiHit("entities/alpha.md")],
      );
      registerMemoryCorpusSupplement("memory-wiki", {
        search: wikiSearch,
        get: async () => null,
      });
      const tool = createMemorySearchToolOrThrow();
      try {
        const pending = tool.execute("stalled-corpus", { query: "alpha", corpus: "all" });
        await vi.advanceTimersByTimeAsync(30_000);
        const result = await pending;
        const healthy = stalled === "memory" ? "wiki" : "memory";
        const path = stalled === "memory" ? "entities/alpha.md" : "MEMORY.md";
        const corpora = ["memory", "wiki"].map((corpus) =>
          corpus === stalled
            ? { corpus, outcome: "unavailable", error: "memory_search timed out after 30s" }
            : { corpus, outcome: "ok" },
        );
        expect(result.details).toMatchObject({
          results: [{ corpus: healthy, path }],
          corpora,
          warning: expect.stringContaining(
            stalled === "memory" ? "Memory corpus unavailable" : "Wiki corpus unavailable",
          ),
        });
        search.mockResolvedValue([memoryHit()]);
        wikiSearch.mockResolvedValue([wikiHit("entities/alpha.md")]);
        const retry = await tool.execute("after-stall", {
          query: "alpha",
          corpus: "all",
        });
        expect(retry.details).toMatchObject({
          results: [
            { corpus: "wiki", path: "entities/alpha.md" },
            { corpus: "memory", path: "MEMORY.md" },
          ],
          corpora: [
            { corpus: "memory", outcome: "ok" },
            { corpus: "wiki", outcome: "ok" },
          ],
        });
        expect(search).toHaveBeenCalledTimes(2);
        expect(wikiSearch).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

afterEach(() => vi.useRealTimers());

it("keeps the wiki deadline independent of managed memory readiness", async () => {
  vi.useFakeTimers();
  const primaryHit = {
    path: "memory/observatory.md",
    startLine: 1,
    endLine: 1,
    score: 1,
    snippet: "The observatory access phrase is copper heron.",
    source: "memory" as const,
  };
  const supplementHit = {
    corpus: "wiki",
    path: "entities/greenhouse.md",
    score: 0.5,
    snippet: "Water the greenhouse plants on Tuesdays.",
  };
  setMemorySearchImpl(async (options) => {
    const control = options?.[MEMORY_SEARCH_DEADLINE_CONTROL];
    control?.report("pause");
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 70_000);
    });
    control?.report("resume");
    return [primaryHit];
  });
  registerMemoryCorpusSupplement("memory-wiki", {
    search: async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 40_000);
      });
      return [supplementHit];
    },
    get: async () => null,
  });
  const tool = createMemorySearchToolOrThrow({
    config: {
      memory: { citations: "off" },
    },
  });
  const pending = tool.execute("independent-deadlines", { query: "credentials", corpus: "all" });
  await vi.advanceTimersByTimeAsync(70_000);
  const result = await pending;
  expect(result.details).toMatchObject({
    results: [expect.objectContaining({ path: primaryHit.path, snippet: primaryHit.snippet })],
    corpora: [
      { corpus: "memory", outcome: "ok" },
      { corpus: "wiki", outcome: "unavailable", error: "memory_search timed out after 30s" },
    ],
  });
});
