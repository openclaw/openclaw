import type { Event, SimplePool } from "nostr-tools";

export function publishWithAckTimeout(
  relay: Awaited<ReturnType<SimplePool["ensureRelay"]>>,
  event: Event,
  timeoutMs: number,
): Promise<string> {
  const previous = relay.publishTimeout;
  try {
    relay.publishTimeout = timeoutMs;
    return relay.publish(event);
  } finally {
    relay.publishTimeout = previous;
  }
}
