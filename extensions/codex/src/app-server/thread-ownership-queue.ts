import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";

const nativeThreadOwners = resolveGlobalSingleton(
  Symbol.for("openclaw.codexNativeThreadOwners"),
  () => new KeyedAsyncQueue(),
);

function mutationQueue(namespace: "thread" | "conversation") {
  return async <T>(id: string, run: () => Promise<T>): Promise<T> =>
    await nativeThreadOwners.enqueue(`${namespace}:${id}`, run);
}

export const withCodexAppServerThreadMutation = mutationQueue("thread");

export const withCodexConversationThreadActivity = mutationQueue("conversation");
