import type { PluginStateOperationHandler } from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  resolveStoredBindingKey,
  telegramBindingRevision,
  type TelegramThreadBindingRecord,
} from "./src/thread-bindings-store.js";

export type TelegramBindingOperations = {
  replaceLegacy: {
    input: { revision: string; binding: TelegramThreadBindingRecord };
    output: "replaced" | "changed";
  };
};

// Never expose the scoped replacement while the older route can still revive on detach.
// This worker transaction also preserves the original if the new write fails.
export const executeTelegramBindingOperation: PluginStateOperationHandler<
  TelegramBindingOperations
> = ({ input: { binding, revision } }, tx) => {
  const { accountId, conversationId } = binding;
  const legacyKey = resolveStoredBindingKey({ accountId, conversationId });
  const key = resolveStoredBindingKey(binding);
  const [legacy, current] = tx.lookupMany<TelegramThreadBindingRecord>([
    { store: 0, key: legacyKey },
    { store: 0, key },
  ]);
  if (!legacy || current || telegramBindingRevision(legacy) !== revision) {
    return "changed";
  }
  tx.delete(0, legacyKey);
  tx.set(0, key, binding);
  return "replaced";
};
