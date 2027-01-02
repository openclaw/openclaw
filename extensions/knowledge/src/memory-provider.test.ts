import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { EMBEDDING_DEADLINE_CONTROL } from "openclaw/plugin-sdk/embedding-providers";
import { assertMemorySearchContract } from "openclaw/plugin-sdk/plugin-test-contracts";
import {
  listRegisteredEmbeddingProviders,
  registerEmbeddingProvider,
  restoreRegisteredEmbeddingProviders,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, vi } from "vitest";
import plugin from "./index.js";
import { memoryFixture } from "./memory-provider.test-support.js";
import type { Recall } from "./model.js";
import type { RecallInput } from "./mutation-contract.js";
import { createKnowledgeService } from "./service.js";
import type { Stores } from "./stores.js";
import { afterTest, useTestTempDirs, defaultOrder, sessionActions } from "./test-support.js";
import { captureToolFactories } from "./tool-results.test-support.js";

const tempDirs = useTestTempDirs();

it("uses only the selected vault's provider for both search surfaces", async () => {
  const f = await memoryFixture(tempDirs);
  const saved = await f.save("Reise", "Die Fahrräder stehen im Keller.");
  const question = "Where can I park my bicycle?";
  const previous = listRegisteredEmbeddingProviders();
  afterTest(() => restoreRegisteredEmbeddingProviders(previous));
  const calls: string[] = [];
  let offline = false;
  const hold = Promise.withResolvers<void>();
  afterTest(() => hold.resolve());
  const vector = (input: unknown) => {
    calls.push(String(input));
    if (offline) {
      throw new Error("Private provider error");
    }
    return input === question ? [1, 0] : [0.8, 0.6];
  };
  registerEmbeddingProvider({
    id: "test-semantic",
    create: async ({ model }) => ({
      provider: {
        id: "test-semantic",
        model,
        embed: async (input) => vector(input),
        embedBatch: async (inputs) => {
          await hold.promise;
          return inputs.map(vector);
        },
      },
    }),
  });
  const spec = { provider: "test-semantic", model: "fixture", minScore: 0.7 };
  const registered = (vault?: string) => {
    const { factories, registerTool } = captureToolFactories();
    const api = Object.assign({ ...f.api }, sessionActions(), {
      registerTool,
      pluginConfig: vault ? { semanticSearch: { [vault]: spec } } : {},
    });
    plugin.register(api);
    return async (query: string, mode?: "all" | "phrase") => {
      const tool = factories.get("knowledge_grep")?.(f.tool.tool);
      if (!tool || Array.isArray(tool)) {
        throw new Error("Expected registered knowledge_grep");
      }
      const input = mode ? { query, mode } : { query };
      const args = tool.prepareArguments ? tool.prepareArguments(input) : input;
      return (await tool.execute(randomUUID(), args)).details;
    };
  };
  expect(await registered()("Reise")).toMatchObject({ hits: [{ id: saved.id }] });
  expect(await registered(randomUUID())(question)).toMatchObject({ total: 0 });
  const grep = registered(f.vaultId);
  expect(await grep(question, "phrase")).toMatchObject({ total: 0 });
  expect(await grep(question, "all")).toMatchObject({ total: 0 });
  expect(calls).toEqual([]);
  const cold = await grep(question);
  expect(cold).toMatchObject({ semantic: "building", hits: [] });
  hold.resolve();
  await vi.waitFor(
    async () => {
      expect(await grep(question)).toMatchObject({ hits: [{ id: saved.id, semantic: true }] });
    },
    { timeout: 5000 },
  );
  const { provider } = await f.open();
  const beforeLookup = calls.length;
  expect((await provider.search({ query: question, lexicalOnly: true })).hits).toEqual([]);
  expect((await provider.search({ query: "Reise", lexicalOnly: true })).hits[0]?.reference.id).toBe(
    saved.id,
  );
  expect(calls).toHaveLength(beforeLookup);
  const shared = await provider.search({ query: question });
  expect(shared.hits[0].reference.id).toBe(saved.id);
  expect(shared.hits[0].excerpt).toContain("Semantic match");
  expect(shared.hits[0].citations[0].reference.id).toBe(saved.id);
  expect((await provider.search({ query: question, minScore: 0.9 })).hits).toEqual([]);
  expect(calls.filter((text) => text.includes("Fahrräder"))).toHaveLength(1);
  offline = true;
  const fallback = await provider.search({ query: "Reise" });
  expect(fallback.hits[0].reference.id).toBe(saved.id);
  expect(fallback.warning).toContain("unavailable");
  expect(fallback.warning).not.toContain("Private provider error");
  await provider.close();
  calls.length = 0;
  f.setAudience(f.conversation);
  expect(await grep(question)).toMatchObject({ total: 0 });
  expect(calls).toEqual([]);
});

it("passes the configured local model and host service to query and document embeddings", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Travel", "Bicycles in the cellar");
  const previous = listRegisteredEmbeddingProviders();
  afterTest(() => restoreRegisteredEmbeddingProviders(previous));
  const model = "/fixtures/multilingual.gguf";
  const acquireLocalService = vi.fn(async () => undefined);
  const paths: (string | undefined)[] = [];
  const indexed = vi.fn();
  registerEmbeddingProvider({
    id: "local",
    transport: "local",
    create: async (options) => {
      paths.push(options.local?.modelPath);
      const acquire = () =>
        options.acquireLocalService?.({
          providerId: "llama-cpp",
          baseUrl: "http://127.0.0.1:9999/v1",
        });
      return {
        provider: {
          id: "local",
          model: options.model,
          maxInputTokens: 12,
          embed: async () => {
            await acquire();
            return [1, 0];
          },
          embedBatch: async (inputs) => {
            await acquire();
            indexed(inputs.map((input) => Buffer.byteLength(String(input))));
            return inputs.map(() => [1, 0]);
          },
        },
      };
    },
  });
  const service = createKnowledgeService({
    ...f.api,
    runtime: { ...f.api.runtime, llm: { ...f.api.runtime.llm, acquireLocalService } },
    pluginConfig: { semanticSearch: { [f.vaultId]: { provider: "local", model, minScore: 0.8 } } },
  });
  expect((await service.grep({ query: "cycling" }, f.tool)).semantic).toBe("building");
  await vi.waitFor(() => expect(indexed).toHaveBeenCalled());
  expect(indexed.mock.calls[0]?.[0]).toEqual([12]);
  expect.soft(paths).toEqual([model, model]);
  expect(acquireLocalService).toHaveBeenCalledTimes(2);
});

it("bounds adapter startup separately and closes a provider created after cancellation", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Travel", "Bicycles in the cellar");
  const previous = listRegisteredEmbeddingProviders();
  afterTest(() => restoreRegisteredEmbeddingProviders(previous));
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const close = vi.fn();
  const embed = vi.fn(async () => [1, 0]);
  let acquisition: AbortSignal | null | undefined;
  const acquireLocalService = vi.fn(async (_target: unknown, signal?: AbortSignal | null) => {
    acquisition = signal;
    return undefined;
  });
  let cancelled = true;
  registerEmbeddingProvider({
    id: "slow-create",
    create: async ({ model, acquireLocalService: acquire }) => {
      if (cancelled) {
        await acquire?.({ providerId: "ollama", baseUrl: "http://127.0.0.1:11434" });
        started.resolve();
        await release.promise;
      } else if (!embed.mock.calls.length) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 3500);
        });
      }
      return {
        provider: {
          id: "slow-create",
          model,
          embed,
          close,
          embedBatch: async (inputs) => inputs.map(() => [1, 0]),
        },
      };
    },
  });
  const spec = { provider: "slow-create", model: "fixture", minScore: 0.8 };
  const service = createKnowledgeService({
    ...f.api,
    runtime: { ...f.api.runtime, llm: { ...f.api.runtime.llm, acquireLocalService } },
    pluginConfig: { semanticSearch: { [f.vaultId]: spec } },
  });
  const controller = new AbortController();
  const pending = service.grep({ query: "Travel" }, { ...f.tool, signal: controller.signal });
  await started.promise;
  controller.abort(new Error("cancel creation"));
  await expect(pending).rejects.toThrow("cancel creation");
  release.resolve();
  expect(acquisition?.aborted).toBe(true);
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(embed).not.toHaveBeenCalled();
  cancelled = false;
  expect((await service.grep({ query: "Travel" }, f.tool)).semantic).toBe("building");
  expect(embed).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(3), { timeout: 5000 });
});

it("separates managed startup from inference and keeps cancellation live", async () => {
  const { setTimeout: delay } = await import("node:timers/promises");
  const f = await memoryFixture(tempDirs);
  const saved = await f.save("Travel", "Bicycles in the cellar");
  const previous = listRegisteredEmbeddingProviders();
  afterTest(() => restoreRegisteredEmbeddingProviders(previous));
  const starting = Promise.withResolvers<void>();
  let phase: "start" | "unready" | "stalled" | "cancel" = "start";
  registerEmbeddingProvider({
    id: "test-managed",
    create: async ({ model }) => ({
      runtime: { id: "test-managed", inlineQueryTimeoutMs: phase === "unready" ? 50 : 15000 },
      provider: {
        id: "test-managed",
        model,
        embed: async (_, options) => {
          const control = options?.[EMBEDDING_DEADLINE_CONTROL];
          const signal = options?.signal;
          control?.report("pause");
          try {
            if (phase === "cancel") {
              starting.resolve();
              await delay(15000, undefined, { signal });
            } else if (phase === "start" || phase === "unready") {
              await delay(5000, undefined, { signal });
            }
          } finally {
            control?.report("resume");
          }
          if (phase === "stalled") {
            await delay(5000, undefined, { signal });
          }
          return [1, 0];
        },
        embedBatch: async (inputs) => inputs.map(() => [1, 0]),
      },
    }),
  });
  const spec = { provider: "test-managed", model: "fixture", minScore: 0.8 };
  const service = createKnowledgeService({
    ...f.api,
    pluginConfig: { semanticSearch: { [f.vaultId]: spec } },
  });
  const input = { query: "Travel" };
  expect((await service.grep(input, f.tool)).semantic).toBe("building");
  phase = "unready";
  expect((await service.grep(input, f.tool)).semantic).toBe("unavailable");
  phase = "stalled";
  const fallback = await service.grep(input, f.tool);
  expect(fallback.semantic).toBe("unavailable");
  expect(fallback.hits[0]?.record.id).toBe(saved.id);
  phase = "cancel";
  const controller = new AbortController();
  const pending = service.grep(input, { ...f.tool, signal: controller.signal });
  await starting.promise;
  controller.abort(new Error("caller cancelled"));
  await expect(pending).rejects.toThrow("caller cancelled");
});

it.each(["tool", "shared"])(
  "keeps the store responsive and rechecks authority during %s search",
  async (surface) => {
    const f = await memoryFixture(tempDirs);
    const saved = await f.save("Travel", "Bicycles in the cellar");
    const previous = listRegisteredEmbeddingProviders();
    afterTest(() => restoreRegisteredEmbeddingProviders(previous));
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    afterTest(() => release.resolve());
    registerEmbeddingProvider({
      id: "slow",
      create: async ({ model }) => ({
        provider: {
          id: "slow",
          model,
          embed: async () => {
            started.resolve();
            await release.promise;
            return [1, 0];
          },
          embedBatch: async (inputs) => inputs.map(() => [1, 0]),
        },
      }),
    });
    const service = createKnowledgeService({
      ...f.api,
      pluginConfig: {
        semanticSearch: { [f.vaultId]: { provider: "slow", model: "fixture", minScore: 0.8 } },
      },
    });
    const { provider } = await f.open();
    afterTest(() => provider.close());
    const input = { query: "cycling" };
    const pending = surface === "tool" ? service.grep(input, f.tool) : provider.search(input);
    await started.promise;
    try {
      const record = await service.record_detail({ id: saved.id }, f.tool);
      expect(record.record?.id).toBe(saved.id);
      f.revoke();
    } finally {
      release.resolve();
    }
    await expect(pending).rejects.toThrow(/revoked/);
  },
);

it("shared search/get/health roundtrip uses native publication, provenance and revision refs", async () => {
  const f = await memoryFixture(tempDirs);
  const saved = await f.save(
    "Orchid decision",
    "Choose SQLite\nBecause local persistence matters.",
  );
  const { provider } = await f.open();
  expect(provider.capabilities).toStrictEqual({
    sources: ["memory"],
    pagination: true,
    candidates: ["trigger"],
    projectFilter: false,
  });
  const literal = await provider.search({ query: "Orchid" });
  const result = await provider.search({ query: "Orchid fertilizer" });
  expect(literal.warning).not.toContain("retried");
  expect(result.warning).toBe(
    `${literal.warning} No record matched every search word; retried with any non-stopword.`,
  );
  expect(result.hits.length).toBe(1);
  const hit = result.hits[0];
  expect(hit.reference).toStrictEqual({
    providerId: "knowledge",
    id: saved.id,
    revision: `${saved.revision}:${saved.hash}@${f.vaultId}`,
  });
  expect(hit.automaticRecall.eligible).toBe(false);
  expect(hit.path).toBe(undefined);
  const first = await provider.get({ reference: hit.reference, lines: 2 });
  const rest = await provider.get({ reference: hit.reference, from: first.nextFrom, lines: 200 });
  expect(first.text).toMatch(/Orchid decision/);
  expect(rest.text).toMatch(/Choose SQLite/);
  expect(rest.truncated).toBe(false);
  expect(first.citations[0].reference.id).toBe(saved.id);
  expect((await provider.health()).status).toBe("ready");
  await provider.close();
  await provider.close();
  await expect(provider.search({ query: "Orchid" })).rejects.toThrow(/closed/);
  expect((await f.service.record_detail({ id: saved.id }, f.tool)).record!.id).toBe(saved.id);
});

it("filters the shared search by score before paginating complete and partial matches", async () => {
  const f = await memoryFixture(tempDirs);
  const complete = await f.save("Operations note", "Orchid deploy region is Singapore.");
  const plant = await f.save("Orchid", "A botanical guide.");
  for (let i = 0; i < 4; i++) {
    await f.save(`Log ${i}`, "The deploy region is Berlin.");
  }
  const { provider } = await f.open();
  const query = "what is the Orchid deploy region?";
  const { hits } = await provider.search({ query, maxResults: 2 });
  const [answer, botanical] = hits;
  expect([answer.reference.id, botanical.reference.id]).toEqual([complete.id, plant.id]);
  expect(answer.score).toBeLessThan(botanical.score);
  const minScore = (answer.score + botanical.score) / 2;
  await assertMemorySearchContract(provider, { query, minScore, expected: [botanical.reference] });
  const page = await provider.search({ query, minScore, maxResults: 1 });
  expect(page.hits).toHaveLength(1);
  expect(page.hits[0].reference.id).toBe(plant.id);
  expect(page.nextCursor).toBeUndefined();
  await provider.close();
});

it("ungranted conversation audiences never acquire private scope", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Private sentinel");
  f.setAudience(f.conversation);
  await f.save("Conversation sentinel");
  const { provider } = await f.open();
  const group = await provider.search({ query: "sentinel" });
  expect(group.hits.length).toBe(1);
  expect(group.hits[0].excerpt).toMatch(/Conversation/);
  expect(JSON.stringify(await provider.health())).not.toMatch(/Private/);
  f.setAudience({ kind: "owner-private", agentId: "main" });
  await expect(provider.search({ query: "sentinel" })).rejects.toThrow(/authority/);
  const nonowner = await f.open({
    ...f.context,
    authority: { ...f.context.authority, audience: f.conversation },
  });
  expect((await nonowner.provider.search({ query: "Private" })).hits.length).toBe(0);
});

it("operator authorization and missing, foreign, host, and sandbox audience rejection", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Private note");
  const operator = {
    ...f.context,
    authority: { kind: "operator", connId: "real-connection", scopes: ["operator.read"] },
  };
  const operatorProvider = (await f.open(operator)).provider;
  expect((await operatorProvider.search({ query: "Private" })).hits.length).toBe(1);
  await expect(operatorProvider.candidates({ kind: "trigger" })).rejects.toThrow(/owner-private/);
  for (const authority of [
    { kind: "operator", scopes: ["operator.read"] },
    { kind: "operator", connId: "x", scopes: [] },
    { kind: "host", operation: "bootstrap" },
    { ...f.context.authority, sandboxed: true },
    { ...f.context.authority, audience: undefined },
    { ...f.context.authority, audience: { kind: "owner-private", agentId: "other" } },
  ]) {
    await expect(f.open({ ...f.context, authority })).rejects.toThrow(/authority|memory audience/);
  }
  await expect(f.open(f.context, "other")).rejects.toThrow(/authority/);
  await expect(f.open({ ...f.context, assertCurrent: undefined })).rejects.toThrow(/authority/);
  const restricted = await memoryFixture(tempDirs, { operatorRead: false });
  await expect(restricted.open(operator)).rejects.toThrow(/authority/);
});

it("host status receives health only and every other host purpose is denied", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Private status sentinel");
  const host = { ...f.context, authority: { kind: "host", operation: "status" } };
  const { provider } = await f.open(host, "main", "status");
  expect(await provider.health()).toStrictEqual({
    status: "ready",
    message: "Knowledge vault readiness check.",
  });
  await expect(provider.search({ query: "sentinel" })).rejects.toThrow(/authority/);
  await expect(
    provider.get({ reference: { providerId: "knowledge", id: "recordid" } }),
  ).rejects.toThrow(/authority/);
  await expect(provider.candidates({ kind: "trigger" })).rejects.toThrow(/authority/);
  await provider.close();
  await expect(provider.health()).rejects.toThrow(/closed/);
  for (const purpose of [undefined, "default", "cli"]) {
    await expect(f.open(host, "main", purpose)).rejects.toThrow(/authority/);
  }
});

async function stubProvider(
  call: (op: string) => unknown,
  authority: any,
  purpose?: "default" | "status" | "cli",
) {
  const { createKnowledgeMemoryRuntime } = await import("./memory-provider.js");
  const caller = { active: true };
  const runtime = {
    vaultId: randomUUID(),
    client: { call: async (op: string) => call(op) },
    enqueue: (check: any, operation: any) => {
      check();
      return operation();
    },
  };
  const stores = {
    policy: { operatorRead: false },
    incarnation: 0,
    assertLive(_epoch: number) {},
    recallRead: async (_vaultId: string, op: string) => call(op),
    async ensure() {},
    prepareStorageCode() {},
    async open(principal: any, _options: { provision: boolean }): Promise<unknown> {
      const access = { ...principal(), assertCurrent: () => principal() };
      return { kind: "ready", runtime, access };
    },
  };
  const context: any = {
    authority,
    assertCurrent() {
      if (!caller.active) {
        throw new Error("caller revoked");
      }
    },
  };
  // SAFETY: the provider runtime calls only the members stubbed above.
  const { provider } = await createKnowledgeMemoryRuntime(stores as unknown as Stores).open({
    cfg: {},
    agentId: "main",
    context,
    ...(purpose ? { purpose } : {}),
  });
  return { provider: provider!, caller };
}

it("host readiness redacts all states and storage errors while preserving lease fences", async () => {
  let facts = { ontology: true, issues: 0, records: 42 },
    failure: any = undefined;
  const { provider, caller } = await stubProvider(
    (op) => {
      expect(op).toBe("memoryHealth");
      if (failure) {
        throw failure;
      }
      return facts;
    },
    { kind: "host", operation: "status" },
    "status",
  );
  for (const [ontology, issues, status] of [
    [true, 0, "ready"],
    [true, 1, "degraded"],
    [false, 0, "unavailable"],
  ] as const) {
    facts = { ontology, issues, records: 42 };
    expect(await provider.health()).toStrictEqual({
      status,
      message: "Knowledge vault readiness check.",
    });
  }
  failure = new Error("Failed private/secret-record.md in vault-id partition-id");
  expect(await provider.health()).toStrictEqual({
    status: "unavailable",
    message: "Knowledge vault readiness unavailable.",
  });
  caller.active = false;
  await expect(provider.health()).rejects.toThrow(/caller revoked/);
  await provider.close();
});

it("index failure is not empty success and late backend results are fenced", async () => {
  let reply: any;
  const { provider, caller } = await stubProvider(
    (op) => {
      expect(op).toBe("search");
      return reply();
    },
    {
      kind: "session",
      sessionKey: "agent:main:test",
      sessionId: randomUUID(),
      sandboxed: false,
      audience: { kind: "owner-private", agentId: "main" },
    },
  );
  reply = () => ({ index: { state: "unavailable", message: "Index unavailable; retry" } });
  await expect(provider.search({ query: "Orchid" })).rejects.toThrow(/Index unavailable/);
  reply = () => {
    caller.active = false;
    return {
      index: { state: "ready", snapshot: "s", message: "" },
      hits: [],
      total: 0,
      nextOffset: null,
      coverage: { complete: true, message: "" },
    };
  };
  await expect(provider.search({ query: "Orchid" })).rejects.toThrow(/revoked/);
});

it("service startup preserves health reads while revocation, cancellation and stop retire them", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Orchid note");
  const { provider } = await f.open();
  const pending = provider.search({ query: "Orchid" });
  f.revoke();
  await expect(pending).rejects.toThrow(/revoked/);
  await provider.close();
  const g = await memoryFixture(tempDirs),
    controller = new AbortController();
  const lease = (await g.open({ ...g.context, signal: controller.signal })).provider;
  controller.abort();
  await expect(lease.health()).rejects.toThrow();
  await lease.close();
  const statusContext = {
    ...g.context,
    authority: { kind: "operator", connId: "status-reader", scopes: ["operator.read"] },
  };
  const old = (await g.open(statusContext, "main", "status")).provider;
  const lifecycle = g.services.find((s: any) => s.id === "knowledge:live-state");
  afterTest(() => lifecycle.stop());
  const health = old.health();
  await lifecycle.start();
  expect((await health).status).toBe("ready");
  lifecycle.stop();
  lifecycle.start();
  await expect(old.health()).rejects.toThrow(/reloaded/);
  await old.close();
  const fresh = (await g.open(statusContext, "main", "status")).provider;
  expect((await fresh.health()).status).toBe("ready");
  await fresh.close();
});

it("cursor preserves query/scope/snapshot and revision fences reject stale reads", async () => {
  const f = await memoryFixture(tempDirs);
  const saved = await f.save("Orchid one");
  await f.save("Orchid two");
  const { provider } = await f.open();
  const page = await provider.search({ query: "Orchid", maxResults: 1 });
  expect(page.coverage).toBe("partial");
  expect(page.nextCursor).toBeTruthy();
  const next = await provider.search({ query: "Orchid", maxResults: 1, cursor: page.nextCursor });
  expect(next.hits[0].reference.id).not.toBe(page.hits[0].reference.id);
  await assertMemorySearchContract(provider, {
    query: "Orchid",
    minScore: 0,
    expected: [page.hits[0].reference, next.hits[0].reference],
  });
  await expect(provider.search({ query: "different", cursor: page.nextCursor })).rejects.toThrow(
    /cursor/,
  );
  await f.service.save_page(
    {
      ...f.fence(saved),
      expectedVaultId: f.vaultId,
      type: "note",
      title: "Orchid one",
      body: "Changed",
    },
    f.tool,
  );
  await expect(provider.search({ query: "Orchid", cursor: page.nextCursor })).rejects.toThrow(
    /snapshot changed/,
  );
  await expect(
    provider.get({
      reference: {
        providerId: "knowledge",
        id: saved.id,
        revision: `${saved.revision}:${saved.hash}@${f.vaultId}`,
      },
    }),
  ).rejects.toThrow(/changed/);
  await expect(
    provider.get({
      reference: {
        providerId: "knowledge",
        id: saved.id,
        revision: `${saved.revision}:${saved.hash}@${randomUUID()}`,
      },
    }),
  ).rejects.toThrow(/different store/);
  await expect(provider.get({ reference: { providerId: "other", id: saved.id } })).rejects.toThrow(
    /reference/,
  );
});

it("native mutation and shared reads use one operation queue; errors do not poison it", async () => {
  const f = await memoryFixture(tempDirs),
    { provider } = await f.open();
  const results = await Promise.allSettled(
    Array.from({ length: 6 }, (_, i) => [
      f.save(`Concurrent ${i}`),
      provider.search({ query: "Concurrent" }),
      provider.health(),
    ]).flat(),
  );
  expect(results.filter((r) => r.status === "rejected").map((r) => r.reason.message)).toStrictEqual(
    [],
  );
  await expect(provider.search({ query: "" })).rejects.toThrow();
  expect((await provider.search({ query: "Concurrent" })).hits.length).toBe(6);
});

it("unsupported corpus/project filters are explicit, mixed corpus is partial", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Orchid note");
  const { provider } = await f.open();
  await expect(provider.search({ query: "Orchid", sources: ["sessions"] })).rejects.toThrow(
    "Knowledge does not search chat history; use conversation-history tools.",
  );
  await expect(provider.search({ query: "Orchid", activeProjectKeys: ["x"] })).rejects.toThrow(
    /project/,
  );
  const mixed = await provider.search({ query: "Orchid", sources: ["sessions", "memory"] });
  expect(mixed.coverage).toBe("partial");
  expect(mixed.warning).toMatch(/not searched/);
  expect(provider.refresh).toBe(undefined);
  await expect(provider.candidates({ kind: "trigger", activeProjectKeys: ["x"] })).rejects.toThrow(
    /project-key/,
  );
  for (const n of [0, -1, 51, Number.NaN]) {
    await expect(provider.search({ query: "Orchid", maxResults: n })).rejects.toThrow();
  }
});

it("knowledge_recall sets and clears service approval with exact replay", async () => {
  const f = await memoryFixture(tempDirs),
    saved = await f.save("Standing preference", "BODY MUST NEVER BE AUTOMATICALLY INJECTED");
  const before = await f.current(saved.id);
  const input = {
    ...f.fence(before),
    set: {
      summary: "Prefer concise proof reports.",
      triggers: ["proof report"],
      importance: 8,
      projects: ["github.com/openclaw/knowledge"],
    },
  };
  const receipt = await f.service.recall(input, f.tool);
  expect(receipt.state).toBe("published");
  expect(receipt.revision).toBe(before.revision + 1);
  expect(await f.service.recall(input, f.tool)).toStrictEqual(receipt);
  let current = await f.current(saved.id, { includeMetadata: true });
  const recall = current.metadata!.recall as Recall;
  expect(recall.approved_by).toBe("owner-private");
  expect(Number.isFinite(Date.parse(recall.approved_at))).toBeTruthy();
  expect(recall.summary).toBe(input.set.summary);
  const clear: RecallInput = { ...f.fence(current), clear: true };
  const cleared = await f.service.recall(clear, f.tool);
  expect(cleared.revision).toBe(current.revision + 1);
  expect(await f.service.recall(clear, f.tool)).toStrictEqual(cleared);
  current = await f.current(saved.id, { includeMetadata: true });
  expect(current.metadata!.recall).toBe(undefined);
});

it("knowledge_recall rejects non-owner authority, unavailable writes and invalid metadata", async () => {
  const f = await memoryFixture(tempDirs),
    saved = await f.save("Approval target");
  const base = f.fence(await f.current(saved.id));
  f.setAudience(f.conversation);
  await expect(
    f.service.recall({ ...base, set: { summary: "Private context" } }, f.tool),
  ).rejects.toThrow(/owner grant to read and save/);
  f.setAudience({ kind: "owner-private", agentId: "main" });
  const operator: any = {
    source: "session-action",
    api: f.api,
    action: { client: { connId: "browser", scopes: ["operator.write"] } },
  };
  await expect(
    f.service.recall({ ...base, set: { summary: "Private context" } }, operator),
  ).rejects.toThrow(/browser and operator/);
  const invalidSets = [
    { summary: "" },
    { summary: "   " },
    { summary: "x".repeat(501) },
    { summary: "ok", triggers: ["bad;phrase"] },
    { summary: "ok", triggers: ["bad\nphrase"] },
    { summary: "ok", triggers: Array(21).fill("phrase") },
    { summary: "ok", importance: 11 },
    { summary: "ok", projects: ["<unsafe>"] },
    { summary: "ok", projects: ["bad\nkey"] },
    { summary: "ok", projects: Array(21).fill("project") },
    { summary: "ok", approved_by: "owner-private" },
    { summary: "ok", approved_at: new Date().toISOString() },
  ];
  for (const set of invalidSets) {
    await expect(
      f.service.recall({ ...base, requestId: randomUUID(), set }, f.tool),
    ).rejects.toThrow(/Invalid automatic recall input/);
  }
  await expect(
    f.service.recall(
      { ...base, requestId: randomUUID(), set: { summary: "ok" }, clear: true },
      f.tool,
    ),
  ).rejects.toThrow(/Invalid automatic recall input/);

  const readOnly = await memoryFixture(tempDirs, { writesEnabled: false });
  await expect(
    readOnly.service.recall(
      { ...readOnly.fence({ id: randomUUID(), revision: 1, hash: "0".repeat(64) }), clear: true },
      readOnly.tool,
    ),
  ).rejects.toThrow(/writes are disabled/);
});

it("automatic candidates need a trigger, inject summary only and order deterministically", async () => {
  const f = await memoryFixture(tempDirs);
  const both = await f.save("Both candidate", "SECRET BODY BOTH");
  const project = await f.save("Project candidate", "SECRET BODY PROJECT");
  const trigger = await f.save("Trigger candidate", "SECRET BODY TRIGGER");
  const peer = await f.save("Peer candidate", "SECRET BODY PEER");
  await f.recall(both, {
    summary: "Approved both summary",
    triggers: ["both phrase", "second phrase"],
    importance: 9,
    projects: ["project-a"],
  });
  const projectOnly = {
    summary: "Approved project summary",
    importance: 10,
    projects: ["project-b"],
  };
  await expect(f.recall(project, projectOnly)).rejects.toThrow(/Add at least one trigger/);
  await f.recall(project, { ...projectOnly, triggers: ["project phrase"] });
  const stored = await f.current(project.id, { view: "raw" });
  const withoutTrigger = stored.raw!.replace(/ +triggers:\n +- project phrase\n/, "");
  expect(withoutTrigger).not.toBe(stored.raw);
  await writeFile(path.join(f.root, "private", stored.path), withoutTrigger);
  await f.recall(trigger, {
    summary: "Approved trigger summary",
    triggers: ["trigger phrase"],
    importance: 5,
  });
  await f.recall(peer, {
    summary: "Approved peer summary",
    triggers: ["peer phrase"],
    importance: 5,
  });
  const { provider } = await f.open();
  const triggers = await provider.candidates({ kind: "trigger" });
  const tied = [peer.id, trigger.id].toSorted(defaultOrder);
  expect(triggers.hits.map((hit: any) => hit.reference.id)).toStrictEqual([both.id, ...tied]);
  expect(triggers.hits[0].automaticRecall).toStrictEqual({
    eligible: true,
    triggers: "both phrase\nsecond phrase",
    importance: 9,
    projectKeys: ["project-a"],
  });
  expect(triggers.hits[0].citations.length).toBe(1);
  expect(triggers.hits[0].citations[0].reference.id).toBe(both.id);
  expect(triggers.hits[0].citations[0].label).toBe(`knowledge:${both.id}`);
  expect(JSON.stringify(triggers)).not.toMatch(/SECRET BODY/);
  const limited = await provider.candidates({ kind: "trigger", limit: 1 });
  expect(limited.hits.map((hit: any) => hit.reference.id)).toStrictEqual([both.id]);
  await expect(provider.candidates({ kind: "project" })).rejects.toThrow(/candidates/);
  const search = await provider.search({ query: "SECRET" });
  expect(search.hits.every((hit: any) => hit.automaticRecall.eligible === false)).toBeTruthy();
  for (const limit of [0, -1, 201, Number.NaN]) {
    await expect(provider.candidates({ kind: "trigger", limit })).rejects.toThrow();
  }

  f.setAudience(f.conversation);
  const conversationProvider = (await f.open()).provider;
  expect(await conversationProvider.candidates({ kind: "trigger" })).toStrictEqual({
    hits: [],
    coverage: "complete",
    warning: "Automatic recall uses only owner-approved private records.",
  });
});

it("automatic candidates exclude withdrawn, superseded and invalid recall blocks", async () => {
  const f = await memoryFixture(tempDirs);
  const withdrawn = await f.save("Withdrawn candidate");
  await f.recall(withdrawn, { summary: "withdrawn", triggers: ["withdrawn"] });
  await f.service.withdraw(
    { ...f.fence(await f.current(withdrawn.id)), reason: "No longer current" },
    f.tool,
  );
  await expect(f.recall(withdrawn, { summary: "cannot restore" })).rejects.toThrow(
    /unavailable, inactive, invalid, or changed/,
  );

  const superseded = await f.save("Superseded candidate");
  await f.recall(superseded, { summary: "superseded", triggers: ["superseded"] });
  let current = await f.current(superseded.id, { view: "raw" });
  await writeFile(
    path.join(f.root, "private", current.path),
    current.raw!.replace("lifecycle: active", "lifecycle: superseded"),
  );

  const invalid = await f.save("Invalid recall candidate");
  await f.recall(invalid, { summary: "invalid", triggers: ["invalid"] });
  current = await f.current(invalid.id, { view: "raw" });
  await writeFile(
    path.join(f.root, "private", current.path),
    current.raw!.replace("approved_by: owner-private", "approved_by: forged"),
  );

  const { provider } = await f.open();
  expect((await provider.candidates({ kind: "trigger" })).hits).toStrictEqual([]);
  const inspected = await f.service.record_detail({ id: invalid.id }, f.tool);
  expect(inspected.record).toBeTruthy();
  expect(inspected.record!.valid).toBe(true);
  expect(inspected.issues.some((issue) => issue.code === "invalid-recall")).toBeTruthy();
});

it("withdrawn records stay unavailable after external restoration; fixtures are excluded", async () => {
  const f = await memoryFixture(tempDirs);
  const saved = await f.save("Orchid note");
  const { provider } = await f.open();
  const hit = (await provider.search({ query: "Orchid" })).hits[0];
  const detail = await f.current(saved.id, { view: "raw" });
  await f.service.withdraw({ ...f.fence(saved), reason: "Synthetic withdrawal" }, f.tool);
  expect((await provider.search({ query: "Orchid" })).hits.length).toBe(0);
  expect(await provider.get({ reference: hit.reference })).toStrictEqual({ status: "not_found" });
  await writeFile(path.join(f.root, "private", detail.path), detail.raw!);
  expect(await provider.get({ reference: hit.reference })).toStrictEqual({ status: "not_found" });
  const fixtureRecord = await f.save("Synthetic fixture");
  const fixtureDetail = await f.current(fixtureRecord.id, { view: "raw" });
  await writeFile(
    path.join(f.root, "private", fixtureDetail.path),
    fixtureDetail.raw!.replace("lifecycle: active", "record_class: fixture\nlifecycle: active"),
  );
  expect((await provider.search({ query: "Synthetic" })).hits.length).toBe(0);
  expect(
    await provider.get({ reference: { providerId: "knowledge", id: fixtureRecord.id } }),
  ).toStrictEqual({ status: "not_found" });
});

it("retirement drains the shared lane, rollback resumes, close-all fences retained handles", async () => {
  const f = await memoryFixture(tempDirs),
    { provider } = await f.open(),
    runtime = f.capability!.providerRuntime;
  const retirement = runtime.prepareReload({ retireRuntime: true, retiringEmbeddingProviders: [] });
  await expect(provider.health()).rejects.toThrow(/retiring/);
  await retirement.drain();
  retirement.resume();
  expect((await provider.health()).status).toBe("ready");
  await runtime.closeAllMemorySearchManagers();
  await expect(provider.health()).rejects.toThrow(/closed/);
  expect((await (await f.open()).provider.health()).status).toBe("ready");
});

it("advertises storeFields and enforces host excerpt verification and contradiction checks", async () => {
  const f = await memoryFixture(tempDirs);
  const allowedQuotes = new Set(["I prefer concise replies.", "The pump is not running."]);
  const verifiedContext = {
    authority: {
      kind: "session" as const,
      sessionKey: "agent:main:owner",
      sessionId: "owner-1",
      sandboxed: false,
      audience: { kind: "owner-private" as const, agentId: "main" },
      resolveUserMessageExcerpt: (quote: string) => (allowedQuotes.has(quote) ? quote : undefined),
    },
    assertCurrent() {},
  };
  const { provider } = await f.open(verifiedContext);
  expect(provider.capabilities.store).toBe(true);
  expect(provider.capabilities.storeFields).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ field: "excerpt", required: true }),
      expect.objectContaining({ field: "kind", required: true }),
    ]),
  );

  await expect(
    provider.store!({ text: "Prefer concise replies", kind: "preference" }),
  ).resolves.toEqual({
    status: "rejected",
    reason: expect.stringContaining("excerpt"),
  });
  await expect(
    provider.store!({
      text: "Prefer concise replies",
      excerpt: "I prefer concise replies.",
      kind: "invalid-kind",
    }),
  ).resolves.toEqual({
    status: "rejected",
    reason: expect.stringContaining("kind"),
  });
  await expect(
    provider.store!({
      text: "Fabricated preference",
      excerpt: "User never said this.",
      kind: "preference",
    }),
  ).resolves.toEqual({
    status: "rejected",
    reason: expect.stringContaining("Nothing was saved."),
  });
  await expect(
    provider.store!({
      text: "The pump is running.",
      excerpt: "The pump is not running.",
      kind: "fact",
    }),
  ).resolves.toEqual({
    status: "rejected",
    reason: expect.stringContaining("Nothing was saved."),
  });

  const stored = await provider.store!({
    text: "Prefer concise replies",
    excerpt: "I prefer concise replies.",
    kind: "preference",
    attribution: "user in session",
  });
  expect(stored).toMatchObject({
    status: "stored",
    reference: { providerId: "knowledge", id: expect.any(String) },
  });
  const search = await provider.search({ query: "concise replies" });
  expect(
    search.hits.some((hit: { excerpt: string }) => hit.excerpt.includes("Prefer concise replies")),
  ).toBe(true);
});

it("blocks subsequent private writes when a conversation grant is downgraded to read-only", async () => {
  const f = await memoryFixture(tempDirs);
  const adminAction = {
    source: "session-action" as const,
    api: f.api,
    action: {
      pluginId: "knowledge",
      actionId: "stores_grant",
      client: {
        connId: "admin-conn",
        scopes: ["operator.read", "operator.write", "operator.admin"],
        assertCurrent() {},
      },
    },
  };
  const sessionKey = f.conversation.sessionKey;
  const quote = "Keep the deploy window at 2am.";
  const snap1 = await f.service.stores_snapshot({ includeRecordCounts: false }, adminAction);
  await f.service.stores_grant(
    { sessionKey, access: "read-write", expectedRevision: snap1.grants.revision },
    adminAction,
  );
  const ctx = {
    authority: {
      kind: "session" as const,
      sessionKey,
      sessionId: f.conversation.sessionId,
      sandboxed: false,
      audience: f.conversation,
      resolveUserMessageExcerpt: (text: string) => (text === quote ? quote : undefined),
    },
    assertCurrent() {},
  };
  const { provider } = await f.open(ctx);
  expect(provider.capabilities.store).toBe(true);
  const snap2 = await f.service.stores_snapshot({ includeRecordCounts: false }, adminAction);
  await f.service.stores_grant(
    { sessionKey, access: "read", expectedRevision: snap2.grants.revision },
    adminAction,
  );
  await expect(
    provider.store!({
      text: "Deploy window is 2am.",
      excerpt: quote,
      kind: "decision",
    }),
  ).rejects.toThrow(/read-only|permission to save/i);
  expect((await provider.search({ query: "Deploy window" })).hits).toHaveLength(0);
});

it("omits store capability when writesEnabled is false or no excerpt verifier is supplied", async () => {
  const readOnly = await memoryFixture(tempDirs, {}, { writesEnabled: false });
  const { provider: ro } = await readOnly.open({
    authority: {
      kind: "session",
      sessionKey: "agent:main:owner",
      sessionId: "owner-1",
      sandboxed: false,
      audience: { kind: "owner-private", agentId: "main" },
      resolveUserMessageExcerpt: (q: string) => q,
    },
    assertCurrent() {},
  });
  expect(ro.capabilities.store).toBeUndefined();
  expect(ro.capabilities.storeFields).toBeUndefined();
  expect(ro.store).toBeUndefined();

  const noVerifier = await memoryFixture(tempDirs);
  const { provider: nv } = await noVerifier.open();
  expect(nv.capabilities.store).toBeUndefined();
  expect(nv.capabilities.storeFields).toBeUndefined();
  expect(nv.store).toBeUndefined();
});
