import type { webhook } from "@line/bot-sdk";
import { fanInChannelIngressLifecycles } from "openclaw/plugin-sdk/channel-ingress-runtime";
import {
  bindIngressLifecycleToReplyOptions,
  createChannelIngressMonitor,
  DEFAULT_INGRESS_ADOPTION_STALL_MS,
  DEFAULT_INGRESS_RETRY_MAX_ATTEMPTS,
  type ChannelIngressMonitorLifecycle,
  type ChannelIngressQueue,
} from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { danger, type RuntimeEnv, warn } from "openclaw/plugin-sdk/runtime-env";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { runDetachedWebhookWork } from "openclaw/plugin-sdk/webhook-request-guards";
import { createLineImageSetIngressBuffer } from "./inbound-image-set.js";
import { getLineRuntime } from "./runtime.js";
import {
  eventIdFor,
  laneKeyFor,
  LINE_WEBHOOK_SPOOL_INVALID_EVENT_REASON,
  LINE_WEBHOOK_SPOOL_INVALID_PAYLOAD_MESSAGE,
  LINE_WEBHOOK_SPOOL_VERSION,
  LineWebhookPayloadError,
  type LineWebhookSpoolPayload,
} from "./webhook-spool-contract.js";

const LINE_WEBHOOK_DRAIN_INTERVAL_MS = 500;
const LINE_WEBHOOK_MAX_CONCURRENT_DELIVERIES = 8;
const LINE_WEBHOOK_DRAIN_SCAN_LIMIT = 100;
const LINE_WEBHOOK_ACTIVE_DELIVERY_STOP_GRACE_MS = 5_000;

export type LineWebhookTurnAdoptionLifecycle = ReturnType<
  typeof bindIngressLifecycleToReplyOptions
>["turnAdoptionLifecycle"];

export class LineWebhookTerminalDeliveryError extends Error {
  readonly reason = "delivery-side-effects-committed" as const;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LineWebhookTerminalDeliveryError";
  }
}

function parseStoredEvent(rawEvent: string): webhook.Event {
  let event: unknown;
  try {
    event = JSON.parse(rawEvent);
  } catch (error) {
    throw new LineWebhookPayloadError("LINE webhook event JSON is invalid.", { cause: error });
  }
  return event as webhook.Event;
}

function isLineAuthenticationFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const status = (error as { status?: unknown }).status;
  return status === 401 || status === 403;
}

function senderKeyFor(event: webhook.Event): string {
  const source = event.source;
  return source && "userId" in source && source.userId ? `user:${source.userId}` : "anonymous";
}

function resolveLineInboundImageSet(
  event: webhook.Event,
):
  | { setId: string; senderKey: string; messageId: string; index?: number; total?: number }
  | undefined {
  if (event.type !== "message" || event.message.type !== "image") {
    return undefined;
  }
  const imageSet = event.message.imageSet;
  return imageSet?.id
    ? {
        setId: imageSet.id,
        senderKey: senderKeyFor(event),
        messageId: event.message.id,
        ...(imageSet.index === undefined ? {} : { index: imageSet.index }),
        ...(imageSet.total === undefined ? {} : { total: imageSet.total }),
      }
    : undefined;
}

export function createLineWebhookSpool(options: {
  cfg?: OpenClawConfig;
  accountId: string;
  runtime: RuntimeEnv;
  deliver: (
    events: readonly webhook.Event[],
    destination: string,
    control: {
      turnAdoptionLifecycle: LineWebhookTurnAdoptionLifecycle;
      missingParts?: number;
    },
  ) => Promise<void>;
  queue?: ChannelIngressQueue<LineWebhookSpoolPayload>;
}) {
  const imageSets = createLineImageSetIngressBuffer<
    webhook.Event,
    ChannelIngressMonitorLifecycle
  >();
  const queue =
    options.queue ??
    getLineRuntime().state.openChannelIngressQueue<LineWebhookSpoolPayload>({
      accountId: options.accountId,
    });
  const activeDeliveries = new Set<Promise<void>>();
  let acceptsDeferredClaims = true;
  const monitor = createChannelIngressMonitor<
    {
      event: webhook.Event;
      destination: string;
    },
    {
      rawEvent: string;
      destination: string;
    },
    LineWebhookSpoolPayload
  >({
    queue,
    inspect: ({ event }) => {
      const eventId = eventIdFor(event);
      return { eventId, laneKey: laneKeyFor(event, eventId) };
    },
    payload: {
      version: LINE_WEBHOOK_SPOOL_VERSION,
      serialize: ({ event, destination }) => ({
        rawEvent: JSON.stringify(event),
        destination,
      }),
      deserialize: ({ rawEvent, destination }) => ({
        event: parseStoredEvent(rawEvent),
        destination,
      }),
      encode: ({ version, body }) => ({
        version,
        rawEvent: body.rawEvent,
        destination: body.destination,
      }),
      decode: (payload) => {
        if (typeof payload.rawEvent !== "string" || typeof payload.destination !== "string") {
          throw new LineWebhookPayloadError(LINE_WEBHOOK_SPOOL_INVALID_PAYLOAD_MESSAGE);
        }
        return {
          version: payload.version,
          body: { rawEvent: payload.rawEvent, destination: payload.destination },
        };
      },
      createClaimError: (kind) =>
        new LineWebhookPayloadError(
          kind === "invalid-version"
            ? LINE_WEBHOOK_SPOOL_INVALID_PAYLOAD_MESSAGE
            : "LINE webhook event identity changed after durable admission.",
        ),
    },
    deliver: async ({ event, destination }, lifecycle) => {
      const laneKey = laneKeyFor(event, eventIdFor(event));
      const imageSet = resolveLineInboundImageSet(event);
      let turnEvents: readonly webhook.Event[] = [event];
      let turnLifecycles: readonly (typeof lifecycle)[] = [lifecycle];
      let releaseLane: (() => void) | undefined;
      let missingParts: number | undefined;
      if (imageSet) {
        if (!acceptsDeferredClaims) {
          await lifecycle.onAbandoned();
          return undefined;
        }
        lifecycle.onDeferred();
        const set = await imageSets.admit({
          laneKey,
          setId: imageSet.setId,
          senderKey: imageSet.senderKey,
          messageId: imageSet.messageId,
          event,
          lifecycle,
          ...(imageSet.index === undefined ? {} : { index: imageSet.index }),
          ...(imageSet.total === undefined ? {} : { total: imageSet.total }),
        });
        if (!set) {
          return undefined;
        }
        if (set.missing) {
          missingParts = set.missing;
          options.runtime.error?.(
            danger(
              `line: image set ${imageSet.setId} delivered ${set.events.length} of the send's parts, ${set.missing} still missing`,
            ),
          );
        }
        turnEvents = set.events;
        turnLifecycles = set.lifecycles;
        releaseLane = set.finish;
      } else if (imageSets.isBusy(laneKey)) {
        if (!acceptsDeferredClaims) {
          await lifecycle.onAbandoned();
          return undefined;
        }
        lifecycle.onDeferred();
        releaseLane = await imageSets.enterLane(laneKey);
      }
      const fannedIn = fanInChannelIngressLifecycles(turnLifecycles);
      const boundLifecycle = bindIngressLifecycleToReplyOptions(
        fannedIn.lifecycle ?? lifecycle,
      ).turnAdoptionLifecycle;
      const delivery = options.deliver(turnEvents, destination, {
        ...(missingParts === undefined ? {} : { missingParts }),
        turnAdoptionLifecycle: {
          ...boundLifecycle,
          onDeferred: () => {
            if (!acceptsDeferredClaims) {
              void Promise.resolve()
                .then(() => boundLifecycle.onAbandoned())
                .catch((error: unknown) => {
                  options.runtime.error?.(
                    danger(
                      `line: failed to abandon a late webhook delivery: ${formatErrorMessage(error)}`,
                    ),
                  );
                });
              return;
            }
            boundLifecycle.onDeferred();
          },
        },
      });
      activeDeliveries.add(delivery);
      try {
        await delivery;
      } catch (error) {
        await fannedIn.abandon(error);
        throw error;
      } finally {
        activeDeliveries.delete(delivery);
        releaseLane?.();
      }
      if (stopTask) {
        await fannedIn.abandon();
      } else {
        await fannedIn.settle();
      }
      return undefined;
    },
    pollIntervalMs: LINE_WEBHOOK_DRAIN_INTERVAL_MS,
    retention: {
      pruneIntervalMs: 0,
      completedMaxEntries: 4096,
      failedMaxEntries: 4096,
    },
    appendRetryDelaysMs: [0],
    waitForDeliveryIdleBeforeRepump: false,
    waitForDeliveryIdleOnStop: false,
    deferredClaims: "manual",
    runPumpTask: runDetachedWebhookWork,
    admissionMode: "durable-after-stop",
    drain: {
      adoptionStallTimeoutMs: DEFAULT_INGRESS_ADOPTION_STALL_MS,
      deferredLaneOccupancy: "release",
      orderBy: "received",
      scanLimit: LINE_WEBHOOK_DRAIN_SCAN_LIMIT,
      startLimit: LINE_WEBHOOK_MAX_CONCURRENT_DELIVERIES,
      retryPolicy: {
        maxAttempts: DEFAULT_INGRESS_RETRY_MAX_ATTEMPTS,
        deadLetterMinAgeMs: 0,
      },
      resolveNonRetryableFailure: (error) => {
        if (error instanceof LineWebhookPayloadError) {
          return { reason: LINE_WEBHOOK_SPOOL_INVALID_EVENT_REASON, message: error.message };
        }
        if (error instanceof LineWebhookTerminalDeliveryError) {
          return { reason: error.reason, message: error.message };
        }
        if (isLineAuthenticationFailure(error)) {
          return { reason: "authentication-failed", message: formatErrorMessage(error) };
        }
        return null;
      },
      onLog: (message) => options.runtime.error?.(danger(`line: ${message}`)),
    },
    createStoppedError: () => new Error("LINE webhook spool is stopped."),
    onError: (error) =>
      options.runtime.error?.(
        danger(`line: webhook spool drain failed: ${formatErrorMessage(error)}`),
      ),
  });
  let stopTask: Promise<void> | undefined;

  return {
    accept: async (body: webhook.CallbackRequest): Promise<"durable" | "ignored"> => {
      const events = (body.events ?? []).filter((event) => event.mode !== "standby");
      if (events.length === 0) {
        return "ignored";
      }
      const admissions = await monitor.admitBatch(
        events.map((event) => ({ event, destination: body.destination ?? "" })),
        { receivedAt: Date.now() },
      );
      return admissions.some((admission) => admission.kind === "durable") ? "durable" : "ignored";
    },
    start: () => {
      if (!stopTask) {
        monitor.start();
      }
    },
    stop: () => {
      stopTask ??= (async () => {
        const pauseTask = monitor.pause();
        await pauseTask;
        try {
          const graceMs = resolveTimeoutMs(
            "plugin.line.webhook-stop",
            LINE_WEBHOOK_ACTIVE_DELIVERY_STOP_GRACE_MS,
            options.cfg,
          );
          const deliveriesSettled = await raceWithTimeout(
            Promise.allSettled(activeDeliveries).then(() => true),
            graceMs,
            () => false,
            { ref: false },
          );
          if (!deliveriesSettled) {
            options.runtime.log(
              warn(
                `line: timed out after ${graceMs}ms waiting for active webhook deliveries; releasing drain ownership`,
              ),
            );
          }
          await monitor.waitForDeferredClaims();
          acceptsDeferredClaims = false;
          if (deliveriesSettled) {
            await monitor.waitForIdle();
          }
        } finally {
          await monitor.stop();
        }
      })();
      return stopTask;
    },
  };
}
