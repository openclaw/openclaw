import { afterEach, expect, it, vi } from "vitest";
import { EMPTY_DISCORD_TEST_CONFIG } from "../test-support/config.js";
import { createThreadBindingManager } from "./thread-bindings.manager.js";
import { resetThreadBindingsForTests } from "./thread-bindings.test-support.js";

const runtimes = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime.js")>()),
  getDiscordRuntime: () => runtimes.current,
  getOptionalDiscordRuntime: () => runtimes.current,
}));

const binding = {
  accountId: "work",
  channelId: "parent-1",
  threadId: "thread-1",
  targetKind: "subagent" as const,
  targetSessionKey: "agent:main:subagent:child",
  agentId: "main",
  boundBy: "system",
  boundAt: 100,
  lastActivityAt: 100,
};

function runtime(
  openSyncKeyedStore: () => unknown,
  asyncStore: object = {
    entries: async () => [{ key: "work:thread-1", value: binding, createdAt: 100 }],
    register: async () => {},
    delete: async () => true,
  },
) {
  return {
    state: { openSyncKeyedStore, openKeyedStoreV2: () => asyncStore },
    logging: { getChildLogger: () => ({ warn() {} }) },
  };
}

const create = () =>
  createThreadBindingManager({
    accountId: "work",
    cfg: EMPTY_DISCORD_TEST_CONFIG,
    persist: true,
    enableSweeper: false,
  });

afterEach(resetThreadBindingsForTests);

it("persists thread bindings again after a refused old owner is replaced", async () => {
  runtimes.current = runtime(() => {
    throw new Error('Plugin "discord" runtime is no longer active.');
  });
  const previous = await create();
  previous.touchThreadSync({ threadId: "thread-1", at: 200 });
  await previous.stop();
  const update = vi.fn(() => true);
  runtimes.current = runtime(() => ({
    entries: () => [],
    register() {},
    delete: () => true,
    update,
  }));
  const successor = await create();
  successor.touchThreadSync({ threadId: "thread-1", at: 300 });
  expect(update).toHaveBeenCalledWith("work:thread-1", expect.any(Function));
});

it("keeps the current owner's persistence when a replaced owner's write is refused", async () => {
  const update = vi.fn(() => true);
  const current = runtime(() => ({ entries: () => [], register() {}, delete: () => true, update }));
  runtimes.current = current;
  const manager = await create();
  runtimes.current = runtime(() => {
    throw new Error('Plugin "discord" runtime is no longer active.');
  });
  manager.touchThreadSync({ threadId: "thread-1", at: 200 });
  runtimes.current = current;
  manager.touchThreadSync({ threadId: "thread-1", at: 300 });
  expect(update).toHaveBeenCalledWith("work:thread-1", expect.any(Function));
});

it("reloads saved bindings and persists new ones after a refused first load", async () => {
  const unavailable = {
    entries: async () => {
      throw new Error('Plugin "discord" runtime is no longer active.');
    },
  };
  runtimes.current = runtime(() => unavailable, unavailable);
  await (await create()).stop();
  const rows = new Map<string, unknown>([
    ["work:thread-saved", { ...binding, threadId: "thread-saved" }],
  ]);
  const entries = () => [...rows].map(([key, value]) => ({ key, value, createdAt: 100 }));
  const store = {
    entries: async () => entries(),
    register: async (key: string, value: unknown) => void rows.set(key, value),
    delete: async (key: string) => rows.delete(key),
  };
  const sync = { ...store, entries, update: () => true };
  runtimes.current = runtime(() => sync, store);
  const successor = await create();
  expect(successor.getByThreadId("thread-saved")).toMatchObject({ threadId: "thread-saved" });
  await successor.bindTarget({ ...binding, webhookId: "webhook", webhookToken: "token" });
  await successor.stop();
  await resetThreadBindingsForTests();
  runtimes.current = runtime(() => sync, store);
  const restarted = await create();
  expect(restarted.getByThreadId("thread-saved")).toMatchObject({ threadId: "thread-saved" });
  expect(restarted.getByThreadId("thread-1")).toMatchObject({ webhookId: "webhook" });
});
