import {
  createChannelIngressError,
  createChannelIngressMonitor,
  type ChannelIngressQueue,
  type ChannelIngressMonitorDeliveryResult,
  type ChannelIngressMonitorLifecycle,
} from "openclaw/plugin-sdk/channel-outbound";
import { isRecord } from "openclaw/plugin-sdk/channel-secret-basic-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { channelHistoryEdits } from "openclaw/plugin-sdk/reply-history";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { getMattermostRuntime } from "../runtime.js";
import type { MattermostPost } from "./client.js";
import {
  parseMattermostEventPayload,
  parseMattermostPost,
  type MattermostEventPayload,
} from "./monitor-websocket.js";

const MATTERMOST_INGRESS_PAYLOAD_VERSION = 1;
const MATTERMOST_INGRESS_POLL_INTERVAL_MS = 1_000;

export type MattermostIngressLifecycle = Omit<ChannelIngressMonitorLifecycle, "admission">;

type MattermostIngressPayload = {
  version: 1;
  receivedAt: number;
  rawEvent: string;
};

export type MattermostIngressPost = MattermostPost & { user_id: string };
type HistoryEdit = { body: string };

type MattermostIngressDispatch = (
  post: MattermostIngressPost,
  payload: MattermostEventPayload,
  lifecycle: MattermostIngressLifecycle,
  historyEdit?: HistoryEdit,
) =>
  | Promise<ChannelIngressMonitorDeliveryResult | void>
  | ChannelIngressMonitorDeliveryResult
  | void;

const MattermostIngressPermanentError = createChannelIngressError<
  "invalid-event" | "mattermost-auth"
>("MattermostIngressPermanentError", { withReason: true });

function parseRawObject(raw: string, subject: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new MattermostIngressPermanentError(
      "invalid-event",
      `${subject} contains invalid JSON.`,
      { cause: error },
    );
  }
  if (!isRecord(parsed)) {
    throw new MattermostIngressPermanentError("invalid-event", `${subject} must be a JSON object.`);
  }
  return parsed;
}

function parseRawPost(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    return parseRawObject(value, "Mattermost posted event post");
  }
  if (isRecord(value)) {
    return value;
  }
  throw new MattermostIngressPermanentError(
    "invalid-event",
    "Mattermost posted event is missing its post object.",
  );
}

function requiredString(value: unknown, field: string): string {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  throw new MattermostIngressPermanentError(
    "invalid-event",
    `Mattermost posted event is missing ${field}.`,
  );
}

function inspectMattermostIngressEvent(rawEvent: string) {
  const envelope = parseRawObject(rawEvent, "Mattermost WebSocket event");
  if (envelope.event !== "posted") {
    return null;
  }
  const data = isRecord(envelope.data) ? envelope.data : null;
  const post = parseRawPost(data?.post);
  const eventId = requiredString(post.id, "post.id");
  const senderId = requiredString(post.user_id, "post.user_id");
  const broadcast = isRecord(envelope.broadcast) ? envelope.broadcast : null;
  const channelId =
    typeof post.channel_id === "string" && post.channel_id.trim()
      ? post.channel_id.trim()
      : typeof data?.channel_id === "string" && data.channel_id.trim()
        ? data.channel_id.trim()
        : requiredString(broadcast?.channel_id, "channel_id");
  return { eventId, laneKey: `channel:${channelId}`, channelId, senderId };
}

function resolveMattermostIngressNonRetryableFailure(error: unknown) {
  if (error instanceof MattermostIngressPermanentError) {
    return { reason: error.reason, message: error.message };
  }
  const message = formatErrorMessage(error);
  return /Mattermost API (?:401|403)\b/.test(message)
    ? { reason: "mattermost-auth", message }
    : null;
}

export function createMattermostIngressMonitor(options: {
  accountId: string;
  historyOwner: object;
  queue?: ChannelIngressQueue<MattermostIngressPayload>;
  dispatch: MattermostIngressDispatch;
  runtime: Pick<RuntimeEnv, "error" | "log">;
  pollIntervalMs?: number;
  adoptionStallTimeoutMs?: number;
  abortSignal?: AbortSignal;
}) {
  const pendingEdits = new Map<string, HistoryEdit>();
  const track = (channelId: string, messageId: string, senderId: string) =>
    channelHistoryEdits(options.historyOwner, channelId).track({ messageId, body: "" }, senderId);
  const monitor = createChannelIngressMonitor<
    { rawEvent: string; historyEdit?: HistoryEdit },
    Omit<MattermostIngressPayload, "version">,
    MattermostIngressPayload
  >({
    queue:
      options.queue ??
      (() =>
        getMattermostRuntime().state.openChannelIngressQueue<MattermostIngressPayload>({
          accountId: options.accountId,
        })),
    inspect: ({ rawEvent }) => inspectMattermostIngressEvent(rawEvent),
    onDurableAdmission: ({ historyEdit }, { facts, isNew }) => {
      if (isNew && historyEdit) {
        pendingEdits.set(facts.eventId, historyEdit);
      }
    },
    payload: {
      version: MATTERMOST_INGRESS_PAYLOAD_VERSION,
      serialize: ({ rawEvent }, { receivedAt }) => ({ receivedAt, rawEvent }),
      deserialize: ({ rawEvent }) => ({ rawEvent }),
      encode: ({ body }) => ({ version: MATTERMOST_INGRESS_PAYLOAD_VERSION, ...body }),
      decode: (payload) => ({
        version: payload.version,
        body: { receivedAt: payload.receivedAt, rawEvent: payload.rawEvent },
      }),
      createClaimError: (kind, claim) =>
        new MattermostIngressPermanentError(
          "invalid-event",
          kind === "invalid-version"
            ? `Mattermost ingress row ${claim.id} has an unsupported version.`
            : `Mattermost ingress row ${claim.id} has invalid post identity.`,
        ),
    },
    deliver: async ({ rawEvent }, lifecycle, claim) => {
      const payload = parseMattermostEventPayload(rawEvent);
      if (!payload || payload.event !== "posted") {
        throw new MattermostIngressPermanentError(
          "invalid-event",
          `Mattermost ingress row ${claim.id} is not a posted event.`,
        );
      }
      const post = parseMattermostPost(payload.data?.post);
      const claimedChannelId =
        post?.channel_id?.trim() ||
        payload.data?.channel_id?.trim() ||
        payload.broadcast?.channel_id?.trim();
      const senderId = post?.user_id?.trim();
      if (!post || post.id !== claim.id || !senderId || !claimedChannelId) {
        throw new MattermostIngressPermanentError(
          "invalid-event",
          `Mattermost ingress row ${claim.id} has invalid post identity.`,
        );
      }
      const historyEdit = pendingEdits.get(claim.id) ?? track(claimedChannelId, post.id, senderId);
      pendingEdits.set(claim.id, historyEdit);
      const result = await options.dispatch(
        { ...post, user_id: senderId },
        payload,
        {
          ...lifecycle,
          onAdopted: async () => {
            await lifecycle.onAdopted();
            pendingEdits.delete(claim.id);
          },
          onDropped: async (reason) => {
            await lifecycle.onDropped?.(reason);
            pendingEdits.delete(claim.id);
          },
        },
        historyEdit,
      );
      if (!result || result.kind === "completed" || result.kind === "transferred") {
        pendingEdits.delete(claim.id);
      }
      return result;
    },
    pollIntervalMs: options.pollIntervalMs ?? MATTERMOST_INGRESS_POLL_INTERVAL_MS,
    retention: "standard",
    drain: {
      deferredLaneOccupancy: "release",
      onDeadLetter: (claim) => {
        pendingEdits.delete(claim.id);
      },
      resolveNonRetryableFailure: resolveMattermostIngressNonRetryableFailure,
      adoptionStallTimeoutMs: options.adoptionStallTimeoutMs,
      onLog: (message) => options.runtime.log?.(`mattermost ${message}`),
    },
    ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    createStoppedError: () => new Error("Mattermost ingress is stopped."),
    onError: (error) =>
      options.runtime.error?.(`mattermost ingress drain failed: ${formatErrorMessage(error)}`),
  });
  monitor.start();

  return {
    receive: async (rawEvent: string) => {
      try {
        const facts = inspectMattermostIngressEvent(rawEvent);
        if (facts) {
          const historyEdit = track(facts.channelId, facts.eventId, facts.senderId);
          await monitor.admit({ rawEvent, historyEdit }, { facts });
        }
      } catch (error) {
        if (
          !(error instanceof MattermostIngressPermanentError) ||
          error.reason !== "invalid-event"
        ) {
          throw error;
        }
        options.runtime.error?.(`mattermost ingress rejected invalid event: ${error.message}`);
      }
    },
    stop: () => monitor.stop().finally(() => pendingEdits.clear()),
    waitForIdle: monitor.waitForIdle,
  };
}
