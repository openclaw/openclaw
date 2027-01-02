import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { deliveryRoutesShareConversation } from "../../channels/conversation-resolution.js";
import { listMessageReceiptSourceTargets } from "../../channels/message/receipt.js";
import { loadOptionalBundledChannelPublicArtifact } from "../../channels/plugins/optional-public-artifact.js";
import { getLoadedChannelThreadingAdapter } from "../../channels/thread-addressing.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { OutboundDeliveryResult } from "./deliver-types.js";
import type { DeliveryPlacementEvidence } from "./delivery-placement-evidence.types.js";
import { normalizeTargetForProvider } from "./target-normalization.js";

export type { DeliveryPlacementEvidence } from "./delivery-placement-evidence.types.js";

export function isConcreteDeliveryMessageId(value: unknown): value is string {
  const id = typeof value === "string" ? value.trim() : "";
  return Boolean(id && id !== "unknown" && id !== "suppressed");
}

type TransportContext = Readonly<Record<string, string | number | undefined>>;
type RecordedPlacement = DeliveryPlacementEvidence & {
  readonly invalidIdentity?: true;
  readonly transportContexts?: readonly TransportContext[];
  readonly preparedThreadId?: string | number | null;
  readonly placementApi?: PlacementApi;
};
type PlacementContext = {
  channel: string;
  to: string;
  accountId?: string | null;
  threadId?: string | number | null;
};
type PlacementProof = { canonicalTo?: string };
type PlacementApi = {
  matchesTranscriptTarget?: (to: string, reported: string) => boolean;
  captureTransportContext?: (result: {
    meta?: Record<string, unknown>;
  }) => TransportContext | undefined;
  resolveDeliveryPlacement?: (params: {
    intended: PlacementContext;
    reported: DeliveryPlacementEvidence;
    contexts: readonly TransportContext[];
  }) => PlacementProof | undefined;
};
function placementApi(channel: string): PlacementApi | undefined {
  return loadOptionalBundledChannelPublicArtifact({
    channelId: channel,
    artifactBasename: "thread-binding-api.js",
  });
}

export function resolveTranscriptThreadId(
  target: PlacementContext & { cfg: OpenClawConfig },
  replyToId: string | null | undefined,
  placement?: DeliveryPlacementEvidence,
): string | number | null | undefined {
  const threadId = target.threadId ?? undefined;
  const threading = getLoadedChannelThreadingAdapter(target.channel);
  if (threading?.threadAddressing !== "message") {
    return threadId;
  }
  const confirmed = placement?.threads[0];
  const reported = placement?.targets.length === 1 ? placement.targets[0] : undefined;
  const validationTarget =
    reported && placementApi(target.channel)?.matchesTranscriptTarget?.(target.to, reported)
      ? reported
      : target.to;
  if (
    placement &&
    (placement.threads.length > 1 ||
      !resolveDeliveryPlacementEvidence(placement, {
        channel: target.channel,
        to: validationTarget,
        accountId: target.accountId,
        threadId: confirmed ?? threadId,
      }))
  ) {
    return null;
  }
  if (confirmed !== undefined) {
    return confirmed || undefined;
  }
  if (!replyToId) {
    return threadId;
  }
  const transport = threading.resolveReplyTransport?.({
    cfg: target.cfg,
    to: target.to,
    accountId: target.accountId,
    threadId,
    replyToId,
    replyToIsExplicit: true,
  });
  return transport
    ? (transport.threadId ?? transport.replyToId ?? undefined)
    : (threadId ?? replyToId);
}

export function resolveDeliveryPlacementEvidence(
  placement: DeliveryPlacementEvidence | undefined,
  context: PlacementContext,
): PlacementProof | undefined {
  if (!placement) {
    return {};
  }
  const recorded: RecordedPlacement = placement;
  if (
    placement.invalid ||
    recorded.invalidIdentity ||
    placement.channels.some((channel) => channel !== context.channel)
  ) {
    return undefined;
  }
  if (placement.targets.length === 0 && placement.threads.length === 0) {
    return {};
  }
  const preparedThreadId = recorded.preparedThreadId;
  const intended =
    context.threadId == null && preparedThreadId != null
      ? { ...context, threadId: preparedThreadId }
      : context;
  const api = recorded.placementApi ?? placementApi(context.channel);
  if (api?.resolveDeliveryPlacement) {
    return api.resolveDeliveryPlacement({
      intended,
      reported: placement,
      contexts: recorded.transportContexts ?? [],
    });
  }
  const targets = placement.targets.length ? placement.targets : [intended.to];
  const threads = placement.threads.length ? placement.threads : [intended.threadId];
  const expectedTarget = normalizeTargetForProvider(intended.channel, intended.to);
  return targets.every((to) =>
    threads.every(
      (threadId) =>
        deliveryRoutesShareConversation({
          channel: context.channel,
          left: { to: intended.to, threadId: intended.threadId, transport: true },
          right: { to, threadId, transport: true },
        }) ??
        (normalizeTargetForProvider(context.channel, to) === expectedTarget &&
          String(threadId ?? "").trim() === String(intended.threadId ?? "").trim()),
    ),
  )
    ? {}
    : undefined;
}

export function deliveryPlacementMatchesContext(
  placement: DeliveryPlacementEvidence | undefined,
  context: { channel: string; to: string; threadId?: string | number | null },
): boolean {
  const expectedTarget = normalizeTargetForProvider(context.channel, context.to);
  return (
    !placement ||
    (!placement.invalid &&
      placement.channels.every((channel) => channel === context.channel) &&
      placement.targets.every(
        (target) => normalizeTargetForProvider(context.channel, target) === expectedTarget,
      ) &&
      placement.threads.every((thread) => thread === String(context.threadId ?? "").trim()))
  );
}

export function createDeliveryPlacementEvidenceRecorder(channel?: string) {
  const channels = new Set<string>();
  const targets = new Set<string>();
  const threads = new Set<string>();
  let invalid = false;
  let invalidIdentity = false;
  const transportContexts: TransportContext[] = [];
  let capturedApi: PlacementApi | undefined;
  return {
    observe(result: OutboundDeliveryResult) {
      let api: PlacementApi | undefined;
      let apiLoaded = false;
      for (const target of listMessageReceiptSourceTargets(result)) {
        targets.add(target);
      }
      const seen = new Set<object>();
      const pending: unknown[] = [result];
      for (const item of pending) {
        if (!item || typeof item !== "object" || seen.has(item)) {
          continue;
        }
        seen.add(item);
        if (Array.isArray(item)) {
          pending.push(...item);
          continue;
        }
        // SAFETY: only optional receipt fields are read after excluding primitives and arrays.
        const record = item as Record<string, unknown>;
        const meta = asOptionalRecord(record.meta);
        if (channel && meta) {
          if (!apiLoaded) {
            api = capturedApi ?? placementApi(channel);
            capturedApi ??= api;
            apiLoaded = true;
          }
          const fact = api?.captureTransportContext?.({ meta });
          if (fact) {
            transportContexts.push(Object.freeze({ ...fact }));
          }
        }
        invalid ||= record.outcome === "not_sent";
        if (typeof record.messageId === "string" && record.messageId.trim()) {
          invalidIdentity ||= !isConcreteDeliveryMessageId(record.messageId);
        }
        if (record.channel !== undefined) {
          if (typeof record.channel === "string") {
            if (record.channel.trim()) {
              channels.add(record.channel.trim());
            }
          } else {
            invalid = true;
          }
        }
        if (Array.isArray(record.sourceResults)) {
          for (const source of record.sourceResults) {
            invalid ||=
              !source ||
              source.outcome === "not_sent" ||
              typeof source.messageId !== "string" ||
              !source.messageId.trim();
          }
          pending.push(...record.sourceResults);
        }
        if (record.threadId !== undefined && record.threadId !== null) {
          if (typeof record.threadId === "string" || typeof record.threadId === "number") {
            threads.add(String(record.threadId).trim());
          } else {
            invalid = true;
          }
        }
        if (
          Array.isArray(record.platformMessageIds) &&
          (!Array.isArray(record.parts) || record.parts.length === 0)
        ) {
          invalidIdentity ||= record.platformMessageIds.some(
            (id) => !isConcreteDeliveryMessageId(id),
          );
        }
        if (Array.isArray(record.parts)) {
          for (const part of record.parts) {
            invalid ||=
              !part || typeof part.platformMessageId !== "string" || !part.platformMessageId.trim();
            invalidIdentity ||= !part || !isConcreteDeliveryMessageId(part.platformMessageId);
          }
        }
        pending.push(record.receipt, record.raw, record.parts);
      }
    },
    snapshot(preparedThreadId?: string | number | null): DeliveryPlacementEvidence {
      const snapshot = {
        channels: Object.freeze([...channels]),
        targets: Object.freeze([...targets]),
        threads: Object.freeze([...threads]),
        invalid,
      };
      if (invalidIdentity) {
        Object.defineProperty(snapshot, "invalidIdentity", { value: true, enumerable: false });
      }
      if (transportContexts.length) {
        Object.defineProperty(snapshot, "transportContexts", {
          value: Object.freeze([...transportContexts]),
          enumerable: false,
        });
      }
      if (capturedApi) {
        Object.defineProperty(snapshot, "placementApi", { value: capturedApi, enumerable: false });
      }
      if (preparedThreadId != null) {
        Object.defineProperty(snapshot, "preparedThreadId", {
          value: preparedThreadId,
          enumerable: false,
        });
      }
      return Object.freeze(snapshot);
    },
  };
}

export function captureDeliveryPlacementEvidence(
  result: OutboundDeliveryResult,
  channel?: string,
): DeliveryPlacementEvidence {
  const recorder = createDeliveryPlacementEvidenceRecorder(channel);
  recorder.observe(result);
  return recorder.snapshot();
}
