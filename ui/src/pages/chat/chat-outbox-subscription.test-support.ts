import { onTestFinished } from "vitest";
import type { makeChatHost } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { admitHostQueueItems } from "./chat-outbox-recovery.test-support.ts";

export function admitAndSubscribe(host: ReturnType<typeof makeChatHost>) {
  admitHostQueueItems(host);
  const owner = chatOutboxOwner(host);
  onTestFinished(owner.subscribe(host));
  return owner;
}
