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
  const pluginConfig = { capture: true, recall: true };
  plugin.register(
    createTestPluginApi({
      pluginConfig,
      runtime: { state: { openKeyedStoreV2 } } as never,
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
  return { ask, pluginConfig, openKeyedStoreV2, observe, compareAndApply, data };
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
it("recognizes offline unit hints and flags explicit misses without exposing other notes", async () => {
  const { ask } = setup();
  await ask("Our Atlas line speed is 80 Mbps.");
  expect(await ask("What is the Atlas bandwidth?")).toContain("80 Mbps");
  expect(await ask("Do you remember the Atlas warranty?")).toMatch(/^No matching Claude-Mem notes/);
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

it("retains a bounded timeline and does not capture questions", async () => {
  const { ask, data, compareAndApply } = setup();
  await ask(fact);
  const [key] = data.keys();
  assert(key);
  data.set(
    key,
    Array.from({ length: 512 }, (_, n) => ({ text: "Our Atlas capacity is " + n + "." })),
  );
  await ask("Our Atlas capacity is 512.");
  expect(data.get(key)).toHaveLength(512);
  expect(await ask("Which was the first Atlas capacity?")).toContain("capacity is 1.");
  expect(compareAndApply).toHaveBeenCalledTimes(2);
});
