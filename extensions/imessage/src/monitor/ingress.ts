import {
  createChannelIngressError,
  createChannelIngressMonitor,
  type ChannelIngressQueue,
  type ChannelIngressMonitorDeliveryResult,
  type ChannelIngressMonitorLifecycle,
} from "openclaw/plugin-sdk/channel-outbound";
import { isRecord } from "openclaw/plugin-sdk/channel-secret-basic-runtime";
import { collectErrorGraphCandidates, formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { asSafeIntegerInRange } from "openclaw/plugin-sdk/string-coerce-runtime";
import { getIMessageRuntime } from "../runtime.js";
import type { createIMessageGroupHistory } from "./group-history.js";
import { parseIMessageNotification } from "./parse-notification.js";
import type { IMessagePayload } from "./types.js";

const IMESSAGE_INGRESS_PAYLOAD_VERSION = 1;
const IMESSAGE_INGRESS_DRAIN_INTERVAL_MS = 1_000;

type IMessageIngressPayload = {
  version: number;
  receivedAt: number;
  raw: unknown;
  catchup?: boolean;
};

type IMessageIngressBody = Omit<IMessageIngressPayload, "version">;

type IMessageIngressRaw = {
  raw: unknown;
  catchup?: boolean;
  receivedAt?: number;
  message?: IMessagePayload;
};

export type IMessageIngressLifecycle = Omit<ChannelIngressMonitorLifecycle, "admission">;

type IMessageIngressDispatchResult = ChannelIngressMonitorDeliveryResult;

type IMessageIngressFacts = ReturnType<typeof inspectIMessageIngress>;

type IMessageIngressDispatch = (
  message: IMessagePayload,
  lifecycle: IMessageIngressLifecycle,
  receivedAt: number,
  provenance?: { catchup?: boolean },
) => Promise<IMessageIngressDispatchResult | void> | IMessageIngressDispatchResult | void;

const IMessageIngressPayloadError = createChannelIngressError("IMessageIngressPayloadError");

function rawMessageRecord(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) {
    return null;
  }
  return isRecord(raw.message) ? raw.message : null;
}

function rawRowid(raw: unknown): number | null {
  return asSafeIntegerInRange(rawMessageRecord(raw)?.id, { min: 0 }) ?? null;
}

function inspectIMessageIngress(raw: unknown) {
  const message = rawMessageRecord(raw);
  const guid = typeof message?.guid === "string" ? message.guid.trim() : "";
  if (!guid) {
    throw new IMessageIngressPayloadError("iMessage ingress row is missing its stable GUID.");
  }
  const rowid = rawRowid(raw);
  if (rowid === null) {
    throw new IMessageIngressPayloadError("iMessage ingress row is missing its ROWID.");
  }
  const chatId = message?.chat_id;
  if (typeof chatId !== "number" || !Number.isSafeInteger(chatId)) {
    throw new IMessageIngressPayloadError("iMessage ingress row is missing its chat id.");
  }
  const createdAt = message?.created_at;
  return {
    eventId: guid,
    laneKey: `chat:${chatId}`,
    rowid,
    ...(typeof createdAt === "string" ? { createdAt } : {}),
  };
}

function decodeIMessageIngressPayload(
  payload: IMessageIngressPayload,
  eventId: string,
): { version: unknown; body: IMessageIngressBody } {
  if (typeof payload.receivedAt !== "number" || !Number.isFinite(payload.receivedAt)) {
    throw new IMessageIngressPayloadError(`iMessage ingress payload ${eventId} is invalid.`);
  }
  return {
    version: payload.version,
    body: {
      receivedAt: payload.receivedAt,
      raw: payload.raw,
      ...(payload.catchup ? { catchup: true } : {}),
    },
  };
}

function deserializeIMessageIngress(
  body: IMessageIngressBody,
  eventId: string,
  discard?: (guid: string) => void,
): IMessageIngressRaw {
  const message = parseIMessageNotification(body.raw);
  if (!message) {
    discard?.(eventId);
    throw new IMessageIngressPayloadError(`iMessage ingress payload ${eventId} is invalid.`);
  }
  return {
    raw: body.raw,
    receivedAt: body.receivedAt,
    message,
    ...(body.catchup ? { catchup: true } : {}),
  };
}

function isIMessageAuthenticationFailure(error: unknown): boolean {
  return collectErrorGraphCandidates(error, (current) => [
    current.cause,
    current.error,
    current.original,
  ]).some((candidate) => {
    const message = formatErrorMessage(candidate).toLowerCase();
    return (
      (message.includes("full disk access") && message.includes("chat.db")) ||
      (message.includes("authorization denied") && message.includes("messages"))
    );
  });
}

function resolveIMessageIngressNonRetryableFailure(error: unknown) {
  if (error instanceof IMessageIngressPayloadError) {
    return { reason: "invalid-event", message: error.message };
  }
  if (isIMessageAuthenticationFailure(error)) {
    return { reason: "authentication-failed", message: formatErrorMessage(error) };
  }
  return null;
}

export function createIMessageDurableIngress(options: {
  accountId: string;
  abortSignal?: AbortSignal;
  queue?: ChannelIngressQueue<IMessageIngressPayload>;
  dispatch: IMessageIngressDispatch;
  groupHistory?: ReturnType<typeof createIMessageGroupHistory>;
  dispatchPriority?: IMessageIngressDispatch;
  runtime: Pick<RuntimeEnv, "error" | "log">;
  onDurableEnqueue?: (facts: IMessageIngressFacts) => void | Promise<void>;
  onDurableEnqueueFailure?: (rowid: number | null, error: unknown) => void | Promise<void>;
}) {
  const queue =
    options.queue ??
    getIMessageRuntime().state.openChannelIngressQueue<IMessageIngressPayload>({
      accountId: options.accountId,
    });
  const dispatchAdmissionQueue = new KeyedAsyncQueue();
  const priorityDispatchQueue = new KeyedAsyncQueue();
  const monitor = createChannelIngressMonitor<
    IMessageIngressRaw,
    IMessageIngressBody,
    IMessageIngressPayload
  >({
    queue,
    abortSignal: options.abortSignal,
    // A broken pipe can stop dispatch while stdout still has complete frames.
    // Persist those for the replacement watch before advancing its cursor.
    admissionMode: "durable-after-stop",
    // A debounce timer can start delivery after enqueue returns. Keep the
    // claim owner alive until that batch has settled, even during shutdown.
    deferredClaims: "wait-on-stop",
    inspect: (event, context) => {
      try {
        return inspectIMessageIngress(event.raw);
      } catch (error) {
        if (context.phase === "claim") {
          throw new IMessageIngressPayloadError(
            `iMessage ingress payload ${context.claimedId} is invalid.`,
            { cause: error },
          );
        }
        throw error;
      }
    },
    payload: {
      version: IMESSAGE_INGRESS_PAYLOAD_VERSION,
      serialize: (event, { receivedAt }) => ({
        receivedAt,
        raw: event.raw,
        ...(event.catchup ? { catchup: true } : {}),
      }),
      deserialize: (body, { claim }) =>
        deserializeIMessageIngress(body, claim.id, options.groupHistory?.discard),
      encode: ({ body }) => ({ version: IMESSAGE_INGRESS_PAYLOAD_VERSION, ...body }),
      decode: (payload, { claim }) => decodeIMessageIngressPayload(payload, claim.id),
      createClaimError: (_kind, claim) =>
        new IMessageIngressPayloadError(`iMessage ingress payload ${claim.id} is invalid.`),
    },
    deliver: async (event, lifecycle, record) => {
      if (!event.message || event.receivedAt === undefined) {
        throw new IMessageIngressPayloadError(`iMessage ingress payload ${record.id} is invalid.`);
      }
      const message = event.message;
      const receivedAt = event.receivedAt;
      const lane = record.laneKey ?? record.id;
      const provenance = event.catchup ? { catchup: true } : {};
      let deferred = false;
      try {
        options.groupHistory?.buffer(message);
        // Shutdown can cancel a claim while it waits behind another message
        // in either lane. Return it without dispatch or retry accounting.
        const enqueue = (tasks: KeyedAsyncQueue, dispatch?: IMessageIngressDispatch) =>
          tasks.enqueue<IMessageIngressDispatchResult | void>(lane, async () =>
            lifecycle.abortSignal.aborted
              ? { kind: "pending" }
              : dispatch?.(message, lifecycle, receivedAt, provenance),
          );
        const result =
          (await enqueue(priorityDispatchQueue, options.dispatchPriority)) ??
          (await enqueue(dispatchAdmissionQueue, options.dispatch));
        deferred = result?.kind === "deferred";
        return result;
      } finally {
        if (!deferred) {
          options.groupHistory?.discard(record.id);
        }
      }
    },
    pollIntervalMs: IMESSAGE_INGRESS_DRAIN_INTERVAL_MS,
    retention: {
      completedTtlMs: 4 * 60 * 60 * 1_000,
      completedMaxEntries: 10_000,
      failedMaxEntries: 1_000,
    },
    appendRetryDelaysMs: [0],
    onDurableAdmission: async (event) => {
      await options.onDurableEnqueue?.(inspectIMessageIngress(event.raw));
    },
    onAdmissionFailure: async (event, error) => {
      await options.onDurableEnqueueFailure?.(rawRowid(event.raw), error);
    },
    drain: {
      deriveLaneKey: (record) => `${record.laneKey ?? "event"}:${record.id}`,
      resolveNonRetryableFailure: resolveIMessageIngressNonRetryableFailure,
      onLog: (message) => options.runtime.log?.(`imessage ${message}`),
    },
    onError: (error) =>
      options.runtime.error?.(`imessage: ingress drain failed: ${formatErrorMessage(error)}`),
  });

  return {
    receive: async (raw: unknown, receiveOpts?: { catchup?: boolean }) => {
      const row = rawMessageRecord(raw);
      if (row?.type === "edited") {
        const message = parseIMessageNotification(raw);
        if (message && !receiveOpts?.catchup) {
          options.groupHistory?.edit(message);
        }
        return;
      }
      const discard = row ? options.groupHistory?.buffer(row) : undefined;
      try {
        const result = await monitor.admit({
          raw,
          ...(receiveOpts?.catchup ? { catchup: true } : {}),
        });
        if (result.queueResult?.kind !== "accepted") {
          discard?.();
        }
      } catch (error) {
        discard?.();
        throw error;
      }
    },
    start: monitor.start,
    // Stop must signal unadopted dispatches before joining them. Waiting for
    // idle here would block the cancellation those dispatches are waiting for.
    stop: monitor.stop,
    waitForIdle: monitor.waitForIdle,
  };
}
