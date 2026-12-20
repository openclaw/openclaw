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
import { projectWhatsAppInboundMessage } from "./extract.js";
import { isJidGroup } from "./runtime-api.js";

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
    restoredIngressIds?: readonly string[];
    replayPollMs?: number;
    read: (sessionKey: string) => GroupHistorySnapshot | undefined;
    capture: (
      sessionKey: string,
      snapshot: GroupHistorySnapshot,
      ingressIds?: readonly string[],
      membership?: Promise<void>,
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
  const directAudio =
    /@(s\.whatsapp\.net|c\.us|lid|hosted|hosted\.lid)$/i.test(remoteJid) &&
    projectWhatsAppInboundMessage(message.message ?? undefined).some(
      (content) => content.audioMessage,
    );
  return {
    eventId: createWhatsAppDurableInboundMessageId({ remoteJid, id }),
    laneKey: directAudio ? `${remoteJid}:audio` : remoteJid,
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
  let lastNewId: string | undefined;
  return createChannelIngressMonitor<
    WhatsAppIngressAdmission,
    WhatsAppDurableInboundPayload,
    WhatsAppDurableInboundPayload,
    WhatsAppIngressMetadata
  >({
    queue: params.queue,
    onDurableAdmission: (_, { facts, isNew }) => {
      lastNewId = isNew ? facts.eventId : undefined;
    },
    inspect: (admission) => inspectWhatsAppIngressMessage(admission.message),
    reuseAdmissionFactsForFreshClaims: true,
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
    deliver: async (admission, lifecycle, claim) => {
      let restored = claim.metadata;
      if (claim.id === lastNewId) {
        lastNewId = undefined;
      } else if (
        isJidGroup(admission.message.key.remoteJid ?? "") &&
        restored?.groupHistoryIngressIds?.at(-1) !== claim.id
      ) {
        const waiting = params.queue.listUnsettled
          ? (await params.queue.listUnsettled({ laneKey: claim.laneKey })).pending
          : await params.queue.listPending({ limit: "all" });
        const owner = waiting.find((row) => {
          const ids = row.metadata?.groupHistoryIngressIds;
          return row.laneKey === claim.laneKey && ids?.at(-1) === row.id && ids.includes(claim.id);
        });
        restored = owner?.metadata ?? restored;
      }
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
          restoredIngressIds: restored?.groupHistoryIngressIds,
          replayPollMs: Math.max(1, params.pollIntervalMs),
          read: (sessionKey) => restored?.groupHistory?.[sessionKey],
          capture: (sessionKey, snapshot, batchIds, membership) => {
            if (
              adopted ||
              !refreshClaim ||
              (!batchIds &&
                !snapshot.entries.length &&
                !snapshot.truncated &&
                !snapshot.replyTarget &&
                !metadata.groupHistory?.[sessionKey])
            ) {
              return pending;
            }
            const ingressIds = batchIds ?? [claim.id];
            const next = { ...metadata, groupHistoryIngressIds: ingressIds };
            if (ingressIds.at(-1) === claim.id) {
              next.groupHistory = {
                ...metadata.groupHistory,
                [sessionKey]: structuredClone(snapshot),
              };
            }
            metadata = next;
            pending = Promise.allSettled([pending, membership]).then(async ([, link]) => {
              if (link.status === "rejected") {
                throw link.reason;
              }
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
      reconcileStoredLaneKey: (_record, stored, derived) => derived === `${stored}:audio`,
      receiveOrder: (payload) => payload?.receiveOrder ?? 0,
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
