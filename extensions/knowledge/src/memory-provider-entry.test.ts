import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import type { FeatureOperation } from "openclaw/plugin-sdk/feature-contract";
import { Check } from "typebox/value";
import { expect, it } from "vitest";
import { contract } from "./contract.js";
import plugin from "./index.js";
import { dailyNoteClaims, selectedMemoryFilePage } from "./memory-import-sources.js";
import { memoryFixture } from "./memory-provider.test-support.js";
import type { PersonGrantChangeInput } from "./person-grants-contract.js";
import { deriveMemoryFlushRequestId } from "./publication-request-id.js";
import {
  hostApi,
  operatorContext,
  sessionActions,
  stopAtTestEnd,
  useTestTempDirs,
  defaultOrder,
} from "./test-support.js";
import { captureToolFactories } from "./tool-results.test-support.js";

const tempDirs = useTestTempDirs();

it.each(["We", "May"])(
  "keeps quoted relative dates but rejects filename-only dates: %s",
  (subject) => {
    const quote = `${subject} shipped parcel #204812 and box #2048 today.`;
    const preference = "The team prefers concise handoffs.";
    const relative = {
      kind: "event" as const,
      text: `${subject} shipped parcel #204812 and box #2048.`,
      occurred_at: "2026-11-09",
      sourceRelativeDates: { occurred_at: { quote, expression: "today" } },
    };
    const result = dailyNoteClaims("memory/2026-11-09.md", {
      excerpt: `${quote} ${preference}`,
      items: [relative, { kind: "preference", text: preference, occurred_at: "2026-11-09" }],
    });
    expect(result.items).toEqual([relative]);
  },
);

it("accepts reset-note filenames for checks and checkpoints", () => {
  const file = { path: "memory/2026-12-07-release-review.md", sha256: "a".repeat(64) };
  const schema = contract.operations.memory_import_progress;
  expect(Check(schema.input, { operation: "check", files: [file] })).toBe(true);
  expect(Check(schema.input, { operation: "complete", file })).toBe(true);
  expect(Check(schema.output, { completed: [file.path] })).toBe(true);
});

it("entry retains native tools, denies untrusted provider callers and prompt honors missing capabilities", async () => {
  const base = tempDirs.make("knowledge-entry-");
  let capability;
  const { factories, registerTool } = captureToolFactories();
  plugin.register(
    hostApi(base, {
      extra: {
        registerMemoryCapability(c: any) {
          capability = c;
        },
        ...sessionActions(),
        registerTool,
      },
    }).api,
  );
  expect(factories.size).toBe(
    Object.values<FeatureOperation>(contract.operations).filter((o) => o.tool).length,
  );
  const sessionKey = "agent:main:dock:scribe";
  const listed = (scope?: unknown) =>
    [...factories.values()]
      .flatMap(
        (factory) =>
          factory({
            sessionKey,
            runId: `knowledge:scribe:conversations:${sessionKey}:attempt`,
            toolBindings: scope ? { knowledge_scribe: scope } : undefined,
          }) ?? [],
      )
      .map((tool) => tool.name);
  const names = listed();
  const conversationTools = ["knowledge_finish_conversation", "knowledge_plan_conversations"];
  const memoryTool = "knowledge_memory_import_progress";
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
  const tools = ["knowledge_grep", "knowledge_remember", "knowledge_record", "knowledge_save_page"];
  const prompt = (t: string[]) =>
    capability!.promptBuilder({ availableTools: new Set(t) }).join("\n");
  expect(prompt(tools.slice(0, 2))).not.toContain("knowledge-capture");
  expect(prompt([...tools, "knowledge_status", "knowledge_ontology"])).toContain(
    "knowledge-capture",
  );
  const pageOnly = prompt([
    "knowledge_grep",
    "knowledge_record",
    "knowledge_save_page",
    "knowledge_status",
    "knowledge_ontology",
  ]);
  expect(pageOnly).toContain("knowledge-capture");
  expect(pageOnly).not.toMatch(/knowledge_remember/);
  expect(capability!.providerFlushPlanResolver({}).persistenceToolNames).toStrictEqual([
    "knowledge_remember",
    "knowledge_save_page",
  ]);
});

it("entry registers without reading the host runtime, as CLI metadata loading requires", () => {
  const runtime: any = new Proxy(
    {},
    {
      get(_t, key) {
        throw new Error(`runtime.${String(key)} is unavailable during registration`);
      },
    },
  );
  let capability: any;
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
  const recall = metadata!.recall as Record<string, unknown>;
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

it("imports and recalls an owner's daily fact only through an explicit private grant", async () => {
  const f = await memoryFixture(tempDirs);
  const admin = operatorContext(f.api, ["operator.admin"]);
  f.setAudience({ kind: "owner-private", agentId: "main", requesterProfileId: "person-p" });
  const setGrant = async (
    space: PersonGrantChangeInput["space"],
    access: PersonGrantChangeInput["access"] = "read-write",
  ) => {
    const grants = await f.service.person_grants({}, admin);
    const input = {
      expectedRevision: grants.revision,
      profileId: "person-p",
      agent: "main",
      space,
      access,
    };
    expect(Check(contract.operations.person_grant.input, input)).toBe(true);
    await expect(f.service.person_grant(input, admin)).resolves.toMatchObject({
      outcome: "applied",
    });
  };
  const workspace = tempDirs.make("knowledge-daily-notes-");
  const text = "Orchidglass release notes require two signatures.";
  const file = {
    path: "memory/2026-12-07.md",
    sha256: createHash("sha256").update(text).digest("hex"),
  };
  await mkdir(path.join(workspace, "memory"));
  await writeFile(path.join(workspace, file.path), text);
  await writeFile(path.join(workspace, "MEMORY.md"), "Unselected long-term memory.");
  const checkpoints = new Map<string, unknown>();
  Object.assign(f.api.runtime.state, {
    openKeyedStoreV2: () => ({
      lookup: checkpoints.get.bind(checkpoints),
      lookupMany: async (keys: string[]) =>
        keys.map((key) => ({ ok: true, value: checkpoints.get(key) })),
      register: checkpoints.set.bind(checkpoints),
      delete: checkpoints.delete.bind(checkpoints),
    }),
  });
  Object.assign(f.tool.tool, {
    workspaceDir: workspace,
    toolBindings: {
      knowledge_scribe: { kind: "memory", sources: ["daily-notes"] },
      knowledge_memory_import_progress: ({
        completion,
      }: {
        completion?: { readReceipt?: string };
      }) => completion?.readReceipt === "read",
    },
  });
  const check = { operation: "check" } as const;
  expect(Check(contract.operations.memory_import_progress.input, check)).toBe(true);
  await expect(f.service.records_detail({}, f.tool)).rejects.toThrow(/person.*grant/);
  await expect(f.service.memory_import_progress(check, f.tool)).rejects.toThrow(/person.*grant/);
  await expect(f.open()).rejects.toThrow(/person.*grant/);
  expect(checkpoints.size).toBe(0);
  await setGrant(null);
  await expect(f.service.memory_import_progress(check, f.tool)).resolves.toMatchObject({
    files: [file],
    completed: [],
  });
  await expect(
    f.service.memory_import_progress(
      { operation: "check", files: [{ path: "MEMORY.md" }] },
      f.tool,
    ),
  ).rejects.toThrow(/not selected/);
  const complete = { operation: "complete" as const, file };
  const result = { excerpt: text, items: [{ kind: "fact" as const, text }] };
  await expect(f.service.memory_import_progress(complete, f.tool)).rejects.toThrow(
    /without a source outcome/,
  );
  await expect(
    f.service.memory_import_progress(
      { ...complete, result: { ...result, excerpt: "From a different file." } },
      f.tool,
    ),
  ).rejects.toThrow(/does not occur/);
  expect(checkpoints.size).toBe(0);
  await expect(
    f.service.memory_import_progress({ ...complete, result }, f.tool),
  ).resolves.toMatchObject({ completed: [] });
  const facts = async () =>
    (await f.service.grep({ query: "Orchidglass", kind: "claim" }, admin)).hits;
  expect(await facts()).toHaveLength(0);
  await expect(
    f.service.memory_import_progress({ operation: "save", file, result }, f.tool),
  ).resolves.toMatchObject({ completed: [], saved: 1 });
  await expect(f.service.memory_import_progress(check, f.tool)).resolves.toMatchObject({
    files: [file],
    completed: [],
  });
  const verified = { ...complete, result, readReceipt: "read" };
  await expect(f.service.memory_import_progress(verified, f.tool)).resolves.toMatchObject({
    completed: [file.path],
    saved: 0,
    alreadyKnown: 1,
  });
  const imported = await facts();
  expect(imported).toHaveLength(1);
  const id = imported[0]!.record.id;
  await expect(f.service.memory_import_progress(verified, f.tool)).resolves.toMatchObject({
    completed: [file.path],
    unchanged: true,
  });
  expect([...checkpoints.values()]).toEqual([file.sha256]);
  const audience = {
    kind: "owner-private" as const,
    agentId: "main",
    requesterProfileId: "person-p",
  };
  const nextSession = { sessionKey: "agent:main:fresh", sessionId: randomUUID() };
  const nextTool = {
    source: "tool" as const,
    api: f.api,
    toolCallId: "fresh-chat-read",
    tool: {
      agentId: "main",
      ...nextSession,
      memoryAudience: audience,
      assertInvocationCurrent: f.tool.tool.assertInvocationCurrent,
      assertMemoryAudienceCurrent: f.tool.tool.assertMemoryAudienceCurrent,
    },
  };
  const nextContext = {
    ...f.context,
    authority: { ...f.context.authority, ...nextSession, audience },
  };
  expect(
    (await f.service.grep({ query: "Orchidglass", kind: "claim" }, nextTool)).hits,
  ).toMatchObject([{ record: { id } }]);
  expect((await f.service.record_detail({ id }, nextTool)).record?.id).toBe(id);
  const { provider } = await f.open(nextContext);
  expect(provider).toBeTruthy();
  const found = await provider.search({ query: "Orchidglass" });
  expect(found.hits).toHaveLength(1);
  const reference = found.hits[0]!.reference;
  const exact = await provider.get({ reference, lines: 200 });
  expect(exact.status).toBe("ok");
  expect(exact.text).toContain(text);
  await setGrant(null, "read");
  expect((await provider.search({ query: "Orchidglass" })).hits).toHaveLength(1);
  await expect(f.service.memory_import_progress(verified, f.tool)).rejects.toThrow(/read-only/);
  await setGrant(null);
  f.setAudience({ ...f.conversation, requesterProfileId: "person-p" });
  await expect(f.service.memory_import_progress(check, f.tool)).rejects.toThrow(
    /administrator.*private chat/,
  );
  f.setAudience({ kind: "owner-private", agentId: "main", requesterProfileId: "person-p" });
  await setGrant("orchid");
  await expect(f.service.memory_import_progress(verified, f.tool)).rejects.toThrow(
    /private Knowledge/,
  );
  await expect(provider.get({ reference })).rejects.toThrow(/authority/);
  expect((await f.service.grep({ query: "Orchidglass", kind: "claim" }, nextTool)).hits).toEqual(
    [],
  );
  expect((await f.service.record_detail({ id }, nextTool)).record).toBeNull();
  const { provider: projectProvider } = await f.open(nextContext);
  expect((await projectProvider.search({ query: "Orchidglass" })).hits).toEqual([]);
  expect(await projectProvider.get({ reference })).toEqual({ status: "not_found" });
  expect(await facts()).toHaveLength(1);
  await setGrant("orchid", "none");
  await expect(f.service.grep({ query: "Orchidglass" }, nextTool)).rejects.toThrow(/person.*grant/);
  await expect(projectProvider.search({ query: "Orchidglass" })).rejects.toThrow(/person.*grant/);
  await expect(f.service.memory_import_progress(check, f.tool)).rejects.toThrow(/person.*grant/);
  await setGrant(null);
  await expect(f.service.memory_import_progress(verified, f.tool)).resolves.toMatchObject({
    completed: [file.path],
    unchanged: true,
  });
  const { provider: restoredProvider } = await f.open(nextContext);
  f.revoke();
  await expect(f.service.memory_import_progress(check, f.tool)).rejects.toThrow("caller revoked");
  await expect(f.service.grep({ query: "Orchidglass" }, nextTool)).rejects.toThrow(
    "caller revoked",
  );
  await expect(restoredProvider.search({ query: "Orchidglass" })).rejects.toThrow("caller revoked");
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
