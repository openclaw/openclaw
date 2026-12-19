import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import type { TelegramBindingOperations } from "../thread-binding-operation-api.js";
import type { TelegramRuntime } from "./runtime.types.js";
import {
  resolveStoredBindingKey,
  telegramBindingRevision,
  sanitizeStoredBinding,
  TELEGRAM_THREAD_BINDINGS_NAMESPACE,
  TELEGRAM_THREAD_BINDINGS_MAX_ENTRIES,
  type TelegramThreadBindingRecord,
} from "./thread-bindings-store.js";

type TelegramThreadBindingStore = PluginStateKeyedStore<TelegramThreadBindingRecord, 2>;

function openThreadBindingStore(
  runtime: TelegramRuntime,
  assertCurrent?: () => void,
): TelegramThreadBindingStore {
  return runtime.state.openKeyedStoreV2<TelegramThreadBindingRecord>(
    {
      namespace: TELEGRAM_THREAD_BINDINGS_NAMESPACE,
      maxEntries: TELEGRAM_THREAD_BINDINGS_MAX_ENTRIES,
    },
    assertCurrent && { assertCurrent },
  );
}

export async function lookupLegacyForumBinding(
  runtime: TelegramRuntime,
  accountId: string,
  conversationId: string,
) {
  const key = resolveStoredBindingKey({ accountId, conversationId });
  const row = await openThreadBindingStore(runtime).lookup(key);
  if (
    row &&
    (row.accountId !== accountId ||
      row.conversationId !== conversationId ||
      row.topicEndpoint !== undefined ||
      row.botUserId !== undefined)
  ) {
    throw new Error("Check the saved Telegram forum binding before replacing it.");
  }
  return row;
}

export async function selectStoredTelegramBindings(
  runtime: TelegramRuntime,
  accountId: string,
  matches: (binding: TelegramThreadBindingRecord) => boolean,
) {
  const selected: TelegramThreadBindingRecord[] = [];
  const store = openThreadBindingStore(runtime);
  for (const { key, value } of await store.entries()) {
    if (
      value.accountId === accountId &&
      typeof value.conversationId === "string" &&
      matches(value) &&
      key === resolveStoredBindingKey(value)
    ) {
      selected.push(value);
    }
  }
  return selected;
}

export async function removeStoredBindingIfUnchanged(
  runtime: TelegramRuntime,
  binding: TelegramThreadBindingRecord,
  assertCurrent?: () => void,
) {
  const store = openThreadBindingStore(runtime, assertCurrent);
  const key = resolveStoredBindingKey(binding);
  const { value, comparison } = await store.observe(key);
  if (!value || telegramBindingRevision(value) !== telegramBindingRevision(binding)) {
    return false;
  }
  const removed = await store.compareAndApply(key, comparison, {
    operation: "delete",
    action: "delete",
  });
  if (
    removed.status === "conflict" &&
    removed.current.value &&
    telegramBindingRevision(removed.current.value) === telegramBindingRevision(binding)
  ) {
    throw new Error("Telegram topic binding changed during cleanup");
  }
  return removed.status === "applied";
}

export async function loadBindingsFromStore(
  runtime: TelegramRuntime,
  accountId: string,
): Promise<TelegramThreadBindingRecord[]> {
  let operation = "open";
  let store: TelegramThreadBindingStore;
  let entries: Array<{ key: string; value: TelegramThreadBindingRecord }>;
  try {
    store = openThreadBindingStore(runtime);
    operation = "read";
    entries = await store.entries();
  } catch (err) {
    logVerbose(`telegram thread bindings store ${operation} failed (${accountId}): ${String(err)}`);
    return [];
  }
  const bindings: TelegramThreadBindingRecord[] = [];
  for (const entry of entries) {
    if (entry.value.accountId !== accountId) {
      continue;
    }
    const sanitized = sanitizeStoredBinding(accountId, entry.value);
    if (sanitized) {
      // Never select a route whose stored key disagrees with the owner used for mutations.
      if (entry.key === resolveStoredBindingKey(sanitized)) {
        bindings.push(sanitized);
      }
      continue;
    }
    try {
      await store.delete(entry.key);
    } catch (err) {
      logVerbose(
        `telegram thread bindings invalid row cleanup failed (${accountId}): ${String(err)}`,
      );
    }
  }
  return bindings;
}

export async function persistBindingMutation(params: {
  runtime: TelegramRuntime;
  accountId: string;
  persist: boolean;
  binding: TelegramThreadBindingRecord;
  replaceLegacy?: TelegramThreadBindingRecord;
  remove?: boolean;
  onlyIfUnchanged?: boolean;
  reason: string;
  throwOnError?: boolean;
  assertCurrent?: () => void;
}): Promise<boolean> {
  if (!params.persist) {
    return false;
  }
  try {
    if (params.remove && params.onlyIfUnchanged) {
      await removeStoredBindingIfUnchanged(params.runtime, params.binding, params.assertCurrent);
      return true;
    }
    const store = openThreadBindingStore(params.runtime);
    const key = resolveStoredBindingKey(params.binding);
    if (params.remove) {
      await store.delete(key, { assertCurrent: params.assertCurrent });
      return true;
    }
    const stored = sanitizeStoredBinding(params.accountId, params.binding);
    if (stored) {
      if (params.replaceLegacy) {
        if (!store.createOperation || !params.assertCurrent) {
          throw new Error("Replacing a legacy Telegram binding requires worker state operations.");
        }
        const operation = store.createOperation<TelegramBindingOperations>(
          [store],
          {
            moduleName: "thread-binding-operation-api.js",
            exportName: "executeTelegramBindingOperation",
          },
          { assertCurrent: params.assertCurrent },
        );
        const { value } = await operation.execute(
          {
            type: "replaceLegacy",
            input: { revision: telegramBindingRevision(params.replaceLegacy), binding: stored },
          },
          { writeStores: [0] },
        );
        // Worker exceptions become storage errors. Return a stale route as a
        // normal conflict so the caller can tell the operator how to recover.
        if (value === "changed") {
          throw new Error(
            "Telegram binding changed. Reload the account and check the current session.",
          );
        }
      } else {
        await store.register(key, stored, { assertCurrent: params.assertCurrent });
      }
      return true;
    }
  } catch (err) {
    params.assertCurrent?.();
    if (params.throwOnError) {
      throw err;
    }
    logVerbose(
      `telegram thread bindings persist failed (${params.accountId}, ${params.reason}): ${String(err)}`,
    );
  }
  return false;
}

export function updateStoredBindingSync(params: {
  runtime: TelegramRuntime;
  binding: TelegramThreadBindingRecord;
  persist: boolean;
  pendingValueJson?: string | null;
  update: (current: TelegramThreadBindingRecord) => TelegramThreadBindingRecord | undefined;
}): TelegramThreadBindingRecord | null | undefined {
  const fallback = () => params.update(params.binding) ?? params.binding;
  if (!params.persist) {
    return fallback();
  }
  let observed: TelegramThreadBindingRecord | null | undefined;
  try {
    const store = params.runtime.state.openSyncKeyedStore<TelegramThreadBindingRecord>({
      namespace: TELEGRAM_THREAD_BINDINGS_NAMESPACE,
      maxEntries: TELEGRAM_THREAD_BINDINGS_MAX_ENTRIES,
    });
    if (!store.update) {
      throw new Error("Synchronous binding compatibility requires atomic plugin-state updates");
    }
    let next: TelegramThreadBindingRecord | null = null;
    store.update(resolveStoredBindingKey(params.binding), (current) => {
      const canonical = current ? sanitizeStoredBinding(params.binding.accountId, current) : null;
      observed =
        params.pendingValueJson === null && !canonical
          ? null
          : canonical && JSON.stringify(canonical) === params.pendingValueJson
            ? canonical
            : params.binding;
      if (!observed) {
        return undefined;
      }
      const updated = params.update(observed);
      next = updated ? sanitizeStoredBinding(params.binding.accountId, updated) : observed;
      return updated ? (next ?? undefined) : undefined;
    });
    return next;
  } catch (err) {
    logVerbose(
      `telegram thread bindings compatibility persist failed (${params.binding.accountId}): ${String(err)}`,
    );
    if (observed !== undefined) {
      return observed ? (params.update(observed) ?? observed) : null;
    }
    return params.pendingValueJson === undefined ? fallback() : undefined;
  }
}
