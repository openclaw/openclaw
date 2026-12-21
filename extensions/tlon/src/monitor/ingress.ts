import {
  createChannelIngressError,
  createChannelIngressMonitor,
  type ChannelIngressMonitorDeliveryResult,
  type ChannelIngressMonitorLifecycle,
} from "openclaw/plugin-sdk/channel-outbound";
import { collectErrorGraphCandidates, formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import {
  asNullableRecord as asRecord,
  normalizeNullableString as nonEmptyString,
  readStringField as readString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { getTlonRuntime } from "../runtime.js";
import {
  isTlonDmPost,
  normalizeTlonChatPostId,
  normalizeTlonPostId,
  TLON_CLUB_ID_RE,
} from "../targets.js";
import { UrbitAuthError, UrbitHttpError } from "../urbit/errors.js";
import { matchesTlonReplyParent, readTlonShip } from "./utils.js";

const TLON_INGRESS_PAYLOAD_VERSION = 1;

export type TlonIngressLifecycle = Omit<ChannelIngressMonitorLifecycle, "admission">;

type TlonIngressSource = "channels" | "chat";

type TlonIngressPayload = {
  version: 1;
  receivedAt: number;
  source: TlonIngressSource;
  rawEvent: string;
};

type TlonIngressBody = Omit<TlonIngressPayload, "version">;

type TlonIngressRaw = { source: TlonIngressSource; event: unknown };

type TlonIngressDispatch = (
  source: TlonIngressSource,
  event: unknown,
  lifecycle: TlonIngressLifecycle,
) =>
  | Promise<ChannelIngressMonitorDeliveryResult | void>
  | ChannelIngressMonitorDeliveryResult
  | void;

const TlonIngressPermanentError = createChannelIngressError<"invalid-event" | "tlon-auth">(
  "TlonIngressPermanentError",
  { withReason: true },
);

class TlonIngressUnserializableEventError extends Error {
  constructor(cause: unknown) {
    super("Tlon firehose event is too deeply nested to store.", { cause });
    this.name = "TlonIngressUnserializableEventError";
  }
}

function serializeTlonIngressEvent(event: unknown): string {
  try {
    return JSON.stringify(event);
  } catch (error) {
    if (error instanceof RangeError) {
      throw new TlonIngressUnserializableEventError(error);
    }
    throw error;
  }
}

export function decodeTlonChannelsEvent(event: unknown) {
  const envelope = asRecord(event);
  const nest = readString(envelope, "nest");
  const post = asRecord(asRecord(envelope?.response)?.post);
  const rPost = asRecord(post?.["r-post"]);
  const set = asRecord(rPost?.set);
  const reply = asRecord(rPost?.reply);
  const replySet = asRecord(asRecord(reply?.["r-reply"])?.set);
  const memo = asRecord(replySet?.memo);
  const content = reply ? memo : asRecord(set?.essay);
  const messageId = readString(reply ?? post, "id");
  if (!nest || !messageId || !content) {
    return null;
  }
  const parentId = reply ? normalizeTlonPostId(readString(post, "id") ?? "") : undefined;
  if (reply && (!parentId || !matchesTlonReplyParent(asRecord(replySet?.seal), parentId))) {
    return null;
  }
  return { nest, messageId, content, parentId };
}

export function decodeTlonChatEvent(event: unknown, botShipName: string) {
  const envelope = asRecord(event);
  const response = asRecord(envelope?.response);
  const reply = asRecord(response?.reply);
  const id = readString(envelope, "id");
  if (!envelope || !id) {
    return null;
  }
  if (reply) {
    const parentId = normalizeTlonChatPostId(id);
    const messageId = normalizeTlonChatPostId(reply.id);
    const essay = asRecord(asRecord(asRecord(reply.delta)?.add)?.memo);
    const author = readTlonShip(essay?.author);
    if (!parentId || !messageId || !essay || !author || !messageId.startsWith(author + "/")) {
      return null;
    }
    const peer = readTlonShip(envelope.whom);
    if (peer) {
      if (
        !isTlonDmPost(parentId, peer, botShipName) ||
        !isTlonDmPost(messageId, peer, botShipName)
      ) {
        return null;
      }
    } else if (typeof envelope.whom !== "string" || !TLON_CLUB_ID_RE.test(envelope.whom)) {
      return null;
    }
    return { messageId, whom: envelope.whom, essay, parentId };
  }
  const essay = asRecord(asRecord(response?.add)?.essay);
  return essay ? { messageId: id, whom: envelope.whom, essay, parentId: undefined } : null;
}

function decodeTlonIngressPayload(
  payload: TlonIngressPayload,
  claimedId: string,
): { version: unknown; body: TlonIngressBody } {
  if (
    (payload.source !== "channels" && payload.source !== "chat") ||
    typeof payload.rawEvent !== "string"
  ) {
    throw new TlonIngressPermanentError(
      "invalid-event",
      `Tlon ingress row ${claimedId} has an invalid payload.`,
    );
  }
  return {
    version: payload.version,
    body: {
      receivedAt: payload.receivedAt,
      source: payload.source,
      rawEvent: payload.rawEvent,
    },
  };
}

function deserializeTlonIngressEvent(body: TlonIngressBody, claimedId: string): TlonIngressRaw {
  let event: unknown;
  try {
    event = JSON.parse(body.rawEvent);
  } catch (error) {
    throw new TlonIngressPermanentError(
      "invalid-event",
      `Tlon ingress row ${claimedId} contains invalid JSON.`,
      { cause: error },
    );
  }
  return { source: body.source, event };
}

function resolveTlonIngressNonRetryableFailure(error: unknown) {
  if (error instanceof TlonIngressPermanentError) {
    return { reason: error.reason, message: error.message };
  }
  for (const candidate of collectErrorGraphCandidates(error, (current) => [current.cause])) {
    if (
      candidate instanceof UrbitAuthError ||
      (candidate instanceof UrbitHttpError &&
        (candidate.status === 401 || candidate.status === 403))
    ) {
      return { reason: "tlon-auth", message: formatErrorMessage(candidate) };
    }
  }
  return null;
}

export function createTlonIngressMonitor(options: {
  accountId: string;
  botShipName: string;
  dispatch: TlonIngressDispatch;
  runtime: Pick<RuntimeEnv, "error" | "log">;
  abortSignal?: AbortSignal;
}) {
  const monitor = createChannelIngressMonitor<TlonIngressRaw, TlonIngressBody, TlonIngressPayload>({
    queue: () =>
      getTlonRuntime().state.openChannelIngressQueue<TlonIngressPayload>({
        accountId: options.accountId,
      }),
    inspect: ({ source, event }) => {
      if (source === "channels") {
        const message = decodeTlonChannelsEvent(event);
        const eventId = nonEmptyString(message?.messageId);
        const nest = nonEmptyString(message?.nest);
        return eventId && nest ? { eventId, laneKey: `group:${nest}` } : null;
      }
      const message = decodeTlonChatEvent(event, options.botShipName);
      const eventId = nonEmptyString(message?.messageId);
      if (!message || !eventId) {
        return null;
      }
      const whom = nonEmptyString(asRecord(message.whom)?.ship);
      const peer = nonEmptyString(message.whom) ?? whom ?? nonEmptyString(message.essay.author);
      return { eventId, laneKey: peer ? `direct:${peer}` : `event:${eventId}` };
    },
    payload: {
      version: TLON_INGRESS_PAYLOAD_VERSION,
      serialize: (raw, { receivedAt }) => ({
        receivedAt,
        source: raw.source,
        rawEvent: serializeTlonIngressEvent(raw.event),
      }),
      deserialize: (body, { claim }) => deserializeTlonIngressEvent(body, claim.id),
      encode: ({ body }) => ({ version: TLON_INGRESS_PAYLOAD_VERSION, ...body }),
      decode: (payload, { claim }) => decodeTlonIngressPayload(payload, claim.id),
      createClaimError: (kind, claim) =>
        new TlonIngressPermanentError(
          "invalid-event",
          kind === "invalid-version"
            ? `Tlon ingress row ${claim.id} has an invalid payload.`
            : `Tlon ingress row ${claim.id} has invalid message identity.`,
        ),
    },
    deliver: (raw, lifecycle) => options.dispatch(raw.source, raw.event, lifecycle),
    pollIntervalMs: 1_000,
    retention: {
      completedTtlMs: undefined,
      completedMaxEntries: 2_000,
      failedMaxEntries: 2_000,
    },
    appendRetryDelaysMs: [0],
    drain: {
      resolveNonRetryableFailure: resolveTlonIngressNonRetryableFailure,
      onLog: (message) => options.runtime.log?.(`tlon ${message}`),
    },
    ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    createStoppedError: () => new Error("Tlon ingress stopped before dispatch adoption."),
    onError: (error) =>
      options.runtime.error?.(`tlon ingress drain failed: ${formatErrorMessage(error)}`),
  });

  return {
    receive: async ({
      source,
      event,
    }: TlonIngressRaw): Promise<{ kind: "accepted" | "ignored" | "dropped" }> => {
      try {
        const result = await monitor.admit({ source, event });
        return { kind: result.kind === "durable" ? "accepted" : "ignored" };
      } catch (error) {
        if (error instanceof TlonIngressUnserializableEventError) {
          options.runtime.log?.(`tlon dropped ${source} event: ${error.message}`);
          return { kind: "dropped" };
        }
        throw error;
      }
    },
    start: monitor.start,
    stop: monitor.stop,
    waitForIdle: monitor.waitForIdle,
  };
}
