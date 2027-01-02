import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  resolveThreadBindingLifecycle,
  unregisterSessionBindingAdapter,
} from "openclaw/plugin-sdk/conversation-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveNonNegativeIntegerOption } from "openclaw/plugin-sdk/number-runtime";
import { normalizeAccountId } from "openclaw/plugin-sdk/routing";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { runQueuedStoreWrite } from "openclaw/plugin-sdk/sqlite-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  createAccountScopedBindingAdapterV2,
  registerSessionBindingAdapterV2,
  resolveThreadBindingTargetKind,
  warnPluginSdkDeprecation,
} from "openclaw/plugin-sdk/thread-bindings-session-runtime";
import { getTelegramRuntime } from "./runtime.js";
import type { TelegramRuntime } from "./runtime.types.js";
import { loadTelegramSendModule } from "./send-runtime.js";
import {
  loadBindingsFromStore,
  persistBindingMutation,
  updateStoredBindingSync,
} from "./thread-bindings-persistence.js";
import { reconcileTelegramAcpBindingsOnStartup } from "./thread-bindings-reconcile.js";
import {
  fromSessionBindingInput,
  resolveBindingKey,
  summarizeLifecycleForLog,
  toSessionBindingRecord,
} from "./thread-bindings-session.js";
import {
  captureBindingMutation,
  finishBindingMutationScope,
  getManagerControllers,
  pendingBindingValue,
  getThreadBindingsState,
  listBindingsForAccount,
  type TelegramThreadBindingOwnerParams,
} from "./thread-bindings-state.js";
import {
  normalizeMetadataForStore,
  type TelegramThreadBindingManager,
  type TelegramThreadBindingRecord,
} from "./thread-bindings-store.js";
import { resolveTelegramToken } from "./token.js";
import { buildTelegramConversationId } from "./topic-conversation.js";

const DEFAULT_THREAD_BINDING_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const DEFAULT_THREAD_BINDING_MAX_AGE_MS = 0;
const THREAD_BINDINGS_SWEEP_INTERVAL_MS = 60_000;
type TelegramThreadBindingManagerParams = {
  cfg: OpenClawConfig;
  accountId?: string;
  persist?: boolean;
  idleTimeoutMs?: number;
  maxAgeMs?: number;
  enableSweeper?: boolean;
  prepareAcpSession?: Parameters<typeof reconcileTelegramAcpBindingsOnStartup>[0]["prepareSession"];
};

export type TelegramThreadBindingLease = {
  manager: TelegramThreadBindingManager;
  stop: () => Promise<void>;
};

export async function createTelegramThreadBindingManager(
  params: TelegramThreadBindingManagerParams,
): Promise<TelegramThreadBindingManager> {
  const accountId = normalizeAccountId(params.accountId);
  const prepared = { ...params };
  return await queueBindingWork(accountId, () =>
    initializeThreadBindingManager(prepared, accountId),
  );
}

export async function acquireTelegramThreadBindingManager(
  params: TelegramThreadBindingManagerParams,
): Promise<TelegramThreadBindingLease> {
  const accountId = normalizeAccountId(params.accountId);
  const prepared = { ...params };
  const owner = Symbol("telegram-thread-binding-owner");
  const ownerParams: TelegramThreadBindingOwnerParams = {
    cfg: prepared.cfg,
    idleTimeoutMs: prepared.idleTimeoutMs,
    maxAgeMs: prepared.maxAgeMs,
  };
  const manager = await queueBindingWork(accountId, async () => {
    const existing = getThreadBindingsState().managersByAccountId.get(accountId);
    const active = existing ?? (await initializeThreadBindingManager(prepared, accountId));
    const controller = getManagerControllers().get(active);
    controller?.owners.set(owner, ownerParams);
    if (existing && controller) {
      controller.updateParams(ownerParams);
      controller.promoteAdapter();
    }
    return active;
  });
  let releasing: Promise<void> | undefined;
  return {
    manager,
    stop: () => {
      if (releasing) {
        return releasing;
      }
      releasing = queueBindingWork(accountId, async () => {
        const controller = getManagerControllers().get(manager);
        if (!controller) {
          return;
        }
        controller.owners.delete(owner);
        if (controller.owners.size === 0) {
          controller.retireNow();
          return;
        }
        const latestOwnerParams = [...controller.owners.values()].at(-1);
        if (latestOwnerParams) {
          controller.updateParams(latestOwnerParams);
        }
      });
      return releasing;
    },
  };
}

function queueBindingWork<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
  return runQueuedStoreWrite({
    queues: getThreadBindingsState().queues,
    storePath: accountId,
    label: "telegram thread bindings",
    fn,
  });
}

async function initializeThreadBindingManager(
  params: TelegramThreadBindingManagerParams,
  accountId: string,
): Promise<TelegramThreadBindingManager> {
  const existing = getThreadBindingsState().managersByAccountId.get(accountId);
  if (existing) {
    return existing;
  }

  const runtime = getTelegramRuntime();
  const persist = params.persist ?? true;
  let cfg = params.cfg;
  let idleTimeoutMs = resolveNonNegativeIntegerOption(
    params.idleTimeoutMs,
    DEFAULT_THREAD_BINDING_IDLE_TIMEOUT_MS,
  );
  let maxAgeMs = resolveNonNegativeIntegerOption(
    params.maxAgeMs,
    DEFAULT_THREAD_BINDING_MAX_AGE_MS,
  );

  for (const entry of await loadBindingsFromStore(runtime, accountId)) {
    const key = resolveBindingKey(entry);
    getThreadBindingsState().bindingsByAccountConversation.set(key, {
      ...entry,
      accountId,
    });
  }

  await reconcileTelegramAcpBindingsOnStartup({
    runtime,
    accountId,
    persist,
    prepareSession: params.prepareAcpSession,
  });

  let sweepTimer: NodeJS.Timeout | null = null;
  let stopping: Promise<void> | undefined;
  let retired = false;
  const assertManagerCurrent = () => {
    if (getThreadBindingsState().managersByAccountId.get(accountId) !== manager) {
      throw new Error(`Telegram thread binding manager retired (${accountId})`);
    }
  };
  const mutate = <T>(fn: () => Promise<T>): Promise<T> => {
    if (stopping || retired) {
      return Promise.reject(new Error(`Telegram thread binding manager stopping (${accountId})`));
    }
    return queueBindingWork(accountId, async () => {
      assertManagerCurrent();
      try {
        return await fn();
      } finally {
        finishBindingMutationScope(manager);
      }
    });
  };

  const captureConversationMutation = (raw: string) => {
    const conversationId = normalizeOptionalString(raw);
    return conversationId ? captureBindingMutation(manager, runtime, conversationId) : undefined;
  };

  const manager: TelegramThreadBindingManager = {
    accountId,
    shouldPersistMutations: () => persist,
    getIdleTimeoutMs: () => idleTimeoutMs,
    getMaxAgeMs: () => maxAgeMs,
    getByConversationId: (conversationIdRaw) => {
      const conversationId = normalizeOptionalString(conversationIdRaw);
      if (!conversationId) {
        return undefined;
      }
      return getThreadBindingsState().bindingsByAccountConversation.get(
        resolveBindingKey({
          accountId,
          conversationId,
        }),
      );
    },
    listBySessionKey: (targetSessionKeyRaw) => {
      const targetSessionKey = targetSessionKeyRaw.trim();
      if (!targetSessionKey) {
        return [];
      }
      return listBindingsForAccount(accountId).filter(
        (entry) => entry.targetSessionKey === targetSessionKey,
      );
    },
    listBindings: () => listBindingsForAccount(accountId),
    touchConversation: (conversationIdRaw, at) => {
      const activityAt = at ?? Date.now();
      return mutate(async () => {
        const mutation = captureConversationMutation(conversationIdRaw);
        if (!mutation?.previous) {
          return null;
        }
        const existingLocal = mutation.previous;
        const requestedActivityAt = resolveNonNegativeIntegerOption(activityAt, Date.now());
        const nextRecord: TelegramThreadBindingRecord = {
          ...existingLocal,
          lastActivityAt:
            at === undefined
              ? Math.max(existingLocal.lastActivityAt, requestedActivityAt)
              : requestedActivityAt,
        };
        await mutation.commit(nextRecord, { reason: "touch" });
        return nextRecord;
      });
    },
    unbindConversation: ({ conversationId: conversationIdRaw, throwOnPersistError }) =>
      mutate(async () => {
        const mutation = captureConversationMutation(conversationIdRaw);
        if (!mutation?.previous) {
          return null;
        }
        const removed = mutation.previous;
        await mutation.commit(removed, {
          remove: true,
          reason: "unbind-conversation",
          throwOnError: throwOnPersistError,
        });
        return removed;
      }),
    unbindBySessionKey: ({ targetSessionKey: targetSessionKeyRaw, throwOnPersistError }) =>
      mutate(() =>
        updateTelegramBindingsBySessionKey({
          manager,
          runtime,
          targetSessionKey: targetSessionKeyRaw,
          mutationOptions: {
            remove: true,
            reason: "unbind-session",
            throwOnError: throwOnPersistError,
          },
        }),
      ),
    updateBySessionKey: (targetSessionKey, update) =>
      mutate(() =>
        updateTelegramBindingsBySessionKey({
          manager,
          runtime,
          targetSessionKey,
          update,
          mutationOptions: { reason: "session-lifecycle-update" },
        }),
      ),
    updateConversationSync: (conversationIdRaw, update) => {
      warnPluginSdkDeprecation({
        family: "conversation-bindings",
        method: "TelegramThreadBindingManager.updateConversationSync",
        replacement: "TelegramThreadBindingManager.touchConversation or updateBySessionKey",
      });
      if (stopping || retired) {
        return null;
      }
      assertManagerCurrent();
      const binding = manager.getByConversationId(conversationIdRaw);
      if (!binding) {
        return null;
      }
      const next = updateStoredBindingSync({
        runtime,
        binding,
        persist,
        update,
        pendingValueJson: pendingBindingValue(manager, binding.conversationId),
      });
      if (next === undefined) {
        return null;
      }
      const key = resolveBindingKey(binding);
      if (next) {
        getThreadBindingsState().bindingsByAccountConversation.set(key, next);
      } else {
        getThreadBindingsState().bindingsByAccountConversation.delete(key);
      }
      return next;
    },
    stop: () => {
      if (stopping) {
        return stopping;
      }
      if (retired) {
        stopping = Promise.resolve();
        return stopping;
      }
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      stopping = queueBindingWork(accountId, async () => {
        retireNow();
      });
      return stopping;
    },
  };

  const projectSessionBinding = (record: TelegramThreadBindingRecord) =>
    toSessionBindingRecord(record, { idleTimeoutMs, maxAgeMs });
  const sessionBindingAdapter = createAccountScopedBindingAdapterV2({
    assertCurrent: assertManagerCurrent,
    channel: "telegram",
    accountId,
    capabilities: {
      placements: ["current", "child"],
    },
    bind: (input) => {
      const prepared = {
        ...input,
        conversation: { ...input.conversation },
        metadata: normalizeMetadataForStore(input.metadata) ?? {},
      };
      return mutate(async () => {
        const assertCurrent = prepared.assertCurrent;
        if (prepared.conversation.channel !== "telegram") {
          return null;
        }
        const targetSessionKey = prepared.targetSessionKey.trim();
        if (!targetSessionKey) {
          return null;
        }
        const placement = prepared.placement === "child" ? "child" : "current";
        const metadata = { ...prepared.metadata };
        const existingBinding =
          placement === "current"
            ? manager.getByConversationId(prepared.conversation.conversationId)
            : undefined;
        const previous =
          existingBinding?.targetSessionKey === targetSessionKey &&
          (existingBinding.targetKind === "subagent") === (prepared.targetKind === "subagent")
            ? existingBinding
            : undefined;
        const targetKind = await resolveThreadBindingTargetKind({
          cfg,
          targetSessionKey,
          targetKind: prepared.targetKind,
          metadata: { ...previous?.metadata, ...metadata },
          agentId: normalizeOptionalString(metadata.agentId) ?? previous?.agentId,
          channel: "Telegram",
          assertCurrent: () => {
            assertManagerCurrent();
            assertCurrent?.();
          },
        });
        assertManagerCurrent();
        assertCurrent?.();
        let conversationId: string | undefined;
        let nativeTopicCreated = false;

        if (placement === "child") {
          const rawConversationId = prepared.conversation.conversationId?.trim() ?? "";
          const rawParent = prepared.conversation.parentConversationId?.trim() ?? "";
          const chatId = rawParent || rawConversationId;
          if (!chatId) {
            logVerbose(
              `telegram: child bind failed: could not resolve group chat ID from conversationId=${rawConversationId}`,
            );
            return null;
          }
          if (!chatId.startsWith("-")) {
            logVerbose(
              `telegram: child bind failed: conversationId "${chatId}" looks like a bare topic ID, not a group chat ID (expected to start with "-"). Provide a full chatId:topic:topicId conversationId or set parentConversationId to the group chat ID.`,
            );
            return null;
          }
          const threadName =
            (normalizeOptionalString(metadata.threadName) ?? "") ||
            (normalizeOptionalString(metadata.label) ?? "") ||
            `Agent: ${targetSessionKey.split(":").pop()}`;
          try {
            const tokenResolution = resolveTelegramToken(cfg, { accountId });
            if (!tokenResolution.token) {
              return null;
            }
            const { createForumTopicTelegram } = await loadTelegramSendModule();
            const result = await createForumTopicTelegram(chatId, threadName, {
              cfg,
              token: tokenResolution.token,
              accountId,
              ...(assertCurrent ? { assertPlatformSendAuthorized: assertCurrent } : {}),
            });
            conversationId = buildTelegramConversationId({
              chatId: result.chatId,
              thread: { scope: "forum", id: result.topicId },
            });
            nativeTopicCreated = true;
          } catch (err) {
            logVerbose(
              `telegram: child thread-binding failed for ${chatId}: ${formatErrorMessage(err)}`,
            );
            return null;
          }
        } else {
          conversationId = normalizeOptionalString(prepared.conversation.conversationId);
        }

        if (!conversationId) {
          return null;
        }
        const mutation = captureBindingMutation(manager, runtime, conversationId);
        const record = fromSessionBindingInput({
          accountId,
          existing: mutation.previous,
          input: {
            targetSessionKey,
            targetKind,
            conversationId,
            metadata,
          },
        });
        if (!nativeTopicCreated) {
          assertCurrent?.();
        }
        mutation.prepare(record);
        const committed =
          manager.shouldPersistMutations() &&
          (await persistBindingMutation({
            runtime,
            accountId,
            persist: true,
            binding: record,
            reason: "bind",
            throwOnError: true,
            assertCurrent: () => {
              mutation.assertCurrent();
              if (!nativeTopicCreated) {
                assertCurrent?.();
              }
            },
          }));
        mutation.publish(record, committed);
        logVerbose(
          `telegram: bound conversation ${conversationId} -> ${targetSessionKey} (${summarizeLifecycleForLog(
            record,
            {
              idleTimeoutMs,
              maxAgeMs,
            },
          )})`,
        );
        return projectSessionBinding(record);
      });
    },
    project: projectSessionBinding,
    listBySessionKeyAsync: async (key) => manager.listBySessionKey(key),
    getByConversationAsync: async (ref) => manager.getByConversationId(ref.conversationId),
    inspectByConversationAsync: async (ref) => manager.getByConversationId(ref.conversationId),
    inspectByConversations: (refs) => {
      const records = refs.map((ref) => manager.getByConversationId(ref.conversationId));
      return {
        records,
        assertCurrent: () => {
          assertManagerCurrent();
          if (
            refs.some(
              (ref, index) => manager.getByConversationId(ref.conversationId) !== records[index],
            )
          ) {
            throw new Error("Telegram thread binding selection changed");
          }
        },
      };
    },
    listBySessionKey: manager.listBySessionKey,
    getByConversation: (ref) => manager.getByConversationId(ref.conversationId),
    touchConversation: (conversationId, at) => {
      const lastActivityAt = resolveNonNegativeIntegerOption(at, Date.now());
      manager.updateConversationSync(conversationId, (current) => ({ ...current, lastActivityAt }));
    },
    touchConversationAsync: manager.touchConversation,
    unbindConversation: (conversationId, reason) =>
      manager.unbindConversation({
        conversationId,
        reason,
        sendFarewell: false,
        throwOnPersistError: true,
      }),
    unbindBySessionKey: (targetSessionKey, reason) =>
      manager.unbindBySessionKey({
        targetSessionKey,
        reason,
        sendFarewell: false,
        throwOnPersistError: true,
      }),
  });

  const retireNow = () => {
    if (retired) {
      return;
    }
    retired = true;
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    unregisterSessionBindingAdapter({
      channel: "telegram",
      accountId,
      adapter: sessionBindingAdapter,
    });
    const state = getThreadBindingsState();
    const existingManager = state.managersByAccountId.get(accountId);
    if (existingManager === manager) {
      state.managersByAccountId.delete(accountId);
      for (const binding of listBindingsForAccount(accountId)) {
        state.bindingsByAccountConversation.delete(
          resolveBindingKey({ accountId, conversationId: binding.conversationId }),
        );
      }
    }
    getManagerControllers().delete(manager);
  };

  registerSessionBindingAdapterV2(sessionBindingAdapter);

  const sweeperEnabled = params.enableSweeper !== false;
  if (sweeperEnabled) {
    let sweeping = false;
    sweepTimer = setInterval(() => {
      if (sweeping) {
        return;
      }
      sweeping = true;
      void mutate(async () => {
        const now = Date.now();
        for (const candidate of listBindingsForAccount(accountId)) {
          const mutation = captureBindingMutation(manager, runtime, candidate.conversationId);
          const record = mutation.previous;
          if (!record) {
            continue;
          }
          const { expiresAt, reason } = resolveThreadBindingLifecycle({
            record,
            defaultIdleTimeoutMs: idleTimeoutMs,
            defaultMaxAgeMs: maxAgeMs,
          });
          if (expiresAt === undefined || now < expiresAt) {
            continue;
          }
          await mutation.commit(record, {
            remove: true,
            reason: reason ?? "expired",
          });
        }
      })
        .catch((error: unknown) => {
          logVerbose(`telegram thread bindings sweep failed (${accountId}): ${String(error)}`);
        })
        .finally(() => {
          sweeping = false;
        });
    }, THREAD_BINDINGS_SWEEP_INTERVAL_MS);
    sweepTimer.unref?.();
  }

  getManagerControllers().set(manager, {
    owners: new Map<symbol, TelegramThreadBindingOwnerParams>(),
    promoteAdapter: () => {
      if (retired || stopping) {
        return;
      }
      unregisterSessionBindingAdapter({
        channel: "telegram",
        accountId,
        adapter: sessionBindingAdapter,
      });
      registerSessionBindingAdapterV2(sessionBindingAdapter);
    },
    updateParams: (next) => {
      cfg = next.cfg;
      idleTimeoutMs = resolveNonNegativeIntegerOption(
        next.idleTimeoutMs,
        DEFAULT_THREAD_BINDING_IDLE_TIMEOUT_MS,
      );
      maxAgeMs = resolveNonNegativeIntegerOption(next.maxAgeMs, DEFAULT_THREAD_BINDING_MAX_AGE_MS);
    },
    retireNow,
  });
  getThreadBindingsState().managersByAccountId.set(accountId, manager);
  return manager;
}

export function getTelegramThreadBindingManager(
  accountId?: string,
): TelegramThreadBindingManager | null {
  return getThreadBindingsState().managersByAccountId.get(normalizeAccountId(accountId)) ?? null;
}

async function updateTelegramBindingsBySessionKey(params: {
  manager: TelegramThreadBindingManager;
  runtime: TelegramRuntime;
  targetSessionKey: string;
  update?: (entry: TelegramThreadBindingRecord, now: number) => TelegramThreadBindingRecord;
  mutationOptions: { reason: string; remove?: boolean; throwOnError?: boolean };
}): Promise<TelegramThreadBindingRecord[]> {
  const targetSessionKey = params.targetSessionKey.trim();
  if (!targetSessionKey) {
    return [];
  }
  const now = params.update ? Date.now() : 0;
  const updated: TelegramThreadBindingRecord[] = [];
  const candidates = params.update
    ? params.manager.listBySessionKey(targetSessionKey)
    : listBindingsForAccount(params.manager.accountId);
  for (const entry of candidates) {
    if (!params.update && entry.targetSessionKey !== targetSessionKey) {
      continue;
    }
    const mutation = captureBindingMutation(params.manager, params.runtime, entry.conversationId);
    const current = mutation.previous;
    if (!current || current.targetSessionKey !== targetSessionKey) {
      continue;
    }
    const next = params.update ? params.update(current, now) : current;
    await mutation.commit(next, params.mutationOptions);
    updated.push(next);
  }
  return updated;
}

type TelegramThreadBindingLifecycleField = "idleTimeoutMs" | "maxAgeMs";
type TelegramThreadBindingLifecycleParams<Field extends TelegramThreadBindingLifecycleField> = {
  targetSessionKey: string;
  accountId?: string;
} & Record<Field, number>;

function createAsyncLifecycleSetter<Field extends TelegramThreadBindingLifecycleField>(
  field: Field,
) {
  return async (
    params: TelegramThreadBindingLifecycleParams<Field>,
  ): Promise<TelegramThreadBindingRecord[]> => {
    const manager = getTelegramThreadBindingManager(params.accountId);
    if (!manager) {
      return [];
    }
    const value = resolveNonNegativeIntegerOption(params[field], 0);
    return manager.updateBySessionKey(params.targetSessionKey, (entry, now) => ({
      ...entry,
      [field]: value,
      lastActivityAt: now,
    }));
  };
}

export const setTelegramThreadBindingIdleTimeoutBySessionKeyAsync =
  createAsyncLifecycleSetter("idleTimeoutMs");
export const setTelegramThreadBindingMaxAgeBySessionKeyAsync =
  createAsyncLifecycleSetter("maxAgeMs");

function createSyncLifecycleSetter<Field extends TelegramThreadBindingLifecycleField>(
  field: Field,
) {
  return (params: TelegramThreadBindingLifecycleParams<Field>): TelegramThreadBindingRecord[] => {
    const method =
      field === "idleTimeoutMs"
        ? "setTelegramThreadBindingIdleTimeoutBySessionKey"
        : "setTelegramThreadBindingMaxAgeBySessionKey";
    warnPluginSdkDeprecation({
      family: "conversation-bindings",
      method,
      replacement: `${method}Async`,
    });
    const value = resolveNonNegativeIntegerOption(params[field], 0);
    const prepared = { ...params };
    const manager = getTelegramThreadBindingManager(prepared.accountId);
    if (!manager) {
      return [];
    }
    const targetSessionKey = prepared.targetSessionKey.trim();
    const now = Date.now();
    const updated: TelegramThreadBindingRecord[] = [];
    for (const entry of manager.listBySessionKey(targetSessionKey)) {
      const next = manager.updateConversationSync(entry.conversationId, (current) =>
        current.targetSessionKey === targetSessionKey
          ? { ...current, [field]: value, lastActivityAt: now }
          : undefined,
      );
      if (next?.targetSessionKey === targetSessionKey) {
        updated.push(next);
      }
    }
    return updated;
  };
}

/** @deprecated Use setTelegramThreadBindingIdleTimeoutBySessionKeyAsync; removal is pending until published plugins have migrated. */
export const setTelegramThreadBindingIdleTimeoutBySessionKey =
  createSyncLifecycleSetter("idleTimeoutMs");

/** @deprecated Use setTelegramThreadBindingMaxAgeBySessionKeyAsync; removal is pending until published plugins have migrated. */
export const setTelegramThreadBindingMaxAgeBySessionKey = createSyncLifecycleSetter("maxAgeMs");
