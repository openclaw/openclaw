import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import type { StoreWriterQueue } from "openclaw/plugin-sdk/sqlite-runtime";
import { mergeTelegramAccountConfig } from "./account-config.js";
import { telegramApiEndpointId } from "./api-root.js";
import type { TelegramRuntime } from "./runtime.types.js";
import { persistBindingMutation } from "./thread-bindings-persistence.js";
import { resolveStoredBindingKey, sanitizeStoredBinding } from "./thread-bindings-store.js";
import type {
  TelegramThreadBindingManager,
  TelegramThreadBindingRecord,
} from "./thread-bindings-store.js";
import { resolveTelegramAccountBotId } from "./token.js";
import { readTelegramTopicDeletions } from "./topic-discovery-state.js";

type TopicVisibility = NonNullable<TelegramThreadBindingRecord["topicVisibility"]>;
type PendingBindingMutation = { preparedValueJson?: string | null };

type TelegramThreadBindingsState = {
  managersByAccountId: Map<string, TelegramThreadBindingManager>;
  queues: Map<string, StoreWriterQueue>;
  pendingMutations: WeakMap<TelegramThreadBindingManager, Map<string, PendingBindingMutation>>;
  bindingsByAccountConversation: Map<string, TelegramThreadBindingRecord>;
  pendingTopics: Set<TopicVisibility>;
  deletingTopics: Map<string, Promise<"deleted" | "warning" | "unrecorded" | "unknown">>;
};

const TELEGRAM_THREAD_BINDINGS_STATE_KEY = Symbol.for("openclaw.telegramThreadBindingsState");
let threadBindingsState: TelegramThreadBindingsState | undefined;

export function getThreadBindingsState(): TelegramThreadBindingsState {
  if (threadBindingsState) {
    return threadBindingsState;
  }
  threadBindingsState = resolveGlobalSingleton<TelegramThreadBindingsState>(
    TELEGRAM_THREAD_BINDINGS_STATE_KEY,
    () => ({
      managersByAccountId: new Map<string, TelegramThreadBindingManager>(),
      queues: new Map<string, StoreWriterQueue>(),
      pendingMutations: new WeakMap<
        TelegramThreadBindingManager,
        Map<string, PendingBindingMutation>
      >(),
      bindingsByAccountConversation: new Map<string, TelegramThreadBindingRecord>(),
      pendingTopics: new Set<TopicVisibility>(),
      deletingTopics: new Map(),
    }),
  );
  return threadBindingsState;
}

// Account queues are independent. Register before the worker read so a deletion
// in another queue also retires restores and new bindings awaiting publication.
export async function withTopicBindingVisibility(
  state: TelegramRuntime["state"],
  records: TelegramThreadBindingRecord[],
  publish: () => void | Promise<void>,
  unverified?: Set<string>,
) {
  const topics = records.flatMap((record) => record.topicVisibility ?? []);
  if (!topics.length) {
    return publish();
  }
  const { pendingTopics } = getThreadBindingsState();
  for (const topic of topics) {
    pendingTopics.add(topic);
  }
  try {
    const keys = [...new Set(topics.map((topic) => topic.key))];
    // Only restoration can skip unreadable rows. New bindings must verify
    // their topic before writing, and publication errors always propagate.
    // A binding can be requested from another plugin's invocation scope.
    // Read receipts from the same Telegram instance that will persist the binding.
    const deleted = await readTelegramTopicDeletions(keys, { state, unverified }).catch(
      (error: unknown) => {
        if (!unverified) {
          throw error;
        }
        for (const key of keys) {
          unverified.add(key);
        }
        return new Set<string>();
      },
    );
    for (const topic of topics) {
      if (deleted.has(topic.key)) {
        topic.deleted = true;
      }
    }
    await publish();
  } finally {
    for (const topic of topics) {
      pendingTopics.delete(topic);
    }
  }
}

export function retireTelegramTopicBindings(key: string) {
  const { bindingsByAccountConversation, pendingTopics } = getThreadBindingsState();
  const retire = (topic?: TopicVisibility) => {
    if (topic?.key === key) {
      topic.deleted = true;
    }
  };
  pendingTopics.forEach(retire);
  bindingsByAccountConversation.forEach((row) => retire(row.topicVisibility));
}

export function finishBindingMutationScope(manager: TelegramThreadBindingManager) {
  getThreadBindingsState().pendingMutations.delete(manager);
}

export function pendingBindingValue(
  manager: TelegramThreadBindingManager,
  binding: TelegramThreadBindingRecord,
) {
  return getThreadBindingsState()
    .pendingMutations.get(manager)
    ?.get(resolveStoredBindingKey(binding))?.preparedValueJson;
}

export function* configuredBindingPeersForAccount(cfg: OpenClawConfig, accountId: string) {
  for (const { match, type } of cfg.bindings ?? []) {
    const allAccounts = match.accountId?.trim() === "*";
    if (
      match.channel.trim().toLowerCase() === "telegram" &&
      (allAccounts || normalizeAccountId(match.accountId) === accountId) &&
      match.peer?.id
    ) {
      yield { peer: match.peer, type, allAccounts };
    }
  }
}

// Keep the account inventory intact for deletion receipts and shutdown. Only
// the bot that captured an attributed private record can select it for routing.
export function selectActiveTelegramBinding(
  cfg: OpenClawConfig,
  binding: TelegramThreadBindingRecord | undefined,
  owner?: { botUserId?: number },
  endpoint?: string,
) {
  if (binding?.topicEndpoint !== undefined && binding.topicEndpoint !== endpoint) {
    return undefined;
  }
  if (binding?.unverifiedPrivateTopic || binding?.topicVisibility?.deleted) {
    return undefined;
  }
  if (binding?.botUserId === undefined) {
    return binding;
  }
  const current = owner
    ? owner.botUserId
    : resolveTelegramAccountBotId(cfg, binding.accountId, "inspect");
  return binding.botUserId === current ? binding : undefined;
}

export function listBindingsForAccount(
  accountId: string,
  cfg?: OpenClawConfig,
  initialOwner?: { botUserId?: number },
): TelegramThreadBindingRecord[] {
  let owner = initialOwner;
  let endpoint: string | undefined;
  const rows = [...getThreadBindingsState().bindingsByAccountConversation.values()].filter(
    (entry) => entry.accountId === accountId,
  );
  if (!cfg) {
    return rows;
  }
  const active = new Map<string, TelegramThreadBindingRecord>();
  for (const entry of rows) {
    if (entry.botUserId !== undefined) {
      owner ??= { botUserId: resolveTelegramAccountBotId(cfg, accountId, "inspect") };
    }
    if (entry.topicEndpoint !== undefined) {
      endpoint ??= telegramApiEndpointId(mergeTelegramAccountConfig(cfg, accountId).apiRoot);
    }
    // An exact route wins over an older unscoped record regardless of SQLite row order.
    if (
      (entry.topicEndpoint || !active.has(entry.conversationId)) &&
      selectActiveTelegramBinding(cfg, entry, owner, endpoint)
    ) {
      active.set(entry.conversationId, entry);
    }
  }
  return [...active.values()];
}

export function captureBindingMutation(
  manager: TelegramThreadBindingManager,
  runtime: TelegramRuntime,
  identity: TelegramThreadBindingRecord,
) {
  const state = getThreadBindingsState();
  const { conversationId } = identity;
  const key = resolveStoredBindingKey(identity);
  const previous = state.bindingsByAccountConversation.get(key);
  const pending = state.pendingMutations.get(manager) ?? new Map<string, PendingBindingMutation>();
  const receipt: PendingBindingMutation = {};
  pending.set(key, receipt);
  state.pendingMutations.set(manager, pending);
  const isCurrent = () =>
    state.managersByAccountId.get(manager.accountId) === manager &&
    state.bindingsByAccountConversation.get(key) === previous;
  const assertCurrent = () => {
    if (!isCurrent()) {
      throw new Error(
        `Telegram thread binding changed before persistence (${manager.accountId}:${conversationId})`,
      );
    }
  };
  return {
    previous,
    assertCurrent,
    prepare(record: TelegramThreadBindingRecord | null) {
      receipt.preparedValueJson = record
        ? JSON.stringify(sanitizeStoredBinding(manager.accountId, record))
        : null;
    },
    publish(record: TelegramThreadBindingRecord | null, committed: boolean) {
      try {
        if (!isCurrent()) {
          if (!committed) {
            assertCurrent();
          }
          return;
        }
        if (record) {
          state.bindingsByAccountConversation.set(key, record);
        } else {
          state.bindingsByAccountConversation.delete(key);
        }
      } finally {
        pending.delete(key);
      }
    },
    async commit(
      binding: TelegramThreadBindingRecord,
      options: {
        reason: string;
        remove?: boolean;
        onlyIfUnchanged?: boolean;
        throwOnError?: boolean;
      },
    ) {
      const next = options.remove ? null : binding;
      this.prepare(next);
      const committed = await persistBindingMutation({
        ...options,
        runtime,
        accountId: manager.accountId,
        persist: manager.shouldPersistMutations(),
        binding,
        assertCurrent,
      });
      this.publish(next, committed);
    },
  };
}
