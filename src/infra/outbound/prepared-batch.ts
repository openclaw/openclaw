import type { ExecutionIdentityAdmissionToken } from "../../audit/execution-identity-admission.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import type { OutboundPayloadDeliveryOutcome } from "./deliver-types.js";
import { resolveSendableOutboundReplyParts } from "./reply-payload-parts.js";

export const PREPARED_OUTBOUND_BATCH_SCHEMA_VERSION = 1 as const;

type PreparedOutboundAcceptedEntry = {
  sourceIndex: number;
  status: "accepted";
  payload: ReplyPayload;
  replyHookChanged: boolean;
  messageHookChanged: boolean;
  preparedMediaCount: number;
};

type PreparedOutboundSuppressedEntry = Omit<
  Extract<OutboundPayloadDeliveryOutcome, { status: "suppressed" }>,
  "index"
> & { sourceIndex: number };

export type PreparedOutboundBatchEntry =
  | PreparedOutboundAcceptedEntry
  | PreparedOutboundSuppressedEntry;

export type PreparedOutboundBatch = {
  schemaVersion: typeof PREPARED_OUTBOUND_BATCH_SCHEMA_VERSION;
  sourcePayloadCount: number;
  channelNormalized?: true;
  /** Fresh live preparation applied the original payload's binding after hooks. */
  deliveryBindingsApplied?: true;
  threadOwnerId?: string | null;
  deliveryThreadOwnerId?: string | null;
  runId?: string;
  executionIdentityToken?: ExecutionIdentityAdmissionToken;
  entries: PreparedOutboundBatchEntry[];
};

// Dispatch and history must check the same snapshot. A null owner attests
// the public endpoint, while an absent owner carries no evidence.
export function preparedThreadOwnerId(batch: PreparedOutboundBatch) {
  return batch.threadOwnerId !== undefined ? batch.threadOwnerId : batch.deliveryThreadOwnerId;
}

export function createUnmodifiedPreparedOutboundBatch(
  payloads: readonly ReplyPayload[],
): PreparedOutboundBatch {
  return {
    schemaVersion: PREPARED_OUTBOUND_BATCH_SCHEMA_VERSION,
    sourcePayloadCount: payloads.length,
    entries: payloads.map((payload, sourceIndex) => ({
      sourceIndex,
      status: "accepted",
      payload,
      replyHookChanged: false,
      messageHookChanged: false,
      preparedMediaCount: resolveSendableOutboundReplyParts(payload).mediaCount,
    })),
  };
}

export function createUnavailablePreparedOutboundBatch(
  sourcePayloadCount: number,
): PreparedOutboundBatch {
  return {
    schemaVersion: PREPARED_OUTBOUND_BATCH_SCHEMA_VERSION,
    sourcePayloadCount,
    entries: [],
  };
}

export function acceptedPreparedOutboundEntries(
  batch: PreparedOutboundBatch,
): PreparedOutboundAcceptedEntry[] {
  return batch.entries.filter(
    (entry): entry is PreparedOutboundAcceptedEntry => entry.status === "accepted",
  );
}

export function preparedOutboundPayloads(batch: PreparedOutboundBatch): ReplyPayload[] {
  return acceptedPreparedOutboundEntries(batch).map((entry) => entry.payload);
}

export function preparedOutboundSuppressionOutcomes(
  batch: PreparedOutboundBatch,
): OutboundPayloadDeliveryOutcome[] {
  return batch.entries.flatMap((entry) =>
    entry.status === "suppressed"
      ? [
          {
            index: entry.sourceIndex,
            status: "suppressed" as const,
            reason: entry.reason,
            ...(entry.hookEffect ? { hookEffect: entry.hookEffect } : {}),
          },
        ]
      : [],
  );
}

export function projectPreparedOutboundBatchForStorage(
  batch: PreparedOutboundBatch,
): PreparedOutboundBatch {
  return {
    ...batch,
    entries: batch.entries.map((entry) => {
      if (entry.status !== "suppressed" || !entry.hookEffect) {
        return entry;
      }
      const { hookEffect: _hookEffect, ...stored } = entry;
      return stored;
    }),
  };
}

export function mapPreparedOutboundAcceptedPayloads(
  batch: PreparedOutboundBatch,
  payloads: readonly ReplyPayload[],
): PreparedOutboundBatch {
  let acceptedIndex = 0;
  const mapped = {
    ...batch,
    entries: batch.entries.map((entry) => {
      if (entry.status !== "accepted") {
        return entry;
      }
      const payload = payloads[acceptedIndex++];
      if (!payload) {
        throw new Error("Prepared outbound payload map lost an accepted entry");
      }
      return { ...entry, payload };
    }),
  };
  if (acceptedIndex !== payloads.length) {
    throw new Error("Prepared outbound payload map received an extra payload");
  }
  return mapped;
}
