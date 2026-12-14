import type { WAMessage } from "baileys";
import {
  createChannelIngressMonitor,
  type ChannelIngressMonitorDeliveryResult,
  type ChannelIngressMonitorLifecycle,
  type ChannelIngressQueue,
} from "openclaw/plugin-sdk/channel-outbound";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { getWhatsAppRuntime } from "../runtime.js";
import {
  deserializeWhatsAppDurableInboundMessage,
  serializeWhatsAppDurableInboundMessage,
  WhatsAppIngressPermanentError,
  type SerializedWhatsAppDurableInboundMessage,
} from "./durable-payload.js";
import type { WhatsAppGroupHistoryEntry, WhatsAppGroupText } from "./types.js";

const WHATSAPP_DURABLE_INBOUND_PAYLOAD_VERSION = 1;
const RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_HISTORY_BYTES = 64 * 1024;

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

type SavedGroupHistoryEntry = Pick<
  WhatsAppGroupHistoryEntry,
  "sender" | "senderJid" | "senderE164" | "id" | "timestamp" | "historyReceivedAt"
> & {
  body?: string;
  batchedMessages?: Pick<WhatsAppGroupText, "id" | "timestamp" | "body">[];
  media?: Pick<NonNullable<WhatsAppGroupHistoryEntry["media"]>[number], "kind">[];
};

export type WhatsAppDurableInboundMetadata = {
  admittedGroupHistory?: SavedGroupHistoryEntry[];
};

function batchBody(parts: SavedGroupHistoryEntry["batchedMessages"]) {
  return parts
    ?.map((part) => part.body)
    .filter(Boolean)
    .join("\n");
}

export function isGroupHistoryExpired(receivedAt: number, now: number) {
  return now - receivedAt >= RECEIPT_TTL_MS;
}

function saveHistory(
  rows: readonly SavedGroupHistoryEntry[],
  receivedAt: number,
  now = Date.now(),
) {
  const admittedGroupHistory: SavedGroupHistoryEntry[] = [];
  const metadata = { admittedGroupHistory };
  let bytes = Buffer.byteLength(JSON.stringify(metadata));
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row) {
      continue;
    }
    const original = Math.min(row.historyReceivedAt ?? receivedAt, receivedAt);
    if (!Number.isFinite(original) || isGroupHistoryExpired(original, now)) {
      continue;
    }
    const batchedMessages = row.batchedMessages?.map(({ id, timestamp, body }) => ({
      id,
      timestamp,
      body,
    }));
    const entry: SavedGroupHistoryEntry = {
      historyReceivedAt: original < receivedAt ? original : undefined,
      sender: row.sender,
      senderJid: row.senderJid,
      senderE164: row.senderE164,
      id: row.id,
      timestamp: row.timestamp,
      body: row.body === batchBody(batchedMessages) ? undefined : row.body,
      batchedMessages,
      media: row.media?.map(({ kind }) => ({ kind })),
    };
    bytes += Buffer.byteLength(JSON.stringify(entry)) + (admittedGroupHistory.length ? 1 : 0);
    if (bytes > MAX_HISTORY_BYTES) {
      break;
    }
    admittedGroupHistory.push(entry);
  }
  admittedGroupHistory.reverse();
  return metadata;
}

export type WhatsAppIngressAdmission = Omit<WhatsAppDurableInboundPayload, "message"> & {
  message: WAMessage;
};

export type WhatsAppIngressLifecycle = Omit<ChannelIngressMonitorLifecycle, "admission"> & {
  admittedGroupHistory?: WhatsAppGroupHistoryEntry[];
  replayOrder?: { receivedAt: number; id: string };
  isReplay?: boolean;
  hasBufferedMentionEdit?: boolean;
  saveGroupHistory?: (
    rows: WhatsAppGroupHistoryEntry[] | undefined,
    now?: number,
  ) => Promise<boolean>;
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
  WhatsAppDurableInboundMetadata
>;

export function createWhatsAppDurableInboundQueue(accountId: string): WhatsAppDurableInboundQueue {
  return getWhatsAppRuntime().state.openChannelIngressQueue<
    WhatsAppDurableInboundPayload,
    WhatsAppDurableInboundMetadata
  >({
    accountId: sha256Hex(accountId).slice(0, 24),
    clearMetadataOnTerminalFailure: true,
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
  const updateMetadata = params.queue.updateMetadata?.bind(params.queue);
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
      decode: (payload) => ({ version: WHATSAPP_DURABLE_INBOUND_PAYLOAD_VERSION, body: payload }),
      createClaimError: (kind) =>
        new WhatsAppIngressPermanentError(
          kind === "invalid-version" ? "invalid-payload" : "event-id-mismatch",
          kind === "invalid-version"
            ? "WhatsApp ingress row has an invalid payload version"
            : "WhatsApp ingress row identity does not match its transport message key",
        ),
    },
    deliver: async (admission, lifecycle, { id, receivedAt, claim, metadata }) => {
      const saveGroupHistory: WhatsAppIngressLifecycle["saveGroupHistory"] = updateMetadata
        ? async (rows, now) => {
            if (lifecycle.abortSignal.aborted) {
              return false;
            }
            for (const row of rows ?? []) {
              row.historyReceivedAt = Math.min(row.historyReceivedAt ?? receivedAt, receivedAt);
            }
            return updateMetadata(
              { id, claim },
              { metadata: rows ? saveHistory(rows, receivedAt, now) : undefined },
            );
          }
        : undefined;
      const saved = metadata?.admittedGroupHistory;
      const bounded = saved && saveHistory(saved, receivedAt).admittedGroupHistory;
      const admittedGroupHistory = bounded?.map((entry) =>
        Object.assign(entry, {
          historyReceivedAt: entry.historyReceivedAt ?? receivedAt,
          body: entry.body ?? batchBody(entry.batchedMessages) ?? "",
        }),
      );
      if (
        saveGroupHistory &&
        saved &&
        admittedGroupHistory &&
        saved.length !== admittedGroupHistory.length &&
        !(await saveGroupHistory(admittedGroupHistory))
      ) {
        return { kind: "pending" };
      }
      return params.dispatch(admission, {
        ...lifecycle,
        replayOrder: { receivedAt, id },
        admittedGroupHistory,
        saveGroupHistory,
      });
    },
    pollIntervalMs: params.pollIntervalMs,
    retention: {
      completedTtlMs: RECEIPT_TTL_MS,
      completedMaxEntries: 5_000,
      failedMaxEntries: 450,
    },
    drain: {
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
