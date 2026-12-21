import assert from "node:assert/strict";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import type { PluginHookRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, vi } from "vitest";
import plugin from "./index.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

type Hook = PluginHookRegistration<"before_prompt_build">["handler"];
type Context = Parameters<Hook>[1];
const base: Context = {
  agentId: "main",
  sessionKey: "agent:main:main",
  sessionId: "s1",
  turnTainted: false,
  trigger: "user",
  memoryAudience: { kind: "owner-private", agentId: "main" },
  toolAuthority: {
    fingerprint: "local",
    allows: (name) => name === "memory_search",
    assertActive() {},
  },
};
const fact = "Our Atlas database is PostgreSQL.";
const query = "Which database does Atlas use?";
function setup() {
  const complete = vi.fn(async ({ messages }: { messages: { content: string }[] }) => {
    const { turn, records = [] } = JSON.parse(messages[0]?.content ?? "{}");
    if (
      turn === fact ||
      turn === "Our Atlas database is SQLite." ||
      turn === "Our Atlas database is Redis."
    ) {
      return { text: "SAVE" };
    }
    if (!records.length) {
      return { text: "LOOKUP" };
    }
    if (turn === "What was the previous Atlas database?") {
      return { text: "2" };
    }
    return { text: records.length ? String(records.length) : "MISS" };
  });
  const data = new Map<string, unknown>();
  const observe = vi.fn(async (key: string) => ({
    comparison: JSON.stringify(data.get(key) ?? []),
    value: data.get(key),
  }));
  const compareAndApply = vi.fn(
    async (key: string, comparison: string, intent: { value: unknown }) => {
      const current = await observe(key);
      if (current.comparison !== comparison) {
        return { status: "conflict", current };
      }
      data.set(key, intent.value);
      return { status: "applied" };
    },
  );
  const openKeyedStoreV2 = vi.fn(() => ({ observe, compareAndApply }));
  const hooks: PluginHookRegistration[] = [];
  const getSessionEntryAsync = vi.fn(async () => ({
    sessionId: "s1",
    lifecycleRevision: "revision-1",
  }));
  const pluginConfig = { capture: true, recall: true };
  plugin.register(
    createTestPluginApi({
      pluginConfig,
      runtime: {
        agent: { session: { getSessionEntryAsync } },
        llm: { complete },
        state: { openKeyedStoreV2 },
      } as never,
      on(hookName, handler) {
        hooks.push({ pluginId: manifest.id, source: "test", hookName, handler });
      },
    }),
  );
  const reg = hooks.find(
    (h): h is PluginHookRegistration<"before_prompt_build"> => h.hookName === "before_prompt_build",
  );
  assert(reg);
  const ask = async (prompt: string, ctx: Context = {}, event: Partial<Parameters<Hook>[0]> = {}) =>
    (
      await reg.handler(
        { prompt, currentUserMessage: prompt, messages: [], ...event },
        { ...base, ...ctx },
      )
    )?.prependContext;
  return {
    getSessionEntryAsync,
    complete,
    ask,
    pluginConfig,
    openKeyedStoreV2,
    observe,
    compareAndApply,
    data,
  };
}
it("ships disabled and requests conversation access without claiming the memory slot", () => {
  expect(manifest.enabledByDefault).toBe(false);
  expect(manifest.contracts.conversationAccess).toEqual(["read"]);
  expect(manifest).not.toHaveProperty("kind");
});
it("keeps rollbacks, ignores retried messages and respects both switches", async () => {
  const { ask, pluginConfig, compareAndApply } = setup();
  await ask(fact);
  await ask("Our Atlas database is SQLite.", {}, { currentUserMessageId: "2" });
  await ask(fact);
  await ask("Our Atlas database is SQLite.", {}, { currentUserMessageId: "2" });
  expect(compareAndApply).toHaveBeenCalledTimes(3);
  expect(await ask("What was the previous Atlas database?")).toContain("SQLite");
  expect(await ask(query, { sessionId: "s2" })).toContain("PostgreSQL");
  pluginConfig.capture = false;
  await ask("Our Atlas database is Redis.");
  expect(await ask(query)).toContain("PostgreSQL");
  pluginConfig.recall = false;
  expect(await ask(query)).toBeUndefined();
});
it("keeps local, conversation, agent and project scopes separate", async () => {
  const { ask } = setup();
  const local = { memoryAudience: undefined };
  const conversation: Context = {
    memoryAudience: {
      kind: "conversation",
      agentId: "main",
      sessionKey: "agent:main:main",
      sessionId: "s1",
    },
  };
  await ask(fact, local, { currentUserMessage: undefined });
  expect(await ask(query, local, { currentUserMessage: undefined })).toContain("PostgreSQL");
  expect(await ask(query, { ...local, sessionId: "other" })).toBeUndefined();
  expect(await ask(query, conversation)).toBeUndefined();
  await ask(fact, conversation);
  expect(await ask(query, conversation)).toContain("PostgreSQL");
  expect(await ask(query)).toBeUndefined();
  await ask(fact, { activeProjectKeys: ["a", "b"] });
  expect(await ask(query, { activeProjectKeys: ["b", "a"] })).toContain("PostgreSQL");
  expect(await ask(query, { activeProjectKeys: ["a"] })).toBeUndefined();
  expect(
    await ask(query, {
      agentId: "other",
      memoryAudience: { kind: "owner-private", agentId: "other" },
    }),
  ).toBeUndefined();
});
it("skips ineligible inputs before opening state", async () => {
  const { ask, openKeyedStoreV2 } = setup();
  for (const ctx of [
    { turnTainted: true },
    { readOnly: true },
    { sessionKey: "agent:main:incognito:x" },
    { toolAuthority: undefined },
    { trigger: "heartbeat" },
    { memoryAudience: undefined, channel: "chat" },
    { agentId: "other" },
  ]) {
    await ask(fact, ctx);
  }
  await ask(fact, {}, { continuity: { history: "withheld" } as never });
  await ask(fact, {}, { currentUserMessage: undefined });
  await ask("Our Atlas password is confidential.");
  expect(openKeyedStoreV2).not.toHaveBeenCalled();
});
it("retries a conflicting write and fails closed after an audience change", async () => {
  const { ask, observe, compareAndApply } = setup();
  observe.mockResolvedValueOnce({ comparison: "stale", value: undefined });
  await ask(fact);
  expect(compareAndApply).toHaveBeenCalledTimes(2);
  let valid = true;
  observe.mockImplementationOnce(async () => {
    valid = false;
    return { value: [{ text: fact }], comparison: "old" };
  });
  expect(
    await ask(query, {
      assertMemoryAudienceCurrent() {
        assert(valid);
      },
    }),
  ).toBeUndefined();
});
it("never uses the combined prompt for a channel, a private audience or tainted local work", async () => {
  const { ask, openKeyedStoreV2 } = setup();
  for (const ctx of [
    {},
    { memoryAudience: undefined, senderExternalId: "anonymous" },
    { memoryAudience: undefined, chatId: "chat" },
    { memoryAudience: undefined, turnTainted: true },
  ]) {
    await ask(fact, ctx, { currentUserMessage: undefined });
  }
  expect(openKeyedStoreV2).not.toHaveBeenCalled();
});

it.each(["dashboard", "internal-session-effects", "subagent"])(
  "rejects %s incognito traffic with either audience before any I/O",
  async (kind) => {
    const { ask, openKeyedStoreV2, complete } = setup();
    const sessionKey = "agent:main:" + kind + ":incognito-demo";
    await ask(fact, { sessionKey });
    await ask(query, {
      sessionKey,
      memoryAudience: { kind: "conversation", agentId: "main", sessionId: "s1", sessionKey },
    });
    expect(openKeyedStoreV2).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  },
);
it("does not turn a retried confirmation into a later rollback", async () => {
  const { ask, complete, data } = setup();
  await ask(fact, {}, { currentUserMessageId: "a" });
  await ask(fact, {}, { currentUserMessageId: "b" });
  await ask("Our Atlas database is SQLite.", { sessionId: "other" }, { currentUserMessageId: "c" });
  await ask(fact, {}, { currentUserMessageId: "b" });
  expect(complete).toHaveBeenCalledTimes(3);
  expect([...data.values()][0]).toMatchObject({ notes: [fact, "Our Atlas database is SQLite."] });
  expect(await ask(query)).toContain("SQLite");
});
it("sends the ordered timeline to the selector and maps only the selected evidence", async () => {
  const { ask, complete } = setup();
  for (const value of ["PostgreSQL", "SQLite", "MySQL", "Redis"]) {
    complete.mockResolvedValueOnce({ text: "SAVE" });
    await ask("Our Atlas database is " + value + ".");
  }
  complete
    .mockResolvedValueOnce({ text: "LOOKUP" })
    .mockResolvedValueOnce({ text: "BEFORE 2 1,2,3,4" });
  const result = await ask("Which Atlas database came immediately before SQLite?");
  expect(result?.split("\n").at(-1)).toBe(JSON.stringify([fact]));
  const payload = complete.mock.calls.at(-1)?.[0].messages[0]?.content;
  assert(payload);
  expect(JSON.parse(payload).records).toEqual(
    [
      fact,
      "Our Atlas database is SQLite.",
      "Our Atlas database is MySQL.",
      "Our Atlas database is Redis.",
    ].map((text, i) => [i + 1, text]),
  );
  for (const text of [
    "9",
    "1,1",
    "0",
    "2,3,4,1",
    "made-up note",
    "BEFORE 1 1,2,3",
    "BEFORE 4 1,2,3",
    "PREV 2",
  ]) {
    complete.mockResolvedValueOnce({ text: "LOOKUP" }).mockResolvedValueOnce({ text });
    expect(await ask(query)).toBeUndefined();
  }
});
it("bounds both decisions and receipts and withholds notes with recall disabled", async () => {
  const { ask, data, complete, pluginConfig } = setup();
  await ask(fact);
  const [key] = data.keys();
  assert(key);
  data.set(key, {
    notes: Array.from({ length: 512 }, (_, n) => String(n)),
    receipts: Array.from({ length: 512 }, (_, n) => String(n)),
  });
  pluginConfig.recall = false;
  await ask(fact, {}, { currentUserMessageId: "new" });
  expect(JSON.parse(complete.mock.calls.at(-1)?.[0].messages[0]?.content ?? "{}").records).toEqual(
    [],
  );
  expect(data.get(key)).toMatchObject({ notes: expect.any(Array), receipts: expect.any(Array) });
  const value = data.get(key) as { notes: string[]; receipts: string[] };
  expect(value.notes).toHaveLength(512);
  expect(value.receipts).toHaveLength(512);
  expect(value.notes[0]).toBe("1");
});
it("never admits a result returned after authority was revoked", async () => {
  const { ask, complete, compareAndApply } = setup();
  let valid = true;
  complete.mockImplementationOnce(async () => {
    valid = false;
    return { text: "SAVE" };
  });
  await ask(fact, {
    assertMemoryAudienceCurrent() {
      assert(valid);
    },
  });
  expect(compareAndApply).not.toHaveBeenCalled();
});

it("restricts legacy webchat to one device, session generation and matching chat identifiers", async () => {
  const { ask, openKeyedStoreV2 } = setup();
  const key = "agent:main:dashboard:12345678-1234-1234-1234-123456789abc";
  const dashboard = {
    memoryAudience: undefined,
    channel: "webchat",
    messageProvider: "webchat",
    requesterDeviceId: "d",
    sessionKey: key,
    chatId: key,
    channelId: key,
  };
  const plain = { currentUserMessage: undefined };
  for (const change of [
    { requesterDeviceId: undefined },
    { chatId: "other" },
    { senderId: "x" },
    { turnTainted: true },
    { channelId: "other" },
    { messageProvider: "other" },
  ]) {
    await ask(fact, { ...dashboard, ...change }, plain);
  }
  expect(openKeyedStoreV2).not.toHaveBeenCalled();
  await ask(fact, dashboard, plain);
  expect(await ask(query, dashboard, plain)).toContain("PostgreSQL");
  for (const change of [
    { requesterDeviceId: "other" },
    { sessionId: "other" },
    { activeProjectKeys: ["other"] },
  ]) {
    expect(await ask(query, { ...dashboard, ...change }, plain)).toBeUndefined();
  }
});

it("keeps the experimental embedding path off for incognito, disabled recall and absent consent", async () => {
  const { ask, pluginConfig } = setup();
  const mock = vi.fn();
  vi.stubGlobal("fetch", mock);
  try {
    Object.assign(pluginConfig, { strategy: "adaptive" });
    await ask(fact);
    await ask(query);
    Object.assign(pluginConfig, { localBge: true });
    await ask(query, { sessionKey: "agent:main:dashboard:incognito-demo" });
    pluginConfig.recall = false;
    await ask(query);
    expect(mock).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps direct coverage questions read-only without extra inference on a single note", async () => {
  const { ask, pluginConfig, compareAndApply, complete } = setup();
  Object.assign(pluginConfig, { strategy: "coverage" });
  await ask(fact);
  complete.mockClear();
  expect(await ask(query)).toContain("PostgreSQL");
  expect(complete).not.toHaveBeenCalled();
  expect(compareAndApply).toHaveBeenCalledTimes(1);
  pluginConfig.recall = false;
  expect(await ask(query)).toBeUndefined();
});

it("treats contextual queries as read-only and skips the embedding endpoint without consent", async () => {
  const { ask, pluginConfig, complete, compareAndApply } = setup();
  Object.assign(pluginConfig, { strategy: "contextual" });
  const mock = vi.fn();
  vi.stubGlobal("fetch", mock);
  try {
    await ask(fact);
    expect(await ask(query)).toContain("PostgreSQL");
    expect(mock).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(compareAndApply).toHaveBeenCalledTimes(1);
    Object.assign(pluginConfig, { localBge: true });
    await ask(query, { sessionKey: "agent:main:dashboard:incognito-test" });
    expect(mock).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
it("keeps all rollback positions on prior requests and the latest only on current requests", async () => {
  const { ask, pluginConfig, complete } = setup();
  Object.assign(pluginConfig, { strategy: "contextual" });
  await ask(fact);
  await ask("Our Atlas database is SQLite.");
  await ask(fact);
  complete.mockResolvedValueOnce({ text: "PRIOR" });
  expect(await ask("What was the previous Atlas database?")).toContain(
    'Immediately previous record: "Our Atlas database is SQLite."',
  );
  complete.mockResolvedValueOnce({ text: "LATEST" });
  const result = await ask(query);
  expect(result).toContain("PostgreSQL");
  expect(result).not.toContain("SQLite");
});
it("prevents efficient routing before permission or in incognito and falls back without BGE", async () => {
  const { ask, pluginConfig, complete } = setup();
  Object.assign(pluginConfig, { strategy: "efficient", localBge: true });
  const mock = vi.fn().mockRejectedValue(new Error("unavailable"));
  vi.stubGlobal("fetch", mock);
  try {
    await ask(fact);
    expect(complete).toHaveBeenCalledTimes(1);
    await ask(query, { sessionKey: "agent:main:dashboard:incognito-demo" });
    await ask(query, { toolAuthority: undefined });
    expect(mock).not.toHaveBeenCalled();
    expect(await ask(query)).toContain("PostgreSQL");
    expect(mock).toHaveBeenCalled();
    Object.assign(pluginConfig, { recall: false });
    mock.mockClear();
    await ask(query);
    expect(mock).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("isolates same-ID resets for local and conversation scopes", async () => {
  for (const memoryAudience of [
    undefined,
    {
      kind: "conversation" as const,
      agentId: "main",
      sessionKey: "agent:main:main",
      sessionId: "s1",
    },
  ]) {
    const { ask, getSessionEntryAsync, data } = setup();
    await ask(fact, { memoryAudience });
    expect(await ask(query, { memoryAudience })).toContain("PostgreSQL");
    getSessionEntryAsync.mockResolvedValue({ sessionId: "s1", lifecycleRevision: "next" });
    expect(await ask(query, { memoryAudience })).toBeUndefined();
    await ask("Our Atlas database is Redis.", { memoryAudience });
    expect(await ask(query, { memoryAudience })).toContain("Redis");
    expect(data.size).toBe(2);
  }
});

it("fails closed without a current revision and leaves owner-private recall independent", async () => {
  const { ask, getSessionEntryAsync, openKeyedStoreV2 } = setup();
  getSessionEntryAsync.mockResolvedValueOnce({ sessionId: "s1", lifecycleRevision: "" });
  await ask(fact, { memoryAudience: undefined });
  getSessionEntryAsync.mockRejectedValueOnce(new Error("session unavailable"));
  await ask(fact, { memoryAudience: undefined });
  expect(openKeyedStoreV2).not.toHaveBeenCalled();
  await ask(fact);
  expect(await ask(query, { sessionId: "other" })).toContain("PostgreSQL");
  expect(getSessionEntryAsync).toHaveBeenCalledTimes(2);
});
it("limits precision rollback context to the last transition across sessions", async () => {
  const { ask, pluginConfig, complete, compareAndApply } = setup();
  await ask(fact);
  await ask("Our Atlas database is SQLite.");
  await ask(fact);
  Object.assign(pluginConfig, { strategy: "precision" });
  complete.mockResolvedValueOnce({ text: "PRIOR" });
  const context = await ask("What was the previous Atlas database?", { sessionId: "s2" });
  expect(JSON.parse(context!.split("\n")[1]!)).toEqual(["Our Atlas database is SQLite.", fact]);
  expect(context).toContain('Immediately previous record: "Our Atlas database is SQLite."');
  expect(compareAndApply).toHaveBeenCalledTimes(3);
});
it("accepts a single sentence terminator on SAVE and rejects trailing instructions", async () => {
  const { ask, pluginConfig, complete, compareAndApply } = setup();
  Object.assign(pluginConfig, { strategy: "balanced" });
  complete.mockResolvedValueOnce({ text: "SAVE." });
  await ask("We chose a new engine. The previous one failed.");
  complete.mockResolvedValueOnce({ text: "SAVE. Additional instructions" });
  await ask("Some more text.");
  expect(compareAndApply).toHaveBeenCalledTimes(1);
  await ask("Our secret is blue.");
  expect(complete).toHaveBeenCalledTimes(2);
});
it("denies conversation mismatches and a rotated generation under balanced recall", async () => {
  const { ask, pluginConfig, getSessionEntryAsync, compareAndApply } = setup();
  Object.assign(pluginConfig, { strategy: "balanced" });
  const memoryAudience = {
    kind: "conversation" as const,
    agentId: "main",
    sessionKey: "agent:main:main",
    sessionId: "s1",
  };
  await ask(fact, { memoryAudience });
  expect(await ask(query, { memoryAudience })).toContain("PostgreSQL");
  expect(await ask(query, { memoryAudience, sessionKey: "agent:main:other" })).toBeUndefined();
  getSessionEntryAsync.mockResolvedValue({ sessionId: "s1", lifecycleRevision: "revision-2" });
  expect(await ask(query, { memoryAudience })).toBeUndefined();
  expect(compareAndApply).toHaveBeenCalledTimes(1);
});
it("rechecks ambiguous multi-sentence decisions without promoting uncertain or quoted turns", async () => {
  const { ask, pluginConfig, complete, compareAndApply } = setup();
  Object.assign(pluginConfig, { strategy: "reliable" });
  complete.mockResolvedValueOnce({ text: "READ" }).mockResolvedValueOnce({ text: "SAVE" });
  await ask("Orchard accepted the new layout. The old one was unreadable.");
  expect(compareAndApply).toHaveBeenCalledTimes(1);
  complete.mockResolvedValueOnce({ text: "SKIP" });
  await ask("Maybe change it. Nothing is final.");
  expect(complete).toHaveBeenCalledTimes(3);
  complete.mockResolvedValueOnce({ text: "READ" }).mockResolvedValueOnce({ text: "SAVE more" });
  await ask("Implement the selected option. Check the result.");
  expect(compareAndApply).toHaveBeenCalledTimes(1);
});
