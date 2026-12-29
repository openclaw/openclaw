import { resolveSessionAgentIdStrict } from "openclaw/plugin-sdk/agent-scope-runtime";
import { isPluginOwnedSessionBindingRecord } from "openclaw/plugin-sdk/conversation-binding-runtime";
import {
  resolveThreadBindingFarewellText,
  resolveThreadBindingThreadName,
  unregisterSessionBindingAdapter,
} from "openclaw/plugin-sdk/conversation-runtime";
import { normalizeAccountId } from "openclaw/plugin-sdk/routing";
import {
  getRuntimeConfigSnapshot,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  normalizeOptionalString,
  normalizeOptionalStringifiedId,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { registerSessionBindingAdapterV2 } from "openclaw/plugin-sdk/thread-bindings-runtime";
import { warnPluginSdkDeprecation } from "openclaw/plugin-sdk/thread-bindings-session-runtime";
import { createDiscordRestClient } from "../client.js";
import { getChannel } from "../internal/discord.js";
import { getOptionalDiscordRuntime } from "../runtime.js";
import {
  createThreadForBinding,
  createWebhookForChannel,
  findReusableWebhook,
  isDiscordThreadGoneError,
  isThreadArchived,
  maybeSendBindingMessage,
  resolveChannelIdForBinding,
  summarizeDiscordError,
} from "./thread-bindings.discord-api.js";
import {
  commitBindingRecord,
  inheritsThreadBindingWindow,
  preserveThreadBindingWindows,
  updateBindingRecordSync,
  runThreadBindingMutation,
  runThreadBindingAccountOperation,
  drainThreadBindingAccountOperations,
  drainThreadBindingMutations,
  shouldPersistAnyBindingState,
  snapshotThreadBindingMetadata,
} from "./thread-bindings.persistence.js";
import { createThreadBindingSessionAdapter } from "./thread-bindings.session-adapter.js";
import {
  BINDINGS_BY_THREAD_ID,
  forgetThreadBindingToken,
  getThreadBindingToken,
  MANAGERS_BY_ACCOUNT_ID,
  PERSIST_BY_ACCOUNT_ID,
  ensureBindingsLoadedAsync,
  rememberThreadBindingToken,
  normalizeTargetKind,
  normalizeThreadBindingDurationMs,
  refreshUnboundThreadWebhookIdentity,
  resolveBindingIdsForSession,
  resolveBindingRecordKey,
  toBindingRecordKey,
  resolveThreadBindingIdleTimeoutMs,
  resolvePreparedThreadBindingLifecycle,
  resolveThreadBindingMaxAgeMs,
  THREAD_BINDING_TOUCH_PERSIST_MIN_INTERVAL_MS,
  THREAD_BINDINGS_STATE,
  type ThreadBindingDefaults,
  type ThreadBindingOwner,
  shouldDefaultPersist,
} from "./thread-bindings.state.js";
import {
  DEFAULT_THREAD_BINDING_IDLE_TIMEOUT_MS,
  DEFAULT_THREAD_BINDING_MAX_AGE_MS,
  THREAD_BINDINGS_SWEEP_INTERVAL_MS,
  type ThreadBindingManager,
  type ThreadBindingRecord,
} from "./thread-bindings.types.js";

function isDirectConversationBindingId(value?: string | null): boolean {
  const trimmed = normalizeOptionalString(value);
  return Boolean(trimmed && /^(user:|channel:)/i.test(trimmed));
}

function normalizeTouchTimestamp(at: number | undefined): number {
  return typeof at === "number" && Number.isFinite(at) ? Math.max(0, Math.floor(at)) : Date.now();
}

function touchBindingRecord(record: ThreadBindingRecord, at: number): ThreadBindingRecord {
  return { ...record, lastActivityAt: Math.max(record.lastActivityAt || 0, at) };
}

type ThreadBindingManagerInput = {
  accountId?: string;
  token?: string;
  cfg: OpenClawConfig;
  persist?: boolean;
  enableSweeper?: boolean;
  idleTimeoutMs?: number;
  maxAgeMs?: number;
};

type ProviderStartup = { abortSignal?: AbortSignal };

export function createThreadBindingManager(
  input: ThreadBindingManagerInput,
  provider: ProviderStartup,
): Promise<ThreadBindingManager | undefined>;
export function createThreadBindingManager(
  input: ThreadBindingManagerInput,
): Promise<ThreadBindingManager>;
export async function createThreadBindingManager(
  input: ThreadBindingManagerInput,
  provider?: ProviderStartup,
): Promise<ThreadBindingManager | undefined> {
  const params = { ...input };
  const accountId = normalizeAccountId(params.accountId);
  const defaults = {
    idleTimeoutMs: normalizeThreadBindingDurationMs(
      params.idleTimeoutMs,
      DEFAULT_THREAD_BINDING_IDLE_TIMEOUT_MS,
    ),
    maxAgeMs: normalizeThreadBindingDurationMs(params.maxAgeMs, DEFAULT_THREAD_BINDING_MAX_AGE_MS),
  };
  const policy = {
    persist: params.persist ?? shouldDefaultPersist(),
    enableSweeper: params.enableSweeper !== false,
  };
  await ensureBindingsLoadedAsync();
  for (;;) {
    if (provider?.abortSignal?.aborted) {
      return undefined;
    }
    const current = MANAGERS_BY_ACCOUNT_ID.get(accountId);
    if (current?.isStopping()) {
      await current.stop();
      continue;
    }
    // Only inherited bindings need the account queue: a native bind can hold
    // such a row while awaiting a webhook. Normal restarts must not wait on REST.
    const pin = provider && (!current || current.listBindings().some(inheritsThreadBindingWindow));
    const result = await runThreadBindingAccountOperation(pin && current ? [current] : [], () =>
      runThreadBindingMutation(async () => {
        const isCurrent = () =>
          !provider?.abortSignal?.aborted &&
          MANAGERS_BY_ACCOUNT_ID.get(accountId) === current &&
          !current?.isStopping();
        if (!isCurrent()) {
          return undefined;
        }
        // Rows outlive the last lease. Keep the effective policy with the
        // account until a later start can save the rows that still inherit it.
        const deferred = THREAD_BINDINGS_STATE.deferredExpiryDefaults;
        if (pin) {
          const previous = current
            ? { idleTimeoutMs: current.getIdleTimeoutMs(), maxAgeMs: current.getMaxAgeMs() }
            : (deferred.get(accountId) ?? defaults);
          const preservation = await preserveThreadBindingWindows({
            accountId,
            defaults: previous,
            persist: policy.persist,
            isCurrent,
          });
          if (preservation === "changed" || !isCurrent()) {
            return undefined;
          }
          if (preservation === "deferred") {
            deferred.set(accountId, previous);
          } else {
            deferred.delete(accountId);
          }
        } else if (provider) {
          deferred.delete(accountId);
        }
        const effective = deferred.get(accountId) ?? defaults;
        rememberThreadBindingToken({ accountId, token: params.token });
        const owner =
          current ??
          createLoadedThreadBindingManager({ ...params, ...policy }, accountId, { ...effective });
        return owner.acquireLease(
          provider && { defaults: effective, ...policy, abortSignal: provider.abortSignal },
        );
      }),
    );
    if (result) {
      return result;
    }
  }
}

function createLoadedThreadBindingManager(
  params: ThreadBindingManagerInput & { persist: boolean; enableSweeper: boolean },
  accountId: string,
  defaults: ThreadBindingDefaults,
): ThreadBindingOwner {
  THREAD_BINDINGS_STATE.ownerRuntime =
    getOptionalDiscordRuntime() ?? THREAD_BINDINGS_STATE.ownerRuntime;
  let persist = params.persist;
  PERSIST_BY_ACCOUNT_ID.set(accountId, persist);
  const resolveCurrentCfg = () => getRuntimeConfigSnapshot() ?? params.cfg;
  const resolveCurrentToken = () => getThreadBindingToken(accountId) ?? params.token;
  const getCurrentBinding = (threadId: string) =>
    MANAGERS_BY_ACCOUNT_ID.get(accountId) === manager ? manager.getByThreadId(threadId) : undefined;
  const getBinding = (threadId: string) => {
    const bindingKey = resolveBindingRecordKey({ accountId, threadId });
    const record = bindingKey ? BINDINGS_BY_THREAD_ID.get(bindingKey) : undefined;
    return bindingKey && record?.accountId === accountId ? { bindingKey, record } : undefined;
  };

  let stopping = false;
  let stopPromise: Promise<void> | undefined;
  let sweepPromise: Promise<void> | undefined;
  // An auxiliary lease can keep the manager alive after the adapter that queued
  // a mutation retires. Check both owners at the write, including persistence.
  const assertManagerCurrent = (assertOrigin?: () => void) => {
    if (MANAGERS_BY_ACCOUNT_ID.get(accountId) !== manager) {
      throw new Error("Discord thread binding manager was retired");
    }
    assertOrigin?.();
  };
  const runOwnedMutation = <T>(operation: () => Promise<T>): Promise<T> => {
    if (stopping) {
      return Promise.reject(new Error("Discord thread binding manager is stopping"));
    }
    return runThreadBindingAccountOperation([manager], async () => {
      assertManagerCurrent();
      return await operation();
    });
  };
  const mutate = <T>(operation: () => Promise<T>): Promise<T> =>
    runOwnedMutation(() =>
      runThreadBindingMutation(async () => {
        assertManagerCurrent();
        return await operation();
      }),
    );

  let sweepTimer: NodeJS.Timeout | null = null;
  const runSweepOnce = async () => {
    const bindings = manager.listBindings();
    let rest: ReturnType<typeof createDiscordRestClient>["rest"] | null = null;
    const resolveRest = () => {
      rest ??= createDiscordRestClient({
        cfg: resolveCurrentCfg(),
        accountId,
        token: resolveCurrentToken(),
      }).rest;
      return rest;
    };
    for (const snapshotBinding of bindings) {
      const binding = getCurrentBinding(snapshotBinding.threadId);
      if (!binding || stopping) {
        continue;
      }
      const now = Date.now();
      const lifecycle = resolvePreparedThreadBindingLifecycle({
        record: binding,
        ...defaults,
      });
      const { expiresAt, reason } = lifecycle;
      if (expiresAt != null && reason && now >= expiresAt) {
        let sendFarewell = isDirectConversationBindingId(binding.threadId);
        if (!sendFarewell) {
          try {
            const channel = await getChannel(resolveRest(), binding.threadId);
            sendFarewell =
              "thread_metadata" in channel && channel.thread_metadata?.archived === false;
          } catch (err) {
            logVerbose(
              `discord thread binding expiry check failed for ${binding.threadId}: ${summarizeDiscordError(err)}`,
            );
          }
        }
        await manager.unbindThread({
          threadId: binding.threadId,
          expected: binding,
          reason,
          sendFarewell,
          farewellText: resolveThreadBindingFarewellText({
            reason,
            idleTimeoutMs: lifecycle.idleTimeoutMs,
            maxAgeMs: lifecycle.maxAgeMs,
          }),
        });
        continue;
      }
      if (isDirectConversationBindingId(binding.threadId)) {
        continue;
      }
      try {
        rest = resolveRest();
      } catch {
        return;
      }
      try {
        const channel = await getChannel(rest, binding.threadId);
        if (getCurrentBinding(binding.threadId) !== binding) {
          continue;
        }
        if (!channel || typeof channel !== "object") {
          logVerbose(
            `discord thread binding sweep check returned invalid payload for ${binding.threadId}`,
          );
          continue;
        }
        if (isThreadArchived(channel)) {
          await manager.unbindThread({
            threadId: binding.threadId,
            expected: binding,
            reason: "thread-archived",
            sendFarewell: false,
          });
        }
      } catch (err) {
        if (getCurrentBinding(binding.threadId) !== binding) {
          continue;
        }
        if (isDiscordThreadGoneError(err)) {
          logVerbose(
            `discord thread binding sweep removing stale binding ${binding.threadId}: ${summarizeDiscordError(err)}`,
          );
          await manager.unbindThread({
            threadId: binding.threadId,
            expected: binding,
            reason: "thread-delete",
            sendFarewell: false,
          });
          continue;
        }
        logVerbose(
          `discord thread binding sweep check failed for ${binding.threadId}: ${summarizeDiscordError(err)}`,
        );
      }
    }
  };
  const unbindThread = async (
    unbindParams: Parameters<ThreadBindingManager["unbindThread"]>[0],
  ) => {
    const binding = getBinding(unbindParams.threadId);
    if (!binding || (unbindParams.expected && binding.record !== unbindParams.expected)) {
      return null;
    }
    const { bindingKey, record: existingLocal } = binding;
    await commitBindingRecord({
      bindingKey,
      previous: existingLocal,
      next: null,
      persist: unbindParams.persist ?? persist,
      assertCurrent: () => assertManagerCurrent(unbindParams.assertCurrent),
    });
    manager.notifyUnbound(existingLocal, unbindParams);
    return existingLocal;
  };

  let leases = 0;
  type Adapter = ReturnType<typeof createThreadBindingSessionAdapter>;
  let providerAdapter: Adapter | undefined;
  const retireProvider = () => {
    if (providerAdapter) {
      unregisterAdapter(providerAdapter);
      providerAdapter = undefined;
    }
  };
  const manager: ThreadBindingOwner = {
    accountId,
    isStopping: () => stopping,
    acquireLease: (provider) => {
      // An auxiliary lease can outlive the provider. Retire the old registration
      // before a paused bind can resume under the replacement's authority.
      let registration: Adapter | undefined;
      if (provider) {
        registration = registerAdapter(provider.abortSignal);
        retireProvider();
        providerAdapter = registration;
        // All adapter projections share these defaults. Stored binding windows take precedence.
        Object.assign(defaults, provider.defaults);
        // An auxiliary first lease owns neither durable saves nor expiry sweeps.
        persist = provider.persist;
        PERSIST_BY_ACCOUNT_ID.set(accountId, persist);
        setSweeper(provider.enableSweeper);
      }
      leases++;
      let released: Promise<void> | undefined;
      const stop = () => {
        if (!released) {
          if (registration && registration === providerAdapter) {
            retireProvider();
          }
          leases--;
          released = leases > 0 ? Promise.resolve() : manager.stop();
        }
        return released;
      };
      return new Proxy(manager, {
        get: (target, property, receiver) =>
          property === "stop" ? stop : Reflect.get(target, property, receiver),
      });
    },
    notifyUnbound: (removed, notification) => {
      refreshUnboundThreadWebhookIdentity(removed);
      if (notification.sendFarewell !== false) {
        const cfg = resolveCurrentCfg();
        const farewell = resolveThreadBindingFarewellText({
          reason: notification.reason,
          farewellText: notification.farewellText,
          idleTimeoutMs: resolveThreadBindingIdleTimeoutMs({
            record: removed,
            defaultIdleTimeoutMs: defaults.idleTimeoutMs,
          }),
          maxAgeMs: resolveThreadBindingMaxAgeMs({
            record: removed,
            defaultMaxAgeMs: defaults.maxAgeMs,
          }),
        });
        void maybeSendBindingMessage({
          cfg,
          record: removed,
          text: farewell,
          preferWebhook: false,
        });
      }
    },
    getIdleTimeoutMs: () => defaults.idleTimeoutMs,
    getMaxAgeMs: () => defaults.maxAgeMs,
    getByThreadId: (threadId) => getBinding(threadId)?.record,
    listBySessionKey: (targetSessionKey) =>
      resolveBindingIdsForSession({
        targetSessionKey,
        accountId,
      })
        .map((bindingKey) => BINDINGS_BY_THREAD_ID.get(bindingKey))
        .filter((entry): entry is ThreadBindingRecord => Boolean(entry)),
    listBindings: () =>
      [...BINDINGS_BY_THREAD_ID.values()].filter((entry) => entry.accountId === accountId),
    touchThreadSync: (input) => {
      warnPluginSdkDeprecation({
        family: "conversation-bindings",
        method: "ThreadBindingManager.touchThreadSync",
        replacement: "ThreadBindingManager.touchThread",
      });
      assertManagerCurrent();
      if (stopping) {
        throw new Error("Discord thread binding manager is stopping");
      }
      const binding = getBinding(input.threadId);
      if (!binding) {
        return null;
      }
      input.assertCurrent?.();
      const at = normalizeTouchTimestamp(input.at);
      return updateBindingRecordSync({
        bindingKey: binding.bindingKey,
        transform: (record) => touchBindingRecord(record, at),
        persist: (input.persist ?? persist) && shouldPersistAnyBindingState(),
        minIntervalMs: THREAD_BINDING_TOUCH_PERSIST_MIN_INTERVAL_MS,
      });
    },
    touchThread: (input) => {
      const touchParams = {
        ...input,
        at: normalizeTouchTimestamp(input.at),
      };
      return mutate(async () => {
        const binding = getBinding(touchParams.threadId);
        if (!binding) {
          return null;
        }
        const { bindingKey, record: existingResult } = binding;
        const nextRecord = touchBindingRecord(existingResult, touchParams.at);
        await commitBindingRecord({
          bindingKey,
          previous: existingResult,
          next: nextRecord,
          persist: (touchParams.persist ?? persist) && shouldPersistAnyBindingState(),
          minIntervalMs: THREAD_BINDING_TOUCH_PERSIST_MIN_INTERVAL_MS,
          assertCurrent: () => assertManagerCurrent(touchParams.assertCurrent),
        });
        return nextRecord;
      });
    },
    bindTarget: async (input) => {
      const bindParams = {
        ...input,
        metadata: snapshotThreadBindingMetadata(input),
      };
      return runOwnedMutation(async () => {
        const assertCurrent = bindParams.assertCurrent;
        assertCurrent?.();
        // A native create can settle after handoff. Its accepted work still
        // belongs to the policy in force when the bind was admitted.
        const { idleTimeoutMs, maxAgeMs } = defaults;
        const cfg = resolveCurrentCfg();
        let threadId = normalizeOptionalStringifiedId(bindParams.threadId);
        let channelId = normalizeOptionalString(bindParams.channelId) ?? "";
        const directConversationBinding =
          isDirectConversationBindingId(threadId) || isDirectConversationBindingId(channelId);
        let nativeBindingCreated = false;
        const targetSessionKey = normalizeOptionalString(bindParams.targetSessionKey) ?? "";
        if (!targetSessionKey) {
          return null;
        }
        const targetKind = normalizeTargetKind(bindParams.targetKind, targetSessionKey);
        let agentId = normalizeOptionalString(bindParams.agentId);

        if (!threadId && bindParams.createThread) {
          if (!channelId) {
            return null;
          }
          if (!isPluginOwnedSessionBindingRecord(bindParams)) {
            agentId ??= resolveSessionAgentIdStrict({ config: cfg, sessionKey: targetSessionKey });
          }
          const threadName = resolveThreadBindingThreadName({
            agentId: bindParams.agentId,
            label: bindParams.label,
          });
          threadId =
            (await createThreadForBinding({
              cfg,
              accountId,
              token: resolveCurrentToken(),
              channelId,
              threadName: normalizeOptionalString(bindParams.threadName) ?? threadName,
              ...(assertCurrent ? { assertCreateAllowed: assertCurrent } : {}),
            })) ?? undefined;
          nativeBindingCreated = Boolean(threadId);
        }

        if (!threadId) {
          return null;
        }

        if (!channelId && directConversationBinding) {
          channelId = threadId;
        }

        if (!channelId) {
          channelId =
            (await resolveChannelIdForBinding({
              cfg,
              accountId,
              token: resolveCurrentToken(),
              threadId,
              channelId: bindParams.channelId,
            })) ?? "";
        }
        if (!channelId) {
          return null;
        }

        const existingValue = manager.getByThreadId(threadId);
        const previous =
          existingValue?.targetSessionKey === targetSessionKey &&
          (existingValue.targetKind === "subagent") === (targetKind === "subagent")
            ? existingValue
            : undefined;
        const metadata = { ...previous?.metadata, ...bindParams.metadata };
        agentId ??=
          normalizeOptionalString(previous?.agentId) ??
          (isPluginOwnedSessionBindingRecord({ metadata })
            ? undefined
            : resolveSessionAgentIdStrict({ config: cfg, sessionKey: targetSessionKey }));
        let webhookId =
          normalizeOptionalString(bindParams.webhookId) ??
          normalizeOptionalString(existingValue?.webhookId) ??
          "";
        let webhookToken =
          normalizeOptionalString(bindParams.webhookToken) ??
          normalizeOptionalString(existingValue?.webhookToken) ??
          "";
        if (!directConversationBinding && (!webhookId || !webhookToken)) {
          const cachedWebhook = findReusableWebhook({ accountId, channelId });
          webhookId = cachedWebhook.webhookId ?? "";
          webhookToken = cachedWebhook.webhookToken ?? "";
        }
        if (!directConversationBinding && (!webhookId || !webhookToken)) {
          const createdWebhook = await createWebhookForChannel({
            cfg,
            accountId,
            token: resolveCurrentToken(),
            channelId,
            ...(assertCurrent ? { assertCreateAllowed: assertCurrent } : {}),
          });
          webhookId = createdWebhook.webhookId ?? "";
          webhookToken = createdWebhook.webhookToken ?? "";
          nativeBindingCreated ||= Boolean(webhookId && webhookToken);
        }

        const now = Date.now();
        const record: ThreadBindingRecord = {
          accountId,
          channelId,
          threadId,
          targetKind,
          targetSessionKey,
          agentId,
          label:
            normalizeOptionalString(bindParams.label) ?? normalizeOptionalString(previous?.label),
          webhookId: webhookId || undefined,
          webhookToken: webhookToken || undefined,
          boundBy:
            normalizeOptionalString(bindParams.boundBy) ??
            normalizeOptionalString(previous?.boundBy) ??
            "system",
          boundAt: now,
          lastActivityAt: now,
          idleTimeoutMs: existingValue?.idleTimeoutMs ?? idleTimeoutMs,
          maxAgeMs: existingValue?.maxAgeMs ?? maxAgeMs,
          metadata,
        };

        if (!nativeBindingCreated) {
          assertCurrent?.();
        }
        await runThreadBindingMutation(() =>
          commitBindingRecord({
            bindingKey: toBindingRecordKey({ accountId, threadId }),
            previous: existingValue,
            next: record,
            persist,
            assertCurrent: () =>
              assertManagerCurrent(nativeBindingCreated ? undefined : assertCurrent),
          }),
        );

        const introText = bindParams.introText?.trim();
        if (introText) {
          void maybeSendBindingMessage({
            cfg,
            record,
            text: introText,
            assertCurrent: () => {
              assertCurrent?.();
              const current = getCurrentBinding(record.threadId);
              if (
                !current ||
                current.targetSessionKey !== record.targetSessionKey ||
                current.targetKind !== record.targetKind
              ) {
                throw new Error("Discord thread binding changed before its intro");
              }
            },
          });
        }
        return record;
      });
    },
    unbindThread: (input) => {
      const unbindParams = { ...input };
      return mutate(() => unbindThread(unbindParams));
    },
    unbindBySessionKey: (input) => {
      const unbindParams = { ...input };
      return mutate(async () => {
        const ids = resolveBindingIdsForSession({
          targetSessionKey: unbindParams.targetSessionKey,
          accountId,
          targetKind: unbindParams.targetKind,
        });
        const removed: ThreadBindingRecord[] = [];
        for (const bindingKey of ids) {
          const binding = BINDINGS_BY_THREAD_ID.get(bindingKey);
          if (!binding) {
            continue;
          }
          const entry = await unbindThread({
            threadId: binding.threadId,
            assertCurrent: unbindParams.assertCurrent,
            reason: unbindParams.reason,
            sendFarewell: unbindParams.sendFarewell,
            farewellText: unbindParams.farewellText,
          });
          if (entry) {
            removed.push(entry);
          }
        }
        return removed;
      });
    },
    stop: () => {
      if (stopPromise) {
        return stopPromise;
      }
      stopping = true;
      setSweeper(false);
      stopPromise = (async () => {
        await sweepPromise;
        await drainThreadBindingAccountOperations(manager);
        await drainThreadBindingMutations();
        if (MANAGERS_BY_ACCOUNT_ID.get(accountId) === manager) {
          MANAGERS_BY_ACCOUNT_ID.delete(accountId);
          forgetThreadBindingToken(accountId);
        }
        retireProvider();
        unregisterAdapter(accountAdapter);
      })();
      return stopPromise;
    },
  };

  function setSweeper(enabled: boolean) {
    if (!enabled && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    if (!enabled || sweepTimer) {
      return;
    }
    sweepTimer = setInterval(() => {
      if (stopping || sweepPromise) {
        return;
      }
      sweepPromise = runSweepOnce()
        .catch((error: unknown) => {
          logVerbose(`discord thread binding sweep failed: ${String(error)}`);
        })
        .finally(() => {
          sweepPromise = undefined;
        });
    }, THREAD_BINDINGS_SWEEP_INTERVAL_MS);
    if (shouldDefaultPersist()) {
      sweepTimer.unref();
    }
  }

  setSweeper(params.enableSweeper);

  function unregisterAdapter(adapter: Adapter) {
    unregisterSessionBindingAdapter({ channel: "discord", accountId, adapter });
  }

  function registerAdapter(abortSignal?: AbortSignal): Adapter {
    const adapter = createThreadBindingSessionAdapter({
      accountId,
      manager,
      defaults,
      resolveCurrentCfg,
      resolveCurrentToken,
      abortSignal,
      assertCurrent: assertManagerCurrent,
    });
    registerSessionBindingAdapterV2(adapter);
    return adapter;
  }
  // Keep the account registration below any newer disabled owner. Bringing it
  // back to the top on provider stop would silently re-enable bindings.
  const accountAdapter = registerAdapter();

  MANAGERS_BY_ACCOUNT_ID.set(accountId, manager);
  return manager;
}

export function getThreadBindingManager(accountId?: string): ThreadBindingManager | null {
  return MANAGERS_BY_ACCOUNT_ID.get(normalizeAccountId(accountId)) ?? null;
}
