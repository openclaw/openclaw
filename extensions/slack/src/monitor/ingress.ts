import type { App, Receiver, ReceiverEvent } from "@slack/bolt";
import { WebAPIPlatformError } from "@slack/web-api";
import {
  createChannelIngressError,
  createChannelIngressMonitor,
  type ChannelIngressMonitorLifecycle,
  type ChannelIngressQueue,
} from "openclaw/plugin-sdk/channel-outbound";
import {
  collectErrorGraphCandidates,
  extractErrorCode,
  formatErrorMessage,
} from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { PluginJsonValue } from "openclaw/plugin-sdk/plugin-entry";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { getSlackRuntime } from "../runtime.js";
import { parseSlackMessageEvent } from "../types.js";
import type { SlackIngressTurnLifecycle } from "./ingress.types.js";
import { buildSlackDebounceKey } from "./message-handler/debounce-key.js";
import { isNonRecoverableSlackAuthError } from "./reconnect-policy.js";
import { isTransientSlackApiError } from "./transient-api-error.js";

const SLACK_INGRESS_PAYLOAD_VERSION = 1;
const SLACK_INGRESS_POLL_INTERVAL_MS = 1_000;
const SLACK_BOLT_AUTHORIZATION_ERROR = "slack_bolt_authorization_error";

const SLACK_INGRESS_LIFECYCLE_CONTEXT_KEY = "openclawIngressLifecycle";
const SLACK_NATIVE_INGRESS_CONTEXT_KEY = "openclawSlackNativeIngress";
const nativeIngress = Symbol("slack-native-ingress");

type SlackIngressPayload = SlackIngressBody & { version: number };

type SlackRelayIngressEvent = {
  deliveryId: string;
  message: { channel: string; ts?: string; team?: string };
};

type SlackIngressRawEvent =
  | {
      kind: "events-api";
      body: PluginJsonValue;
      retryNum?: number;
      retryReason?: string;
      afterDurableAdmission?: () => Promise<void>;
    }
  | {
      kind: "relay";
      deliveryId: string;
      message: PluginJsonValue;
    };

type SlackIngressBody =
  | {
      receivedAt: number;
      kind: "events-api";
      body: PluginJsonValue;
      retryNum?: number;
      retryReason?: string;
    }
  | { receivedAt: number; kind: "relay"; message: PluginJsonValue };

type SlackRelayIngressDispatch = (
  message: PluginJsonValue,
  lifecycle: SlackIngressTurnLifecycle,
) => Promise<void>;

function resolveSlackRelayIngressEventId(event: SlackRelayIngressEvent): string {
  const ts = event.message.ts?.trim();
  if (!event.message.channel?.trim() || !ts) {
    return `relay:${event.deliveryId}`;
  }
  const team = event.message.team?.trim();
  return `message:${team ? `${team}:` : ""}${event.message.channel.trim()}:${ts}`;
}

type SlackDurableIngressOptions = {
  accountId: string;
  queue?: ChannelIngressQueue<SlackIngressPayload>;
  pollIntervalMs?: number;
  adoptionStallTimeoutMs?: number;
  onLog?: (message: string) => void;
  abortSignal?: AbortSignal;
};

type SlackDurableIngress = {
  wrapReceiver: (receiver: Receiver) => Receiver;
  acceptRelayEvent: (event: SlackRelayIngressEvent) => Promise<void>;
  attachRelayDispatch: (dispatch: SlackRelayIngressDispatch) => void;
  start: () => void;
  stop: () => Promise<void>;
  waitForIdle: () => Promise<void>;
};

const SlackIngressPayloadError = createChannelIngressError("SlackIngressPayloadError");

function resolveSlackEventId(body: unknown): string | null {
  return normalizeOptionalString(asOptionalRecord(body)?.event_id) ?? null;
}

function resolveSlackIngressLane(body: unknown, eventId: string): string {
  const envelope = asOptionalRecord(body);
  const event = asOptionalRecord(envelope?.event);
  const item = asOptionalRecord(event?.item);
  const assistantThread = asOptionalRecord(event?.assistant_thread);
  const team = asOptionalRecord(envelope?.team);
  const teamId =
    [envelope?.team_id, team?.id, event?.team].map(normalizeOptionalString).find(Boolean) ??
    "workspace";
  const channelId = [
    event?.channel,
    event?.channel_id,
    event?.new_channel_id,
    item?.channel,
    assistantThread?.channel_id,
  ]
    .map(normalizeOptionalString)
    .find(Boolean);
  if (channelId) {
    return `team:${teamId}:conversation:${channelId}`;
  }
  const userId = [event?.user, event?.user_id].map(normalizeOptionalString).find(Boolean);
  return userId ? `team:${teamId}:user:${userId}` : `event:${eventId}`;
}

function isSlackEventCallback(body: unknown): boolean {
  return asOptionalRecord(body)?.type === "event_callback";
}

function decodeSlackIngressPayload(
  payload: SlackIngressPayload,
  eventId: string,
): { version: unknown; body: SlackIngressBody } {
  if (payload.kind === "relay") {
    if (!parseSlackMessageEvent(payload.message)) {
      throw new SlackIngressPayloadError(`Slack relay ingress payload ${eventId} was invalid.`);
    }
    return { version: payload.version, body: payload };
  }
  if (
    payload.kind !== "events-api" ||
    !asOptionalRecord(payload.body) ||
    resolveSlackEventId(payload.body) !== eventId
  ) {
    throw new SlackIngressPayloadError(`Slack ingress payload ${eventId} was invalid.`);
  }
  return { version: payload.version, body: payload };
}

function inspectSlackIngress(raw: SlackIngressRawEvent): { eventId: string; laneKey: string } {
  if (raw.kind === "relay") {
    const eventId = resolveSlackRelayIngressEventId({
      deliveryId: raw.deliveryId,
      message: raw.message as SlackRelayIngressEvent["message"],
    });
    return {
      eventId,
      laneKey: resolveSlackIngressLane({ event: raw.message }, eventId),
    };
  }
  const eventId = resolveSlackEventId(raw.body);
  if (!eventId) {
    throw new SlackIngressPayloadError("Slack Events API envelope missing event_id.");
  }
  return { eventId, laneKey: resolveSlackIngressLane(raw.body, eventId) };
}

function resolveSlackIngressNonRetryableFailure(error: unknown) {
  const candidates = collectErrorGraphCandidates(error, (current) => [
    current.cause,
    current.error,
    current.original,
  ]);
  const transientAuthorizationFailure = candidates.some(isTransientSlackApiError);
  for (const candidate of candidates) {
    if (candidate instanceof SlackIngressPayloadError || candidate instanceof SyntaxError) {
      return { reason: "invalid-event", message: formatErrorMessage(candidate) };
    }
    if (
      (extractErrorCode(candidate) === SLACK_BOLT_AUTHORIZATION_ERROR &&
        !transientAuthorizationFailure) ||
      isNonRecoverableSlackAuthError(candidate)
    ) {
      return { reason: "slack-auth", message: formatErrorMessage(candidate) };
    }
    if (
      candidate instanceof WebAPIPlatformError &&
      (candidate.data.error === "not_enabled" || candidate.data.error === "not_allowed_token_type")
    ) {
      return { reason: "slack-api", message: formatErrorMessage(candidate) };
    }
  }
  return null;
}

export function resolveSlackIngressTurnLifecycle(
  context: unknown,
): SlackIngressTurnLifecycle | null {
  const candidate = asOptionalRecord(context)?.[SLACK_INGRESS_LIFECYCLE_CONTEXT_KEY];
  if (!candidate || typeof candidate !== "object") {
    return null;
  }
  const lifecycle = candidate as Partial<SlackIngressTurnLifecycle>;
  return typeof lifecycle.onAdopted === "function" && lifecycle.abortSignal instanceof AbortSignal
    ? (lifecycle as SlackIngressTurnLifecycle)
    : null;
}

export function resolveSlackSenderAuthentication(context: unknown): "verified" | "asserted" {
  return asOptionalRecord(context)?.[SLACK_NATIVE_INGRESS_CONTEXT_KEY] === nativeIngress
    ? "verified"
    : "asserted";
}

export function createSlackDurableIngress(
  options: SlackDurableIngressOptions,
): SlackDurableIngress {
  let app: App | undefined;
  let relayDispatch: SlackRelayIngressDispatch | undefined;
  const activeSessionTurns = new Map<string, Promise<void>>();
  const activeChannelTurns = new Map<string, Set<Promise<void>>>();
  const bufferedMessages = new Map<
    string,
    { key: string; routed: Promise<boolean>; failed: boolean }
  >();
  const monitor = createChannelIngressMonitor<
    SlackIngressRawEvent,
    SlackIngressBody,
    SlackIngressPayload
  >({
    queue:
      options.queue ??
      (() =>
        getSlackRuntime().state.openChannelIngressQueue<SlackIngressPayload>({
          accountId: options.accountId,
        })),
    inspect: inspectSlackIngress,
    payload: {
      version: SLACK_INGRESS_PAYLOAD_VERSION,
      serialize: (raw, { receivedAt }) =>
        raw.kind === "relay"
          ? { kind: "relay", receivedAt, message: raw.message }
          : {
              kind: "events-api",
              receivedAt,
              body: raw.body,
              ...(raw.retryNum === undefined ? {} : { retryNum: raw.retryNum }),
              ...(raw.retryReason === undefined ? {} : { retryReason: raw.retryReason }),
            },
      deserialize: (body, { claim }) =>
        body.kind === "relay"
          ? {
              kind: "relay",
              deliveryId: claim.id.startsWith("relay:") ? claim.id.slice(6) : claim.id,
              message: body.message,
            }
          : {
              kind: "events-api",
              body: body.body,
              ...(body.retryNum === undefined ? {} : { retryNum: body.retryNum }),
              ...(body.retryReason === undefined ? {} : { retryReason: body.retryReason }),
            },
      encode: ({ body }) => ({ version: SLACK_INGRESS_PAYLOAD_VERSION, ...body }),
      decode: (payload, { claim }) => decodeSlackIngressPayload(payload, claim.id),
      createClaimError: (_kind, claim) =>
        new SlackIngressPayloadError(`Slack ingress payload ${claim.id} was invalid.`),
    },
    onDurableAdmission: async (raw) => {
      if (raw.kind === "events-api") {
        await raw.afterDurableAdmission?.();
      }
    },
    deliver: async (raw, lifecycle, claim) => {
      const laneKey = claim.laneKey ?? inspectSlackIngress(raw).laneKey;
      const predecessor = bufferedMessages.get(laneKey);
      if (predecessor?.failed) {
        bufferedMessages.delete(laneKey);
        return { kind: "pending" };
      }
      const event = raw.kind === "events-api" ? asOptionalRecord(raw.body)?.event : undefined;
      const message = parseSlackMessageEvent(event);
      const debounceKey =
        message && !message.subtype && !message.bot_id && message.user
          ? buildSlackDebounceKey(message, options.accountId)
          : null;
      let releaseBuffer: ((ready: boolean) => void) | undefined;
      let releaseSession: (() => void) | undefined;
      let releaseChannel: (() => void) | undefined;
      let routedSession: string | undefined;
      let retainedAbortSignal = lifecycle.abortSignal;
      let adoptOnCompletion = false;
      const settleSession = () => {
        adoptOnCompletion = false;
        releaseSession?.();
      };
      const settleTurn = () => {
        releaseBuffer?.(false);
        settleSession();
        releaseChannel?.();
        retainedAbortSignal.removeEventListener("abort", settleTurn);
      };
      const settleRoutedTurn = async (settle: () => void | Promise<void>) => {
        try {
          await settle();
        } finally {
          settleTurn();
        }
      };
      const retainChannelTurn = () => {
        if (releaseChannel) {
          return;
        }
        const channelTurn = createDeferred<void>();
        const channelTurns = activeChannelTurns.get(laneKey) ?? new Set<Promise<void>>();
        channelTurns.add(channelTurn.promise);
        activeChannelTurns.set(laneKey, channelTurns);
        releaseChannel = () => channelTurn.resolve();
        void channelTurn.promise.then(() => {
          channelTurns.delete(channelTurn.promise);
          if (channelTurns.size === 0 && activeChannelTurns.get(laneKey) === channelTurns) {
            activeChannelTurns.delete(laneKey);
          }
        });
        retainedAbortSignal.addEventListener("abort", settleTurn, { once: true });
      };
      const deferBeforeRouting = () => {
        lifecycle.abortSignal.throwIfAborted();
        retainChannelTurn();
        adoptOnCompletion = true;
        lifecycle.onDeferred();
        monitor.requestDrain();
      };
      const routedLifecycle: SlackIngressTurnLifecycle & ChannelIngressMonitorLifecycle = {
        ...lifecycle,
        debouncePredecessor: predecessor?.routed,
        onDebounceBuffered: debounceKey
          ? () => {
              deferBeforeRouting();
              const routed = createDeferred<boolean>();
              const buffer = { key: debounceKey, routed: routed.promise, failed: false };
              bufferedMessages.set(laneKey, buffer);
              const settleBuffer = (ready: boolean) => {
                buffer.failed = !ready;
                if (ready && bufferedMessages.get(laneKey) === buffer) {
                  bufferedMessages.delete(laneKey);
                }
                routed.resolve(ready);
              };
              releaseBuffer = (ready) => {
                releaseBuffer = undefined;
                if (
                  !ready &&
                  extractErrorCode(lifecycle.abortSignal.reason) === "superseded" &&
                  predecessor?.key === debounceKey
                ) {
                  void predecessor.routed.then(settleBuffer);
                } else {
                  settleBuffer(ready);
                }
              };
              return { laneKey, lifecycle: routedLifecycle };
            }
          : undefined,
        onDispatchWaiting: () => {
          deferBeforeRouting();
          releaseBuffer?.(true);
          lifecycle.onAdoptionFinalizing();
        },
        onSessionRouted: async (sessionKey, onWaiting, abortSignal = lifecycle.abortSignal) => {
          if (routedSession !== undefined) {
            if (routedSession !== sessionKey) {
              throw new Error("Slack ingress session ownership changed after routing.");
            }
            return;
          }
          abortSignal.throwIfAborted();
          if (retainedAbortSignal !== abortSignal) {
            retainedAbortSignal.removeEventListener("abort", settleTurn);
            retainedAbortSignal = abortSignal;
            if (releaseChannel) {
              retainedAbortSignal.addEventListener("abort", settleTurn, { once: true });
            }
          }
          routedSession = sessionKey;
          adoptOnCompletion = true;
          const previousTurn = activeSessionTurns.get(sessionKey);
          const releasedCurrentTurn = createDeferred<void>();
          const currentTurn = previousTurn
            ? previousTurn.then(() => releasedCurrentTurn.promise)
            : releasedCurrentTurn.promise;
          activeSessionTurns.set(sessionKey, currentTurn);
          retainChannelTurn();
          void currentTurn.then(() => {
            if (activeSessionTurns.get(sessionKey) === currentTurn) {
              activeSessionTurns.delete(sessionKey);
            }
          });
          releaseSession = () => releasedCurrentTurn.resolve();
          releaseBuffer?.(true);
          lifecycle.onDeferred();
          if (previousTurn) {
            (onWaiting ?? lifecycle.onAdoptionFinalizing)();
          }
          monitor.requestDrain();
          await previousTurn;
          abortSignal.throwIfAborted();
        },
        onAdopted: () =>
          settleRoutedTurn(async () => {
            await lifecycle.onAdopted();
            releaseBuffer?.(true);
          }),
        onFailed: (error) => settleRoutedTurn(() => lifecycle.onFailed?.(error)),
        onCancelled: () => settleRoutedTurn(() => lifecycle.onCancelled?.()),
        onDeferred: () => {
          lifecycle.onDeferred();
          settleSession();
          monitor.requestDrain();
        },
        onAbandoned: () => settleRoutedTurn(() => lifecycle.onAbandoned()),
        onDropped: (reason) =>
          settleRoutedTurn(() =>
            lifecycle.onDropped ? lifecycle.onDropped(reason) : lifecycle.onAbandoned(),
          ),
      };
      try {
        if (predecessor && predecessor.key !== debounceKey) {
          if (!(await predecessor.routed)) {
            return { kind: "pending" };
          }
          lifecycle.abortSignal.throwIfAborted();
        }
        if (asOptionalRecord(event)?.type === "channel_id_changed") {
          const channelTurns = activeChannelTurns.get(laneKey);
          if (channelTurns && channelTurns.size > 0) {
            adoptOnCompletion = true;
            lifecycle.onAdoptionFinalizing();
            await Promise.all(channelTurns);
            lifecycle.abortSignal.throwIfAborted();
          }
        }
        if (raw.kind === "relay") {
          if (!relayDispatch) {
            throw new Error("Slack relay ingress dispatcher is not attached.");
          }
          await relayDispatch(raw.message, routedLifecycle);
        } else {
          if (!app) {
            throw new Error("Slack ingress receiver is not attached to a Bolt app.");
          }
          await app.processEvent({
            body: raw.body as ReceiverEvent["body"],
            ack: async () => {},
            ...(raw.retryNum === undefined ? {} : { retryNum: raw.retryNum }),
            ...(raw.retryReason === undefined ? {} : { retryReason: raw.retryReason }),
            customProperties: {
              [SLACK_INGRESS_LIFECYCLE_CONTEXT_KEY]: routedLifecycle,
              [SLACK_NATIVE_INGRESS_CONTEXT_KEY]: nativeIngress,
            },
          });
        }
        if (adoptOnCompletion) {
          await routedLifecycle.onAdopted();
        }
      } catch (error) {
        try {
          await lifecycle.onFailed?.(error);
        } finally {
          settleTurn();
        }
        throw error;
      }
      return undefined;
    },
    deferredClaims: "wait-on-stop",
    onActivityChange: (active) => {
      if (!active) {
        bufferedMessages.clear();
      }
    },
    pollIntervalMs: options.pollIntervalMs ?? SLACK_INGRESS_POLL_INTERVAL_MS,
    retention: "standard",
    appendRetryDelaysMs: [0],
    drain: {
      shouldSupersedePending: (candidate, pending) => {
        if (candidate.payload.kind !== "events-api" || pending.payload.kind !== "events-api") {
          return false;
        }
        const deletionBody = asOptionalRecord(candidate.payload.body);
        const originalBody = asOptionalRecord(pending.payload.body);
        const deletion = asOptionalRecord(deletionBody?.event);
        const original = asOptionalRecord(originalBody?.event);
        const deletedTs = normalizeOptionalString(deletion?.deleted_ts);
        return Boolean(
          deletion?.type === "message" &&
          deletion.subtype === "message_deleted" &&
          deletedTs &&
          deletedTs === original?.ts &&
          deletion.channel === original?.channel &&
          (original?.type === "message" || original?.type === "app_mention") &&
          normalizeOptionalString(deletionBody?.team_id) &&
          deletionBody?.team_id === originalBody?.team_id &&
          normalizeOptionalString(deletionBody?.api_app_id) &&
          deletionBody?.api_app_id === originalBody?.api_app_id,
        );
      },
      resolveNonRetryableFailure: resolveSlackIngressNonRetryableFailure,
      deferredLaneOccupancy: "release",
      deriveLaneKey: (record) =>
        record.payload.kind === "relay"
          ? resolveSlackIngressLane({ event: record.payload.message }, record.id)
          : resolveSlackIngressLane(record.payload.body, record.id),
      adoptionStallTimeoutMs: options.adoptionStallTimeoutMs,
      ...(options.onLog ? { onLog: options.onLog } : {}),
    },
    ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    onError: (error) => options.onLog?.(`slack ingress drain failed: ${formatErrorMessage(error)}`),
  });

  const acceptReceiverEvent = async (event: ReceiverEvent): Promise<void> => {
    if (!isSlackEventCallback(event.body)) {
      const receiverApp = app;
      if (!receiverApp) {
        throw new Error("Slack ingress receiver is not attached to a Bolt app.");
      }
      await monitor.dispatchDirect(() =>
        receiverApp.processEvent({
          ...event,
          customProperties: {
            ...event.customProperties,
            [SLACK_NATIVE_INGRESS_CONTEXT_KEY]: nativeIngress,
          },
        }),
      );
      return;
    }
    await monitor.admit({
      kind: "events-api",
      body: event.body as PluginJsonValue,
      ...(event.retryNum === undefined ? {} : { retryNum: event.retryNum }),
      ...(event.retryReason === undefined ? {} : { retryReason: event.retryReason }),
      afterDurableAdmission: () => event.ack(),
    });
  };

  const acceptRelayEvent = async (event: SlackRelayIngressEvent): Promise<void> => {
    await monitor.admit({
      kind: "relay",
      deliveryId: event.deliveryId,
      message: event.message as PluginJsonValue,
    });
  };

  return {
    wrapReceiver: (receiver) => ({
      init: (nextApp) => {
        app = nextApp;
        receiver.init({ processEvent: acceptReceiverEvent } as App);
      },
      start: (...args) => receiver.start(...args),
      stop: (...args) => receiver.stop(...args),
    }),
    acceptRelayEvent,
    attachRelayDispatch: (dispatch) => {
      relayDispatch = dispatch;
    },
    start: monitor.start,
    stop: monitor.stop,
    waitForIdle: monitor.waitForIdle,
  };
}
