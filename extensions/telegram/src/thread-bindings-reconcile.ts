import {
  readAcpSessionEntryAsync,
  prepareAcpSessionEntryRead,
  type AcpSessionEntryPreparer,
  type PreparedAcpSessionEntryRead,
} from "openclaw/plugin-sdk/acp-runtime";
import { isAcpSessionKey } from "openclaw/plugin-sdk/routing";
import type { TelegramRuntime } from "./runtime.types.js";
import { persistBindingMutation } from "./thread-bindings-persistence.js";
import { resolveBindingKey } from "./thread-bindings-session.js";
import { getThreadBindingsState, listBindingsForAccount } from "./thread-bindings-state.js";

type TelegramAcpBindingReconciliationParams = {
  runtime: TelegramRuntime;
  accountId: string;
  persist: boolean;
  prepareSession?: AcpSessionEntryPreparer;
};

const ACP_RECONCILE_CONCURRENCY = 8;

export async function reconcileTelegramAcpBindingsOnStartup(
  params: TelegramAcpBindingReconciliationParams,
): Promise<void> {
  const preparations = new Map<string, PreparedAcpSessionEntryRead>();
  try {
    const { runtime, accountId, persist } = params;
    const acpSessionKeys = new Set<string>();
    for (const binding of getThreadBindingsState().bindingsByAccountConversation.values()) {
      if (binding.targetKind !== "acp") {
        continue;
      }
      acpSessionKeys.add(binding.targetSessionKey);
    }

    const prepareSession = params.prepareSession ?? prepareAcpSessionEntryRead;
    const inspectSession = async (targetSessionKey: string): Promise<boolean> => {
      const input = { sessionKey: targetSessionKey };
      const preparation = prepareSession(input);
      if (!preparation && !isAcpSessionKey(targetSessionKey)) {
        return false;
      }
      const prepared = preparation ? await preparation : undefined;
      if (prepared) {
        preparations.set(targetSessionKey, prepared);
        prepared.assertCurrent();
      }
      const sessionEntry = prepared ? prepared.session : await readAcpSessionEntryAsync(input);
      if (!sessionEntry || sessionEntry.storeReadFailed) {
        return false;
      }
      return (
        !sessionEntry.entry ||
        sessionEntry.entry.status === "failed" ||
        sessionEntry.entry.status === "killed" ||
        sessionEntry.entry.status === "timeout" ||
        sessionEntry.acp?.state === "error"
      );
    };

    const staleSessionKeys = new Set<string>();
    const sessionKeyList = [...acpSessionKeys];
    for (let i = 0; i < sessionKeyList.length; i += ACP_RECONCILE_CONCURRENCY) {
      const batch = sessionKeyList.slice(i, i + ACP_RECONCILE_CONCURRENCY);
      const settled = await Promise.allSettled(batch.map(inspectSession));
      for (const [index, result] of settled.entries()) {
        if (result.status === "rejected") {
          throw result.reason;
        }
        if (result.value) {
          const sessionKey = batch[index];
          if (sessionKey !== undefined) {
            staleSessionKeys.add(sessionKey);
          }
        }
      }
    }

    for (const sessionKey of staleSessionKeys) {
      const bindingsToRemove = listBindingsForAccount(accountId).filter(
        (b) => b.targetSessionKey === sessionKey,
      );
      for (const binding of bindingsToRemove) {
        const key = resolveBindingKey({ accountId, conversationId: binding.conversationId });
        const prepared = preparations.get(sessionKey);
        const assertCurrent = () => {
          prepared?.assertCurrent();
          if (getThreadBindingsState().bindingsByAccountConversation.get(key) !== binding) {
            throw new Error("Telegram binding changed before startup cleanup");
          }
        };
        assertCurrent();
        await persistBindingMutation({
          runtime,
          accountId,
          persist,
          binding,
          remove: true,
          reason: "cleanup-stale",
          ...(prepared ? { assertCurrent, throwOnError: true } : {}),
        });
        if (getThreadBindingsState().bindingsByAccountConversation.get(key) === binding) {
          getThreadBindingsState().bindingsByAccountConversation.delete(key);
        }
      }
    }
  } finally {
    preparations.forEach((prepared) => prepared.release());
  }
}
