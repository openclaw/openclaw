import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { sameQueuedDeliveryVersion } from "../../lib/chat/outbox-store-codec.ts";
import type {
  ChatOutboxLiveProjection,
  ChatOutboxHost as Host,
} from "./chat-outbox-owner.projection.ts";
export type LiveProjection = ChatOutboxLiveProjection<Host> & { onSubmissionReleased?: () => void };
export function readLiveOutboxProjection(
  projections: Map<string, Map<string, LiveProjection>>,
  key: string,
  id: string,
  durable?: ChatQueueItem,
): LiveProjection | undefined {
  const entries = projections.get(key);
  if (!entries) {
    return undefined;
  }
  const live = entries.get(id);
  if (
    (live?.expectedDurableVersion &&
      (!durable || !sameQueuedDeliveryVersion(live.expectedDurableVersion, durable))) ||
    (live?.submissionIsCurrent && !live.submissionIsCurrent())
  ) {
    entries.delete(id);
    if (!entries.size) {
      projections.delete(key);
    }
    return undefined;
  }
  return live;
}
