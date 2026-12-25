import { randomUUID } from "node:crypto";
import { readFile, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { type HookContext, memoryIndexCutoff, readMemoryIndex } from "./memory-index-hook.js";
import { memoryIndexFixture } from "./memory-index.test-support.js";
import { memoryFixture } from "./memory-provider.test-support.js";
import { parsePolicy } from "./stores-config.js";
import { Stores } from "./stores.js";
import { afterTest, operatorContext, useTestTempDirs } from "./test-support.js";

const tempDirs = useTestTempDirs();

const hookContext = (f: Awaited<ReturnType<typeof memoryFixture>>, overrides = {}) => ({
  agentId: "main",
  sessionKey: f.context.authority.sessionKey,
  sessionId: f.sessionId,
  sandboxed: false,
  memoryAudience: f.context.authority.audience,
  assertMemoryAudienceCurrent: f.context.assertCurrent,
  ...overrides,
});

it("appends a byte-stable index for owner-private sessions until the cutoff moves", async () => {
  const f = await memoryFixture(tempDirs);
  const saved = await f.save("Brightpath analysis playbook");
  const hook = f.hooks.before_prompt_build;
  const messages = [{ role: "user", timestamp: Date.now(), content: "hi" }];
  const first = await hook({ prompt: "hi", messages }, hookContext(f));
  expect(first.appendSystemContext).toContain("- note: Brightpath analysis playbook");
  await f.save("Saved during the session");
  const current = (await f.service.record_detail({ id: saved.id }, f.tool)).record!;
  await f.service.save_page(
    {
      requestId: randomUUID(),
      id: current.id,
      expectedRevision: current.revision,
      expectedHash: current.hash,
      type: "note",
      title: "Renamed playbook title",
      body: "Evidence-backed durable note",
    },
    f.tool,
  );
  const second = await hook({ prompt: "again", messages }, hookContext(f));
  expect(second.appendSystemContext).toBe(first.appendSystemContext);
  const refreshed = await hook(
    { prompt: "new", messages: [{ role: "compactionSummary", timestamp: Date.now() + 1 }] },
    hookContext(f),
  );
  expect(refreshed.appendSystemContext).toContain("Saved during the session");
});

it.each([false, true])(
  "keeps a private pin across a conversation withdrawal of the same ID (private withdrawal first: %s)",
  async (privateFirst) => {
    const f = await memoryFixture(tempDirs);
    const privateCopy = await f.save("Private plan");
    await f.save("Surviving private plan");
    const owner = f.context.authority.audience;
    f.setAudience(f.conversation);
    const conversationCopy = await f.save("Conversation plan");
    const file = path.join(f.root, "conversations", f.sessionId, conversationCopy.path);
    await writeFile(
      file,
      (await readFile(file, "utf8")).replace(conversationCopy.id, privateCopy.id),
    );
    f.setAudience(owner);

    const withdraw = async () =>
      f.service.withdraw(
        { ...f.fence(await f.current(privateCopy.id)), reason: "No longer valid" },
        f.tool,
      );
    const hook = f.hooks.before_prompt_build;
    const event = { prompt: "Review plan", messages: [], promptCacheEpoch: "partition-withdrawal" };
    const ctx = hookContext(f);
    const cacheOnly = { ...ctx, hookInvocation: { cacheOnly: true, assertActive() {} } };
    if (privateFirst) {
      expect((await withdraw()).state).toBe("published");
    }
    const pinned = await hook(event, ctx);
    expect(pinned.appendSystemContext).toContain("Surviving private plan");
    expect(pinned.appendSystemContext.includes("- note: Private plan")).toBe(!privateFirst);
    f.setAudience(f.conversation);
    expect((await withdraw()).state).toBe("published");
    f.setAudience(owner);
    expect(await hook(event, cacheOnly)).toEqual(pinned);

    if (!privateFirst) {
      expect((await withdraw()).state).toBe("published");
      expect(await hook(event, cacheOnly)).toBeUndefined();
      expect((await hook(event, ctx)).appendSystemContext).not.toContain("- note: Private plan");
    }
  },
);

it("offers permitted claim reads without trusting a namesake workspace reader", async () => {
  const f = await memoryFixture(tempDirs);
  const file = path.join(f.root, "MEMORY.md");
  await writeFile(file, "The garden club meets on Monday.");
  await utimes(file, 1, 1);
  const text = "The garden club meets on Tuesday.";
  f.tool.tool.resolveUserMessageExcerpt = (quote: string) => (text === quote ? quote : undefined);
  const saved = await f.service.remember(
    { attribution: "Owner", excerpt: text, items: [{ kind: "fact", text }] },
    f.tool,
  );
  const event = {
    prompt: "When does the garden club meet?",
    messages: [],
    continuity: { state: "fresh", history: "none" },
  };
  const hint = async (input = event, denied?: string) => {
    const context = hookContext(f, {
      trigger: "user",
      workspaceDir: path.join(f.root, "other-workspace"),
      workspaceMemoryPath: file,
      toolAuthority: {
        allows: (tool: string) => (tool === "read" ? tool !== denied : true),
        routeForPluginTool: (plugin: string, tool: string) =>
          tool !== denied &&
          (plugin === "knowledge" || (plugin === "another-reader" && tool === "read"))
            ? "dispatch"
            : undefined,
        assertActive() {},
      },
    });
    const results = await Promise.all(
      (f.hookList.before_prompt_build ?? []).map((hook) => hook(input, context)),
    );
    return results.map((result) => result?.appendContext ?? result?.prependContext).find(Boolean);
  };
  expect(saved.items).toHaveLength(1);
  const single = await hint();
  expect(single).toContain(saved.items[0]!.id);
  for (const prompt of [
    `Find the source and translate: “${text}”`,
    `Translate “${text}” then find its source.`,
  ]) {
    const citation = await hint({ ...event, prompt });
    expect(citation).toContain(saved.items[0]!.id);
    expect(citation).toContain("report its attribution");
    expect(citation).not.toContain("MEMORY.md");
  }
  const workspaceRead = `read ${JSON.stringify({ path: file })}`;
  expect(single).not.toContain(workspaceRead);
  expect(await hint(event, "read")).toBe(single);
  const prior = "The garden club meets on Monday.";
  f.tool.tool.resolveUserMessageExcerpt = (quote: string) => (prior === quote ? quote : undefined);
  const repeated = await f.service.remember(
    { attribution: "Owner", excerpt: prior, items: [{ kind: "fact", text: prior }] },
    f.tool,
  );
  const correction = saved.items[0]!.id;
  const restatement = repeated.items[0]!.id;
  for (const prompt of [event.prompt, `Is “${text}” still true?`]) {
    const competing = await hint({ ...event, prompt });
    for (const id of [correction, restatement]) {
      expect(competing).toContain(JSON.stringify({ id, includeEvidence: true }));
    }
  }
  const unverified = await hint(event, "read");
  expect(unverified).toContain(correction);
  expect(unverified).toContain(restatement);
  expect(await hint({ ...event, prompt: "Reply READY." })).toBeUndefined();
  expect(await hint(event, "knowledge_grep")).toBeUndefined();
  expect(await hint(event, "knowledge_record")).toBeUndefined();
  expect(await hint({ ...event, prompt: "club ".repeat(64).trim() })).toContain(correction);
  for (const prompt of ["***", "club ".repeat(65).trim()]) {
    await expect(hint({ ...event, prompt })).resolves.toBeUndefined();
  }
  const passage = "Rasa designed the ferry and Ivo built its hull.";
  f.tool.tool.resolveUserMessageExcerpt = (quote: string) =>
    quote === passage ? passage : undefined;
  const batch = await f.service.remember(
    {
      attribution: "Owner",
      excerpt: passage,
      items: [
        { kind: "fact", text: "Rasa designed the ferry." },
        { kind: "fact", text: "Ivo built the ferry hull." },
      ],
    },
    f.tool,
  );
  const related = await hint({ ...event, prompt: "Who designed and built the ferry?" });
  for (const item of batch.items) {
    expect(related).toContain(item.id);
  }
  expect(related?.match(/"includeEvidence":true/g)).toHaveLength(1);
  const later = new Date(Date.now() + 60_000);
  await utimes(file, later, later);
  expect(await hint()).toBeUndefined();
});

it("pins the index per physical store, so a binding moved to a fresh store renders its own", async () => {
  let vaultId = "vault-shared";
  const runtime = {
    get vaultId() {
      return vaultId;
    },
    enqueue: (check: () => void, operation: () => unknown) => {
      check();
      return operation();
    },
  };
  const stub = {
    hasCurrentRegistry: () => true,
    grantFor: () => undefined,
    recallRead: async () => ({ text: `index of ${vaultId}` }),
    async open(_principal: unknown, _options: { provision: boolean }): Promise<unknown> {
      return {
        kind: "ready",
        binding: "agent:main",
        runtime,
        access: { scope: { visibility: "private" }, assertCurrent() {} },
      };
    },
  };
  // SAFETY: readMemoryIndex calls only the members stubbed above.
  const stores = stub as unknown as Stores;
  const ctx = {
    agentId: "main",
    sessionKey: `agent:main:pin-${randomUUID()}`,
    sessionId: randomUUID(),
    sandboxed: false,
    memoryAudience: { kind: "owner-private" as const, agentId: "main" },
    assertMemoryAudienceCurrent() {},
  };
  expect(await readMemoryIndex(stores, ctx, 1)).toBe("index of vault-shared");
  vaultId = "vault-own";
  expect(await readMemoryIndex(stores, ctx, 1)).toBe("index of vault-own");
});

it("shares a cold registry load without keeping expired prompts or sharing private context", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Private release procedure");
  const stores = new Stores(f.api, parsePolicy(f.api.pluginConfig), () => {});
  afterTest(() => stores.stop());
  const load = stores.registry.load.bind(stores.registry);
  const release = Promise.withResolvers<void>();
  const snapshots = vi.spyOn(stores.registry, "load").mockRejectedValueOnce(new Error("busy"));
  const owner = hookContext(f);
  const asOf = Date.now();
  await expect(readMemoryIndex(stores, owner, asOf)).rejects.toThrow("busy");
  snapshots.mockClear().mockImplementation(async () => {
    await release.promise;
    return load();
  });
  const controller = new AbortController();
  const expired = readMemoryIndex(
    stores,
    { ...owner, hookInvocation: { signal: controller.signal, assertActive() {} } },
    asOf,
  ).catch((error: unknown) => error);
  const live = readMemoryIndex(stores, owner, asOf);
  const denied = readMemoryIndex(stores, hookContext(f, { memoryAudience: f.conversation }), asOf);
  const reason = new Error("prompt expired");
  controller.abort(reason);
  const beforeRelease = await Promise.race([expired, setImmediate()]);
  release.resolve();
  expect(await live).toContain("Private release procedure");
  expect(await denied).toBe("");
  expect(snapshots).toHaveBeenCalledOnce();
  expect(beforeRelease).toBe(reason);
});

it("a grant revoked while the store opens never releases the pinned private index", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Private page title");
  const stores = new Stores(
    f.api,
    parsePolicy({ operatorRead: true, writesEnabled: true }),
    () => {},
  );
  afterTest(() => stores.stop());
  await stores.ensure();
  await stores.registry.call("grant", f.conversation.sessionKey, "read", stores.grants().revision);
  const ctx = hookContext(f, { memoryAudience: f.conversation }),
    asOf = Date.now();
  expect(await readMemoryIndex(stores, ctx, asOf)).toContain("Private page title");
  const cacheOnly = { ...ctx, hookInvocation: { cacheOnly: true, assertActive() {} } };
  expect(await readMemoryIndex(stores, cacheOnly, asOf)).toContain("Private page title");
  await expect(readMemoryIndex(stores, cacheOnly, asOf + 1)).rejects.toThrow(
    "project memory budget exhausted; no pinned Knowledge index",
  );
  const open = stores.open.bind(stores);
  stores.open = async (...args) => {
    await stores.registry.call(
      "grant",
      f.conversation.sessionKey,
      "none",
      stores.grants().revision,
    );
    return open(...args);
  };
  expect(await readMemoryIndex(stores, ctx, asOf)).toBe("");
  expect(await readMemoryIndex(stores, cacheOnly, asOf)).toBe("");
});

it("joins a cold Claude CLI index render after the first hook aborts", async () => {
  const f = await memoryIndexFixture(tempDirs);
  await f.put("pending_note", { title: "Pending index note" });
  const event = { prompt: "hi", messages: [], promptCacheEpoch: "pending-render" };
  const hook = vi.fn<(input: typeof event, ctx: HookContext) => Promise<unknown>>();
  f.api.on = (_name, handler, options) => {
    if (options?.registrationId === "standing-memory-index") {
      hook.mockImplementation((...args) => Reflect.apply(handler, undefined, args));
    }
  };
  f.registerMemoryIndexHook(f.api, f.stores);
  const ctx = {
    agentId: "main",
    sessionId: randomUUID(),
    sessionKey: "agent:main:pending-render",
    memoryAudience: { kind: "owner-private" as const, agentId: "main" },
  };
  const rendered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const call = f.runtime.client.call.bind(f.runtime.client);
  const worker = vi.spyOn(f.runtime.client, "call").mockImplementation(async (...args) => {
    const result = await call(...args);
    if (args[0] === "memoryIndex") {
      rendered.resolve();
      await release.promise;
    }
    return result;
  });
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 0, 2));
  const controller = new AbortController();
  try {
    const first = hook(event, {
      ...ctx,
      hookInvocation: {
        signal: controller.signal,
        assertActive: () => controller.signal.throwIfAborted(),
      },
    });
    await rendered.promise;
    controller.abort(new Error("prompt expired"));
    await expect(first).resolves.toBeUndefined();

    clock.mockReturnValue(Date.UTC(2026, 0, 3));
    const followup = hook(event, ctx);
    await setImmediate();
    release.resolve();
    await expect(followup).resolves.toEqual({
      appendSystemContext: expect.stringContaining("Pending index note"),
    });
    expect(worker.mock.calls.filter(([op]) => op === "memoryIndex")).toHaveLength(1);
  } finally {
    release.resolve();
    await f.runtime.drain();
    clock.mockRestore();
    worker.mockRestore();
  }
});

it("omits the index for conversation, missing and sandboxed audiences and revoked callers", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Private page title");
  const hook = f.hooks.before_prompt_build;
  const event = { prompt: "hi", messages: [] };
  const conversation = f.conversation;
  expect(await hook(event, hookContext(f, { memoryAudience: conversation }))).toBeUndefined();
  expect(await hook(event, hookContext(f, { memoryAudience: undefined }))).toBeUndefined();
  expect(await hook(event, hookContext(f, { sandboxed: true }))).toBeUndefined();
  const epochEvent = { ...event, messages: [{ timestamp: 1 }], promptCacheEpoch: "opaque-key" };
  expect(await hook(epochEvent, hookContext(f, { sessionId: undefined }))).toBeUndefined();
  const ctx = hookContext(f);
  expect((await hook(epochEvent, ctx)).appendSystemContext).toContain("Private page title");
  f.revoke();
  expect(await hook(epochEvent, ctx)).toBeUndefined();
});

it("skips an unpinned index at debug once the prompt budget is spent, and still fails on real errors", async () => {
  const f = await memoryFixture(tempDirs);
  const saved = await f.save("Private page title");
  const debug = vi.fn();
  f.api.logger = { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const hook = f.hooks.before_prompt_build;
  const pinned = { prompt: "hi", messages: [{ timestamp: Date.now() }] };
  expect((await hook(pinned, hookContext(f))).appendSystemContext).toContain("Private page title");
  const cacheOnly = { hookInvocation: { cacheOnly: true, assertActive() {} } };
  await f.service.withdraw(
    { ...f.fence(await f.current(saved.id)), reason: "No longer valid" },
    f.tool,
  );
  await expect(hook(pinned, hookContext(f, cacheOnly))).resolves.toBeUndefined();
  expect(debug).toHaveBeenCalledWith(
    "knowledge index omitted: Error: project memory budget exhausted; no pinned Knowledge index",
  );
  f.revoke();
  await expect(hook(pinned, hookContext(f, cacheOnly))).rejects.toThrow("caller revoked");
});

it("injects the index into conversations an owner granted read access, threads included", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Private page title");
  const hook = f.hooks.before_prompt_build;
  const event = { prompt: "hi", messages: [] };
  const thread = { ...f.conversation, sessionKey: `${f.conversation.sessionKey}:thread:7` };
  const admin = operatorContext(f.api, ["operator.admin"]);
  for (const [access, injected] of [
    ["read", true],
    ["read-write", true],
    ["none", false],
  ] as const) {
    const { grants } = await f.service.stores_snapshot({}, admin);
    const changed = await f.service.stores_grant(
      { expectedRevision: grants.revision, sessionKey: f.conversation.sessionKey, access },
      admin,
    );
    expect(changed.outcome).toBe("applied");
    const result = await hook(event, hookContext(f, { memoryAudience: thread }));
    expect(result?.appendSystemContext?.includes("Private page title") ?? false).toBe(injected);
  }
});

it("uses the first retained message timestamp, never a later one", () => {
  expect(memoryIndexCutoff([{ timestamp: 5 }, { timestamp: 9 }], 100)).toBe(5);
  expect(memoryIndexCutoff([{ timestamp: "1970-01-01T00:00:00.007Z" }], 100)).toBe(7);
  expect(memoryIndexCutoff([{ role: "user" }], 100)).toBe(100);
  expect(memoryIndexCutoff([{ timestamp: 500 }], 100)).toBe(100);
});
