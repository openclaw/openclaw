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
  await expect(pending).rejects.toThrow(
    "Discord thread binding operation requires the active account adapter",
  );
  expect(replacement.getByThreadId("user:123")).toBeUndefined();
  expect(hoisted.restPost).not.toHaveBeenCalled();
  await expectLiveAdapter();
  await disabled.stop();
  await replacement.stop();
  expect(service.getCapabilities(scope).adapterAvailable).toBe(false);
});

it.each(["release", "disabled", "abort", "restart"] as const)(
  "retires the provider's paused bind but keeps auxiliary access after %s",
  async (boundary) => {
    const abort = new AbortController();
    const options = { cfg: EMPTY_DISCORD_TEST_CONFIG, persist: false, enableSweeper: false };
    const provider = await createThreadBindingManager(options, { abortSignal: abort.signal });
    assert(provider);
    const auxiliary = await createTestThreadBindingManager();
    const classification = createDeferred<"session">();
    hoisted.resolveThreadBindingTargetKind.mockReturnValueOnce(classification.promise);
    const pending = bind();
    expect(hoisted.resolveThreadBindingTargetKind).toHaveBeenCalledOnce();
    let replacement: typeof provider | undefined;
    try {
      const disabled =
        boundary === "disabled" || boundary === "restart"
          ? createNoopThreadBindingManager(scope.accountId)
          : undefined;
      if (boundary === "abort" || boundary === "restart") {
        abort.abort();
      }
      if (boundary !== "abort") {
        await provider.stop();
      }
      if (disabled) {
        expect(service.getCapabilities(scope).bindSupported).toBe(false);
        expect(auxiliary.isStopping()).toBe(false);
        if (boundary === "restart") {
          replacement = await createThreadBindingManager(options, {});
          assert(replacement);
        }
        await disabled.stop();
      }
    } finally {
      classification.resolve("session");
      await expect(pending).rejects.toThrow(
        "Discord thread binding operation requires the active account adapter",
      );
    }
    expect(auxiliary.getByThreadId("user:123")).toBeUndefined();
    expect(hoisted.restPost).not.toHaveBeenCalled();
    await provider.stop();
    await expectLiveAdapter();
    await replacement?.stop();
    expect(service.getCapabilities(scope).bindSupported).toBe(true);
    await auxiliary.stop();
    expect(service.getCapabilities(scope).adapterAvailable).toBe(false);
  },
);

it("uses replacement timeouts only for new bindings across an auxiliary lease", async () => {
  const old = { idleTimeoutMs: 60_000, maxAgeMs: 120_000 };
  const next = { idleTimeoutMs: 0, maxAgeMs: 240_000 };
  const options = { cfg: EMPTY_DISCORD_TEST_CONFIG, persist: false, enableSweeper: false };
  const provider = await createThreadBindingManager({ ...options, ...old }, {});
  assert(provider);
  const auxiliary = await createTestThreadBindingManager();
  await bind();
  await provider.stop();
  const replacement = await createThreadBindingManager({ ...options, ...next }, {});
  assert(replacement);
  const extra = await createTestThreadBindingManager();
  expect(replacement.getIdleTimeoutMs()).toBe(0);
  expect(replacement.getMaxAgeMs()).toBe(next.maxAgeMs);
  await bind();
  expect(replacement.getByThreadId("user:123")).toMatchObject(old);
  const created = await service.bind({
    conversation: { ...scope, conversationId: "user:456" },
    targetSessionKey: "agent:main:subagent:next",
    targetKind: "session",
    placement: "current",
  });
  const record = auxiliary.getByThreadId("user:456");
  assert(record);
  expect(record).toMatchObject(next);
  expect(created.expiresAt).toBe(record.boundAt + next.maxAgeMs);
  await extra.stop();
  await replacement.stop();
  await auxiliary.stop();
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
