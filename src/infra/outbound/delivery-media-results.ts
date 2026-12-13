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
  captionPlacement?: DeliveryPlacementEvidence;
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
}): { media: MediaSendResult[]; captionPlacement?: DeliveryPlacementEvidence } {
  const { channel, receipt, progress, placement, threadId, accepted } = params;
  const mixedTargets = placement.targets.length > 1;
  const mixedThreads = placement.threads.length > 1;
  const mixed = mixedTargets || mixedThreads;
  const pages = receipt.parts.filter((part) => part.kind === "text");
  const observe = (parts: MessageReceipt["parts"]) => {
    const ids = new Set(parts.map((part) => part.platformMessageId));
    const recorder = createDeliveryPlacementEvidenceRecorder(channel);
    recorder.observe({
      channel,
      messageId: parts[0]!.platformMessageId,
      receipt: {
        parts,
        platformMessageIds: [...ids],
        sentAt: receipt.sentAt,
        threadId: receipt.threadId,
        raw: [...progress, ...(receipt.raw ?? []), ...(receipt.sourceResults ?? [])].filter(
          (result) => result.messageId && ids.has(result.messageId),
        ),
      },
    });
    return recorder.snapshot(threadId);
  };
  const captionPlacement = pages.length ? (mixed ? observe(pages) : placement) : undefined;
  if (!mixed || (accepted === 1 && !pages.length)) {
    return { media: Array.from({ length: accepted }, () => placement), captionPlacement };
  }
  const files = receipt.parts.filter((part) => part.kind === "media");
  const ids = new Set(files.map((part) => part.platformMessageId));
  const identified = files.length === accepted && ids.size === accepted && !placement.invalid;
  const media = Array.from({ length: accepted }, (_, index): MediaSendResult => {
    const part = files[index];
    if (!identified || !part || receipt.parts[part.index] !== part) {
      return "rejected";
    }
    const local = observe([part]);
    return local.invalid ||
      local.targets.length > 1 ||
      local.threads.length > 1 ||
      (mixedTargets && !local.targets.length) ||
      (mixedThreads && !local.threads.length)
      ? "rejected"
      : local;
  });
  return { media, captionPlacement };
}
