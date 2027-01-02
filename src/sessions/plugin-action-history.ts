import { AsyncLocalStorage } from "node:async_hooks";
import type { OutboundSessionContext } from "../infra/outbound/session-context.js";

const pluginActionScope = new AsyncLocalStorage<{
  producer?: OutboundSessionContext;
  recorded: boolean;
}>();

export function runPluginActionHistoryScope<T>(
  producer: OutboundSessionContext | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return pluginActionScope.run({ producer, recorded: false }, run);
}

export function currentPluginActionHistory() {
  return pluginActionScope.getStore();
}

export function pluginActionSendRecorded(): boolean {
  return pluginActionScope.getStore()?.recorded === true;
}

export function resolveQueuedPluginActionSession(
  session: OutboundSessionContext | undefined,
): OutboundSessionContext | undefined {
  const producer = pluginActionScope.getStore()?.producer;
  if (!producer) {
    return session;
  }
  return {
    ...session,
    key: producer.key,
    policyKey: session?.policyKey ?? session?.key ?? producer.policyKey,
    agentId: session?.agentId ?? producer.agentId,
  };
}
