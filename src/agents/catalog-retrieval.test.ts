import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createTestOperatorAuthority } from "./admitted-run-context.test-support.js";
import { applyCodeModeCatalog, createCodeModeTools } from "./code-mode.js";
import {
  expectCompleted,
  jsonTool,
  mcpTool,
  resetCodeModeTestState,
  runUntilCompleted,
} from "./code-mode.test-support.js";
import { ToolSearchRuntime } from "./tool-search-runtime.js";
import {
  resolveToolSearchConfig,
  restrictToolSearchCatalog,
  createToolSearchCatalogRef,
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
} from "./tool-search.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import { createInstalledSkillTools } from "./tools/installed-skill-tools.js";

const fake = vi.hoisted(() => ({
  identity: vi.fn(),
  create: vi.fn(),
  embed: vi.fn(),
  batch: vi.fn(),
  close: vi.fn(),
  acquire: vi.fn(),
  complete: vi.fn(),
  release: vi.fn(),
}));

// mock-isolation: replace the provider boundaries; exercise the real catalog and guest bridge.
vi.mock("../plugin-sdk/memory-core-bundled-runtime.js", () => ({
  resolveEmbeddingProviderIndexIdentity: fake.identity,
  createEmbeddingProvider: fake.create,
}));
// mock-isolation: no credentials or provider network access in discovery tests.
vi.mock("./simple-completion-runtime.js", () => ({
  acquireSimpleCompletionModelWithSelection: fake.acquire,
  completeWithPreparedSimpleCompletionModel: fake.complete,
}));

function config(mode?: "embedding" | "generation", timeoutMs?: number): OpenClawConfig {
  return {
    tools: { codeMode: true, toolSearch: true },
    agents: {
      defaults: {
        experimental: mode
          ? { retrievalModel: { enabled: true, mode, model: "localtest/small", timeoutMs } }
          : {},
      },
    },
  };
}

const skill = {
  name: "archive",
  description: "Memory recall",
  location: "/private/archive/SKILL.md",
  source: { filePath: "/private/archive/SKILL.md", readContent: "PRIVATE_SKILL_BODY" },
};
function target() {
  return mcpTool({
    name: "notes_lookup",
    serverName: "notes",
    toolName: "lookup",
    description: "Memory recall",
    instructions: "PRIVATE_INSTRUCTIONS",
    parameters: Type.Object({ PRIVATE_SCHEMA: Type.String() }),
  });
}
function codeMode(cfg: OpenClawConfig) {
  const ctx = { config: cfg, agentId: "alice", catalogRef: createToolSearchCatalogRef() };
  const [execTool, waitTool] = createCodeModeTools(ctx);
  const mcp = target();
  applyCodeModeCatalog({
    ...ctx,
    tools: [execTool!, waitTool!, mcp, ...createInstalledSkillTools([skill], ctx)],
  });
  return {
    mcp,
    run: (code: string) => runUntilCompleted({ execTool: execTool!, waitTool: waitTool!, code }),
  };
}
function structured(cfg: OpenClawConfig, agentId = "alice") {
  const catalogRef = createToolSearchCatalogRef();
  const mcp = target();
  registerHeadlessToolSearchCatalog({ catalogRef, tools: [mcp] });
  const [search] = createToolSearchTools({ config: cfg, agentId, catalogRef });
  return {
    catalogRef,
    mcp,
    search: async (query: string, signal?: AbortSignal) =>
      (await search!.execute("search", { query, limit: 1 }, signal)).details,
  };
}
const discover =
  'return [(await skills.search("记忆召回",1)).skills.map(x=>x.name),(await catalog.search("记忆召回",{limit:1})).map(x=>x.callableName)]';

beforeEach(() => {
  vi.resetAllMocks();
  fake.identity.mockReturnValue({ provider: { id: "localtest", model: "small" } });
  fake.create.mockResolvedValue({
    requestedProvider: "localtest",
    provider: {
      id: "localtest",
      model: "small",
      embed: fake.embed,
      embedBatch: fake.batch,
      close: fake.close,
    },
  });
  fake.embed.mockImplementation(async (query: string) => (query === "记忆召回" ? [1, 0] : [0, -1]));
  fake.batch.mockImplementation(async (docs: string[]) =>
    docs.map((doc) => (doc.includes("Memory recall") ? [1, 0] : [0, 1])),
  );
  fake.acquire.mockResolvedValue({
    model: { provider: "localtest", id: "small" },
    auth: {},
    [Symbol.asyncDispose]: fake.release,
  });
  fake.complete.mockResolvedValue({
    stopReason: "stop",
    content: [{ type: "text", text: '["memory","recall"]' }],
  });
});
afterEach(async () => {
  clearRuntimeConfigSnapshot();
  await resetCodeModeTestState();
});

it("keeps lexical misses local by default", async () => {
  expectCompleted(await codeMode(config()).run(discover), [[], []]);
  expect(await structured(config()).search("记忆召回")).toEqual([]);
  expect(fake.create).not.toHaveBeenCalled();
  expect(fake.acquire).not.toHaveBeenCalled();
});

describe.each(["embedding", "generation"] as const)("%s retrieval", (mode) => {
  it("recovers zero hits in skills.search, catalog.search and structured tool_search without executing tools", async () => {
    const cfg = config(mode);
    const code = codeMode(cfg);
    expectCompleted(await code.run(discover), [["archive"], ["MCP.notes.lookup"]]);
    const raw = structured(cfg);
    expect(await raw.search("记忆召回")).toMatchObject([{ name: "notes_lookup" }]);
    expect(code.mcp.execute).not.toHaveBeenCalled();
    expect(raw.mcp.execute).not.toHaveBeenCalled();
    if (mode === "embedding") {
      expect(fake.create).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "localtest", model: "small", fallback: "none" }),
      );
      expect(fake.batch.mock.calls.flatMap(([documents]) => documents)).toContain(
        "archive Memory recall",
      );
      expect(fake.close).toHaveBeenCalledTimes(3);
    } else {
      expect(fake.acquire.mock.calls[0]![1]()).toEqual({
        selection: { provider: "localtest", modelId: "small" },
      });
      expect(fake.complete.mock.calls[0]![0].context.messages).toEqual([
        { role: "user", content: '"记忆召回"', timestamp: expect.any(Number) },
      ]);
      expect(fake.release).toHaveBeenCalledTimes(3);
    }
    const sent = JSON.stringify([
      fake.batch.mock.calls,
      fake.embed.mock.calls,
      fake.complete.mock.calls.map(([call]) => call.context),
    ]);
    expect(sent).not.toMatch(/PRIVATE_|\/private|apiKey/);
  });

  it("can find Chinese-only metadata from English", async () => {
    const [search] = createInstalledSkillTools([{ ...skill, description: "天气预报" }], {
      config: config(mode),
      agentId: "alice",
    });
    fake.embed.mockResolvedValue([0, 1]);
    fake.complete.mockResolvedValue({
      stopReason: "stop",
      content: [{ type: "text", text: '["天气预报"]' }],
    });
    expect((await search!.execute("q", { query: "weather forecast" })).details).toMatchObject({
      skills: [{ name: "archive" }],
    });
  });

  it("keeps exact identifiers and lexical hits first, without provider work", async () => {
    const cfg = config(mode);
    expectCompleted(
      await codeMode(cfg).run(
        'return [(await skills.search("archive")).skills[0].name,(await catalog.search("MCP.notes.lookup"))[0].callableName]',
      ),
      ["archive", "MCP.notes.lookup"],
    );
    const raw = structured(cfg);
    expect(await raw.search("notes_lookup")).toMatchObject([{ name: "notes_lookup" }]);
    expect(await raw.search("memory")).toMatchObject([{ name: "notes_lookup" }]);
    expect(fake.create).not.toHaveBeenCalled();
    expect(fake.acquire).not.toHaveBeenCalled();
  });

  it("preserves empty results on unrelated queries, invalid output, and provider errors", async () => {
    const cfg = config(mode);
    fake.complete.mockResolvedValueOnce({
      stopReason: "stop",
      content: [{ type: "text", text: '["quasar"]' }],
    });
    const raw = structured(cfg);
    expect(await raw.search("行星")).toEqual([]);
    fake.embed.mockResolvedValue([Number.NaN, 1]);
    fake.complete.mockResolvedValue({
      stopReason: "stop",
      content: [{ type: "text", text: '["memory","exec()"]' }],
    });
    expectCompleted(await codeMode(cfg).run(discover), [[], []]);
    fake.acquire.mockRejectedValue(new Error("unavailable"));
    fake.create.mockRejectedValue(new Error("unavailable"));
    expectCompleted(await codeMode(cfg).run(discover), [[], []]);
    expect(await raw.search("记忆召回")).toEqual([]);
  });

  it("does not send a query to a substituted provider or model", async () => {
    fake.create.mockResolvedValue({
      requestedProvider: "localtest",
      provider: { id: "other", model: "small", embed: fake.embed, close: fake.close },
    });
    fake.acquire.mockResolvedValue({
      model: { provider: "localtest", id: "other" },
      [Symbol.asyncDispose]: fake.release,
    });
    expect(await structured(config(mode)).search("记忆召回")).toEqual([]);
    expect(fake.embed).not.toHaveBeenCalled();
    expect(fake.complete).not.toHaveBeenCalled();
    expect(mode === "embedding" ? fake.close : fake.release).toHaveBeenCalledOnce();
  });

  it("propagates caller cancellation instead of reporting a miss", async () => {
    const controller = new AbortController();
    const cancel = async () => {
      controller.abort(new Error("caller stopped"));
    };
    fake.embed.mockImplementation(cancel);
    fake.complete.mockImplementation(cancel);
    await expect(structured(config(mode)).search("记忆召回", controller.signal)).rejects.toThrow(
      "caller stopped",
    );
    expect(fake.batch).not.toHaveBeenCalled();
  });

  it("aborts timed-out work and disposes resources", async () => {
    const delayed = (signal: AbortSignal) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      });
    fake.embed.mockImplementation((_query, { signal }) => delayed(signal));
    fake.complete.mockImplementation(({ options }) => delayed(options.signal));
    const raw = structured(config(mode, 100));
    expect(await raw.search("记忆召回")).toEqual([]);
    await vi.waitFor(() =>
      expect(mode === "embedding" ? fake.close : fake.release).toHaveBeenCalledOnce(),
    );
  });

  it("skips confidential or oversized queries and respects the operator model policy", async () => {
    const cfg = config(mode);
    const raw = structured(cfg);
    expect(await raw.search("password=not-for-retrieval")).toEqual([]);
    expect(await raw.search("雪".repeat(257))).toEqual([]);
    const operatorAuthority = createTestOperatorAuthority({
      profileId: "restricted",
      scopes: ["operator.write"],
      modelPolicy: { models: [], allows: () => false },
    });
    await withGatewayToolCallerIdentity(
      { agentId: "alice", sessionKey: "agent:alice:main", operatorAuthority },
      async () => {
        expect(await raw.search("记忆召回")).toEqual([]);
        expectCompleted(await codeMode(cfg).run(discover), [[], []]);
      },
    );
    expect(fake.create).not.toHaveBeenCalled();
    expect(fake.acquire).not.toHaveBeenCalled();
  });

  it("does not dispatch on model replacement during preparation or opt-out on retained controls", async () => {
    const cfg = config(mode);
    setRuntimeConfigSnapshot(cfg, cfg);
    const raw = structured(cfg);
    const code = codeMode(cfg);
    const replace = () => {
      const next = config(mode);
      next.agents!.defaults!.experimental!.retrievalModel!.model = "other/model";
      setRuntimeConfigSnapshot(next, next);
    };
    const prepare = mode === "embedding" ? fake.create : fake.acquire;
    const original = prepare.getMockImplementation()!;
    prepare.mockImplementationOnce(() => {
      replace();
      return original();
    });
    expect(await raw.search("记忆召回")).toEqual([]);
    const disabled = config();
    setRuntimeConfigSnapshot(disabled, disabled);
    expectCompleted(await code.run(discover), [[], []]);
    expect(prepare).toHaveBeenCalledOnce();
    expect(fake.embed).not.toHaveBeenCalled();
    expect(fake.complete).not.toHaveBeenCalled();
    expect(mode === "embedding" ? fake.close : fake.release).toHaveBeenCalledOnce();
  });

  it("rejects catalog revocation during inference and never invokes the candidate", async () => {
    const raw = structured(config(mode));
    const revoke = () =>
      restrictToolSearchCatalog({ catalogRef: raw.catalogRef, allowedToolNames: new Set() });
    fake.embed.mockImplementation(async () => {
      revoke();
      return [1, 0];
    });
    fake.complete.mockImplementation(async () => {
      revoke();
      return { stopReason: "stop", content: [{ type: "text", text: '["memory"]' }] };
    });
    await expect(raw.search("记忆召回")).rejects.toThrow(/catalog/);
    expect(fake.batch).not.toHaveBeenCalled();
    expect(raw.mcp.execute).not.toHaveBeenCalled();
  });
});

it("does not create an embedding client without a resolved identity", async () => {
  fake.identity.mockReturnValue(undefined);
  expect(await structured(config("embedding")).search("记忆召回")).toEqual([]);
  expect(fake.create).not.toHaveBeenCalled();
});

it.each([
  ["fallback", { fallbackFrom: "localtest" }, "small"],
  ["different configured provider", { requestedProvider: "other" }, "small"],
  ["substituted model", {}, "other"],
] as const)(
  "rejects a shared embedding adapter with a %s before dispatch",
  async (_, result, model) => {
    fake.identity.mockReturnValue({ provider: { id: "shared", model: "small" } });
    fake.create.mockResolvedValue({
      requestedProvider: "localtest",
      ...result,
      provider: {
        id: "shared",
        model,
        embed: fake.embed,
        embedBatch: fake.batch,
        close: fake.close,
      },
    });
    expect(await structured(config("embedding")).search("记忆召回")).toEqual([]);
    expect(fake.embed).not.toHaveBeenCalled();
    expect(fake.batch).not.toHaveBeenCalled();
    expect(fake.close).toHaveBeenCalledOnce();
  },
);

it("bounds the metadata batch, skips flagged descriptions and preserves result limits", async () => {
  const skills = Array.from({ length: 150 }, (_, i) => ({
    ...skill,
    name: "archive-" + i,
    description: i === 0 ? "password=PRIVATE_CREDENTIAL" : "Memory recall " + "x".repeat(500),
  }));
  const [search] = createInstalledSkillTools(skills, {
    config: config("embedding"),
    agentId: "alice",
  });
  const { details } = await search!.execute("q", { query: "记忆召回", limit: 2 });
  expect(details).toMatchObject({
    skills: [{ name: "archive-1" }, { name: "archive-10" }],
    hasMore: true,
  });
  const docs: string[] = fake.batch.mock.calls.flatMap(([batch]) => batch);
  expect(docs).toHaveLength(149);
  expect(fake.batch.mock.calls.map(([batch]) => batch.length)).toEqual([128, 21]);
  expect(docs.every((doc) => doc.length <= 192 && !doc.includes("PRIVATE_"))).toBe(true);
});

function largeSkills(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    ...skill,
    name: i === count - 1 ? "zz_archive" : "index_" + i,
    description: i === count - 1 ? skill.description : "Calendar events",
  }));
}

function largeMcpCatalog() {
  return Array.from({ length: 415 }, (_, i) => {
    const tail = i === 414;
    return mcpTool({
      name: tail ? "zz_notes_lookup" : "calendar_" + i,
      serverName: tail ? "zz_notes" : "calendar",
      toolName: tail ? "lookup" : "event_" + i,
      description: tail ? "Memory recall" : "Calendar events",
    });
  });
}

it.each(["embedding", "generation"] as const)(
  "finds the final skill and MCP tool in large Code Mode catalogs with %s",
  async (mode) => {
    const ctx = {
      config: config(mode),
      agentId: "alice",
      catalogRef: createToolSearchCatalogRef(),
    };
    const [execTool, waitTool] = createCodeModeTools(ctx);
    const tools = largeMcpCatalog();
    applyCodeModeCatalog({
      ...ctx,
      tools: [execTool!, waitTool!, ...tools, ...createInstalledSkillTools(largeSkills(286), ctx)],
    });
    const run = (code: string) =>
      runUntilCompleted({ execTool: execTool!, waitTool: waitTool!, code });
    const expected = [["zz_archive"], ["MCP.zzNotes.lookup"]];
    expectCompleted(await run(discover.replaceAll("记忆召回", "memory recall")), expected);
    expect(fake.create).not.toHaveBeenCalled();
    expect(fake.acquire).not.toHaveBeenCalled();
    expectCompleted(await run(discover), expected);
    if (mode === "embedding") {
      expect(fake.batch.mock.calls.map(([batch]) => batch.length)).toEqual([
        128, 128, 30, 128, 128, 128, 33,
      ]);
      expect(fake.batch.mock.calls[2]![0].at(-1)).toContain("Memory recall");
      expect(fake.batch.mock.calls[6]![0]).toContainEqual(expect.stringContaining("Memory recall"));
    }
    expect(tools.at(-1)!.execute).not.toHaveBeenCalled();
  },
);

it.each([415, 482])(
  "ranks the last of %i tools globally and reuses the full visible vector set",
  async (size) => {
    const catalogRef = createToolSearchCatalogRef();
    const tools = largeMcpCatalog();
    if (size === 482) {
      tools.push(
        ...Array.from({ length: 66 }, (_, i) => jsonTool("builtin_" + i, {}, "Calendar events")),
        jsonTool("zz_tail", {}, "Memory recall"),
      );
      tools[414]!.description = "Calendar events";
    }
    registerHeadlessToolSearchCatalog({ catalogRef, tools });
    const [search] = createToolSearchTools({
      config: config("embedding"),
      agentId: "alice",
      catalogRef,
    });
    for (const query of ["memory recall", "记忆召回", "记忆召回"]) {
      expect((await search!.execute("q", { query, limit: 1 })).details).toMatchObject([
        { name: size === 415 ? "zz_notes_lookup" : "zz_tail" },
      ]);
    }
    expect(fake.embed).toHaveBeenCalledTimes(2);
    expect(fake.batch.mock.calls.map(([batch]) => batch.length)).toEqual([
      128,
      128,
      128,
      size - 384,
    ]);
    expect(fake.batch.mock.calls[3]![0].at(-1)).toContain("Memory recall");
  },
);

it("keeps an explicitly disabled model local and preserves English results in a large catalog", async () => {
  const disabled = config("embedding");
  disabled.agents!.defaults!.experimental!.retrievalModel!.enabled = false;
  const skills = largeSkills(286);
  for (const cfg of [config(), disabled, config("embedding"), config("generation")]) {
    const [search] = createInstalledSkillTools(skills, { config: cfg, agentId: "alice" });
    const lookup = async (query: string) => (await search!.execute("q", { query })).details;
    if (!cfg.agents?.defaults?.experimental?.retrievalModel?.enabled) {
      expect(await lookup("记忆召回")).toMatchObject({ skills: [] });
    }
    expect(await lookup("memory recall")).toMatchObject({ skills: [{ name: "zz_archive" }] });
  }
  expect(fake.create).not.toHaveBeenCalled();
  expect(fake.acquire).not.toHaveBeenCalled();
});

it("stops before the next batch if the visible tool catalog is revoked", async () => {
  const cfg = config("embedding");
  const catalogRef = createToolSearchCatalogRef();
  registerHeadlessToolSearchCatalog({ catalogRef, tools: largeMcpCatalog() });
  const [search] = createToolSearchTools({ config: cfg, agentId: "alice", catalogRef });
  fake.batch.mockImplementationOnce(async (docs: string[]) => {
    restrictToolSearchCatalog({ catalogRef, allowedToolNames: new Set() });
    return docs.map(() => [1, 0]);
  });
  await expect(search!.execute("q", { query: "记忆召回" })).rejects.toThrow(/catalog/);
  expect(fake.batch).toHaveBeenCalledOnce();
  expect(fake.close).toHaveBeenCalledOnce();
});

it("bounds very large catalogs without dropping the final entry", async () => {
  const [search] = createInstalledSkillTools(largeSkills(1025), {
    config: config("embedding"),
    agentId: "alice",
  });
  expect((await search!.execute("q", { query: "记忆召回" })).details).toMatchObject({
    skills: [{ name: "zz_archive" }],
  });
  expect(fake.batch.mock.calls.map(([batch]) => batch.length)).toEqual([128, 128, 128, 128]);
});

it.each(["timeout", "failure", "short batch"])(
  "does not cache partial vectors after a second-batch %s",
  async (reason) => {
    const [search] = createInstalledSkillTools(largeSkills(286), {
      config: config("embedding", 250),
      agentId: "alice",
    });
    const fallback = () => search!.execute("q", { query: "记忆召回" });
    fake.batch.mockImplementationOnce(async (docs: string[]) => docs.map(() => [1, 0]));
    fake.batch.mockImplementationOnce(async (_docs, { signal }) => {
      if (reason === "timeout") {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      if (reason === "failure") {
        throw new Error("provider failed");
      }
      return [];
    });
    expect((await fallback()).details).toMatchObject({ skills: [] });
    await vi.waitFor(() => expect(fake.close).toHaveBeenCalledOnce());
    expect(fake.batch).toHaveBeenCalledTimes(2);
    expect(fake.batch.mock.calls[0]![1].signal).toBe(fake.batch.mock.calls[1]![1].signal);
    expect((await fallback()).details).toMatchObject({ skills: [{ name: "zz_archive" }] });
    expect((await fallback()).details).toMatchObject({ skills: [{ name: "zz_archive" }] });
    expect(fake.batch.mock.calls.map(([batch]) => batch.length)).toEqual([128, 128, 128, 128, 30]);
  },
);

it("isolates cached vectors across interleaved catalogs, caller visibility and query budgets", async () => {
  const cfg = config("embedding");
  const alice = structured(cfg);
  const bob = structured(cfg, "bob");
  for (const caller of [alice, bob, alice, bob]) {
    expect(await caller.search("记忆召回")).toMatchObject([{ name: "notes_lookup" }]);
  }
  expect(fake.batch).toHaveBeenCalledTimes(2);
  expect(fake.embed).toHaveBeenCalledTimes(4);
  const catalogRef = createToolSearchCatalogRef();
  registerHeadlessToolSearchCatalog({
    catalogRef,
    tools: [
      target(),
      mcpTool({
        name: "hidden",
        serverName: "hidden",
        toolName: "secret",
        description: "PRIVATE_DENIED",
      }),
    ],
  });
  const runtime = new ToolSearchRuntime(
    { config: cfg, agentId: "alice", catalogRef },
    resolveToolSearchConfig(cfg),
  );
  const allowedIds = new Set([
    catalogRef.current!.entries.find((entry) => entry.name === "notes_lookup")!.id,
  ]);
  for (let i = 0; i < 9; i++) {
    expect(await runtime.search("记忆召回", { allowedIds })).toHaveLength(i < 8 ? 1 : 0);
  }
  expect(fake.batch).toHaveBeenCalledTimes(3);
  expect(fake.embed).toHaveBeenCalledTimes(12);
  expect(JSON.stringify(fake.batch.mock.calls)).not.toContain("PRIVATE_DENIED");
});
