import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  resolveThreadBindingLifecycle,
  unregisterSessionBindingAdapter,
} from "openclaw/plugin-sdk/conversation-runtime";
import {
  formatErrorMessage,
  PlatformMessageNotDispatchedError,
} from "openclaw/plugin-sdk/error-runtime";
import { resolveNonNegativeIntegerOption } from "openclaw/plugin-sdk/number-runtime";
import { normalizeAccountId } from "openclaw/plugin-sdk/routing";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { createSubsystemLogger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { runQueuedStoreWrite } from "openclaw/plugin-sdk/sqlite-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  createAccountScopedBindingAdapterV2,
  registerSessionBindingAdapterV2,
  resolveThreadBindingTargetKind,
  warnPluginSdkDeprecation,
} from "openclaw/plugin-sdk/thread-bindings-session-runtime";
import { mergeTelegramAccountConfig } from "./account-config.js";
import { telegramTopicCreationBlock } from "./accounts.js";
import { telegramApiEndpointId } from "./api-root.js";
import { getTelegramRuntime } from "./runtime.js";
import type { TelegramRuntime } from "./runtime.types.js";
import { loadTelegramSendModule } from "./send-runtime.js";
import { isNumericTelegramChatId } from "./targets.js";
import {
  loadBindingsFromStore,
  lookupLegacyForumBinding,
  persistBindingMutation,
  removeStoredBindingIfUnchanged,
  selectStoredTelegramBindings,
  updateStoredBindingSync,
} from "./thread-bindings-persistence.js";
import { reconcileTelegramAcpBindingsOnStartup } from "./thread-bindings-reconcile.js";
import {
  fromSessionBindingInput,
  summarizeLifecycleForLog,
  toSessionBindingRecord,
} from "./thread-bindings-session.js";
import {
  captureBindingMutation,
  finishBindingMutationScope,
  pendingBindingValue,
  getThreadBindingsState,
  listBindingsForAccount,
  selectActiveTelegramBinding,
  withTopicBindingVisibility,
} from "./thread-bindings-state.js";
import {
  normalizeMetadataForStore,
  resolveStoredBindingKey,
  telegramBindingRevision,
  type TelegramThreadBindingManager,
  type TelegramThreadBindingRecord,
} from "./thread-bindings-store.js";
import {
  prepareTelegramBindingBot,
  resolveTelegramAccountBotId,
  resolveTelegramToken,
} from "./token.js";
import {
  buildTelegramConversationId,
  parseTelegramTopicConversation,
  telegramTargetForAccount,
} from "./topic-conversation.js";
import { telegramTopicDeletionKey } from "./topic-discovery-state.js";

const DEFAULT_THREAD_BINDING_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const DEFAULT_THREAD_BINDING_MAX_AGE_MS = 0;
const THREAD_BINDINGS_SWEEP_INTERVAL_MS = 60_000;
type TelegramThreadBindingManagerParams = {
  cfg: OpenClawConfig;
  explicitBotUserId?: number;
  accountId?: string;
  persist?: boolean;
  idleTimeoutMs?: number;
  maxAgeMs?: number;
  enableSweeper?: boolean;
  prepareAcpSession?: Parameters<typeof reconcileTelegramAcpBindingsOnStartup>[0]["prepareSession"];
};

class TelegramTopicCreationDisabledError extends PlatformMessageNotDispatchedError {
  constructor(message: string) {
    super(message, { cause: undefined, retryable: false });
  }
}

export async function createTelegramThreadBindingManager(
  params: TelegramThreadBindingManagerParams,
): Promise<TelegramThreadBindingManager> {
  const accountId = normalizeAccountId(params.accountId);
  const prepared = { ...params, readConfig: createRuntimeConfigReader(params.cfg) };
  return await queueBindingWork(accountId, () =>
    initializeThreadBindingManager(prepared, accountId),
  );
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
  params: TelegramThreadBindingManagerParams & { readConfig: () => OpenClawConfig },
  accountId: string,
): Promise<TelegramThreadBindingManager> {
  const existingManager = getThreadBindingsState().managersByAccountId.get(accountId);
  if (existingManager) {
    return existingManager;
  }

  const runtime = getTelegramRuntime();
  const persist = params.persist ?? true;
  const explicitOwner =
    params.explicitBotUserId !== undefined ? { botUserId: params.explicitBotUserId } : undefined;
  const currentBotUserId = () =>
    params.explicitBotUserId ?? resolveTelegramAccountBotId(params.cfg, accountId, "strict");
  const idleTimeoutMs = resolveNonNegativeIntegerOption(
    params.idleTimeoutMs,
    DEFAULT_THREAD_BINDING_IDLE_TIMEOUT_MS,
  );
  const maxAgeMs = resolveNonNegativeIntegerOption(
    params.maxAgeMs,
    DEFAULT_THREAD_BINDING_MAX_AGE_MS,
  );

  const apiRoot = mergeTelegramAccountConfig(params.cfg, accountId).apiRoot;
  const endpoint = telegramApiEndpointId(apiRoot);
  function bindingTopic(conversationId: string) {
    const address = telegramTargetForAccount(conversationId, accountId);
    const topic = address ? parseTelegramTopicConversation({ conversationId: address }) : null;
    const scope = topic?.thread.scope;
    if (scope === "forum" && topic && !isNumericTelegramChatId(topic.chatId)) {
      return { scope: "unresolved-forum" };
    }
    return { scope, chatId: topic?.chatId, threadId: topic?.thread.id };
  }

  function topicVisibility(
    topic: ReturnType<typeof bindingTopic> | undefined,
    botUserId?: number,
  ): TelegramThreadBindingRecord["topicVisibility"] {
    // A forum's receipt is shared. Never assign a saved private row to the bot
    // that happens to be configured when the account restarts.
    if (
      !topic?.chatId ||
      topic.threadId === undefined ||
      !(topic.scope === "forum" || (topic.scope === "dm" && botUserId))
    ) {
      return undefined;
    }
    return {
      key: telegramTopicDeletionKey(accountId, topic.chatId, topic.threadId, botUserId, apiRoot),
    };
  }

  const aliases: string[] = [];
  let foreign = 0;
  let unverifiedPrivate = 0;
  const restored = (await loadBindingsFromStore(runtime, accountId)).filter((entry) => {
    if (entry.topicEndpoint !== undefined && entry.topicEndpoint !== endpoint) {
      foreign++;
      return false;
    }
    const topic = bindingTopic(entry.conversationId);
    // Keep unowned rows for session teardown and deliberate rebind. Neither
    // the current bot nor its deletion history proves who owned the old topic.
    if (topic.scope === "dm" && (!entry.botUserId || !entry.topicEndpoint)) {
      entry.unverifiedPrivateTopic = true;
      unverifiedPrivate++;
      return true;
    }
    const visibility = topicVisibility(topic, entry.botUserId);
    if (visibility) {
      entry.topicVisibility = visibility;
    }
    // A reassigned username must not restore a binding in a different forum.
    if (topic.scope === "unresolved-forum") {
      aliases.push(entry.conversationId);
      return false;
    }
    return true;
  });
  if (aliases.length) {
    const examples = aliases.slice(0, 5).map((id) => id.slice(0, 96).replace(/[^\w:@.-]/g, "?"));
    createSubsystemLogger("telegram/bindings").warn(
      `Skipped ${aliases.length} saved username topic bindings for ${accountId} (${examples.join(", ")}). Verify each forum and bind the session again using the numeric Telegram forum ID and topic ID. The saved bindings are unchanged.`,
    );
  }
  if (unverifiedPrivate) {
    createSubsystemLogger("telegram/bindings").warn(
      `Skipped ${unverifiedPrivate} saved private topic bindings for ${accountId} without a bot or endpoint ID. Verify the bot, Bot API endpoint and topic, then bind the existing session again in the original integration.`,
    );
  }
  if (foreign) {
    createSubsystemLogger("telegram/bindings").warn(
      `Skipped ${foreign} saved topic bindings for ${accountId} on a different Bot API endpoint. Restore the original apiRoot and restart the account to use them.`,
    );
  }
  const unverified = new Set<string>();
  await withTopicBindingVisibility(
    runtime.state,
    restored,
    () => {
      for (const entry of restored) {
        const visibility = entry.topicVisibility;
        if (visibility && (visibility.deleted || unverified.has(visibility.key))) {
          continue;
        }
        // A token file can change without restarting the manager. Retain all bots
        // on this endpoint and select the current one at the point of use.
        getThreadBindingsState().bindingsByAccountConversation.set(
          resolveStoredBindingKey(entry),
          entry,
        );
      }
    },
    unverified,
  );
  if (unverified.size) {
    createSubsystemLogger("telegram/bindings").warn(
      `Skipped ${unverified.size} topics for ${accountId} because deletion records could not be read. Check local storage and restart the Telegram account to restore bindings.`,
    );
  }

  await reconcileTelegramAcpBindingsOnStartup({
    runtime,
    accountId,
    persist,
    prepareSession: params.prepareAcpSession,
  });

  let sweepTimer: NodeJS.Timeout | null = null;
  let stopping: Promise<void> | undefined;
  const assertManagerCurrent = () => {
    if (getThreadBindingsState().managersByAccountId.get(accountId) !== manager) {
      throw new Error(`Telegram thread binding manager retired (${accountId})`);
    }
  };
  const mutate = <T>(fn: () => Promise<T>): Promise<T> => {
    if (stopping) {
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

  function captureConversationMutation(raw: string, expected?: TelegramThreadBindingRecord) {
    const binding = expected ?? manager.getByConversationId(raw);
    return binding && binding.accountId === accountId && binding.conversationId === raw.trim()
      ? captureBindingMutation(manager, runtime, binding)
      : undefined;
  }

  function prepareLookup(owner = explicitOwner) {
    const readBot = prepareTelegramBindingBot(params.cfg, accountId, owner);
    const routes = getThreadBindingsState().bindingsByAccountConversation;
    return (raw: string) => {
      const conversationId = normalizeOptionalString(raw);
      if (!conversationId) {
        return undefined;
      }
      const address = { accountId, conversationId };
      const key = resolveStoredBindingKey(address);
      const { scope } = bindingTopic(conversationId);
      if (scope === "dm" && !routes.hasPrivateTopic(key)) {
        return undefined;
      }
      const botUserId = scope === "dm" ? readBot() : undefined;
      const exact =
        scope === "forum" || botUserId
          ? routes.get(resolveStoredBindingKey({ ...address, topicEndpoint: endpoint, botUserId }))
          : undefined;
      return selectActiveTelegramBinding(exact ?? routes.get(key), botUserId, endpoint);
    };
  }

  const activeBindings = () => listBindingsForAccount(accountId, params.cfg, explicitOwner);
  const manager: TelegramThreadBindingManager = {
    accountId,
    topicEndpoint: endpoint,
    currentBotUserId,
    shouldPersistMutations: () => persist,
    getIdleTimeoutMs: () => idleTimeoutMs,
    getMaxAgeMs: () => maxAgeMs,
    getByConversationId: (raw) => prepareLookup()(raw),
    listBySessionKey: (targetSessionKeyRaw) => {
      const targetSessionKey = targetSessionKeyRaw.trim();
      if (!targetSessionKey) {
        return [];
      }
      return activeBindings().filter((entry) => entry.targetSessionKey === targetSessionKey);
    },
    listBindings: activeBindings,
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
    unbindConversation: ({ conversationId: conversationIdRaw, expected, throwOnPersistError }) =>
      mutate(async () => {
        const mutation = captureConversationMutation(conversationIdRaw, expected);
        // A queued touch replaces the object without replacing the binding.
        if (
          !mutation?.previous ||
          (expected &&
            telegramBindingRevision(mutation.previous) !== telegramBindingRevision(expected))
        ) {
          return null;
        }
        const removed = mutation.previous;
        await mutation.commit(removed, {
          remove: true,
          reason: "unbind-conversation",
          onlyIfUnchanged: Boolean(expected),
          throwOnError: throwOnPersistError,
        });
        return removed;
      }),
    unbindBySessionKey: ({ targetSessionKey: targetSessionKeyRaw, throwOnPersistError, reason }) =>
      mutate(() =>
        updateTelegramBindingsBySessionKey({
          manager,
          runtime,
          targetSessionKey: targetSessionKeyRaw,
          retireHidden: reason === "session-reset" || reason === "session-delete",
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
      if (stopping) {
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
        pendingValueJson: pendingBindingValue(manager, binding),
      });
      if (next === undefined) {
        return null;
      }
      const key = resolveStoredBindingKey(binding);
      if (next) {
        if (binding.topicVisibility) {
          next.topicVisibility = binding.topicVisibility;
        }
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
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      stopping = queueBindingWork(accountId, async () => {
        unregisterSessionBindingAdapter({
          channel: "telegram",
          accountId,
          adapter: sessionBindingAdapter,
        });
        const state = getThreadBindingsState();
        if (state.managersByAccountId.get(accountId) === manager) {
          state.managersByAccountId.delete(accountId);
          for (const binding of listBindingsForAccount(accountId)) {
            state.bindingsByAccountConversation.delete(resolveStoredBindingKey(binding));
          }
        }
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
      const topic =
        prepared.placement !== "child" && prepared.conversation.channel === "telegram"
          ? bindingTopic(prepared.conversation.conversationId)
          : undefined;
      if (topic?.scope === "unresolved-forum") {
        throw new Error("Use the numeric Telegram forum ID to bind a topic.");
      }
      const privateTopic = topic?.scope === "dm";
      const botUserId = privateTopic ? currentBotUserId() : undefined;
      return mutate(async () => {
        const assertCurrent = () => {
          prepared.assertCurrent?.();
          if (prepared.placement === "child") {
            const blocked = telegramTopicCreationBlock({ cfg: params.readConfig(), accountId });
            if (blocked) {
              throw new TelegramTopicCreationDisabledError(blocked);
            }
          }
          if (privateTopic && (!botUserId || botUserId !== currentBotUserId())) {
            throw new Error(
              "Telegram bot unavailable or changed. Check the account and retry binding.",
            );
          }
        };
        if (prepared.conversation.channel !== "telegram") {
          return null;
        }
        const targetSessionKey = prepared.targetSessionKey.trim();
        if (!targetSessionKey) {
          return null;
        }
        const lookup = prepareLookup(botUserId ? { botUserId } : undefined);
        const placement = prepared.placement === "child" ? "child" : "current";
        assertCurrent();
        const { metadata } = prepared;
        const existingBinding =
          placement === "current" ? lookup(prepared.conversation.conversationId) : undefined;
        const previous =
          existingBinding?.targetSessionKey === targetSessionKey &&
          (existingBinding.targetKind === "subagent") === (prepared.targetKind === "subagent")
            ? existingBinding
            : undefined;
        const targetKind = await resolveThreadBindingTargetKind({
          cfg: params.cfg,
          targetSessionKey,
          targetKind: prepared.targetKind,
          metadata: { ...previous?.metadata, ...metadata },
          agentId: normalizeOptionalString(metadata.agentId) ?? previous?.agentId,
          channel: "Telegram",
          assertCurrent: () => {
            assertManagerCurrent();
            assertCurrent();
          },
        });
        assertManagerCurrent();
        assertCurrent();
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
            const tokenResolution = resolveTelegramToken(params.cfg, { accountId });
            if (!tokenResolution.token) {
              return null;
            }
            const { createForumTopicTelegram } = await loadTelegramSendModule();
            const result = await createForumTopicTelegram(chatId, threadName, {
              cfg: params.cfg,
              token: tokenResolution.token,
              accountId,
              assertPlatformSendAuthorized: assertCurrent,
            });
            conversationId = buildTelegramConversationId({
              chatId: result.chatId,
              thread: { scope: "forum", id: result.topicId },
            });
            nativeTopicCreated = true;
          } catch (err) {
            if (err instanceof TelegramTopicCreationDisabledError) {
              throw err;
            }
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
        const existing = nativeTopicCreated ? undefined : lookup(conversationId);
        const record = fromSessionBindingInput({
          accountId,
          existing,
          input: {
            targetSessionKey,
            targetKind,
            conversationId,
            metadata,
          },
        });
        if (botUserId) {
          record.botUserId = botUserId;
        }
        const visibility = topicVisibility(
          nativeTopicCreated ? bindingTopic(conversationId) : topic,
          botUserId,
        );
        if (visibility) {
          record.topicEndpoint = endpoint;
          record.topicVisibility = visibility;
        }
        const mutation = captureBindingMutation(manager, runtime, record);
        // Only retire an unverified private row on a deliberate rebind of
        // that same target. It must never supply metadata for the new route.
        const saved =
          existing ??
          (privateTopic
            ? getThreadBindingsState().bindingsByAccountConversation.get(
                resolveStoredBindingKey({ accountId, conversationId }),
              )
            : undefined);
        const legacy =
          record.topicEndpoint &&
          saved &&
          !saved.topicEndpoint &&
          (!saved.unverifiedPrivateTopic ||
            (saved.targetSessionKey === targetSessionKey &&
              saved.targetKind === targetKind &&
              (!saved.botUserId || saved.botUserId === botUserId)))
            ? captureBindingMutation(manager, runtime, saved)
            : undefined;
        const assertVisible = () => {
          if (visibility?.deleted) {
            throw new Error("This Telegram topic was deleted. Choose another topic.");
          }
        };
        await withTopicBindingVisibility(runtime.state, [record], async () => {
          const assertBindingCurrent = () => {
            mutation.assertCurrent();
            legacy?.assertCurrent();
            assertVisible();
            if (!nativeTopicCreated) {
              assertCurrent();
            }
          };
          assertBindingCurrent();
          // A receipt failure can keep a legacy forum out of the live inventory.
          // Consume its exact revision with the new binding so detach cannot revive it.
          const replaceLegacy =
            !existing && topic?.scope === "forum" && persist
              ? await lookupLegacyForumBinding(runtime, accountId, record.conversationId)
              : legacy?.previous;
          assertBindingCurrent();
          // A synchronous SDK touch can see the committed deletion before the worker
          // responds. Mark both keys pending so it cannot recreate the retired route.
          legacy?.prepare(null);
          mutation.prepare(record);
          const committed =
            manager.shouldPersistMutations() &&
            (await persistBindingMutation({
              runtime,
              accountId,
              persist: true,
              binding: record,
              replaceLegacy,
              reason: "bind",
              throwOnError: true,
              assertCurrent: assertBindingCurrent,
            }));
          legacy?.publish(null, committed);
          mutation.publish(record, committed);
        });
        assertVisible();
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
      const lookup = prepareLookup();
      const records = refs.map((ref) => lookup(ref.conversationId));
      return {
        records,
        assertCurrent: () => {
          assertManagerCurrent();
          const current = prepareLookup();
          if (refs.some((ref, index) => current(ref.conversationId) !== records[index])) {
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
          const mutation = captureBindingMutation(manager, runtime, candidate);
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

  getThreadBindingsState().managersByAccountId.set(accountId, manager);
  return manager;
}

async function topicBindingsAt(accountId: string, conversationId: string) {
  const matches = (binding: TelegramThreadBindingRecord) => {
    const address = telegramTargetForAccount(binding.conversationId, accountId);
    return (
      address !== undefined &&
      parseTelegramTopicConversation({ conversationId: address })?.canonicalConversationId ===
        conversationId
    );
  };
  const runtime = getTelegramRuntime();
  const manager = getTelegramThreadBindingManager(accountId);
  const stored = await selectStoredTelegramBindings(runtime, accountId, matches);
  const live = manager ? listBindingsForAccount(accountId).filter(matches) : [];
  return { runtime, manager, stored, live };
}

export function observeTelegramTopicBindings(
  accountId: string,
  conversationId: string,
  endpoint: string,
  botUserId?: number,
) {
  return queueBindingWork(accountId, async () => {
    const { stored, live } = await topicBindingsAt(accountId, conversationId);
    const owned = [...stored, ...live].filter(
      (binding) =>
        binding.topicEndpoint === endpoint && botUserId && binding.botUserId === botUserId,
    );
    return [...new Set(owned.map(telegramBindingRevision))];
  });
}

export async function unbindDeletedTelegramTopic(
  accountId: string,
  conversationId: string,
  endpoint: string,
  revisions?: string[],
) {
  const captured = revisions && new Set(revisions);
  const matches = (binding: TelegramThreadBindingRecord) =>
    binding.topicEndpoint === endpoint &&
    (!captured || captured.has(telegramBindingRevision(binding)));
  const active = await queueBindingWork(accountId, async () => {
    const { manager, runtime, stored, live } = await topicBindingsAt(accountId, conversationId);
    const selected = live.filter(matches);
    const owned = new Set(
      manager?.shouldPersistMutations() ? selected.map(telegramBindingRevision) : [],
    );
    for (const row of stored) {
      if (matches(row) && !owned.has(telegramBindingRevision(row))) {
        await removeStoredBindingIfUnchanged(runtime, row);
      }
    }
    // Pre-upgrade rows cannot prove which endpoint owns this address.
    const retainedBinding = [...live, ...stored].some(
      (row) =>
        row.topicEndpoint === undefined ||
        (captured !== undefined && row.topicEndpoint === endpoint && !row.botUserId),
    );
    return { manager, live: selected, retainedBinding };
  });
  for (const expected of active.live) {
    await active.manager?.unbindConversation({
      conversationId: expected.conversationId,
      expected,
      reason: "topic-deleted",
      sendFarewell: false,
      throwOnPersistError: true,
    });
  }
  return active.retainedBinding;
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
  retireHidden?: boolean;
  mutationOptions: { reason: string; remove?: boolean; throwOnError?: boolean };
}): Promise<TelegramThreadBindingRecord[]> {
  const targetSessionKey = params.targetSessionKey.trim();
  if (!targetSessionKey) {
    return [];
  }
  const now = params.update ? Date.now() : 0;
  const updated: TelegramThreadBindingRecord[] = [];
  // A session can end while its bot is inactive. Remove its bindings too, or
  // switching back revives a dead route. Timeout changes only affect the active bot.
  const candidates = params.retireHidden
    ? listBindingsForAccount(params.manager.accountId)
    : params.manager.listBySessionKey(targetSessionKey);
  for (const entry of candidates) {
    if (entry.targetSessionKey !== targetSessionKey) {
      continue;
    }
    const mutation = captureBindingMutation(params.manager, params.runtime, entry);
    const current = mutation.previous;
    if (!current || current.targetSessionKey !== targetSessionKey) {
      continue;
    }
    const next = params.update ? params.update(current, now) : current;
    await mutation.commit(next, params.mutationOptions);
    updated.push(next);
  }
  if (params.retireHidden && params.manager.shouldPersistMutations()) {
    // Reset and deletion end the target session even on a hidden endpoint.
    // A manual detach or timeout update stays on the current route.
    const hidden = await selectStoredTelegramBindings(
      params.runtime,
      params.manager.accountId,
      (entry) => entry.targetSessionKey === targetSessionKey,
    );
    for (const binding of hidden) {
      if (await removeStoredBindingIfUnchanged(params.runtime, binding)) {
        updated.push(binding);
      }
    }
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

/** @deprecated Use setTelegramThreadBindingIdleTimeoutBySessionKeyAsync; compatible through 2026-12-31, removed in the first January 2027 stable. */
export const setTelegramThreadBindingIdleTimeoutBySessionKey =
  createSyncLifecycleSetter("idleTimeoutMs");

/** @deprecated Use setTelegramThreadBindingMaxAgeBySessionKeyAsync; compatible through 2026-12-31, removed in the first January 2027 stable. */
export const setTelegramThreadBindingMaxAgeBySessionKey = createSyncLifecycleSetter("maxAgeMs");
