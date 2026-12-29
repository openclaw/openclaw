import { normalizeAccountId } from "openclaw/plugin-sdk/routing";
import type { OpenClawConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { assertSessionBindingAdapterSelected } from "openclaw/plugin-sdk/thread-bindings-runtime";
import {
  createAccountScopedBindingAdapterV2,
  projectThreadBindingRecord,
  resolveThreadBindingTargetKind,
  registerSessionBindingAdapterV2,
  unregisterSessionBindingAdapter,
  warnPluginSdkDeprecation,
  type SessionBindingAdapterV2,
  type SessionBindingRecord,
} from "openclaw/plugin-sdk/thread-bindings-session-runtime";
import {
  normalizeDiscordBindingChannelId,
  resolveChannelIdForBinding,
} from "./thread-bindings.discord-api.js";
import { snapshotThreadBindingMetadata } from "./thread-bindings.persistence.js";
import {
  resolveBindingRecordKey,
  resolvePreparedThreadBindingLifecycle,
} from "./thread-bindings.state.js";
import {
  DEFAULT_THREAD_BINDING_IDLE_TIMEOUT_MS,
  DEFAULT_THREAD_BINDING_MAX_AGE_MS,
  type ThreadBindingManager,
  type ThreadBindingRecord,
} from "./thread-bindings.types.js";

export function createThreadBindingSessionAdapter(params: {
  accountId: string;
  manager: ThreadBindingManager;
  defaults: { idleTimeoutMs: number; maxAgeMs: number };
  resolveCurrentCfg: () => OpenClawConfig;
  resolveCurrentToken: () => string | undefined;
  assertCurrent: () => void;
  abortSignal?: AbortSignal;
}): SessionBindingAdapterV2 {
  const scope = { channel: "discord", accountId: params.accountId };
  const assertCurrent = () => {
    assertSessionBindingAdapterSelected(scope, adapter);
    params.assertCurrent();
  };
  // Shutdown can wait for voice cleanup. The selected adapter still serves
  // session-wide reads, but the retiring provider cannot start another write.
  const assertWritable = () => {
    assertCurrent();
    params.abortSignal?.throwIfAborted();
  };
  const serializeBinding = (record: ThreadBindingRecord): SessionBindingRecord => {
    const defaults = params.defaults;
    const bindingId = resolveBindingRecordKey(record) ?? `${record.accountId}:${record.threadId}`;
    const lifecycle = resolvePreparedThreadBindingLifecycle({ record, ...defaults });
    return projectThreadBindingRecord(record, {
      conversation: {
        channel: "discord",
        conversationId: record.threadId,
        parentConversationId: record.channelId,
      },
      bindingId,
      targetKind: record.targetKind === "subagent" ? "subagent" : "session",
      lifecycle,
      metadata: (lifecycleMetadata) => ({
        ...lifecycleMetadata,
        webhookId: record.webhookId,
        webhookToken: record.webhookToken,
        ...record.metadata,
      }),
    });
  };

  const adapter: SessionBindingAdapterV2 = createAccountScopedBindingAdapterV2({
    assertCurrent,
    ...scope,
    capabilities: {
      placements: ["current", "child"],
    },
    bind: async (input) => {
      const assertBindingCurrent = () => {
        assertWritable();
        input.assertCurrent?.();
      };
      assertBindingCurrent();
      if (input.conversation.channel !== "discord") {
        return null;
      }
      const targetSessionKey = input.targetSessionKey.trim();
      if (!targetSessionKey) {
        return null;
      }
      const conversationId = normalizeOptionalString(input.conversation.conversationId) ?? "";
      const createThread = input.placement === "child";
      const metadata = snapshotThreadBindingMetadata(input) ?? {};
      const existing = createThread ? undefined : params.manager.getByThreadId(conversationId);
      const previous =
        existing?.targetSessionKey === targetSessionKey &&
        (existing.targetKind === "subagent") === (input.targetKind === "subagent")
          ? existing
          : undefined;
      const targetKind = await resolveThreadBindingTargetKind({
        cfg: params.resolveCurrentCfg(),
        targetSessionKey,
        targetKind: input.targetKind,
        metadata: { ...previous?.metadata, ...metadata },
        agentId: normalizeOptionalString(metadata.agentId) ?? previous?.agentId,
        channel: "Discord",
        assertCurrent: assertBindingCurrent,
      });
      assertBindingCurrent();
      const threadId = createThread ? undefined : conversationId || undefined;
      let channelId: string | undefined;

      if (createThread) {
        channelId =
          normalizeDiscordBindingChannelId(input.conversation.parentConversationId) ?? undefined;
        if (!channelId && conversationId) {
          channelId =
            (await resolveChannelIdForBinding({
              cfg: params.resolveCurrentCfg(),
              accountId: params.accountId,
              token: params.resolveCurrentToken(),
              threadId: conversationId,
            })) ?? undefined;
        }
      }

      const bound = await params.manager.bindTarget({
        threadId,
        channelId,
        createThread,
        threadName: normalizeOptionalString(metadata.threadName),
        targetKind,
        targetSessionKey,
        agentId: normalizeOptionalString(metadata.agentId),
        label: normalizeOptionalString(metadata.label),
        boundBy: normalizeOptionalString(metadata.boundBy),
        introText: normalizeOptionalString(metadata.introText),
        metadata,
        assertCurrent: assertBindingCurrent,
      });
      return bound ? serializeBinding(bound) : null;
    },
    project: serializeBinding,
    listBySessionKeyAsync: async (key) => params.manager.listBySessionKey(key),
    getByConversationAsync: async (ref) => params.manager.getByThreadId(ref.conversationId),
    inspectByConversationAsync: async (ref) => params.manager.getByThreadId(ref.conversationId),
    inspectByConversations: (refs) => {
      const records = refs.map((ref) => params.manager.getByThreadId(ref.conversationId));
      return {
        records,
        assertCurrent: () => {
          assertCurrent();
          if (
            refs.some(
              (ref, index) => params.manager.getByThreadId(ref.conversationId) !== records[index],
            )
          ) {
            throw new Error("Discord thread binding selection changed");
          }
        },
      };
    },
    listBySessionKey: params.manager.listBySessionKey,
    getByConversation: (ref) => params.manager.getByThreadId(ref.conversationId),
    touchConversation: (threadId, at) =>
      params.manager.touchThreadSync({
        threadId,
        at,
        persist: true,
        assertCurrent: assertWritable,
      }),
    touchConversationAsync: (threadId, at) =>
      params.manager.touchThread({
        threadId,
        at,
        persist: true,
        assertCurrent: assertWritable,
      }),
    unbindConversation: (threadId, reason) =>
      params.manager.unbindThread({ threadId, reason, assertCurrent: assertWritable }),
    unbindBySessionKey: (targetSessionKey, reason) =>
      params.manager.unbindBySessionKey({
        targetSessionKey,
        reason,
        assertCurrent: assertWritable,
      }),
  });
  return adapter;
}

export function createNoopThreadBindingManager(accountIdRaw?: string): ThreadBindingManager {
  const accountId = normalizeAccountId(accountIdRaw);
  let stopped = false;
  const adapter: SessionBindingAdapterV2 = {
    version: 2,
    assertCurrent: () =>
      assertSessionBindingAdapterSelected({ channel: "discord", accountId }, adapter),
    channel: "discord",
    accountId,
    capabilities: { bindSupported: false, unbindSupported: false, placements: [] },
    touchAsync: async () => {},
    listBySessionAsync: async () => [],
    resolveByConversationAsync: async () => null,
    inspectByConversationAsync: async () => null,
    inspectByConversationsAsync: async (refs) => ({
      bindings: refs.map(() => null),
      assertCurrent: () => adapter.assertCurrent(),
    }),
    listBySession: () => [],
    resolveByConversation: () => null,
  };
  registerSessionBindingAdapterV2(adapter);
  return {
    accountId,
    isStopping: () => stopped,
    getIdleTimeoutMs: () => DEFAULT_THREAD_BINDING_IDLE_TIMEOUT_MS,
    getMaxAgeMs: () => DEFAULT_THREAD_BINDING_MAX_AGE_MS,
    getByThreadId: () => undefined,
    listBySessionKey: () => [],
    listBindings: () => [],
    touchThread: async () => null,
    touchThreadSync: () => {
      warnPluginSdkDeprecation({
        family: "conversation-bindings",
        method: "ThreadBindingManager.touchThreadSync",
        replacement: "ThreadBindingManager.touchThread",
      });
      return null;
    },
    bindTarget: async () => null,
    unbindThread: async () => null,
    unbindBySessionKey: async () => [],
    notifyUnbound: () => {},
    stop: async () => {
      stopped = true;
      unregisterSessionBindingAdapter({ channel: "discord", accountId, adapter });
    },
  };
}
