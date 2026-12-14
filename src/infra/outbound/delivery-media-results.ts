import type { MessageReceipt, MessageReceiptSourceResult } from "../../channels/message/types.js";
import type { ChannelPartialDeliveryError } from "../../channels/turn/partial-delivery-error.js";
import type { OutboundDeliveryResult, OutboundPayloadDeliveryOutcome } from "./deliver-types.js";
import {
  createDeliveryPlacementEvidenceRecorder,
  isConcreteDeliveryMessageId,
  type DeliveryPlacementEvidence,
} from "./delivery-placement-evidence.js";
import { normalizeTargetForProvider } from "./target-normalization.js";

export type MediaSendResult = DeliveryPlacementEvidence | "rejected" | undefined;

export type RoutedDeliveryEvidence = {
  placement: DeliveryPlacementEvidence;
  media?: readonly MediaSendResult[];
  files?: readonly string[];
  textOnly?: boolean;
  caption?: "missing" | "rejected";
  captionPages?: readonly (DeliveryPlacementEvidence | "unknown")[];
  captionRemainder?: string;
  embeddedCaption?: { prefix: string; rest: string };
};

export const mediaResultsByOutcome = new WeakMap<
  OutboundPayloadDeliveryOutcome,
  RoutedDeliveryEvidence
>();

export function hasConflictingMediaPlacement(
  placement: DeliveryPlacementEvidence,
  channel: string,
) {
  if (placement.invalid || placement.threads.length > 1) {
    return true;
  }
  const targets = placement.targets;
  if (targets.length < 2) {
    return false;
  }
  const first = normalizeTargetForProvider(channel, targets[0]);
  return (
    !first ||
    targets.some(
      (target, index) => index > 0 && normalizeTargetForProvider(channel, target) !== first,
    )
  );
}

export function resolveMediaReceipt(params: {
  channel: OutboundDeliveryResult["channel"];
  receipt: MessageReceipt;
  progress: readonly OutboundDeliveryResult[];
  placement: DeliveryPlacementEvidence;
  threadId?: string | number | null;
  mediaProgress: NonNullable<ChannelPartialDeliveryError["deliveryResult"]["mediaProgress"]>;
  fileCount: number;
  caption?: string;
  priorMedia?: readonly MediaSendResult[];
}):
  | {
      media: MediaSendResult[];
      captionPages?: RoutedDeliveryEvidence["captionPages"];
      embeddedCaption?: RoutedDeliveryEvidence["embeddedCaption"];
    }
  | undefined {
  const { channel, receipt, progress, placement, threadId, priorMedia } = params;
  const { accepted, attempted, replaced = 0 } = params.mediaProgress;
  const pages = receipt.parts.filter((part) => part.kind === "text");
  if (
    (priorMedia && (priorMedia.length !== 1 || attempted > 1 || !pages.length)) ||
    !Number.isSafeInteger(accepted) ||
    !Number.isSafeInteger(attempted) ||
    accepted < 0 ||
    (accepted === 0 && (!pages.length || pages.length !== receipt.parts.length)) ||
    !Number.isSafeInteger(replaced) ||
    replaced < 0 ||
    (replaced > 0 && !pages.length) ||
    accepted + replaced > attempted ||
    attempted > params.fileCount ||
    !receipt.parts.every((part) => isConcreteDeliveryMessageId(part.platformMessageId))
  ) {
    return undefined;
  }
  const reports = new Map<string, MessageReceiptSourceResult[]>();
  const sources: (MessageReceiptSourceResult & { receipt?: MessageReceipt })[] = [
    ...progress,
    ...(receipt.raw ?? []),
    ...(receipt.sourceResults ?? []),
  ];
  const seen = new Set<MessageReceipt>([receipt]);
  for (const { receipt: nested, ...result } of sources) {
    if (nested && !seen.has(nested)) {
      seen.add(nested);
      sources.push(...(nested.raw ?? []), ...(nested.sourceResults ?? []));
      const shared = nested.parts.some((p) => p.threadId !== undefined)
        ? undefined
        : nested.threadId;
      for (const part of nested.parts) {
        const reportedThread = part.threadId ?? shared;
        sources.push({
          ...part.raw,
          messageId: part.platformMessageId,
          ...(reportedThread !== undefined ? { threadId: reportedThread } : {}),
        });
      }
    }
    const id = result.messageId;
    if (id) {
      const entries = reports.get(id) ?? [];
      entries.push(result);
      reports.set(id, entries);
    }
  }
  const ids = new Map<string, number>();
  for (const { platformMessageId: id } of receipt.parts) {
    ids.set(id, (ids.get(id) ?? 0) + 1);
  }
  const sharedThread = receipt.parts.some((part) => part.threadId !== undefined)
    ? undefined
    : receipt.threadId;
  const observe = (
    part: MessageReceipt["parts"][number],
  ): DeliveryPlacementEvidence | "unknown" => {
    const messageId = part.platformMessageId;
    if (placement.invalid || ids.get(messageId) !== 1 || receipt.parts[part.index] !== part) {
      return "unknown";
    }
    const recorder = createDeliveryPlacementEvidenceRecorder(channel);
    recorder.observe({
      channel,
      messageId,
      receipt: {
        parts: [part],
        platformMessageIds: [messageId],
        sentAt: receipt.sentAt,
        threadId: sharedThread,
        raw: reports.get(messageId),
      },
    });
    const local = recorder.snapshot(threadId);
    return hasConflictingMediaPlacement(local, channel) ||
      (placement.targets.length > 0 && !local.targets.length) ||
      (placement.threads.length > 0 && !local.threads.length)
      ? "unknown"
      : local;
  };
  const captionPages = pages.length ? pages.map(observe) : undefined;
  if (!placement.targets.length && !placement.threads.length) {
    return { media: Array.from({ length: accepted }, () => placement), captionPages };
  }
  const files = receipt.parts.filter((part) => part.kind === "media" || part.kind === "voice");
  const firstFile = files[0];
  const caption = params.caption;
  let embeddedCaption: RoutedDeliveryEvidence["embeddedCaption"];
  if (firstFile && caption && pages.length && !replaced && files.length === accepted) {
    for (const report of reports.get(firstFile.platformMessageId) ?? []) {
      const chunk =
        "content" in report && typeof report.content === "string" ? report.content : undefined;
      if (chunk && chunk.length < caption.length && caption.startsWith(chunk)) {
        embeddedCaption = { prefix: chunk, rest: caption.slice(chunk.length).trimStart() };
        break;
      }
    }
  }
  const media = Array.from({ length: accepted }, (_, index): MediaSendResult => {
    const part = files[index];
    const local = files.length === accepted && part ? observe(part) : "unknown";
    return local === "unknown" ? "rejected" : local;
  });
  return { media, captionPages, embeddedCaption };
}
