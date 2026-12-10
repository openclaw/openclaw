import { createHash } from "node:crypto";
import type { WAMessage } from "baileys";
import {
  createChannelIngressMonitor,
  type ChannelIngressMonitorDeliveryResult,
  type ChannelIngressMonitorLifecycle,
  type ChannelIngressQueue,
} from "openclaw/plugin-sdk/channel-outbound";
import { getWhatsAppRuntime } from "../runtime.js";
import {
  deserializeWhatsAppDurableInboundMessage,
  serializeWhatsAppDurableInboundMessage,
  WhatsAppIngressPermanentError,
  type SerializedWhatsAppDurableInboundMessage,
} from "./durable-payload.js";
import type { WhatsAppGroupHistoryEntry } from "./types.js";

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

export type WhatsAppDurableInboundMetadata = {
  admittedGroupHistory?: WhatsAppGroupHistoryEntry[];
};

export type WhatsAppIngressAdmission = Omit<WhatsAppDurableInboundPayload, "message"> & {
  message: WAMessage;
  admittedGroupHistory?: WhatsAppGroupHistoryEntry[];
};

function readAdmittedGroupHistory(metadata: unknown): WhatsAppGroupHistoryEntry[] | undefined {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return undefined;
  }
  const raw = (metadata as { admittedGroupHistory?: unknown }).admittedGroupHistory;
  if (!Array.isArray(raw) || raw.length === 0) {
    return undefined;
  }
  const entries = raw.filter(
    (entry): entry is WhatsAppGroupHistoryEntry =>
      Boolean(entry) &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      typeof (entry as { sender?: unknown }).sender === "string" &&
      typeof (entry as { body?: unknown }).body === "string",
  );
  return entries.length > 0 ? entries : undefined;
}

export type WhatsAppIngressLifecycle = Omit<ChannelIngressMonitorLifecycle, "admission">;

type WhatsAppIngressDispatchResult = ChannelIngressMonitorDeliveryResult;

type WhatsAppIngressFacts = {
  eventId: string;
  laneKey: string;
};

function hashNamespacePart(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

export function createWhatsAppDurableInboundMessageId(params: {
  remoteJid: string;
  id: string;
}): string {
  return createHash("sha256").update(`${params.remoteJid}\n${params.id}`).digest("hex");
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
  WhatsAppDurableInboundMetadata
>;

/** Account-scoped queue shared with the pre-drain WhatsApp receive journal. */
export function createWhatsAppDurableInboundQueue(accountId: string): WhatsAppDurableInboundQueue {
  return getWhatsAppRuntime().state.openChannelIngressQueue<
    WhatsAppDurableInboundPayload,
    WhatsAppDurableInboundMetadata
  >({
    accountId: hashNamespacePart(accountId),
    stateDir: getWhatsAppRuntime().state.resolveStateDir(),
  });
}

function resolveWhatsAppIngressNonRetryableFailure(error: unknown) {
  return error instanceof WhatsAppIngressPermanentError
    ? { reason: error.reason, message: error.message }
    : null;
}

/** Shared monitor with per-conversation lanes and completion at reply-lane adoption. */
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
  return createChannelIngressMonitor<
    WhatsAppIngressAdmission,
    WhatsAppDurableInboundPayload,
    WhatsAppDurableInboundPayload,
    WhatsAppDurableInboundMetadata
  >({
    queue: params.queue,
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
      // This shipped queue shape predates the shared envelope. Treat it as v1
      // without rewriting or rejecting durable rows accepted by the beta.
      decode: (payload) => ({ version: WHATSAPP_DURABLE_INBOUND_PAYLOAD_VERSION, body: payload }),
      createClaimError: (kind) =>
        new WhatsAppIngressPermanentError(
          kind === "invalid-version" ? "invalid-payload" : "event-id-mismatch",
          kind === "invalid-version"
            ? "WhatsApp ingress row has an invalid payload version"
            : "WhatsApp ingress row identity does not match its transport message key",
        ),
    },
    // WhatsApp can retain adoption for its debounce/reply lane. Require an explicit
    // outcome so a retained callback cannot fall through to the monitor's terminal default.
    deliver: (admission, lifecycle, claim) => {
      const admittedGroupHistory = readAdmittedGroupHistory(claim.metadata);
      return params.dispatch(
        admittedGroupHistory ? { ...admission, admittedGroupHistory } : admission,
        lifecycle,
      );
    },
    pollIntervalMs: params.pollIntervalMs,
    retention: {
      completedTtlMs: 7 * 24 * 60 * 60 * 1_000,
      completedMaxEntries: 5_000,
      failedMaxEntries: 450,
    },
    drain: {
      // Debounce candidates share a reply lane, but retain separate durable claims.
      deferredLaneOccupancy: "release",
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
