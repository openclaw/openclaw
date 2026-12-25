import { randomUUID } from "node:crypto";
import { utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { memoryIndexCutoff, readMemoryIndex } from "./memory-index-hook.js";
import { memoryFixture } from "./memory-provider.test-support.js";
import { parsePolicy } from "./stores-config.js";
import { Stores } from "./stores.js";
import { afterTest, operatorContext, plainAccess, useTestTempDirs } from "./test-support.js";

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
  expect(second.appendSystemContext).not.toContain("Saved during the session");
  const refreshed = await hook(
    { prompt: "new", messages: [{ role: "compactionSummary", timestamp: Date.now() + 1 }] },
    hookContext(f),
  );
  expect(refreshed.appendSystemContext).toContain("Saved during the session");
  expect(refreshed.appendSystemContext).toContain("Renamed playbook title");
});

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

it("drops withdrawn, superseded, edited and evidence-less records from chats already open", async () => {
  const f = await memoryFixture(tempDirs);
  const hook = f.hooks.before_prompt_build;
  const page = await f.save("Harbour plan");
  const edited = await f.save("Edited outside Knowledge");
  await f.service.save_page(
    { requestId: randomUUID(), type: "project", title: "Ferry service", body: "Timetable work" },
    f.tool,
  );
  const claim = async (text: string) => {
    f.tool.tool.resolveUserMessageExcerpt = (quote: string) => (quote === text ? quote : undefined);
    const saved = await f.service.remember(
      {
        attribution: "Owner",
        excerpt: text,
        items: [{ kind: "fact", text, about: "Ferry service" }],
      },
      f.tool,
    );
    return f.current(saved.items[0]!.id, { view: "raw", includeEvidence: true });
  };
  const old = await claim("The ferry leaves at nine.");
  const replacement = await claim("The ferry leaves at ten.");
  const unsupported = await claim("The pier closes in winter.");
  const messages = [{ role: "user", timestamp: Date.now(), content: "hi" }];
  const read = async () =>
    (await hook({ prompt: "hi", messages }, hookContext(f)))?.appendSystemContext ?? "";
  const target = ({ id, revision, hash }: typeof old) => ({
    id,
    expectedRevision: revision,
    expectedHash: hash,
  });

  const first = await read();
  for (const title of [
    "Harbour plan",
    "Edited outside Knowledge",
    "The ferry leaves at nine.",
    "The ferry leaves at ten.",
    "The pier closes in winter.",
  ]) {
    expect(first).toContain(title);
  }

  await f.service.supersede(
    {
      requestId: randomUUID(),
      reason: "The timetable changed.",
      by: target(replacement),
      superseded: [target(old)],
    },
    f.tool,
  );
  const afterSupersede = await read();
  expect(afterSupersede).not.toContain("The ferry leaves at nine.");
  expect(afterSupersede).toContain("The ferry leaves at ten.");

  await f.service.withdraw(
    { ...f.fence(await f.current(page.id)), reason: "No longer current" },
    f.tool,
  );
  expect(await read()).not.toContain("Harbour plan");

  const outside = await f.current(edited.id, { view: "raw" });
  await writeFile(
    path.join(f.root, "private", outside.path),
    outside.raw!.replace("lifecycle: active", "lifecycle: superseded"),
  );
  expect(await read()).not.toContain("Edited outside Knowledge");

  const { metadata } = await f.current(unsupported.id, { metadataView: "full" });
  await writeFile(path.join(f.root, "private", metadata!.evidence![0]!.path), "changed evidence");
  const last = await read();
  expect(last).not.toContain("The pier closes in winter.");
  expect(last).toContain("The ferry leaves at ten.");
});

it("lists only checked records after the clock steps back", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("First page");
  const withdrawn = await f.save("Withdrawn page");
  await f.save("Second page");
  await f.service.withdraw(
    { ...f.fence(await f.current(withdrawn.id)), reason: "No longer current" },
    f.tool,
  );
  await f.save("Third page");
  const db = new DatabaseSync(path.join(path.dirname(f.root), "state.sqlite"));
  afterTest(() => db.close());
  const rows = db.prepare("SELECT sequence FROM history ORDER BY sequence").all();
  const move = db.prepare("UPDATE history SET at=? WHERE sequence>=? AND sequence<=?");
  const asOf = Date.now() + 1_000;
  const before = new Date(asOf - 60_000).toISOString(),
    ahead = new Date(asOf + 60_000).toISOString();
  const listed = async (from: number, to: number) => {
    move.run(before, 0, Number.MAX_SAFE_INTEGER);
    move.run(ahead, Number(rows[from]!.sequence), Number(rows[to]!.sequence));
    const result = await f.hooks.before_prompt_build(
      { prompt: "hi", messages: [{ role: "user", timestamp: asOf - 1_000 }] },
      hookContext(f),
    );
    return [...(result?.appendSystemContext ?? "").matchAll(/^- note: (.*)$/gmu)].map(
      ([, title]) => title,
    );
  };
  const last = rows.length - 1;
  const pages = ["Third page", "Second page", "First page"];
  for (let from = 0; from <= last; from++) {
    for (let to = from; to < last; to++) {
      expect(await listed(from, to)).toEqual(pages);
    }
    const shorter = await listed(from, last);
    expect(shorter).toEqual(pages.slice(pages.length - shorter.length));
  }
  expect(await listed(last, last)).toEqual(["Second page", "First page"]);
  expect(await listed(0, last)).toEqual([]);
});

it("answers while the storage queue is busy, without asking the storage worker", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Private release procedure");
  const stores = new Stores(f.api, parsePolicy(f.api.pluginConfig), () => {});
  afterTest(() => stores.stop());
  const principal = () => ({ ...plainAccess(), sessionPrivate: true });
  const opened = await stores.open(principal, { provision: false });
  if (opened.kind !== "ready") {
    throw new Error(opened.message);
  }
  const { runtime, access } = opened;
  const release = Promise.withResolvers<void>();
  const busy = runtime.enqueue(access.assertCurrent, () => release.promise);
  const storage = vi.spyOn(runtime.client, "call");
  try {
    const index = await readMemoryIndex(
      stores,
      hookContext(f, { hookInvocation: { signal: AbortSignal.timeout(5_000), assertActive() {} } }),
      Date.now(),
    );
    expect(index?.text).toContain("Private release procedure");
    expect(storage).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await busy;
  }
});

it("warns once per blocked store, omits its index and recovers", async () => {
  const f = await memoryFixture(tempDirs);
  const warn = vi.fn();
  f.api.logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
  await f.save("Private page title");
  const hook = f.hooks.before_prompt_build;
  const ask = () => hook({ prompt: "hi", messages: [] }, hookContext(f));
  const db = new DatabaseSync(path.join(path.dirname(f.root), "state.sqlite"));
  afterTest(() => db.close());
  const settle = db.prepare("UPDATE mutations SET state=?");
  settle.run("conflict");
  expect(await ask()).toBeUndefined();
  expect(await ask()).toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
  expect(warn.mock.calls[0]![0]).toContain(f.vaultId);
  expect(warn.mock.calls[0]![0]).toContain("conflicted publication");
  settle.run("published");
  expect((await ask()).appendSystemContext).toContain("Private page title");
  expect(warn).toHaveBeenCalledOnce();
  settle.run("conflict");
  await ask();
  expect(warn).toHaveBeenCalledTimes(2);
});

it("adds nothing and stays quiet for an empty store", async () => {
  const f = await memoryFixture(tempDirs);
  const warn = vi.fn();
  f.api.logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
  const { provider } = await f.open();
  expect((await provider.search({ query: "anything" })).hits).toEqual([]);
  expect(
    await f.hooks.before_prompt_build({ prompt: "hi", messages: [] }, hookContext(f)),
  ).toBeUndefined();
  expect(warn).not.toHaveBeenCalled();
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
  expect((await live)?.text).toContain("Private release procedure");
  expect(await denied).toBeUndefined();
  expect(snapshots).toHaveBeenCalledOnce();
  expect(beforeRelease).toBe(reason);
});

it("a grant revoked while the index is read never releases it", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Private page title");
  const stores = new Stores(
    f.api,
    parsePolicy({ operatorRead: true, writesEnabled: true }),
    () => {},
  );
  afterTest(() => stores.stop());
  await stores.ensure();
  const setGrant = (access: "read" | "none") =>
    stores.registry.call("grant", f.conversation.sessionKey, access, stores.grants().revision);
  await setGrant("read");
  const ctx = hookContext(f, { memoryAudience: f.conversation }),
    asOf = Date.now();
  expect((await readMemoryIndex(stores, ctx, asOf))?.text).toContain("Private page title");
  const call = stores.registry.call.bind(stores.registry);
  const calls = vi.spyOn(stores.registry, "call").mockImplementationOnce(async () => {
    const text = await call("recentIndex", f.vaultId, asOf);
    await setGrant("none");
    return text;
  });
  await expect(readMemoryIndex(stores, ctx, asOf)).rejects.toThrow();
  expect(calls.mock.calls[0]![0]).toBe("recentIndex");
  expect(await readMemoryIndex(stores, ctx, asOf)).toBeUndefined();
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
  f.revoke();
  expect(await hook(event, hookContext(f))).toBeUndefined();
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
