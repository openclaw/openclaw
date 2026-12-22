import fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { json } from "node:stream/consumers";
import { readMemorySearchManagerStatus } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import type { OpenClawConfig } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import { createMemoryForgetFixture } from "./memory-forget.test-helpers.js";
import "./memory/test-runtime-mocks.js";
import { isolateMemoryManagerTestConfig } from "./memory/test-config-helpers.js";
import { resetMemoryCoreStateForTests } from "./test-helpers.js";
import { createMemorySearchTool, testing } from "./tools.js";

const { closeAllMemorySearchManagers, getMemorySearchManager } = await import("./memory/index.js");

type Mode = "serve" | number;

const closeServers: Array<() => Promise<void>> = [];

async function startChatEndpoint(initial: Mode) {
  const statuses: number[] = [];
  let mode = initial;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const body = (await json(req)) as { input?: unknown };
      const status = mode === "serve" ? 200 : mode;
      statuses.push(status);
      res.writeHead(status, { "content-type": "application/json" });
      if (status !== 200) {
        res.end(
          JSON.stringify({
            error:
              status === 429
                ? {
                    message: "You have no credits remaining.",
                    type: "insufficient_quota",
                    code: "credit_balance_exhausted",
                  }
                : { message: "no embeddings here" },
          }),
        );
        return;
      }
      const texts = Array.isArray(body.input) ? body.input : [body.input];
      res.end(
        JSON.stringify({
          object: "list",
          data: texts.map((text, index) => ({
            object: "embedding",
            embedding: [String(text).length, index + 0.5, 3],
            index,
          })),
        }),
      );
    })();
  });
  const port = await listenOnLoopback(server);
  const close = () => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.close((error) => (error ? reject(error) : resolve()));
    return promise;
  };
  closeServers.push(close);
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    statuses,
    setMode: (next: Mode) => {
      mode = next;
    },
  };
}

vi.setConfig({ testTimeout: 240_000 });

let workspace = "";
let state: Awaited<ReturnType<typeof createMemoryForgetFixture>>;

function implicitConfig(
  baseUrl: string,
  model = "text-embedding-3-small",
  overrides?: { provider?: string },
): OpenClawConfig {
  return isolateMemoryManagerTestConfig({
    models: {
      providers: {
        openai: { baseUrl, apiKey: "fixture-token", api: "openai-completions", models: [] },
      },
    },
    memory: {
      search: {
        ...(overrides?.provider ? { provider: overrides.provider } : {}),
        model,
        query: { minScore: 0 },
      },
    },
    agents: { defaults: { workspace }, entries: { main: {} } },
  } as OpenClawConfig);
}

async function searchOnce(cfg: OpenClawConfig, query: string) {
  const tool = createMemorySearchTool({ config: cfg, agentId: "main", oneShotCliRun: true });
  if (!tool) {
    throw new Error("memory_search tool missing");
  }
  try {
    return (await tool.execute(query, { query, corpus: "memory" })).details;
  } finally {
    await closeAllMemorySearchManagers();
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
  }
}

async function readRecordedStatus(cfg: OpenClawConfig, purpose: "status" | "cli" = "status") {
  const { manager } = await getMemorySearchManager({ cfg, agentId: "main", purpose });
  try {
    const status = await readMemorySearchManagerStatus(manager!);
    const refusal = status.custom?.embeddingRefusal;
    const probe = await manager!.probeEmbeddingAvailability();
    return { status, refusal, probe, vectors: await manager!.probeVectorAvailability() };
  } finally {
    await closeAllMemorySearchManagers();
  }
}

afterAll(() => vi.resetConfig());

beforeEach(async () => {
  state = await createMemoryForgetFixture("openclaw-mem-embedding-refusal-");
  workspace = state.workspaceDir;
  await fs.mkdir(path.join(workspace, "memory"));
  await fs.writeFile(path.join(workspace, "memory", "deadline.md"), "Zebra deadline is Friday.");
  testing.resetMemorySearchToolCooldowns();
});

afterEach(async () => {
  await Promise.all(closeServers.splice(0).map((close) => close()));
  await closeAllMemorySearchManagers();
  resetMemoryCoreStateForTests();
  await state.cleanup();
});

const hit = { results: [expect.objectContaining({ path: "memory/deadline.md" })] };

it("remembers an endpoint without embeddings and keeps keyword search working", async () => {
  const endpoint = await startChatEndpoint(404);
  const cfg = implicitConfig(endpoint.baseUrl);

  expect(await searchOnce(cfg, "Zebra deadline")).toMatchObject(hit);
  const refusedByFirstProcess = endpoint.statuses.length;
  expect(refusedByFirstProcess).toBeGreaterThan(0);
  for (const query of ["Zebra", "deadline Friday", "Zebra deadline Friday"]) {
    expect(await searchOnce(cfg, query)).toMatchObject(hit);
  }

  expect(endpoint.statuses).toEqual(Array(refusedByFirstProcess).fill(404));
  const status = await readRecordedStatus(cfg);
  expect(status.refusal).toContain("refused embeddings for text-embedding-3-small (404)");
  expect(status.probe).toMatchObject({ ok: false, error: status.refusal });
  expect(status.vectors).toBe(false);
  expect(endpoint.statuses).toHaveLength(refusedByFirstProcess);
  const changed = implicitConfig(endpoint.baseUrl, "text-embedding-3-large");
  expect((await readRecordedStatus(changed)).refusal).toBeUndefined();
  const moved = await startChatEndpoint("serve");
  const movedStatus = await readRecordedStatus(implicitConfig(moved.baseUrl));
  expect(movedStatus.refusal).toBeUndefined();
  expect(movedStatus.probe).toMatchObject({ ok: true });
  endpoint.setMode("serve");
  expect((await readRecordedStatus(cfg, "cli")).probe).toMatchObject({ ok: true });
  expect((await readRecordedStatus(cfg)).refusal).toBeUndefined();
});

it("keeps semantic search through an implicit endpoint that serves embeddings", async () => {
  const endpoint = await startChatEndpoint("serve");
  const cfg = implicitConfig(endpoint.baseUrl);

  expect(await searchOnce(cfg, "Zebra deadline")).toMatchObject(hit);
  expect(await searchOnce(cfg, "Zebra")).toMatchObject(hit);

  expect(endpoint.statuses.length).toBeGreaterThan(1);
  expect(endpoint.statuses.every((status) => status === 200)).toBe(true);
});

it.each([401, 429] as const)(
  "keeps keyword recall across restarts after a %i failure without recording a refusal",
  async (statusCode) => {
    const endpoint = await startChatEndpoint(statusCode);
    const cfg = implicitConfig(endpoint.baseUrl);

    expect(await searchOnce(cfg, "Zebra deadline")).toMatchObject(hit);
    const callsAfterBootstrap = endpoint.statuses.length;
    expect(endpoint.statuses).toContain(statusCode);

    const restarted = await searchOnce(cfg, "Zebra");
    expect(restarted).toMatchObject(hit);
    expect(restarted).not.toHaveProperty("disabled");
    expect(restarted).not.toHaveProperty("unavailable");
    expect(endpoint.statuses).toHaveLength(callsAfterBootstrap);

    await fs.writeFile(
      path.join(workspace, "memory", "deadline.md"),
      "Zebra deadline is Friday.\nCobalt follow-up is Monday.",
    );
    const updated = await searchOnce(cfg, "Cobalt follow-up");
    expect(updated).toMatchObject(hit);
    expect(updated).not.toHaveProperty("stale");
    expect(endpoint.statuses).toHaveLength(callsAfterBootstrap);

    const recorded = await readRecordedStatus(cfg);
    expect(recorded.refusal).toBeUndefined();
    expect(recorded.status).toMatchObject({
      provider: "none",
      model: undefined,
      dirty: false,
      custom: {
        indexIdentity: { status: "valid" },
        searchMode: "fts-only",
      },
    });
    expect(recorded.probe).toMatchObject({ ok: false });

    const requiredCfg = implicitConfig(endpoint.baseUrl, "text-embedding-3-small", {
      provider: "openai",
    });
    expect(await searchOnce(requiredCfg, "Zebra")).toMatchObject({
      results: [],
      disabled: true,
      unavailable: true,
      error: "index was built for model fts-only, expected text-embedding-3-small",
    });

    endpoint.setMode("serve");
    const { manager } = await getMemorySearchManager({ cfg, agentId: "main", purpose: "cli" });
    try {
      await expect(manager!.probeEmbeddingAvailability()).resolves.toMatchObject({ ok: true });
      await manager!.sync!({ reason: "cli" });
      expect(await readMemorySearchManagerStatus(manager!)).toMatchObject({
        provider: "openai-compatible",
        model: "text-embedding-3-small",
        dirty: false,
        custom: {
          indexIdentity: { status: "valid" },
          searchMode: "hybrid",
        },
      });
    } finally {
      await closeAllMemorySearchManagers();
      await closeOpenClawAgentDatabasesAsync();
      closeOpenClawAgentDatabasesForTest();
    }

    const callsBeforeHybrid = endpoint.statuses.length;
    expect(await searchOnce(cfg, "Cobalt follow-up")).toMatchObject(hit);
    expect(endpoint.statuses.slice(callsBeforeHybrid)).toContain(200);
  },
);
