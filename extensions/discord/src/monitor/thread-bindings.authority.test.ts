import assert from "node:assert/strict";
import { ChannelType } from "discord-api-types/v10";
import { getSessionBindingService } from "openclaw/plugin-sdk/conversation-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type {
  OpenAsyncKeyedStoreOptions,
  OpenKeyedStoreOptions,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  createPluginStateSyncKeyedStoreForTests,
  createPluginStateKeyedStoreV2ForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { clearRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as discordRest from "../internal/rest.js";
import { getDiscordRuntime } from "../runtime.js";
import * as discordSend from "../send.js";
import { EMPTY_DISCORD_TEST_CONFIG } from "../test-support/config.js";
import { installDiscordIngressTestRuntime } from "../test-support/ingress-runtime.js";
import { unbindThreadBindingsBySessionKeyAsync } from "./thread-bindings.lifecycle.js";
import { createThreadBindingManager } from "./thread-bindings.manager.js";
import { createNoopThreadBindingManager } from "./thread-bindings.session-adapter.js";
import { resetThreadBindingsForTests } from "./thread-bindings.test-support.js";
import type { ThreadBindingRecord } from "./thread-bindings.types.js";

const THREAD = "111111111111111111";
const PARENT = "222222222222222222";
const CHILD = "333333333333333333";
const threadChannel = { id: THREAD, type: ChannelType.PublicThread, parent_id: PARENT };
const webhook = { id: "wh-created", token: "tok-created" };
const sessionKey = "agent:main:session-binding";

function createRestFixture() {
  const rest = new discordRest.RequestClient("synthetic-token", {
    fetch: async () => {
      throw new Error("Unexpected Discord network request");
    },
  });
  vi.spyOn(discordRest, "RequestClient").mockImplementation(function () {
    return rest;
  });
  return {
    get: vi.spyOn(rest, "get").mockResolvedValue(threadChannel),
    post: vi.spyOn(rest, "post").mockResolvedValue(webhook),
    bot: vi
      .spyOn(discordSend, "sendMessageDiscord")
      .mockRejectedValue(new Error("Unexpected binding notice")),
    webhook: vi
      .spyOn(discordSend, "sendWebhookMessageDiscord")
      .mockRejectedValue(new Error("Unexpected binding notice")),
  };
}

function createManager(overrides: Partial<Parameters<typeof createThreadBindingManager>[0]> = {}) {
  return createThreadBindingManager({
    cfg: EMPTY_DISCORD_TEST_CONFIG,
    token: "synthetic-token",
    accountId: "default",
    persist: false,
    enableSweeper: false,
    ...overrides,
  });
}

installDiscordIngressTestRuntime();
let fixture: ReturnType<typeof createRestFixture>;
let manager: Awaited<ReturnType<typeof createManager>>;

beforeEach(async () => {
  await resetThreadBindingsForTests();
  resetPluginStateStoreForTests();
  clearRuntimeConfigSnapshot();
  getDiscordRuntime().state.openKeyedStoreV2 = <T>(options: OpenAsyncKeyedStoreOptions) =>
    createPluginStateKeyedStoreV2ForTests<T>("discord", options, { assertCurrent() {} });
  getDiscordRuntime().state.openSyncKeyedStore = <T>(options: OpenKeyedStoreOptions) =>
    createPluginStateSyncKeyedStoreForTests<T>("discord", options);
  fixture = createRestFixture();
  manager = await createManager();
});

afterEach(async () => {
  await resetThreadBindingsForTests();
  resetPluginStateStoreForTests();
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
});

it.each(["channel-lookup", "webhook-create", "child-create"] as const)(
  "preserves admission and native-create settlement after revocation during %s",
  async (revokeAt) => {
    let current = true;
    const child = revokeAt === "child-create";
    const revoke = async () => {
      current = false;
      return revokeAt === "channel-lookup" ? threadChannel : child ? { id: CHILD } : webhook;
    };
    if (revokeAt === "channel-lookup") {
      fixture.get.mockImplementationOnce(revoke);
    } else {
      fixture.post.mockImplementationOnce(revoke);
      if (child) {
        fixture.get.mockResolvedValueOnce({ id: PARENT, type: ChannelType.GuildText });
      }
    }
    const binding = getSessionBindingService().bind({
      targetSessionKey: sessionKey,
      targetKind: "session",
      conversation: {
        channel: "discord",
        accountId: "default",
        conversationId: child ? `channel:${PARENT}` : THREAD,
        ...(child ? { parentConversationId: `channel:${PARENT}` } : {}),
      },
      placement: child ? "child" : "current",
      ...(child ? { metadata: { introText: "Binding ready" } } : {}),
      assertCurrent() {
        if (!current) {
          throw new Error("Command owner was revoked");
        }
      },
    });
    if (revokeAt === "channel-lookup") {
      await expect(binding).rejects.toThrow("Command owner was revoked");
      expect(manager.getByThreadId(THREAD)).toBeUndefined();
    } else {
      await expect(binding).resolves.toMatchObject({ targetSessionKey: sessionKey });
      expect(manager.getByThreadId(child ? CHILD : THREAD)).toMatchObject({
        targetSessionKey: sessionKey,
        ...(child ? {} : { webhookId: webhook.id }),
      });
    }
    expect(fixture.post).toHaveBeenCalledTimes(revokeAt === "channel-lookup" ? 0 : 1);
    if (child) {
      expect(fixture.post.mock.calls[0]?.[0]).toBe(`/channels/${PARENT}/threads`);
      expect([fixture.bot.mock.calls, fixture.webhook.mock.calls]).toEqual([[], []]);
    }
  },
);

it.each(["parent lookup", "pre-POST lookup", "child creation", "webhook creation"] as const)(
  "settles binds at the POST boundary when the provider is replaced during %s",
  async (phase) => {
    const options = {
      cfg: EMPTY_DISCORD_TEST_CONFIG,
      token: "synthetic-token",
      persist: false,
      enableSweeper: false,
    };
    const original = { idleTimeoutMs: 0, maxAgeMs: 0 };
    const next = { idleTimeoutMs: 1_800_000, maxAgeMs: 3_600_000 };
    const provider = await createThreadBindingManager({ ...options, ...original }, {});
    assert(provider);
    const entered = createDeferred<void>();
    const resume = createDeferred<void>();
    const resolvingParent = phase === "parent lookup";
    const creatingWebhook = phase === "webhook creation";
    const creating = creatingWebhook || phase === "child creation";
    const pause = async () => {
      entered.resolve();
      await resume.promise;
    };
    // The service drops a parent identical to the conversation. The adapter resolves
    // it before manager admission, then thread creation reads it again before POST.
    const parent = { id: PARENT, type: ChannelType.GuildText };
    if (!creatingWebhook) {
      if (!resolvingParent) {
        fixture.get.mockResolvedValueOnce(parent);
      }
      fixture.get.mockImplementationOnce(async () => {
        if (!creating) {
          await pause();
        }
        return parent;
      });
    }
    fixture.post.mockImplementationOnce(async () => {
      if (creating) {
        await pause();
      }
      return creatingWebhook ? webhook : { id: CHILD };
    });
    const service = getSessionBindingService();
    const binding = service.bind({
      targetSessionKey: sessionKey,
      targetKind: "session",
      conversation: {
        channel: "discord",
        accountId: "default",
        conversationId: creatingWebhook ? THREAD : `channel:${PARENT}`,
        ...(creatingWebhook ? {} : { parentConversationId: `channel:${PARENT}` }),
      },
      placement: creatingWebhook ? "current" : "child",
      metadata: { introText: "Binding ready", boundBy: "operator" },
    });
    try {
      await Promise.race([entered.promise, binding]);
      const parentPath = `/channels/${PARENT}`;
      expect(fixture.get.mock.calls.map(([path]) => path)).toEqual(
        creatingWebhook
          ? [`/channels/${THREAD}`]
          : resolvingParent
            ? [parentPath]
            : [parentPath, parentPath],
      );
      expect(fixture.post).toHaveBeenCalledTimes(creating ? 1 : 0);
      await provider.stop();
      const replacement = await createThreadBindingManager({ ...options, ...next }, {});
      assert(replacement);
      resume.resolve();
      if (!creating) {
        if (resolvingParent) {
          await expect(binding).rejects.toMatchObject({
            name: "SessionBindingError",
            code: "BINDING_ADAPTER_UNAVAILABLE",
          });
        } else {
          await expect(binding).rejects.toMatchObject({ code: "BINDING_CREATE_FAILED" });
        }
        expect(fixture.post).not.toHaveBeenCalled();
        expect(replacement.getByThreadId(CHILD)).toBeUndefined();
      } else {
        const accepted = creatingWebhook ? THREAD : CHILD;
        const lookup = (conversationId: string) =>
          service.resolveByConversationAsync({
            channel: "discord",
            accountId: "default",
            conversationId,
          });
        await expect(binding).resolves.toMatchObject({
          targetSessionKey: sessionKey,
          expiresAt: undefined,
        });
        expect(replacement.getByThreadId(accepted)).toMatchObject({
          targetSessionKey: sessionKey,
          ...original,
        });
        await expect(lookup(accepted)).resolves.toMatchObject({
          targetSessionKey: sessionKey,
          expiresAt: undefined,
        });
        const fresh = await replacement.bindTarget({
          threadId: "user:123",
          targetKind: "session",
          targetSessionKey: sessionKey,
          boundBy: "operator",
        });
        assert(fresh);
        expect(fresh).toMatchObject(next);
        await expect(lookup(fresh.threadId)).resolves.toMatchObject({
          expiresAt: fresh.lastActivityAt + next.idleTimeoutMs,
        });
        expect(fixture.post.mock.calls[0]?.[0]).toBe(
          creatingWebhook ? `/channels/${PARENT}/webhooks` : `/channels/${PARENT}/threads`,
        );
        expect(fixture.post).toHaveBeenCalledOnce();
      }
      expect([fixture.bot.mock.calls, fixture.webhook.mock.calls]).toEqual([[], []]);
      await replacement.stop();
      expect(
        service.getCapabilities({ channel: "discord", accountId: "default" }).bindSupported,
      ).toBe(true);
    } finally {
      resume.resolve();
      await Promise.allSettled([binding]);
    }
  },
);

it.each(["touch", "unbind thread", "unbind session"] as const)(
  "rejects a queued %s after its provider exits while the account stays live",
  async (operation) => {
    const scope = { channel: "discord", accountId: "default" };
    const target = {
      threadId: THREAD,
      channelId: PARENT,
      targetSessionKey: sessionKey,
      targetKind: "session" as const,
      agentId: "main",
      webhookId: webhook.id,
      webhookToken: webhook.token,
    };
    const original = await manager.bindTarget(target);
    assert(original);
    const provider = await createThreadBindingManager(
      {
        cfg: EMPTY_DISCORD_TEST_CONFIG,
        token: "synthetic-token",
        persist: false,
        enableSweeper: false,
      },
      {},
    );
    assert(provider);
    const entered = createDeferred<void>();
    const resume = createDeferred<void>();
    fixture.get.mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return { ...threadChannel, id: CHILD };
    });
    const binding = manager.bindTarget({
      ...target,
      channelId: undefined,
      threadId: CHILD,
      targetSessionKey: "agent:main:other",
    });
    const service = getSessionBindingService();
    const bindingId = `default:${THREAD}`;
    const at = original.lastActivityAt + 1000;
    const write = () =>
      operation === "touch"
        ? service.touchAsync(bindingId, at, scope)
        : service.unbind({
            scope,
            reason: "manual",
            ...(operation === "unbind thread" ? { bindingId } : { targetSessionKey: sessionKey }),
          });
    try {
      await Promise.race([entered.promise, binding]);
      expect(fixture.get.mock.calls.at(-1)?.[0]).toBe(`/channels/${CHILD}`);
      const rejected = expect(write()).rejects.toMatchObject({
        name: "SessionBindingError",
        code: "BINDING_ADAPTER_UNAVAILABLE",
      });
      await provider.stop();
      resume.resolve();
      const [completed] = await Promise.all([binding, rejected]);
      expect(completed?.threadId).toBe(CHILD);
      expect(manager.getByThreadId(THREAD)).toBe(original);
      expect(fixture.bot).not.toHaveBeenCalled();
      await write();
      expect(manager.getByThreadId(THREAD)?.lastActivityAt).toBe(
        operation === "touch" ? at : undefined,
      );
    } finally {
      resume.resolve();
      await Promise.allSettled([binding, provider.stop()]);
    }
  },
);

it("keeps a binding when a disabled provider replaces the account before a queued unbind", async () => {
  const original = await manager.bindTarget({
    threadId: THREAD,
    channelId: PARENT,
    targetSessionKey: sessionKey,
    targetKind: "session",
    agentId: "main",
    webhookId: webhook.id,
    webhookToken: webhook.token,
  });
  assert(original);
  const scope = { channel: "discord", accountId: "default" };
  const service = getSessionBindingService();
  // The account is still registered between provider shutdown and replacement.
  // The service selects it synchronously, but the manager queues the write.
  expect(service.getCapabilities(scope).unbindSupported).toBe(true);
  const pending = service.unbind({ scope, bindingId: `default:${THREAD}`, reason: "manual" });
  const disabled = createNoopThreadBindingManager(scope.accountId);
  try {
    await expect(pending).rejects.toMatchObject({
      name: "SessionBindingError",
      code: "BINDING_ADAPTER_UNAVAILABLE",
    });
    expect(service.getCapabilities(scope).unbindSupported).toBe(false);
    expect(manager.getByThreadId(THREAD)).toBe(original);
    expect(fixture.bot).not.toHaveBeenCalled();
  } finally {
    await disabled.stop();
  }
});

async function waitForWebhookStart(entered: Promise<void>, binding: Promise<unknown>) {
  // Reusing a persisted webhook can settle the bind without ever entering the POST.
  await Promise.race([
    entered,
    binding.then(() => {
      throw new Error("webhook not requested");
    }),
  ]);
}

async function checkInheritedExpiryHandoff() {
  const store = createPluginStateSyncKeyedStoreForTests<ThreadBindingRecord>("discord", {
    namespace: "thread-bindings",
    maxEntries: 10_000,
  });
  const key = "default:" + THREAD;
  const row: ThreadBindingRecord = {
    accountId: "default",
    threadId: THREAD,
    channelId: PARENT,
    targetKind: "subagent",
    targetSessionKey: "agent:main:subagent:original",
    agentId: "main",
    boundBy: "system",
    boundAt: 100,
    lastActivityAt: 100,
  };
  store.register(key, row);
  const auxiliary = await createManager({ persist: true, maxAgeMs: 0 });
  const entered = createDeferred<void>();
  const created = createDeferred<void>();
  fixture.post.mockImplementationOnce(async () => {
    entered.resolve();
    await created.promise;
    return webhook;
  });
  const targetSessionKey = "agent:main:subagent:replacement";
  const binding = auxiliary.bindTarget({ ...row, targetSessionKey });
  try {
    await waitForWebhookStart(entered.promise, binding);
    const replacement = createThreadBindingManager(
      {
        cfg: EMPTY_DISCORD_TEST_CONFIG,
        persist: true,
        enableSweeper: false,
        maxAgeMs: 3_600_000,
      },
      {},
    );
    try {
      // A separate account can take the shared mutation queue while this one waits.
      const other = await createManager({ accountId: "independent" });
      await other.stop();
      expect(store.lookup(key)).toEqual(row);
    } finally {
      created.resolve();
      await Promise.allSettled([binding, replacement]);
    }
    const provider = await replacement;
    assert(provider);
    await expect(binding).resolves.toMatchObject({ targetSessionKey, maxAgeMs: 0 });
    expect(store.lookup(key)).toMatchObject({
      targetSessionKey,
      webhookId: webhook.id,
      maxAgeMs: 0,
    });
    expect(provider.getByThreadId(THREAD)).toEqual(store.lookup(key));
    expect(provider.getMaxAgeMs()).toBe(3_600_000);
    await provider.stop();
  } finally {
    created.resolve();
    await Promise.allSettled([binding, auxiliary.stop()]);
  }
}

it("hands off inherited expiry behind a rebind already creating its webhook", async () => {
  await resetThreadBindingsForTests();
  // A manager restart reloads saved webhooks. Keep this one out of later bindings.
  await withOpenClawTestState({ label: "discord-binding-handoff" }, async () => {
    try {
      await checkInheritedExpiryHandoff();
    } finally {
      await resetThreadBindingsForTests();
      resetPluginStateStoreForTests();
    }
  });
});

it("drains native create without blocking another account's mutations or shutdown", async () => {
  const independent = await createManager({ accountId: "independent", token: undefined });
  const independentThread = "444444444444444444";
  const target = {
    threadId: THREAD,
    channelId: PARENT,
    targetKind: "subagent" as const,
    targetSessionKey: "agent:main:subagent:drained",
    agentId: "main",
  };
  await independent.bindTarget({
    ...target,
    threadId: independentThread,
    targetSessionKey: "agent:main:subagent:independent",
    webhookId: "synthetic-independent-webhook",
    webhookToken: "synthetic-independent-token",
  });
  const entered = createDeferred<void>();
  const created = createDeferred<void>();
  fixture.post.mockImplementationOnce(async () => {
    entered.resolve();
    await created.promise;
    return webhook;
  });
  const binding = manager.bindTarget(target);
  await waitForWebhookStart(entered.promise, binding);
  const unbound = vi.fn((removed: ThreadBindingRecord[]) => removed);
  const stopped = vi.fn<() => void>();
  const touched = vi.fn<() => void>();
  const touchFailed = vi.fn<(error: unknown) => void>();
  const independentStopped = vi.fn<() => void>();
  const unbinding = unbindThreadBindingsBySessionKeyAsync({
    accountId: "default",
    targetSessionKey: target.targetSessionKey,
    sendFarewell: false,
  }).then(unbound);
  const stopping = manager.stop().then(stopped);
  const touchAt = Date.now() + 1000;
  const touching = independent
    .touchThread({ threadId: independentThread, at: touchAt, persist: false })
    .then(touched, touchFailed);
  const independentStopping = independent.stop().then(independentStopped);
  try {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect([stopped.mock.calls, unbound.mock.calls, touchFailed.mock.calls]).toEqual([[], [], []]);
    await expect(manager.touchThread({ threadId: THREAD })).rejects.toThrow("stopping");
    expect(touched).toHaveBeenCalledOnce();
    expect(independentStopped).toHaveBeenCalledOnce();
    expect(independent.getByThreadId(independentThread)?.lastActivityAt).toBe(touchAt);
    expect(manager.getByThreadId(THREAD)).toBeUndefined();
  } finally {
    created.resolve();
    await Promise.allSettled([binding, unbinding, stopping, touching, independentStopping]);
  }
  await expect(binding).resolves.toMatchObject({ targetSessionKey: target.targetSessionKey });
  await expect(unbinding).resolves.toHaveLength(1);
  expect(manager.getByThreadId(THREAD)).toBeUndefined();
  expect(fixture.post).toHaveBeenCalledOnce();
});
