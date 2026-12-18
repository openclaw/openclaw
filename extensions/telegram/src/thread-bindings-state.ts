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

type ForumBinding = NonNullable<TelegramThreadBindingRecord["forum"]>;
type PendingBindingMutation = { preparedValueJson?: string | null };

type TelegramThreadBindingsState = {
  managersByAccountId: Map<string, TelegramThreadBindingManager>;
  queues: Map<string, StoreWriterQueue>;
  pendingMutations: WeakMap<TelegramThreadBindingManager, Map<string, PendingBindingMutation>>;
  bindingsByAccountConversation: Map<string, TelegramThreadBindingRecord>;
  pendingForums: Set<ForumBinding>;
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
      pendingForums: new Set<ForumBinding>(),
    }),
  );
  return threadBindingsState;
}

// Account queues are independent. Register before the worker read so a deletion
// in another queue also retires restores and new bindings awaiting publication.
export async function withForumBindingVisibility(
  records: TelegramThreadBindingRecord[],
  publish: () => void | Promise<void>,
  unverified?: Set<string>,
) {
  const forums = records.flatMap((record) => record.forum ?? []);
  if (!forums.length) {
    return publish();
  }
  const { pendingForums } = getThreadBindingsState();
  for (const forum of forums) {
    pendingForums.add(forum);
  }
  try {
    const keys = [...new Set(forums.map((forum) => forum.key))];
    // Only restoration can skip unreadable rows. New bindings must verify
    // their topic before writing, and publication errors always propagate.
    const deleted = await readTelegramTopicDeletions(keys, undefined, unverified).catch(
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
    for (const forum of forums) {
      if (deleted.has(forum.key)) {
        forum.deleted = true;
      }
    }
    await publish();
  } finally {
    for (const forum of forums) {
      pendingForums.delete(forum);
    }
  }
}

export function retireTelegramForumBindings(key: string) {
  const { bindingsByAccountConversation, pendingForums } = getThreadBindingsState();
  const retire = (forum?: ForumBinding) => {
    if (forum?.key === key) {
      forum.deleted = true;
    }
  };
  pendingForums.forEach(retire);
  bindingsByAccountConversation.forEach((row) => retire(row.forum));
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
  if (binding?.forum?.deleted) {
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
