import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ScheduledOwnerSender } from "../agents/scheduled-tool-policy.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import { resolveScheduledRequester } from "./execution-context.js";

export function configuresToolsBySender(value: unknown): boolean {
  return Array.isArray(value)
    ? value.some(configuresToolsBySender)
    : isRecord(value) &&
        Object.entries(value).some(
          ([key, entry]) =>
            (key === "toolsBySender" && isRecord(entry) && Object.keys(entry).length > 0) ||
            configuresToolsBySender(entry),
        );
}

export function resolveCronOwnerSender(
  cfg: OpenClawConfig,
  job: Parameters<typeof resolveScheduledRequester>[0],
): ScheduledOwnerSender | undefined {
  if (![cfg.tools, cfg.agents, cfg.channels].some(configuresToolsBySender)) {
    return undefined;
  }
  let requester: ReturnType<typeof resolveScheduledRequester>;
  try {
    requester = resolveScheduledRequester(job);
  } catch {
    return undefined;
  }
  switch (requester.kind) {
    case "operator-source":
      return {
        messageProvider: INTERNAL_MESSAGE_CHANNEL,
        senderId: requester.source.snapshot.profileId,
      };
    case "channel":
      return {
        messageProvider: requester.requester.channel,
        senderId: requester.requester.senderId,
      };
    case "profile":
      return { messageProvider: INTERNAL_MESSAGE_CHANNEL, senderId: requester.profileId };
    default:
      return undefined;
  }
}
