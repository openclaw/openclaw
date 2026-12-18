import { HTTPError, MatrixError, MatrixSafetyError } from "matrix-js-sdk/lib/http-api/index.js";
import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-registration";
import {
  PlatformMessageNotDispatchedError,
  readErrorName,
} from "openclaw/plugin-sdk/error-runtime";
import {
  normalizeOptionalString,
  readStringValue,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateWithMarker } from "openclaw/plugin-sdk/string-normalization-runtime";
import { formatMatrixMessageText, resolveMatrixReplacementContent } from "../media-text.js";
import { formatPollAsText, isPollStartType, parsePollStart } from "../poll-types.js";
import type { MatrixClient } from "../sdk.js";
import { resolveMatrixEditContent } from "../send/edit-content.js";
import { setBoundedMap } from "./bounded-cache.js";
import type { MatrixRawEvent } from "./types.js";

function summarizeMatrixMessageContextEvent(event: MatrixRawEvent): string | undefined {
  if (isPollStartType(event.type)) {
    const pollSummary = parsePollStart(event.content);
    if (pollSummary) {
      return formatPollAsText(pollSummary);
    }
  }

  const content = resolveMatrixReplacementContent(event) ?? event.content;
  return formatMatrixMessageText({
    body: readStringValue(content.body),
    filename: readStringValue(content.filename),
    msgtype: normalizeOptionalString(content.msgtype),
  });
}

const MAX_CONTEXT_BODY_LENGTH = 500;

type MatrixEventContext = {
  summary?: string;
  senderId?: string;
  senderLabel?: string;
  threadStarterBody?: string;
};

export function createMatrixEventContextResolver(params: {
  kind: "reply" | "thread";
  client: MatrixClient;
  getMemberDisplayName: (roomId: string, userId: string) => Promise<string>;
  logVerboseMessage: (message: string) => void;
}) {
  const cache = new Map<string, MatrixEventContext>();
  const isThread = params.kind === "thread";

  return async (input: {
    roomId: string;
    eventId: string;
    refresh?: boolean;
    assertCurrent?: () => void;
  }): Promise<MatrixEventContext> => {
    input.assertCurrent?.();
    const cacheKey = `${input.roomId}:${input.eventId}`;
    const cached = input.refresh ? undefined : cache.get(cacheKey);
    if (cached) {
      if (!isThread) {
        cache.delete(cacheKey);
        cache.set(cacheKey, cached);
      }
      return cached;
    }

    const requiredRefresh = input.refresh && isThread;
    const rejectRefresh = (error: unknown): never => {
      input.assertCurrent?.();
      if (
        readErrorName(error) === "AbortError" ||
        error instanceof PlatformMessageNotDispatchedError ||
        error instanceof AgentHarnessPreflightError ||
        error instanceof MatrixSafetyError ||
        (error instanceof HTTPError && error.httpStatus === 401) ||
        (error instanceof MatrixError &&
          (error.errcode === "M_UNKNOWN_TOKEN" || error.errcode === "M_CONSENT_NOT_GIVEN"))
      ) {
        throw error;
      }
      const message =
        "Matrix couldn't refresh this thread's opening message. The reply could not be prepared.";
      throw new AgentHarnessPreflightError(message, { cause: error, userMessage: message });
    };
    let event = await params.client
      .getEvent(input.roomId, input.eventId)
      .catch((error: unknown) => {
        input.assertCurrent?.();
        if (requiredRefresh) {
          if (
            readErrorName(error) !== "AbortError" &&
            !(error instanceof MatrixSafetyError) &&
            error instanceof HTTPError &&
            (error.httpStatus === 403 || error.httpStatus === 404) &&
            (!(error instanceof MatrixError) ||
              error.errcode === (error.httpStatus === 403 ? "M_FORBIDDEN" : "M_NOT_FOUND"))
          ) {
            return null;
          }
          rejectRefresh(error);
        }
        params.logVerboseMessage(
          `matrix: failed resolving ${isThread ? "thread root" : "reply context"} room=${input.roomId} id=${input.eventId}: ${String(error)}`,
        );
        return null;
      });
    input.assertCurrent?.();
    if (
      !event ||
      (isThread &&
        (event.event_id !== input.eventId || (event.room_id && event.room_id !== input.roomId)))
    ) {
      return isThread ? { threadStarterBody: `Matrix thread root ${input.eventId}` } : {};
    }

    if (requiredRefresh) {
      const content = await resolveMatrixEditContent({
        client: params.client,
        roomId: input.roomId,
        event,
        assertCurrent: input.assertCurrent,
      }).catch(rejectRefresh);
      event = { ...event, content: content ?? {} };
    }
    const context: MatrixEventContext = {};
    const redacted = Boolean(event.unsigned?.redacted_because);
    if (isThread || !redacted) {
      const body = redacted ? undefined : summarizeMatrixMessageContextEvent(event);
      let summary = body
        ? truncateWithMarker(body, MAX_CONTEXT_BODY_LENGTH, {
            marker: "...",
            reserve: 3,
            trimEnd: false,
          })
        : undefined;
      if (isThread && !summary) {
        const msgtype = redacted ? undefined : normalizeOptionalString(event.content.msgtype);
        const eventType = normalizeOptionalString(event.type);
        summary = msgtype
          ? `Matrix ${msgtype} message`
          : eventType
            ? `Matrix ${eventType} event`
            : undefined;
      }
      if (isThread || summary) {
        const senderId = normalizeOptionalString(event.sender);
        const senderName =
          senderId &&
          (await params.getMemberDisplayName(input.roomId, senderId).catch(() => undefined));
        Object.assign(context, { summary, senderId, senderLabel: senderName ?? senderId });
        if (isThread) {
          const lines = [
            `Matrix thread root ${input.eventId} from ${senderName ?? senderId ?? "unknown sender"}:`,
          ];
          if (summary) {
            lines.push(summary);
          }
          context.threadStarterBody = lines.join("\n");
        }
      }
    }
    input.assertCurrent?.();
    setBoundedMap(cache, cacheKey, context, 256);
    return context;
  };
}
