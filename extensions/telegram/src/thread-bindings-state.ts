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

type PendingBindingMutation = { preparedValueJson?: string | null };

export type TelegramThreadBindingOwnerParams = {
  cfg: OpenClawConfig;
  idleTimeoutMs?: number;
  maxAgeMs?: number;
};

export type TelegramThreadBindingManagerController = {
  owners: Map<symbol, TelegramThreadBindingOwnerParams>;
  promoteAdapter: () => void;
  updateParams: (params: TelegramThreadBindingOwnerParams) => void;
  retireNow: () => void;
};

type TelegramThreadBindingsState = {
  managersByAccountId: Map<string, TelegramThreadBindingManager>;
  queues: Map<string, StoreWriterQueue>;
  pendingMutations: WeakMap<TelegramThreadBindingManager, Map<string, PendingBindingMutation>>;
  bindingsByAccountConversation: Map<string, TelegramThreadBindingRecord>;
  managerControllers?: WeakMap<
    TelegramThreadBindingManager,
    TelegramThreadBindingManagerController
  >;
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
      managerControllers: new WeakMap<
        TelegramThreadBindingManager,
        TelegramThreadBindingManagerController
      >(),
    }),
  );
  return threadBindingsState;
}

export function getManagerControllers(): WeakMap<
  TelegramThreadBindingManager,
  TelegramThreadBindingManagerController
> {
  const state = getThreadBindingsState();
  state.managerControllers ??= new WeakMap<
    TelegramThreadBindingManager,
    TelegramThreadBindingManagerController
  >();
  return state.managerControllers;
}

export function finishBindingMutationScope(manager: TelegramThreadBindingManager) {
  getThreadBindingsState().pendingMutations.delete(manager);
}

export function pendingBindingValue(manager: TelegramThreadBindingManager, conversationId: string) {
  return getThreadBindingsState().pendingMutations.get(manager)?.get(conversationId)
    ?.preparedValueJson;
}

export function listBindingsForAccount(accountId: string): TelegramThreadBindingRecord[] {
  return [...getThreadBindingsState().bindingsByAccountConversation.values()].filter(
    (entry) => entry.accountId === accountId,
  );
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
      options: { reason: string; remove?: boolean; throwOnError?: boolean },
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
