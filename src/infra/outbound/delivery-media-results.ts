import type { MessageReceipt } from "../../channels/message/types.js";
import type { OutboundDeliveryResult, OutboundPayloadDeliveryOutcome } from "./deliver-types.js";
import {
  createDeliveryPlacementEvidenceRecorder,
  type DeliveryPlacementEvidence,
} from "./delivery-placement-evidence.js";

export type MediaSendResult = DeliveryPlacementEvidence | "rejected" | undefined;

export type RoutedDeliveryEvidence = {
  placement: DeliveryPlacementEvidence;
  media?: readonly MediaSendResult[];
  files?: readonly string[];
  textOnly?: boolean;
  caption?: "missing" | "rejected";
  captionRemainder?: string;
};

export const mediaResultsByOutcome = new WeakMap<
  OutboundPayloadDeliveryOutcome,
  RoutedDeliveryEvidence
>();

export function groupedMediaResults(params: {
  channel: OutboundDeliveryResult["channel"];
  receipt: MessageReceipt;
  progress: readonly OutboundDeliveryResult[];
  placement: DeliveryPlacementEvidence;
  threadId?: string | number | null;
  accepted: number;
}): MediaSendResult[] {
  const { channel, receipt, progress, placement, threadId, accepted } = params;
  const mixedTargets = placement.targets.length > 1;
  const mixedThreads = placement.threads.length > 1;
  if (accepted === 1 || (!mixedTargets && !mixedThreads)) {
    return Array.from({ length: accepted }, () => placement);
  }
  const files = receipt.parts.filter((part) => part.kind === "media");
  const ids = new Set(files.map((part) => part.platformMessageId));
  if (files.length !== accepted || ids.size !== accepted || placement.invalid) {
    return Array.from({ length: accepted }, () => "rejected" as const);
  }
  return files.map((part, index) => {
    if (part.index !== index) {
      return "rejected";
    }
    const messageId = part.platformMessageId;
    const recorder = createDeliveryPlacementEvidenceRecorder(channel);
    recorder.observe({
      channel,
      messageId,
      receipt: {
        parts: [part],
        platformMessageIds: [messageId],
        sentAt: receipt.sentAt,
        threadId: receipt.threadId,
        raw: [
          ...progress.filter((result) => result.messageId === messageId),
          ...(receipt.raw ?? []).filter((result) => result.messageId === messageId),
          ...(receipt.sourceResults ?? []).filter((result) => result.messageId === messageId),
        ],
      },
    });
    const local = recorder.snapshot(threadId);
    return local.invalid ||
      local.targets.length > 1 ||
      local.threads.length > 1 ||
      (mixedTargets && !local.targets.length) ||
      (mixedThreads && !local.threads.length)
      ? "rejected"
      : local;
  });
}
