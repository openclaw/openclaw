import fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { json } from "node:stream/consumers";
import { MEMORY_CHUNKING_VERSION } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import type { OpenClawConfig } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import { createMemoryForgetFixture } from "./memory-forget.test-helpers.js";
import { runInMemoryTestBackgroundContext } from "./memory/background-context.test-support.js";
import type { MemoryIndexManager } from "./memory/manager.js";
import "./memory/test-runtime-mocks.js";
import { isolateMemoryManagerTestConfig } from "./memory/test-config-helpers.js";
import { resetMemoryCoreStateForTests } from "./test-helpers.js";
import { createMemorySearchTool, testing } from "./tools.js";

const { closeAllMemorySearchManagers, getMemorySearchManager } = await import("./memory/index.js");

type ServerMode = "ok" | "unauthorized" | "quota";

const closeServers: Array<() => Promise<void>> = [];

function errorBody(mode: Exclude<ServerMode, "ok">): Record<string, unknown> {
  const quota = mode === "quota";
  return {
    error: {
      message: quota
        ? "You exceeded your current quota, please check your plan and billing details."
        : "Invalid API key provided.",
      type: quota ? "insufficient_quota" : "invalid_request_error",
      code: quota ? "insufficient_quota" : "invalid_api_key",
    },
  };
}

async function startEmbeddingServer() {
  const requests: Array<{ status: number; body: Record<string, unknown> }> = [];
  let mode: ServerMode = "ok";
  let held: Promise<void> | undefined;
  const respond = (res: ServerResponse, status: number, body: Record<string, unknown>) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      try {
        const body = (await json(req)) as Record<string, unknown>;
        await held;
        if (mode !== "ok") {
          const status = mode === "quota" ? 429 : 401;
          requests.push({ status, body });
          respond(res, status, errorBody(mode));
          return;
        }
        requests.push({ status: 200, body });
        const input = body.input;
        const texts = Array.isArray(input) ? input : [input];
        respond(res, 200, {
          object: "list",
          data: texts.map((text, index) => ({
            object: "embedding",
            embedding: [String(text).length, index + 0.5, 3],
            index,
          })),
          model: body.model,
        });
      } catch (error) {
        requests.push({ status: 500, body: {} });
        respond(res, 500, { error: { message: String(error) } });
      }
    })();
  });
  const port = await listenOnLoopback(server);
  const fixture = {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    setMode: (next: ServerMode) => {
      mode = next;
    },
    hold: () => {
      const gate = Promise.withResolvers<void>();
      held = gate.promise;
      return gate.resolve;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
  closeServers.push(fixture.close);
  return fixture;
}

vi.setConfig({ testTimeout: 240_000 });

let root = "";
let workspace = "";
let memory = "";
let state: Awaited<ReturnType<typeof createMemoryForgetFixture>>;

async function acquireManager(cfg: OpenClawConfig): Promise<MemoryIndexManager> {
  const result = await getMemorySearchManager({
    runInBackgroundContext: runInMemoryTestBackgroundContext,
    cfg,
    agentId: "main",
  });
  if (!result.manager) {
    throw new Error("memory search manager missing");
  }
  return result.manager as unknown as MemoryIndexManager;
}

function createConfig(params: {
  baseUrl: string;
  extraPaths?: string[];
  model?: string;
}): OpenClawConfig {
  return isolateMemoryManagerTestConfig({
    memory: {
      search: {
        provider: "openai-compatible",
        model: params.model ?? "text-embedding-bge-m3",
        remote: { baseUrl: params.baseUrl, apiKey: "fixture-token" },
        outputDimensionality: 3,
        store: { vector: { enabled: true } },
        query: { minScore: 0 },
        ...(params.extraPaths ? { extraPaths: params.extraPaths } : {}),
      },
    },
    agents: { defaults: { workspace }, entries: { main: {} } },
  } as OpenClawConfig);
}

async function seedPriorFormatIndex(
  cfg: OpenClawConfig,
  version: "chunkingVersion" | "embeddingInputFormatVersion" = "chunkingVersion",
): Promise<string> {
  const manager = await acquireManager(cfg);
  await manager.sync({ reason: "test", force: true });
  const dbPath = manager.status().dbPath;
  if (!dbPath) {
    throw new Error("memory search manager database path missing");
  }
  await manager.close();
  await closeAllMemorySearchManagers();
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  using db = new DatabaseSync(dbPath);
  const row = db
    .prepare("SELECT value FROM memory_index_meta WHERE key = 'memory_index_meta_v1'")
    .get();
  if (typeof row?.value !== "string") {
    throw new Error("fixture index metadata is missing");
  }
  const meta = JSON.parse(row.value) as Record<string, unknown>;
  db.prepare("UPDATE memory_index_meta SET value = ? WHERE key = 'memory_index_meta_v1'").run(
    JSON.stringify({
      ...meta,
      [version]: version === "chunkingVersion" ? MEMORY_CHUNKING_VERSION - 1 : 0,
    }),
  );
  return dbPath;
}

async function prepareUpgrade(
  cfg: OpenClawConfig,
  name: string,
  version: "chunkingVersion" | "embeddingInputFormatVersion" = "chunkingVersion",
) {
  const filePath = path.join(memory, `${name}.md`);
  await fs.writeFile(filePath, `${name}()\nfinish()`);
  const dbPath = await seedPriorFormatIndex(cfg, version);
  await fs.writeFile(filePath, `${name}() changed after the prior index was published.`);
  return dbPath;
}

async function searchTool(cfg: OpenClawConfig, query: string) {
  const tool = createMemorySearchTool({ config: cfg, agentId: "main", oneShotCliRun: true });
  if (!tool) {
    throw new Error("memory_search tool missing");
  }
  try {
    return await tool.execute(query, { query, corpus: "memory" });
  } finally {
    await closeAllMemorySearchManagers();
    closeOpenClawAgentDatabasesForTest();
  }
}

function expectPaused(details: unknown) {
  expect(details).toMatchObject({
    results: [],
    disabled: true,
    unavailable: true,
    error: expect.stringContaining("HTTP 401"),
    warning: expect.stringContaining("Rebuilding may call the configured embedding provider"),
  });
}

afterAll(() => vi.resetConfig());

beforeEach(async () => {
  state = await createMemoryForgetFixture("openclaw-mem-real-transport-");
  workspace = state.workspaceDir;
  root = path.dirname(workspace);
  memory = path.join(workspace, "memory");
  await fs.mkdir(memory);
  testing.resetMemorySearchToolCooldowns();
});

afterEach(async () => {
  await Promise.all(closeServers.splice(0).map((close) => close()));
  await closeAllMemorySearchManagers();
  resetMemoryCoreStateForTests();
  await state.cleanup();
});

it.each([
  "chunkingVersion",
  "embeddingInputFormatVersion",
  "missing-fts",
  "changed-scope",
] as const)("handles a real unauthorized upgrade rebuild with %s", async (mode) => {
  const server = await startEmbeddingServer();
  const cfg = createConfig({
    baseUrl: server.baseUrl,
    model: mode === "embeddingInputFormatVersion" ? "embeddinggemma" : undefined,
  });
  const wikiPath = path.join(root, "wiki");
  if (mode === "changed-scope") {
    await fs.mkdir(wikiPath, { recursive: true });
    await fs.writeFile(path.join(wikiPath, "note.md"), "UpgradeScopeWiki alpha note.");
  }
  const seedCfg =
    mode === "changed-scope"
      ? createConfig({ baseUrl: server.baseUrl, extraPaths: [wikiPath] })
      : cfg;
  const version = mode === "embeddingInputFormatVersion" ? mode : "chunkingVersion";
  const dbPath = await prepareUpgrade(seedCfg, "UpgradeKeywordFallback", version);
  if (mode === "missing-fts") {
    using sabotaged = new DatabaseSync(dbPath);
    sabotaged.exec("DROP TABLE IF EXISTS memory_index_chunks_fts");
    sabotaged.exec("CREATE VIEW memory_index_chunks_fts AS SELECT 1 AS text");
  }
  server.setMode("unauthorized");
  const result = await searchTool(cfg, "UpgradeKeywordFallback");
  if (mode === "missing-fts" || mode === "changed-scope") {
    expectPaused(result.details);
  } else {
    expect(result.details).toMatchObject({
      results: [expect.objectContaining({ path: "memory/UpgradeKeywordFallback.md" })],
    });
    expect(result.details).not.toHaveProperty("unavailable");
  }
  expect(server.requests.map(({ status }) => status)).toEqual(expect.arrayContaining([200, 401]));
  if (mode === "embeddingInputFormatVersion") {
    const failedInputs = server.requests
      .filter(({ status }) => status === 401)
      .flatMap(({ body }) => body.input);
    expect(failedInputs).toContainEqual(expect.stringMatching(/^title: none \| text: /));
  }
});

it("keeps keyword results readable when a real quota-exhausted server rate-limits the rebuild", async () => {
  const server = await startEmbeddingServer();
  const cfg = createConfig({ baseUrl: server.baseUrl });
  await prepareUpgrade(cfg, "UpgradeQuotaFallback");
  server.setMode("quota");
  const manager = await acquireManager(cfg);
  try {
    const results = await manager.search("UpgradeQuotaFallback");
    expect(results).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "memory/UpgradeQuotaFallback.md" })]),
    );
    expect(manager.status().custom?.indexIdentity).toMatchObject({
      status: "mismatched",
      code: "chunking_version",
      owner: "openclaw",
      chunkingVersionOnly: true,
    });
    await vi.waitFor(
      () => expect(server.requests.some((request) => request.status === 429)).toBe(true),
      { timeout: 30_000 },
    );
  } finally {
    await manager.close();
    await closeAllMemorySearchManagers();
    closeOpenClawAgentDatabasesForTest();
  }
});

it("serves keyword results while a slow upgrade rebuild is still running", async () => {
  const server = await startEmbeddingServer();
  const cfg = createConfig({ baseUrl: server.baseUrl });
  await prepareUpgrade(cfg, "UpgradeSlowRebuild");
  const tool = createMemorySearchTool({
    config: cfg,
    agentId: "main",
    runInBackgroundContext: runInMemoryTestBackgroundContext,
  });
  if (!tool) {
    throw new Error("memory_search tool missing");
  }
  const manager = await acquireManager(cfg);
  const identity = () => manager.status().custom?.indexIdentity;
  const release = server.hold();
  try {
    const result = await tool.execute("slow", { query: "UpgradeSlowRebuild", corpus: "memory" });
    expect(result.details).toMatchObject({
      results: [expect.objectContaining({ path: "memory/UpgradeSlowRebuild.md" })],
      stale: true,
      warning:
        "Memory index rebuild is in progress. Results use the last published index and may be incomplete. Rebuilding may call the configured embedding provider and can incur provider cost.",
      action: "Retry the search after the rebuild finishes.",
    });
    expect(result.details).not.toHaveProperty("timedOut");
    expect(identity()).toMatchObject({ status: "mismatched", chunkingVersionOnly: true });
  } finally {
    release();
  }
  await vi.waitFor(
    async () => {
      await manager.search("UpgradeSlowRebuild", { lexicalOnly: true });
      expect(identity()).toEqual({ status: "valid" });
    },
    { timeout: 60_000, interval: 100 },
  );
  const upgraded = await tool.execute("after", { query: "UpgradeSlowRebuild", corpus: "memory" });
  expect(upgraded.details).toMatchObject({
    results: [expect.objectContaining({ snippet: expect.stringContaining("changed after") })],
  });
});
