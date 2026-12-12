import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";

// Channel setup and transport can be loaded from different bundles. Scope the
// lookup to this send so concurrent attempts never share a mutable alias cache.
type Recipient = { accountId: string; handle: string; chatId: string };
function recipients() {
  return resolveGlobalSingleton(
    Symbol.for("openclaw.telegram.queuedRecipient"),
    () => new AsyncLocalStorage<Recipient>(),
  );
}

export function withQueuedRecipient<T>(recipient: Recipient, send: () => Promise<T>) {
  return recipients().run(recipient, send);
}

export function queuedChatId(accountId: string, handle?: string) {
  const recipient = recipients().getStore();
  return recipient?.accountId === accountId && recipient.handle === handle
    ? recipient.chatId
    : undefined;
}
