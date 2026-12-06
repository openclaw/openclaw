import type { App, Receiver, ReceiverEvent } from "@slack/bolt";
import {
  createChannelIngressError,
  createChannelIngressMonitor,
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
import { isNonRecoverableSlackAuthError } from "./reconnect-policy.js";
import { isTransientSlackThreadLookupError } from "./thread-resolution.js";

const SLACK_INGRESS_PAYLOAD_VERSION = 1;
const SLACK_INGRESS_POLL_INTERVAL_MS = 1_000;
const SLACK_BOLT_AUTHORIZATION_ERROR = "slack_bolt_authorization_error";

const SLACK_INGRESS_LIFECYCLE_CONTEXT_KEY = "openclawIngressLifecycle";
// Socket/HTTP receivers authenticate before admission; the durable kind preserves
// that provenance across restarts, independently of the current configured mode.
const SLACK_NATIVE_INGRESS_CONTEXT_KEY = "openclawSlackNativeIngress";
const nativeIngress = Symbol("slack-native-ingress");

type SlackIngressPayload = SlackIngressBody & { version: number };

type SlackRelayIngressEvent = {
  deliveryId: string;
  message: { channel: string; ts?: string; team?: string };
};

// A bot-token history read isn't a signed Events API callback or a relay mention.
// Preserve that distinction through a crash between append and turn adoption.
type SlackHistoryIngressEvent = {
  kind: "history";
  scope: string;
  message: PluginJsonValue;
};

type SlackIngressRawEvent =
  | SlackHistoryIngressEvent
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
  | (SlackHistoryIngressEvent & { receivedAt: number })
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

// Relay frames have no Events API envelope. Keep the shipped logical identity
// (team:channel:ts); router delivery IDs have no documented redelivery stability.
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
  /** Durable-before-ack accept for relay frames; caller acks after this resolves. */
  acceptRelayEvent: (event: SlackRelayIngressEvent) => Promise<void>;
  /** Relay-mode dispatcher; claimed relay events retry until one is attached. */
  attachRelayDispatch: (dispatch: SlackRelayIngressDispatch) => void;
  acceptHistoryEvent: (scope: string, message: PluginJsonValue) => Promise<void>;
  attachHistoryDispatch: (
    dispatch: (
      event: SlackHistoryIngressEvent,
      lifecycle: SlackIngressTurnLifecycle,
    ) => Promise<void>,
  ) => void;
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
  // New-channel traffic must stay behind channel_id_changed migration work.
  // The new ID owns the post-change conversation lane, not the retired old ID.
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
  if (payload.kind === "history") {
    const message = parseSlackMessageEvent(payload.message);
    if (!payload.scope || !message?.ts || eventId !== `history:${payload.scope}:${message.ts}`) {
      throw new SlackIngressPayloadError("Invalid Slack history record.");
    }
    return { version: payload.version, body: payload };
  }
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
  if (raw.kind === "history") {
    const ts = parseSlackMessageEvent(raw.message)?.ts;
    if (!raw.scope || !ts) {
      throw new SlackIngressPayloadError("Missing Slack history identity.");
    }
    const eventId = `history:${raw.scope}:${ts}`;
    return { eventId, laneKey: resolveSlackIngressLane({ event: raw.message }, eventId) };
  }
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
  // Bolt wraps auth.test outages in AuthorizationError too. Keep the durable
  // event retryable for those failures; dispatch still requires authorization.
  const transientAuthorizationFailure = candidates.some(isTransientSlackThreadLookupError);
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
  let historyDispatch: Parameters<SlackDurableIngress["attachHistoryDispatch"]>[0] | undefined;
  const activeSessionTurns = new Map<string, Promise<void>>();
  const activeChannelTurns = new Map<string, Set<Promise<void>>>();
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
        raw.kind === "history"
          ? { ...raw, receivedAt }
          : raw.kind === "relay"
            ? { kind: "relay", receivedAt, message: raw.message }
            : {
                kind: "events-api",
                receivedAt,
                body: raw.body,
                ...(raw.retryNum === undefined ? {} : { retryNum: raw.retryNum }),
                ...(raw.retryReason === undefined ? {} : { retryReason: raw.retryReason }),
              },
      deserialize: (body, { claim }) =>
        body.kind === "history"
          ? { kind: "history", message: body.message, scope: body.scope }
          : body.kind === "relay"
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
    // Slack's HTTP acknowledgement is transport-private and must complete after
    // durable append but before the shared monitor makes the row drainable.
    onDurableAdmission: async (raw) => {
      if (raw.kind === "events-api") {
        await raw.afterDurableAdmission?.();
      }
    },
    deliver: async (raw, lifecycle, claim) => {
      const laneKey = claim.laneKey ?? inspectSlackIngress(raw).laneKey;
      let releaseSession: (() => void) | undefined;
      let releaseChannel: (() => void) | undefined;
      let routedSession: string | undefined;
      let adoptOnCompletion = false;
      const settleSession = () => {
        adoptOnCompletion = false;
        releaseSession?.();
      };
      const settleTurn = () => {
        settleSession();
        releaseChannel?.();
        lifecycle.abortSignal.removeEventListener("abort", settleTurn);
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
        lifecycle.abortSignal.addEventListener("abort", settleTurn, { once: true });
      };
      const routedLifecycle: SlackIngressTurnLifecycle = {
        ...lifecycle,
        onDispatchWaiting: () => {
          lifecycle.abortSignal.throwIfAborted();
          // Waiting for a twin's durable adoption must not occupy the channel
          // lane. Retain the migration fence until this event settles, though.
          retainChannelTurn();
          adoptOnCompletion = true;
          lifecycle.onDeferred();
          lifecycle.onAdoptionFinalizing();
          monitor.requestDrain();
        },
        onSessionRouted: async (sessionKey) => {
          if (routedSession !== undefined) {
            if (routedSession !== sessionKey) {
              throw new Error("Slack ingress session ownership changed after routing.");
            }
            return;
          }
          lifecycle.abortSignal.throwIfAborted();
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
          // Preserve shipped channel lanes until the prepared route proves its
          // session; channel-ID migration therefore still fences all traffic.
          lifecycle.onDeferred();
          if (previousTurn) {
            // A queued session turn owns its durable claim; its predecessor may
            // legitimately outlive the pre-adoption watchdog.
            lifecycle.onAdoptionFinalizing();
          }
          monitor.requestDrain();
          await previousTurn;
          lifecycle.abortSignal.throwIfAborted();
        },
        onAdopted: async () => {
          try {
            await lifecycle.onAdopted();
          } finally {
            settleTurn();
          }
        },
        onDeferred: () => {
          lifecycle.onDeferred();
          // Reply handoff releases session order; migration remains fenced
          // until the durable turn is actually adopted or abandoned.
          settleSession();
          monitor.requestDrain();
        },
        onAbandoned: async () => {
          try {
            await lifecycle.onAbandoned();
          } finally {
            settleTurn();
          }
        },
      };
      try {
        const event = raw.kind === "events-api" ? asOptionalRecord(raw.body)?.event : undefined;
        if (asOptionalRecord(event)?.type === "channel_id_changed") {
          const channelTurns = activeChannelTurns.get(laneKey);
          if (channelTurns && channelTurns.size > 0) {
            // A migration owns the channel lane while earlier routed sessions
            // settle; later channel traffic cannot overtake the config change.
            adoptOnCompletion = true;
            lifecycle.onAdoptionFinalizing();
            await Promise.all(channelTurns);
            lifecycle.abortSignal.throwIfAborted();
          }
        }
        if (raw.kind === "history") {
          if (!historyDispatch) {
            throw new Error("Slack history ingress dispatcher is not attached.");
          }
          await historyDispatch(raw, routedLifecycle);
        } else if (raw.kind === "relay") {
          if (!relayDispatch) {
            // Transient by design: a claim recovered before the relay source
            // reattaches must retry, not dead-letter, or restart recovery loses it.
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
    },
    deferredClaims: "wait-on-stop",
    pollIntervalMs: options.pollIntervalMs ?? SLACK_INGRESS_POLL_INTERVAL_MS,
    retention: "standard",
    appendRetryDelaysMs: [0],
    drain: {
      resolveNonRetryableFailure: resolveSlackIngressNonRetryableFailure,
      deferredLaneOccupancy: "release",
      // Shipped Slack rows did not store lanes, so replay still derives them from payloads.
      deriveLaneKey: (record) =>
        record.payload.kind !== "events-api"
          ? resolveSlackIngressLane({ event: record.payload.message }, record.id)
          : resolveSlackIngressLane(record.payload.body, record.id),
      ...(options.adoptionStallTimeoutMs === undefined
        ? {}
        : { adoptionStallTimeoutMs: options.adoptionStallTimeoutMs }),
      ...(options.onLog ? { onLog: options.onLog } : {}),
    },
    ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    onError: (error) => options.onLog?.(`slack ingress drain failed: ${formatErrorMessage(error)}`),
  });

  const acceptReceiverEvent = async (event: ReceiverEvent): Promise<void> => {
    if (!isSlackEventCallback(event.body)) {
      if (!app) {
        throw new Error("Slack ingress receiver is not attached to a Bolt app.");
      }
      await app.processEvent({
        ...event,
        customProperties: {
          ...event.customProperties,
          [SLACK_NATIVE_INGRESS_CONTEXT_KEY]: nativeIngress,
        },
      });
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
    wrapReceiver: (receiver) => {
      const client = Reflect.get(receiver as object, "client");
      const wrapped: Receiver & { client?: unknown } = {
        init: (nextApp) => {
          app = nextApp;
          receiver.init({ processEvent: acceptReceiverEvent } as App);
        },
        start: (...args) => receiver.start(...args),
        stop: (...args) => receiver.stop(...args),
        ...(client === undefined ? {} : { client }),
      };
      return wrapped;
    },
    acceptRelayEvent,
    attachRelayDispatch: (dispatch) => {
      relayDispatch = dispatch;
    },
    acceptHistoryEvent: async (scope, message) => {
      await monitor.admit({ kind: "history", scope, message });
    },
    attachHistoryDispatch: (dispatch) => {
      historyDispatch = dispatch;
    },
    start: monitor.start,
    stop: monitor.stop,
    waitForIdle: monitor.waitForIdle,
  };
}
