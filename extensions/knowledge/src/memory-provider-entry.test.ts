import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import type { FeatureOperation } from "openclaw/plugin-sdk/feature-contract";
import type { OpenClawPluginToolFactory } from "openclaw/plugin-sdk/plugin-entry";
import { createPluginStateKeyedStoreV2ForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { Check } from "typebox/value";
import { expect, it, vi } from "vitest";
import { contract } from "./contract.js";
import plugin from "./index.js";
import { SelectedMemoryImportProgressInput } from "./memory-import-progress-contract.js";
import { selectedMemoryFilePage } from "./memory-import-sources.js";
import { memoryFixture } from "./memory-provider.test-support.js";
import { deriveMemoryFlushRequestId } from "./publication-request-id.js";
import {
  hostApi,
  sessionActions,
  stopAtTestEnd,
  useTestTempDirs,
  defaultOrder,
} from "./test-support.js";

const tempDirs = useTestTempDirs();

it("entry retains native tools, denies untrusted provider callers and prompt honors missing capabilities", async () => {
  const base = tempDirs.make("knowledge-entry-");
  let capability;
  const factories = new Map<string, OpenClawPluginToolFactory>();
  plugin.register(
    hostApi(base, {
      extra: {
        registerMemoryCapability(c: any) {
          capability = c;
        },
        ...sessionActions(),
        registerTool(factory: OpenClawPluginToolFactory, options: { name: string }) {
          factories.set(options.name, factory);
        },
      },
    }).api,
  );
  expect(factories.size).toBe(
    Object.values<FeatureOperation>(contract.operations).filter((o) => o.tool).length,
  );
  // Exercise the factories the host calls, not just the names in the manifest. Even
  // the old UI's exact run-ID format cannot select a Scribe on its own.
  const sessionKey = "agent:main:dock:scribe";
  const toolsFor = (scope?: unknown) =>
    [...factories.values()].flatMap(
      (factory) =>
        factory({
          sessionKey,
          runId: `knowledge:scribe:conversations:${sessionKey}:attempt`,
          toolBindings: scope ? { knowledge_scribe: scope } : undefined,
        }) ?? [],
    );
  const listed = (scope?: unknown) => toolsFor(scope).map((tool) => tool.name);
  const names = listed();
  const conversationTools = ["knowledge_finish_conversation", "knowledge_plan_conversations"];
  const memoryTool = "knowledge_memory_import_progress";
  const bare = { operation: "complete", file: { path: "MEMORY.md", sha256: "a".repeat(64) } };
  const params = (scope: unknown) =>
    toolsFor(scope).find((tool) => tool.name === memoryTool)!.parameters;
  const selected = params({ kind: "memory", sources: ["memory-md", "dreams"] });
  const fileOnly = { operation: "complete", file: { ...bare.file, passage: "" } };
  expect(Check(selected, bare)).toBe(false);
  expect(Check(selected, { write: fileOnly })).toBe(false);
  expect(
    Check(selected, {
      write: {
        ...fileOnly,
        file: { path: "DREAMS.md", passage: "" },
        items: [{ kind: "skip", text: "The diary was reviewed." }],
      },
    }),
  ).toBe(true);
  expect(Check(params("memory"), bare)).toBe(true);
  expect(names).not.toContain(memoryTool);
  for (const tool of conversationTools) {
    expect(names).not.toContain(tool);
  }
  expect(listed("conversations").toSorted()).toEqual([...names, ...conversationTools].toSorted());
  expect(listed("memory").toSorted()).toEqual([...names, memoryTool].toSorted());
  expect(listed({ kind: "memory", sources: ["memory-md"] })).toEqual(
    listed("memory").filter((name) => name !== "knowledge_remember"),
  );
  expect(listed("slack")).toEqual(names);
  expect(capability!.recallToolNames).toStrictEqual([
    "knowledge_grep",
    "knowledge_lookup",
    "knowledge_record",
  ]);
  expect(capability!.recallToolNames.every((name: any) => names.includes(name))).toBeTruthy();
  await expect(
    capability!.providerRuntime.open({ cfg: {}, agentId: "main", context: {} }),
  ).rejects.toThrow(/authority/);
  expect(capability!.promptBuilder({ availableTools: new Set() })).toStrictEqual([]);
  // Page-State upkeep guidance appears only when the agent can edit pages.
  const tools = ["knowledge_grep", "knowledge_remember", "knowledge_record", "knowledge_save_page"];
  const prompt = (t: string[]) =>
    capability!.promptBuilder({ availableTools: new Set(t) }).join("\n");
  expect(prompt(tools.slice(0, 2))).not.toContain("knowledge-capture");
  expect(prompt([...tools, "knowledge_status", "knowledge_ontology"])).toContain(
    "knowledge-capture",
  );
  // The capture rule applies to page edits even without knowledge_remember.
  const pageOnly = prompt([
    "knowledge_grep",
    "knowledge_record",
    "knowledge_save_page",
    "knowledge_status",
    "knowledge_ontology",
  ]);
  expect(pageOnly).toContain("knowledge-capture");
  expect(pageOnly).not.toMatch(/knowledge_remember/);
  // Writes are on by default, so the provider owns the pre-compaction flush.
  expect(capability!.providerFlushPlanResolver({}).persistenceToolNames).toStrictEqual([
    "knowledge_remember",
    "knowledge_save_page",
  ]);
});

it("entry registers without reading the host runtime, as CLI metadata loading requires", () => {
  // The host's CLI-metadata runtime throws on any property read.
  const runtime: any = new Proxy(
    {},
    {
      get(_t, key) {
        throw new Error(`runtime.${String(key)} is unavailable during registration`);
      },
    },
  );
  let capability: any;
  // CLI metadata loading hands registration a deliberately partial API; no single
  // OpenClawPluginApi assertion accepts it (the shared service/session helpers are narrower).
  plugin.register({
    id: "knowledge",
    pluginConfig: {},
    runtime,
    registerMemoryCapability(c: any) {
      capability = c;
    },
    registerService: stopAtTestEnd,
    ...sessionActions(),
    registerTool() {},
  } as never);
  expect(capability!.providerRuntime).toBeTruthy();
});

it("flush plan provides tool persistence only for writable real vaults", async () => {
  const f = await memoryFixture(tempDirs);
  const plan = f.capability!.providerFlushPlanResolver({ contextWindowTokens: 8_000 });
  expect(plan.persistenceToolNames).toStrictEqual(["knowledge_remember", "knowledge_save_page"]);
  expect(plan.lookupToolNames).toStrictEqual([
    "knowledge_grep",
    "knowledge_lookup",
    "knowledge_record",
    "knowledge_ontology",
  ]);
  // Host-owned scheduling, path and model fields stay unset.
  expect(Object.keys(plan).toSorted(defaultOrder)).toStrictEqual([
    "lookupToolNames",
    "persistenceToolNames",
    "prompt",
    "systemPrompt",
  ]);
  const promptText = `${plan.prompt}\n${plan.systemPrompt}`;
  expect(plan.prompt).toMatch(/NO_REPLY/);
  expect([...new Set(promptText.match(/knowledge_[a-z_]+/g))].toSorted(defaultOrder)).toStrictEqual(
    ["knowledge_remember", "knowledge_save_page"],
  );
  expect(f.capability!.providerFlushPlanResolver({ nowMs: 0 }).prompt).toBe(
    f.capability!.providerFlushPlanResolver({ nowMs: Date.UTC(2036, 0, 1) }).prompt,
  );

  const readOnly = await memoryFixture(tempDirs, { writesEnabled: false });
  expect(readOnly.capability!.providerFlushPlanResolver({})).toBe(null);
});

it("flush save derives stable scoped request IDs and preserves exact retry semantics", async () => {
  const f = await memoryFixture(tempDirs);
  const flushContext = (flushId: any, base = f.tool) => ({
    ...base,
    tool: { ...base.tool, memoryFlush: { flushId } },
  });
  const input = {
    expectedVaultId: f.vaultId,
    type: "note",
    title: "Durable project decision",
    body: "The team chose the indexed vault format.",
    source: { text: "We chose the indexed vault format.", attribution: "Conversation excerpt" },
  };
  expect(Check(contract.operations.save_page.input, input)).toBe(true);

  const first = await f.service.save_page(input, flushContext("flush-a"));
  expect(first.requestId).toMatch(
    /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
  );
  expect(await f.service.save_page(input, flushContext("flush-a"))).toStrictEqual(first);
  await expect(
    f.service.save_page({ ...input, body: "A different body." }, flushContext("flush-a")),
  ).rejects.toThrow(/different payload/);

  const anotherFlush = await f.service.save_page(input, flushContext("flush-b"));
  const anotherTitle = await f.service.save_page(
    { ...input, title: "Durable owner preference" },
    flushContext("flush-a"),
  );
  expect(anotherFlush.requestId).not.toBe(first.requestId);
  expect(anotherTitle.requestId).not.toBe(first.requestId);
  expect(deriveMemoryFlushRequestId("flush-a", "  DURABLE   project decision  ")).toBe(
    first.requestId,
  );
  await expect(f.service.save_page({ ...input, title: "Outside flush" }, f.tool)).rejects.toThrow(
    /requires requestId outside a host pre-compaction memory flush/,
  );
  const supplied = randomUUID();
  expect(
    (
      await f.service.save_page(
        { ...input, requestId: supplied, title: "Caller ID" },
        flushContext("flush-a"),
      )
    ).requestId,
  ).toBe(supplied);
});

it("flush save follows delegated owner-private and conversation audiences", async () => {
  const f = await memoryFixture(tempDirs);
  const flushContext = (flushId: any) => ({
    ...f.tool,
    tool: { ...f.tool.tool, memoryFlush: { flushId } },
  });
  const privateReceipt = await f.service.save_page(
    { title: "Private flush page", type: "note", body: "Private durable fact." },
    flushContext("private-flush"),
  );
  expect(await readFile(path.join(f.root, "private", privateReceipt.path), "utf8")).toMatch(
    /Private durable fact/,
  );

  f.setAudience(f.conversation);
  const conversationReceipt = await f.service.save_page(
    { title: "Conversation flush page", type: "note", body: "Conversation durable fact." },
    flushContext("conversation-flush"),
  );
  expect(
    await readFile(
      path.join(f.root, "conversations", f.sessionId, conversationReceipt.path),
      "utf8",
    ),
  ).toMatch(/Conversation durable fact/);
  expect((await f.service.record_detail({ id: privateReceipt.id }, f.tool)).record).toBe(null);
  expect((await f.service.record_detail({ id: conversationReceipt.id }, f.tool)).record!.id).toBe(
    conversationReceipt.id,
  );
});

it("grep and lookup expose empty and usable evidence for Active Memory", async () => {
  const f = await memoryFixture(tempDirs);
  const factories = new Map();
  plugin.register({
    ...f.api,
    session: {
      ...f.api.session,
      controls: { ...f.api.session?.controls, ...sessionActions().session.controls },
    },
    registerTool(factory: any, options: any) {
      factories.set(options!.name, factory);
    },
  });
  // The feature adapter must expose the page count in both transcript details and JSON text.
  const assertCount = async (name: any, input: any, count: any, total: any) => {
    const tool = factories.get(name)(f.tool.tool),
      result = await tool.execute(randomUUID(), input);
    for (const output of [result.details, JSON.parse(result.content[0].text)]) {
      expect(output.resultCount).toBe(count);
      expect(output.hits.length).toBe(count);
      expect(output.total).toBe(total);
    }
  };
  await assertCount("knowledge_grep", { query: "Orchid" }, 0, 0);
  await assertCount("knowledge_lookup", { query: "Orchid decision" }, 0, 0);
  await f.save("Orchid decision");
  await assertCount("knowledge_grep", { query: "Orchid" }, 1, 1);
  await assertCount("knowledge_lookup", { query: "Orchid decision" }, 1, 1);
  await assertCount("knowledge_grep", { query: "Orchid", offset: 1 }, 0, 1);
  await assertCount("knowledge_lookup", { query: "Orchid decision", offset: 1 }, 0, 1);
});

it("large provider reads follow advertised line continuations beyond 100000 and disclose opening excerpts", async () => {
  const f = await memoryFixture(tempDirs),
    saved = await f.save("Many lines");
  const filename = path.join(f.root, "private", saved.path),
    raw = await readFile(filename, "utf8");
  await writeFile(
    filename,
    raw.slice(0, -"Evidence-backed durable note".length) + "short\n".repeat(100300) + "needle",
  );
  const { provider } = await f.open();
  const result = await provider.search({ query: "needle" });
  expect(result.hits[0].excerpt).toMatch(/Opening excerpt \(not the match location\)/);
  const first = await provider.get({
    reference: result.hits[0].reference,
    from: 99950,
    lines: 200,
  });
  expect(first.nextFrom > 100000).toBeTruthy();
  const next = await provider.get({ reference: first.reference, from: first.nextFrom, lines: 200 });
  expect(next.status).toBe("ok");
  expect(next.text).toMatch(/needle/);
  expect(next.truncated).toBe(false);
});

it("recall keys and whole candidate responses stay bounded with honest partial coverage", async () => {
  const { stringify } = await import("yaml");
  const { withinBudget } = await import("./response-budget.js");
  const f = await memoryFixture(tempDirs),
    saved = await f.save("Candidate seed");
  await expect(
    f.recall(saved, { summary: "approved", projects: ["x".repeat(501)] }),
  ).rejects.toThrow(/Invalid automatic recall input/);
  await f.recall(saved, { summary: "approved", projects: ["x".repeat(500)] });
  const metadata = (await f.current(saved.id, { metadataView: "full" })).metadata;
  // f.recall above wrote an approved recall block.
  const recall = metadata!.recall as Record<string, unknown>;
  // Many individually bounded records still exceed one response; use authored
  // synthetic fixtures to exercise the production scan/worker/provider chain.
  for (let n = 0; n < 35; n++) {
    const id = randomUUID();
    const m = {
      ...metadata,
      id,
      title: "Candidate " + n,
      recall: {
        ...recall,
        projects: Array.from({ length: 20 }, (_, i) => String(i) + "é".repeat(498)),
        summary: "Approved " + n,
      },
    };
    await writeFile(
      path.join(f.root, "private", path.dirname(saved.path), id + ".md"),
      "---\n" + stringify(m) + "---\nbody",
    );
  }
  const { provider } = await f.open();
  const result = await provider.candidates({ kind: "project", limit: 200 });
  expect(result.hits.length > 0 && result.hits.length < 36).toBeTruthy();
  expect(result.coverage).toBe("partial");
  expect(withinBudget(result)).toBeTruthy();
  expect(result.warning).toMatch(/budget/);
  const limited = await provider.candidates({ kind: "project", limit: 1 });
  expect(limited.hits.length).toBe(1);
  expect(limited.coverage).toBe("partial");
  // A huge manually-authored key must fail closed, never reach automatic recall.
  const id = randomUUID(),
    m = {
      ...metadata,
      id,
      recall: { ...recall, projects: ["x".repeat(1000000)] },
    };
  await writeFile(
    path.join(f.root, "private", path.dirname(saved.path), id + ".md"),
    "---\n" + stringify(m) + "---\nbody",
  );
  const invalid = await provider.candidates({ kind: "project", limit: 200 });
  expect(invalid.coverage).toBe("partial");
  expect(withinBudget(invalid)).toBeTruthy();
  expect(!invalid.hits.some((h: any) => h.reference.id === id)).toBeTruthy();
});

function importCheckpoints(f: Awaited<ReturnType<typeof memoryFixture>>) {
  const env = { OPENCLAW_STATE_DIR: tempDirs.make("knowledge-import-progress-") };
  const open = (
    options: Parameters<typeof createPluginStateKeyedStoreV2ForTests<string>>[1],
    authority: Parameters<typeof createPluginStateKeyedStoreV2ForTests<string>>[2],
  ) => createPluginStateKeyedStoreV2ForTests<string>("knowledge", { ...options, env }, authority);
  Object.assign(f.api.runtime.state, { openKeyedStoreV2: open });
  return open(
    { namespace: "memory-import-progress", retention: "retained" },
    { assertCurrent() {} },
  );
}

it("keeps workspace checkpoints usable while LanceDB is pending or unavailable", async ({
  signal,
}) => {
  const f = await memoryFixture(tempDirs);
  const digest = "a".repeat(64);
  await importCheckpoints(f).register(
    JSON.stringify([f.vaultId, "main", "private", "MEMORY.md"]),
    digest,
  );
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<never>();
  const stop = () => release.reject(new Error("LanceDB unavailable"));
  f.tool.tool.toolBindings = {
    knowledge_scribe: { kind: "memory", sources: ["memory-md"] },
    knowledge_memory_import_lancedb: {
      read: () => {
        started.resolve();
        return release.promise;
      },
      markSourceResult: vi.fn(),
    },
  };
  const input = { operation: "lancedb" } as const;
  const pending = f.service.memory_import_progress(input, f.tool);
  const sandbox = { ...f.tool, tool: { ...f.tool.tool, sandboxed: true } };
  await Promise.race([started.promise, pending]);
  signal.addEventListener("abort", stop, { once: true });
  try {
    await expect(
      f.service.memory_import_progress(
        { operation: "check", files: [{ path: "MEMORY.md", sha256: digest }] },
        sandbox,
      ),
    ).resolves.toMatchObject({ completed: ["MEMORY.md"] });
  } finally {
    stop();
    signal.removeEventListener("abort", stop);
  }
  await expect(pending).resolves.toMatchObject({ completed: [], lanceDbStatus: "failed" });
  await expect(f.service.memory_import_progress(input, sandbox)).resolves.toMatchObject({
    completed: [],
    lanceDbStatus: "unavailable",
  });
});

it("publishes a daily fact with its own checkpoint and refuses a bare or mismatched completion", async () => {
  const f = await memoryFixture(tempDirs);
  const workspace = tempDirs.make("knowledge-daily-notes-");
  const fact = "Orchidglass release notes require two signatures.";
  const preference =
    "My standing preference is to use the Cedarorbit notebook for field observations.";
  const text = [fact, preference].join("\n");
  const file = {
    path: "memory/2026-12-07.md",
    sha256: createHash("sha256").update(text).digest("hex"),
  };
  await mkdir(path.join(workspace, "memory"));
  await writeFile(path.join(workspace, file.path), text);
  await writeFile(path.join(workspace, "MEMORY.md"), "Unselected long-term memory.");
  const checkpoints = importCheckpoints(f);
  const observe = vi.fn((event: { listedSource?: string }, _sourceFile?: unknown) =>
    event.listedSource === file.path ? { sha256: file.sha256 } : undefined,
  );
  Object.assign(f.tool.tool, {
    workspaceDir: workspace,
    toolBindings: {
      knowledge_scribe: { kind: "memory", sources: ["daily-notes"] },
      knowledge_memory_import_progress: observe,
      knowledge_memory_import_context_window: 8192,
    },
  });
  const check = { operation: "check" } as const;
  expect(Check(contract.operations.memory_import_progress.input, check)).toBe(true);
  await expect(f.service.memory_import_progress(check, f.tool)).resolves.toMatchObject({
    files: [{ path: file.path }],
    completed: [],
  });
  await expect(
    f.service.memory_import_progress(
      { operation: "check", files: [{ path: "MEMORY.md" }] },
      f.tool,
    ),
  ).rejects.toThrow(/not selected/);
  await expect(f.service.memory_import_progress({ operation: "lancedb" }, f.tool)).rejects.toThrow(
    /not selected/,
  );
  await expect(
    f.service.memory_import_progress(
      { operation: "complete", file: { ...file, path: "MEMORY.md" } },
      f.tool,
    ),
  ).rejects.toThrow(/not selected/);
  const complete = { operation: "complete" as const, file };
  const result = { excerpt: text, items: [{ kind: "fact" as const, text: fact }] };
  expect(
    Check(SelectedMemoryImportProgressInput, {
      write: {
        operation: "save",
        file: { path: file.path, sha256: file.sha256 },
        items: result.items,
      },
    }),
  ).toBe(false);
  await expect(f.service.memory_import_progress(complete, f.tool)).rejects.toThrow(
    /without a source outcome/,
  );
  await expect(
    f.service.memory_import_progress(
      { ...complete, result: { ...result, excerpt: "From a different file." } },
      f.tool,
    ),
  ).rejects.toThrow(/does not occur/);
  const savedBatch = await f.service.memory_import_progress(
    { operation: "save", file: { path: file.path }, result },
    f.tool,
  );
  expect(savedBatch).toMatchObject({
    completed: [],
    saved: 1,
    nextCall: {
      write: {
        operation: "complete",
        file: { path: file.path, passage: result.excerpt },
        items: result.items,
      },
    },
  });
  expect(observe.mock.lastCall?.[1]).toEqual(file);
  await expect(f.service.memory_import_progress(complete, f.tool)).rejects.toThrow(
    /without a source outcome/,
  );
  expect(await checkpoints.entries()).toHaveLength(0);
  await expect(
    f.service.memory_import_progress(
      {
        ...savedBatch.nextCall!.write,
        items: [
          ...result.items,
          { kind: "preference", text: preference },
          { kind: "skip", text: "No additional durable facts." },
        ],
      },
      f.tool,
    ),
  ).resolves.toMatchObject({ completed: [file.path], saved: 1, alreadyKnown: 1 });
  expect((await f.service.grep({ query: "Cedarorbit", kind: "claim" }, f.tool)).hits).toHaveLength(
    1,
  );
  expect(
    (await f.service.grep({ query: "No additional durable facts", kind: "claim" }, f.tool)).hits,
  ).toHaveLength(0);
  expect((await f.service.grep({ query: "Orchidglass", kind: "claim" }, f.tool)).hits).toHaveLength(
    1,
  );
  await expect(
    f.service.memory_import_progress({ ...complete, result }, f.tool),
  ).resolves.toMatchObject({ completed: [file.path], unchanged: true });
  const longText = text.repeat(128);
  await writeFile(path.join(workspace, file.path), longText);
  const largeBatch = await f.service.memory_import_progress(
    {
      operation: "save",
      file: { path: file.path },
      result: { ...result, excerpt: longText },
    },
    f.tool,
  );
  expect(largeBatch.nextCall).toBeUndefined();
});

it("keeps a saved decision’s original date and category alongside its explicit event date", async () => {
  const f = await memoryFixture(tempDirs);
  const claim = "The committee chose Orchard on March 2.";
  const text = claim + "\nThe handwritten label reads אלון / زيتون, 桜と椿 and cafe\u0301.";
  const row = { id: "benign-0", text, createdAt: Date.UTC(2023, 0, 1), category: "decision" };
  let rowRef = `lancedb:${row.id}`;
  const checkpoints = importCheckpoints(f);
  let listedHash: string | undefined;
  let range: [number, number] | undefined;
  f.tool.tool.toolBindings = {
    knowledge_scribe: { kind: "memory", sources: ["memory-md"] },
    knowledge_memory_import_lancedb: {
      read: (_cursor?: string, _signal?: AbortSignal, id?: string) => ({
        entries: id === undefined || id === row.id ? [row] : [],
      }),
      markSourceResult: vi.fn(),
    },
    knowledge_memory_import_progress: (
      event: { listedSource?: string; files?: { sha256?: string }[]; finishedPassage?: number },
      _file: unknown,
      _paths: unknown,
      _daily: unknown,
      present: (path: string, passage: number, text: string, nextAction: string) => number,
    ) => {
      if (event.listedSource === rowRef) {
        return listedHash ? { sha256: listedHash, range } : undefined;
      }
      if (event.files || event.finishedPassage) {
        if (event.files) {
          listedHash = event.files[0]?.sha256;
        }
        const start = event.finishedPassage ? range![1] : 0;
        const action = "Complete the displayed passage.";
        const length = present(
          rowRef,
          (event.finishedPassage ?? 0) + 1,
          row.text.slice(start),
          action,
        );
        range = [start, start + length];
        return action;
      }
      return undefined;
    },
  };
  const complete = {
    operation: "complete" as const,
    file: { path: rowRef, passage: "#1" },
    items: [{ kind: "fact" as const, text: claim, occurred_at: "2022-03-02" }],
  };
  expect(Check(SelectedMemoryImportProgressInput, { write: complete })).toBe(true);
  expect(
    Check(SelectedMemoryImportProgressInput, {
      write: {
        ...complete,
        file: { ...complete.file, sha256: "a".repeat(64) },
      },
    }),
  ).toBe(false);
  await expect(f.service.memory_import_progress(complete, f.tool)).rejects.toThrow(
    /List this agent/,
  );
  const page = await f.service.memory_import_progress({ operation: "lancedb" }, f.tool);
  expect(page.files?.[0]).not.toHaveProperty("sha256");
  await expect(
    f.service.memory_import_progress(
      { ...complete, file: { path: rowRef, passage: text } },
      f.tool,
    ),
  ).rejects.toThrow(/displayed passage number/);
  expect(await checkpoints.entries()).toHaveLength(0);
  row.category = "other";
  await expect(
    f.service.memory_import_progress({ ...complete, operation: "save" }, f.tool),
  ).rejects.toThrow(/source has changed/);
  expect(await checkpoints.entries()).toHaveLength(0);
  row.category = "decision";
  await expect(f.service.memory_import_progress(complete, f.tool)).resolves.toMatchObject({
    completed: [rowRef],
    saved: 1,
  });
  await expect(f.service.memory_import_progress(complete, f.tool)).resolves.toMatchObject({
    completed: [rowRef],
    unchanged: true,
  });
  expect(await checkpoints.lookup(JSON.stringify([f.vaultId, "main", "private", rowRef]))).toBe(
    listedHash,
  );
  const { hits } = await f.service.grep({ query: "Orchard", kind: "claim" }, f.tool);
  const { record, evidence } = await f.service.record_detail(
    { id: hits[0]!.record.id, metadataView: "full", includeEvidence: true },
    f.tool,
  );
  expect(evidence?.[0]).toMatchObject({ verified: true, excerpt: text });
  expect(record?.metadata).toMatchObject({
    attribution: `lancedb:${row.id} (decision, saved 2023-01-01T00:00:00.000Z)`,
    claim_kind: "decision",
    occurred_at: "2022-03-02",
  });
  const first = "Keep the Northfield ledger.";
  const last = "The final seal is Solarrow.";
  row.id = "L".repeat(1024);
  rowRef = `lancedb:${row.id}`;
  f.tool.tool.toolBindings.knowledge_memory_import_context_window = 200_000;
  row.text = first + "\n" + "界".repeat(5600) + "\n" + last;
  const scoped = JSON.stringify([f.vaultId, "main", "private", rowRef]);
  const boundedKey = `sha256:${createHash("sha256").update(scoped).digest("hex")}`;
  const next = await f.service.memory_import_progress({ operation: "lancedb" }, f.tool);
  let passage = next.source;
  expect(next.files?.[0]).not.toHaveProperty("text");
  const seen: string[] = [];
  for (const [index, statement] of [first, last].entries()) {
    expect(passage?.passage).toBe(`#${index + 1}`);
    seen.push(passage!.text);
    const result = await f.service.memory_import_progress(
      {
        operation: "complete",
        file: { path: rowRef, passage: `#${index + 1}` },
        items: [{ kind: "decision", text: statement }],
      },
      f.tool,
    );
    expect(result.completed).toEqual(index === 0 ? [] : [rowRef]);
    expect(await checkpoints.lookup(boundedKey)).toBe(index === 0 ? undefined : listedHash);
    const { hits: passageHits } = await f.service.grep(
      { query: index === 0 ? "Northfield" : "Solarrow", kind: "claim" },
      f.tool,
    );
    const read = await f.service.record_detail(
      {
        id: passageHits[0]!.record.id,
        metadataView: "full",
        includeEvidence: true,
        maxEvidenceChars: 20000,
      },
      f.tool,
    );
    expect(read.evidence?.[0]).toMatchObject({ verified: true, excerpt: passage!.text });
    expect(read.record?.metadata?.attribution).toBe(
      `lancedb-sha256:${createHash("sha256").update(row.id).digest("hex")} (decision, saved 2023-01-01T00:00:00.000Z)`,
    );
    passage = result.source;
  }
  expect(seen.join("")).toBe(row.text);
  const entries = await checkpoints.entries();
  expect(entries).toHaveLength(2);
  expect(
    (await f.service.memory_import_progress({ operation: "lancedb" }, f.tool)).completed,
  ).toEqual([rowRef]);
});

it("continues a selected directory after the last returned filename", async () => {
  const notes = Array.from(
    { length: 101 },
    (_, i) => `memory/${new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10)}.md`,
  );
  const page = (cursor?: string) =>
    selectedMemoryFilePage({ kind: "memory", sources: ["daily-notes"] }, cursor, async () =>
      notes.toReversed(),
    );
  const first = await page();
  expect(first.paths).toHaveLength(100);
  expect(await page(first.nextCursor)).toEqual({ paths: [notes[100]], nextCursor: undefined });
});
