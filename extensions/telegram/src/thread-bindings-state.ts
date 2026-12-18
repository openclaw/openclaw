import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import type { StoreWriterQueue } from "openclaw/plugin-sdk/sqlite-runtime";
import type { TelegramRuntime } from "./runtime.types.js";
import { persistBindingMutation } from "./thread-bindings-persistence.js";
import { resolveBindingKey } from "./thread-bindings-session.js";
import { sanitizeStoredBinding } from "./thread-bindings-store.js";
import type {
  TelegramThreadBindingManager,
  TelegramThreadBindingRecord,
} from "./thread-bindings-store.js";
import { resolveTelegramAccountBotId } from "./token.js";

type PendingBindingMutation = { preparedValueJson?: string | null };

type TelegramThreadBindingsState = {
  managersByAccountId: Map<string, TelegramThreadBindingManager>;
  queues: Map<string, StoreWriterQueue>;
  pendingMutations: WeakMap<TelegramThreadBindingManager, Map<string, PendingBindingMutation>>;
  bindingsByAccountConversation: Map<string, TelegramThreadBindingRecord>;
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
    }),
  );
  return threadBindingsState;
}

export function finishBindingMutationScope(manager: TelegramThreadBindingManager) {
  getThreadBindingsState().pendingMutations.delete(manager);
}

export function pendingBindingValue(manager: TelegramThreadBindingManager, conversationId: string) {
  return getThreadBindingsState().pendingMutations.get(manager)?.get(conversationId)
    ?.preparedValueJson;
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
) {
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
  return [...getThreadBindingsState().bindingsByAccountConversation.values()].filter((entry) => {
    if (entry.accountId !== accountId) {
      return false;
    }
    if (!cfg || entry.botUserId === undefined) {
      return true;
    }
    owner ??= { botUserId: resolveTelegramAccountBotId(cfg, accountId, "inspect") };
    return selectActiveTelegramBinding(cfg, entry, owner) !== undefined;
  });
}

export function captureBindingMutation(
  manager: TelegramThreadBindingManager,
  runtime: TelegramRuntime,
  conversationId: string,
) {
  const state = getThreadBindingsState();
  const key = resolveBindingKey({ accountId: manager.accountId, conversationId });
  const previous = state.bindingsByAccountConversation.get(key);
  const pending = state.pendingMutations.get(manager) ?? new Map<string, PendingBindingMutation>();
  const receipt: PendingBindingMutation = {};
  pending.set(conversationId, receipt);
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
        pending.delete(conversationId);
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
