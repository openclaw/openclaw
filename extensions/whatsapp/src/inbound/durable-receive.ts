import type { WAMessage } from "baileys";
import {
  createChannelIngressMonitor,
  type ChannelIngressMonitorDeliveryResult,
  type ChannelIngressMonitorLifecycle,
  type ChannelIngressQueue,
} from "openclaw/plugin-sdk/channel-outbound";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { getWhatsAppRuntime } from "../runtime.js";
import {
  deserializeWhatsAppDurableInboundMessage,
  serializeWhatsAppDurableInboundMessage,
  WhatsAppIngressPermanentError,
  type SerializedWhatsAppDurableInboundMessage,
} from "./durable-payload.js";

const WHATSAPP_DURABLE_INBOUND_PAYLOAD_VERSION = 1;

export type WhatsAppReadReceiptTarget = {
  remoteJid: string;
  id: string;
  participant?: string;
};

type WhatsAppDurableInboundPayload = {
  message: SerializedWhatsAppDurableInboundMessage;
  upsertType?: string;
  skipStaleAppend?: boolean;
  skipRecentOutboundEcho?: boolean;
  receivedAt: number;
  receiveOrder?: number;
};

export type WhatsAppIngressAdmission = Omit<WhatsAppDurableInboundPayload, "message"> & {
  message: WAMessage;
};

export type GroupHistorySnapshot = Parameters<
  NonNullable<NonNullable<GetReplyOptions["pendingGroupHistory"]>["capture"]>
>[0];

export type WhatsAppIngressMetadata = {
  groupHistory?: Record<string, GroupHistorySnapshot>;
  groupHistoryIngressIds?: readonly string[];
};

export type WhatsAppIngressLifecycle = Omit<ChannelIngressMonitorLifecycle, "admission"> & {
  groupHistory?: {
    ingressId: string;
    receivedAt: number;
    restoredIngressIds?: readonly string[];
    replayPollMs?: number;
    read: (sessionKey: string) => GroupHistorySnapshot | undefined;
    capture: (
      sessionKey: string,
      snapshot: GroupHistorySnapshot,
      ingressIds?: readonly string[],
    ) => Promise<void>;
    settled: () => Promise<void>;
  };
};

type WhatsAppIngressDispatchResult = ChannelIngressMonitorDeliveryResult;

type WhatsAppIngressFacts = {
  eventId: string;
  laneKey: string;
};

export function createWhatsAppDurableInboundMessageId(params: {
  remoteJid: string;
  id: string;
}): string {
  return sha256Hex(`${params.remoteJid}\n${params.id}`);
}

function inspectWhatsAppIngressMessage(message: WAMessage): WhatsAppIngressFacts {
  const remoteJid = message.key?.remoteJid?.trim();
  const id = message.key?.id?.trim();
  if (!remoteJid || !id) {
    throw new WhatsAppIngressPermanentError(
      "missing-message-key",
      "WhatsApp ingress message is missing key.remoteJid or key.id",
    );
  }
  return {
    eventId: createWhatsAppDurableInboundMessageId({ remoteJid, id }),
    laneKey: remoteJid,
  };
}

export type WhatsAppDurableInboundQueue = ChannelIngressQueue<
  WhatsAppDurableInboundPayload,
  WhatsAppIngressMetadata
>;

export function createWhatsAppDurableInboundQueue(accountId: string): WhatsAppDurableInboundQueue {
  return getWhatsAppRuntime().state.openChannelIngressQueue<
    WhatsAppDurableInboundPayload,
    WhatsAppIngressMetadata
  >({
    accountId: sha256Hex(accountId).slice(0, 24),
    stateDir: getWhatsAppRuntime().state.resolveStateDir(),
  });
}

function resolveWhatsAppIngressNonRetryableFailure(error: unknown) {
  return error instanceof WhatsAppIngressPermanentError
    ? { reason: error.reason, message: error.message }
    : null;
}

function orderWhatsAppIngressRecords<
  T extends { id: string; receivedAt: number; payload: WhatsAppDurableInboundPayload },
>(records: readonly T[]): T[] {
  const order = (record: T) =>
    typeof record.payload?.receiveOrder === "number" ? record.payload.receiveOrder : 0;
  return records.toSorted(
    (left, right) =>
      left.receivedAt - right.receivedAt ||
      order(left) - order(right) ||
      left.id.localeCompare(right.id),
  );
}

export function createWhatsAppIngressMonitor(params: {
  queue: WhatsAppDurableInboundQueue;
  dispatch: (
    admission: WhatsAppIngressAdmission,
    lifecycle: WhatsAppIngressLifecycle,
  ) => Promise<WhatsAppIngressDispatchResult> | WhatsAppIngressDispatchResult;
  onLog?: (message: string) => void;
  onError?: (error: unknown) => void;
  onActivityChange?: (active: boolean) => void;
  pollIntervalMs: number;
}) {
  const refreshClaim = params.queue.refreshClaim?.bind(params.queue);
  const queue: WhatsAppDurableInboundQueue = Object.create(params.queue);
  queue.listPending = async (options) =>
    orderWhatsAppIngressRecords(await params.queue.listPending(options));
  if (params.queue.listUnsettled) {
    queue.listUnsettled = async (options) => {
      const rows = await params.queue.listUnsettled!(options);
      return {
        pending: orderWhatsAppIngressRecords(rows.pending),
        claims: orderWhatsAppIngressRecords(rows.claims),
      };
    };
  }
  return createChannelIngressMonitor<
    WhatsAppIngressAdmission,
    WhatsAppDurableInboundPayload,
    WhatsAppDurableInboundPayload,
    WhatsAppIngressMetadata
  >({
    queue,
    inspect: (admission) => inspectWhatsAppIngressMessage(admission.message),
    payload: {
      version: WHATSAPP_DURABLE_INBOUND_PAYLOAD_VERSION,
      serialize: (admission, { receivedAt }) => ({
        ...admission,
        message: serializeWhatsAppDurableInboundMessage(admission.message),
        receivedAt,
      }),
      deserialize: (payload) => ({
        ...payload,
        message: deserializeWhatsAppDurableInboundMessage(payload.message),
      }),
      encode: ({ body }) => body,
      decode: (payload) => ({ version: WHATSAPP_DURABLE_INBOUND_PAYLOAD_VERSION, body: payload }),
      createClaimError: (kind) =>
        new WhatsAppIngressPermanentError(
          kind === "invalid-version" ? "invalid-payload" : "event-id-mismatch",
          kind === "invalid-version"
            ? "WhatsApp ingress row has an invalid payload version"
            : "WhatsApp ingress row identity does not match its transport message key",
        ),
    },
    deliver: (admission, lifecycle, claim) => {
      let metadata: WhatsAppIngressMetadata = claim.metadata ?? {};
      let pending = Promise.resolve();
      let adopted = false;
      const settle = async (action: () => void | Promise<void>) => {
        try {
          await pending;
        } finally {
          await action();
        }
      };
      return params.dispatch(admission, {
        ...lifecycle,
        groupHistory: {
          ingressId: claim.id,
          receivedAt: claim.receivedAt,
          restoredIngressIds: claim.metadata?.groupHistoryIngressIds,
          replayPollMs: Math.max(1, params.pollIntervalMs),
          read: (sessionKey) => claim.metadata?.groupHistory?.[sessionKey],
          capture: (sessionKey, snapshot, ingressIds = [claim.id]) => {
            if (adopted || !refreshClaim) {
              return pending;
            }
            const ownerId = ingressIds.at(-1) ?? claim.id;
            if (ownerId !== claim.id && metadata.groupHistoryIngressIds?.at(-1) === ownerId) {
              return pending;
            }
            const next =
              ownerId === claim.id
                ? {
                    ...metadata,
                    groupHistory: {
                      ...metadata.groupHistory,
                      [sessionKey]: structuredClone(snapshot),
                    },
                    groupHistoryIngressIds: [...ingressIds],
                  }
                : { ...metadata, groupHistoryIngressIds: [ownerId] };
            metadata = next;
            pending = pending.then(async () => {
              if (!(await refreshClaim(claim, { metadata: next }))) {
                throw new Error("WhatsApp group history lost its ingress claim");
              }
            });
            return pending;
          },
          settled: () => pending,
        },
        onAdopted: async () => {
          await pending;
          await lifecycle.onAdopted();
          adopted = true;
        },
        onAbandoned: () => settle(lifecycle.onAbandoned),
        onCancelled: () => settle(() => lifecycle.onCancelled?.()),
        onFailed: (error) => settle(() => lifecycle.onFailed?.(error)),
        onDropped: (reason) => settle(() => lifecycle.onDropped?.(reason)),
      });
    },
    pollIntervalMs: params.pollIntervalMs,
    retention: {
      completedTtlMs: 7 * 24 * 60 * 60 * 1_000,
      completedMaxEntries: 5_000,
      failedMaxEntries: 450,
    },
    drain: {
      deferredLaneOccupancy: "release",
      omitMetadataKeysOnFailure: ["groupHistory", "groupHistoryIngressIds"],
      resolveNonRetryableFailure: resolveWhatsAppIngressNonRetryableFailure,
      deriveLaneKey: (record) => {
        try {
          return inspectWhatsAppIngressMessage(
            deserializeWhatsAppDurableInboundMessage(record.payload.message),
          ).laneKey;
        } catch {
          return record.id;
        }
      },
      ...(params.onLog ? { onLog: params.onLog } : {}),
    },
    admissionMode: "while-running",
    createStoppedError: () => new Error("WhatsApp ingress monitor is stopped."),
    ...(params.onError ? { onError: params.onError } : {}),
    ...(params.onActivityChange ? { onActivityChange: params.onActivityChange } : {}),
  });
}
