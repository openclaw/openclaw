// Exercise real Ollama registration, HTTP transport and a persisted memory index.
// Only filesystem observations are controlled; provider and identity decisions are real.
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { json } from "node:stream/consumers";
import { readMemorySearchManagerStatus } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import type { OpenClawConfig } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import {
  clearEmbeddingProviders,
  registerEmbeddingProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, expect, it } from "vitest";
import ollama from "../../ollama/index.js";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import { createMemoryForgetFixture } from "./memory-forget.test-helpers.js";
import { searchMemoryForCli } from "./memory-search-operation.js";
import { runInMemoryTestBackgroundContext } from "./memory/background-context.test-support.js";
import "./memory/test-runtime-mocks.js";
import { isolateMemoryManagerTestConfig } from "./memory/test-config-helpers.js";
import { createMemorySearchTool, testing } from "./tools.js";

const { closeAllMemorySearchManagers, getMemorySearchManager } = await import("./memory/index.js");

async function closeManagers() {
  await closeAllMemorySearchManagers();
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
}

afterEach(async () => {
  await closeManagers();
  clearEmbeddingProviders();
  testing.resetMemorySearchToolCooldowns();
});

it("reports an Ollama tags outage, preserves the index, and recovers without reindexing", async () => {
  const state = await createMemoryForgetFixture("openclaw-ollama-digest-");
  let tagsStatus = 200;
  let digest = "first-model-digest";
  const embeddings: string[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/tags") {
        res.statusCode = tagsStatus;
        res.end(JSON.stringify({ models: [{ name: "nomic-embed-text:latest", digest }] }));
        return;
      }
      const body = (await json(req)) as { input: string | string[] };
      const texts = Array.isArray(body.input) ? body.input : [body.input];
      embeddings.push(...texts);
      res.end(JSON.stringify({ embeddings: texts.map(() => [1, 0, 0]) }));
    })();
  });
  try {
    const port = await listenOnLoopback(server);
    const baseUrl = `http://127.0.0.1:${port}`;
    ollama.register(
      createTestPluginApi({
        id: "ollama",
        registrationMode: "setup-only",
        registerEmbeddingProvider,
      }),
    );
    await fs.mkdir(path.join(state.workspaceDir, "memory"));
    await fs.writeFile(
      path.join(state.workspaceDir, "memory", "plan.md"),
      "Zebra migration plan ships Friday.",
    );
    const cfg: OpenClawConfig = isolateMemoryManagerTestConfig({
      ...state.cfg,
      memory: {
        search: {
          provider: "ollama",
          model: "nomic-embed-text",
          fallback: "none",
          remote: { baseUrl },
          outputDimensionality: 3,
          query: { minScore: 0 },
        },
      },
    });
    const acquire = async () => {
      const result = await getMemorySearchManager({
        cfg,
        agentId: "main",
        purpose: "cli",
        runInBackgroundContext: runInMemoryTestBackgroundContext,
      });
      if (!result.manager) {
        throw new Error(result.error ?? "memory manager missing");
      }
      return result.manager;
    };
    const search = async () =>
      searchMemoryForCli({
        manager: await acquire(),
        cfg,
        agentId: "main",
        query: "Zebra migration plan",
      });
    const hit = { results: [expect.objectContaining({ path: "memory/plan.md" })] };
    const manager = await acquire();
    if (!manager.sync) {
      throw new Error("memory index sync missing");
    }
    await manager.sync({ reason: "test", force: true });
    expect(await search()).toMatchObject(hit);
    const dbPath = (await readMemorySearchManagerStatus(manager)).dbPath;
    if (!dbPath) {
      throw new Error("memory index path missing");
    }
    await closeManagers();
    const readMeta = () => {
      using db = new DatabaseSync(dbPath);
      return db
        .prepare("SELECT value FROM memory_index_meta WHERE key = 'memory_index_meta_v1'")
        .get()?.value;
    };
    const indexedMeta = readMeta();
    expect(typeof indexedMeta).toBe("string");

    tagsStatus = 503;
    await expect(search()).rejects.toThrow(
      `Ollama embedding provider unavailable: could not read ${baseUrl}/api/tags: HTTP 503`,
    );
    const tool = createMemorySearchTool({ config: cfg, agentId: "main", oneShotCliRun: true });
    if (!tool) {
      throw new Error("memory_search tool missing");
    }
    const unavailable = (
      await tool.execute("outage", { query: "Zebra migration plan", corpus: "memory" })
    ).details;
    expect(unavailable).toMatchObject({
      results: [],
      unavailable: true,
      error: expect.stringContaining(`${baseUrl}/api/tags: HTTP 503`),
    });
    expect(JSON.stringify(unavailable)).not.toContain("provider_settings");
    await closeManagers();
    expect(readMeta()).toBe(indexedMeta);

    tagsStatus = 200;
    const callsBeforeRecovery = embeddings.length;
    expect(await search()).toMatchObject(hit);
    // Only the query is embedded; the existing documents are not rebuilt.
    expect(embeddings.slice(callsBeforeRecovery)).toHaveLength(1);
    await closeManagers();
    expect(readMeta()).toBe(indexedMeta);

    digest = "changed-model-digest";
    expect(await search()).toMatchObject({
      results: [],
      warning: expect.stringContaining("provider_settings"),
    });
  } finally {
    await closeManagers();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await state.cleanup();
  }
});
