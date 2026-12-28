import assert from "node:assert/strict";
import {
  getSessionBindingService,
  testing as sessionBindingTesting,
} from "openclaw/plugin-sdk/conversation-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { EMPTY_DISCORD_TEST_CONFIG } from "../test-support/config.js";
import {
  createTestThreadBindingManager,
  hoisted,
  installThreadBindingLifecycleTestHooks,
} from "./thread-bindings.lifecycle.test-support.js";
import { createThreadBindingManager, getThreadBindingManager } from "./thread-bindings.manager.js";
import { createNoopThreadBindingManager } from "./thread-bindings.session-adapter.js";
import { resetThreadBindingsForTests } from "./thread-bindings.test-support.js";

const service = getSessionBindingService();
const scope = { channel: "discord", accountId: "default" };
const bind = () =>
  service.bind({
    conversation: { ...scope, conversationId: "user:123" },
    targetSessionKey: "agent:main:subagent:replacement",
    targetKind: "session",
    placement: "current",
  });

installThreadBindingLifecycleTestHooks();
beforeEach(() => sessionBindingTesting.resetSessionBindingAdaptersForTests());
afterEach(async () => {
  await resetThreadBindingsForTests();
  sessionBindingTesting.resetSessionBindingAdaptersForTests();
});

async function expectLiveAdapter() {
  expect(getThreadBindingManager("default")).not.toBeNull();
  expect(service.getCapabilities(scope).adapterAvailable).toBe(true);
  await expect(bind()).resolves.toMatchObject({
    targetSessionKey: "agent:main:subagent:replacement",
  });
}

it.each([
  ["an aborted start that acquires after the replacement", "late"],
  ["the previous lifetime finishing cleanup after the replacement started", "previous"],
] as const)("keeps the Discord binding adapter when %s stops", async (_label, order) => {
  const first = await createTestThreadBindingManager();
  const second = await createTestThreadBindingManager();
  const [obsolete, live] = order === "late" ? [second, first] : [first, second];

  await obsolete.stop();
  await obsolete.stop();

  await expectLiveAdapter();
  expect(live.isStopping()).toBe(false);

  await live.stop();
  expect(getThreadBindingManager("default")).toBeNull();
  expect(service.getCapabilities(scope).adapterAvailable).toBe(false);
});

it.each([false, true])(
  "restores bindings before either prior provider drains (disabled stops first=%s)",
  async (disabledFirst) => {
    const first = await createTestThreadBindingManager();
    const disabled = createNoopThreadBindingManager(scope.accountId);
    const auxiliary = await createTestThreadBindingManager();
    expect(service.getCapabilities(scope).bindSupported).toBe(false);

    const replacement = await createThreadBindingManager(
      { accountId: scope.accountId, cfg: EMPTY_DISCORD_TEST_CONFIG },
      { abortSignal: new AbortController().signal },
    );
    assert(replacement);
    await expectLiveAdapter();
    const [older, other] = disabledFirst ? [disabled, first] : [first, disabled];
    await older.stop();
    expect(service.getCapabilities(scope).bindSupported).toBe(true);
    await other.stop();
    expect(service.getCapabilities(scope).bindSupported).toBe(true);
    await replacement.stop();
    expect(auxiliary.isStopping()).toBe(false);
    expect(service.getCapabilities(scope).adapterAvailable).toBe(true);
    await auxiliary.stop();
    expect(service.getCapabilities(scope).adapterAvailable).toBe(false);
  },
);

it("rejects a bind paused before the provider was disabled and re-enabled", async () => {
  const first = await createTestThreadBindingManager();
  const classification = createDeferred<"session">();
  hoisted.resolveThreadBindingTargetKind.mockReturnValueOnce(classification.promise);
  const pending = bind();
  expect(hoisted.resolveThreadBindingTargetKind).toHaveBeenCalledOnce();

  const disabled = createNoopThreadBindingManager(scope.accountId);
  const replacement = await createThreadBindingManager(
    { accountId: scope.accountId, cfg: EMPTY_DISCORD_TEST_CONFIG },
    {},
  );
  assert(replacement);
  await first.stop();
  classification.resolve("session");
  await expect(pending).rejects.toThrow("Discord thread binding adapter was replaced");
  expect(replacement.getByThreadId("user:123")).toBeUndefined();
  expect(hoisted.restPost).not.toHaveBeenCalled();
  await expectLiveAdapter();
  await disabled.stop();
  await replacement.stop();
  expect(service.getCapabilities(scope).adapterAvailable).toBe(false);
});

it("starts a fresh manager once every overlapping lifetime has stopped", async () => {
  const first = await createTestThreadBindingManager();
  const second = await createTestThreadBindingManager();
  await Promise.all([first.stop(), second.stop()]);
  expect(service.getCapabilities(scope).adapterAvailable).toBe(false);

  const next = await createTestThreadBindingManager();
  try {
    await expectLiveAdapter();
  } finally {
    await next.stop();
  }
  expect(service.getCapabilities(scope).adapterAvailable).toBe(false);
});
