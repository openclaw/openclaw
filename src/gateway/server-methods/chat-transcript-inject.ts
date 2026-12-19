import type { HumanMention } from "../../../packages/gateway-protocol/src/index.js";
import type { SessionManager } from "../../agents/sessions/session-manager.js";
import { makeZeroUsageSnapshot } from "../../agents/usage.js";
import { CommandTranscriptDestinationChangedError } from "../../config/sessions/command-transcript-destination-error.js";
import {
  persistSessionTranscriptTurn,
  type SessionTranscriptTurnPersistOptions,
} from "../../config/sessions/session-accessor.js";
import { appendAbortedSessionTranscriptPartial } from "../../config/sessions/session-accessor.sqlite-transcript-reports.js";
import type { SessionLifecycleRevisionExpectation } from "../../config/sessions/session-transcript-turn-lifecycle.types.js";
import { applyAssistantDeliveryDirectives } from "../../config/sessions/transcript-assistant-delivery.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  ASSISTANT_DISPLAY_CONTENT_FIELD,
  projectAssistantDisplayContent,
  retainAssistantModelContent,
} from "../../shared/assistant-display-content.js";
import { STOPPED_PARTIAL_MODEL_TAG } from "../../shared/transcript-only-openclaw-assistant.js";
import type { ChatAbortOrigin } from "./chat-aborted-partial.js";

type AppendMessageArg = Parameters<SessionManager["appendMessage"]>[0];

export type GatewayInjectedTranscriptAppendResult = {
  ok: boolean;
  messageId?: string;
  message?: Record<string, unknown>;
  replayed?: true;
  skipped?: boolean;
  error?: string;
  destinationChanged?: true;
};

export type GatewayInjectedTtsSupplementMarker = {
  textSha256: string;
};

function resolveInjectedAssistantContent(params: {
  message: string;
  label?: string;
  content?: Array<Record<string, unknown>>;
}): Array<Record<string, unknown>> {
  const labelPrefix = params.label ? `[${params.label}]\n\n` : "";
  if (params.content && params.content.length > 0) {
    if (!labelPrefix) {
      return params.content;
    }
    const first = params.content[0];
    if (first?.type === "text" && typeof first.text === "string") {
      return [{ ...first, text: `${labelPrefix}${first.text}` }, ...params.content.slice(1)];
    }
    return [{ type: "text", text: labelPrefix.trim() }, ...params.content];
  }
  return [{ type: "text", text: `${labelPrefix}${params.message}` }];
}

export async function appendInjectedAssistantMessageToTranscript(params: {
  storePath: string | undefined;
  sessionId: string;
  expectedSessionId?: string;
  expectedLifecycleRevision?: SessionLifecycleRevisionExpectation;
  sessionKey: string;
  agentId?: string;
  message: string;
  displayMessage?: string;
  label?: string;
  content?: Array<Record<string, unknown>>;
  idempotencyKey?: string;
  eventId?: string;
  stopReason?: "stop" | "aborted";
  abortMeta?: {
    aborted: true;
    origin: ChatAbortOrigin;
    runId: string;
    producerSettled?: true;
  };
  ttsSupplement?: GatewayInjectedTtsSupplementMarker;
  contextFreeCommand?: true;
  humanMentions?: readonly HumanMention[];
  notificationHash?: string;
  literal?: true;
  assertCurrent?: () => void;
  config?: OpenClawConfig;
  onMessageCommitted?: SessionTranscriptTurnPersistOptions["onMessageCommitted"];
}): Promise<GatewayInjectedTranscriptAppendResult> {
  if (!params.sessionKey.trim() || !params.sessionId.trim() || !params.storePath) {
    return { ok: false, error: "transcript identity not resolved" };
  }
  const now = Date.now();
  const resolvedContent = resolveInjectedAssistantContent(params);
  const displayMessage: {
    role: "assistant";
    content: Array<Record<string, unknown>>;
    openclawDelivery?: unknown;
  } = {
    role: "assistant",
    content: resolvedContent.map((block) => Object.assign({}, block)),
  };
  const displayContent = params.literal
    ? displayMessage.content
    : applyAssistantDeliveryDirectives(displayMessage).content;
  const first = displayContent[0];
  if (
    params.humanMentions?.length &&
    (displayContent.length !== 1 || first?.type !== "text" || first.text !== params.message)
  ) {
    return { ok: false, error: "mentioned message text must be plain displayed text" };
  }
  const openclawMeta = {
    ...(params.notificationHash ? { notificationHash: params.notificationHash } : {}),
    ...(params.contextFreeCommand === true ? { contextFreeCommand: true } : {}),
    ...(params.humanMentions?.length
      ? { humanMentions: params.humanMentions.map((mention) => ({ ...mention })) }
      : {}),
  };
  const messageBody: AppendMessageArg & Record<string, unknown> = {
    role: "assistant",
    content: params.abortMeta
      ? [
          ...retainAssistantModelContent(displayContent),
          { type: "text", text: STOPPED_PARTIAL_MODEL_TAG },
        ]
      : retainAssistantModelContent(displayContent),
    [ASSISTANT_DISPLAY_CONTENT_FIELD]:
      params.displayMessage === undefined
        ? displayContent
        : params.displayMessage
          ? applyAssistantDeliveryDirectives({
              role: "assistant",
              content: [{ type: "text", text: params.displayMessage }],
            }).content
          : [],
    timestamp: now,
    stopReason: params.stopReason ?? "stop",
    usage: {
      ...makeZeroUsageSnapshot(),
      ...(params.abortMeta
        ? {
            usageReport: { state: "unavailable" } as const,
            contextUsage: { state: "unavailable" } as const,
          }
        : {}),
    },
    api: "openai-responses",
    provider: "openclaw",
    model: "gateway-injected",
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    ...(params.ttsSupplement ? { openclawTtsSupplement: params.ttsSupplement } : {}),
    ...(params.contextFreeCommand === true ? { excludeFromContext: true } : {}),
    ...(Object.keys(openclawMeta).length ? { __openclaw: openclawMeta } : {}),
    ...(params.abortMeta
      ? {
          openclawAbort: {
            aborted: true,
            origin: params.abortMeta.origin,
            runId: params.abortMeta.runId,
          },
        }
      : {}),
  };
  if (messageBody.role === "assistant" && displayMessage.openclawDelivery) {
    messageBody.openclawDelivery = displayMessage.openclawDelivery;
  }

  const scope = {
    storePath: params.storePath,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    ...(params.agentId ? { agentId: params.agentId } : {}),
  };
  try {
    if (params.abortMeta?.producerSettled) {
      const result = await appendAbortedSessionTranscriptPartial(scope, {
        runId: params.abortMeta.runId,
        message: messageBody,
        expectedLifecycleRevision: params.expectedLifecycleRevision,
        now,
        config: params.config,
      });
      if (!result.ok) {
        return { ok: false, error: result.error.code };
      }
      if (result.value.skipped) {
        return { ok: true, skipped: true };
      }
      const { append } = result.value;
      return {
        ok: true,
        messageId: append.messageId,
        message: projectAssistantDisplayContent(append.message),
      };
    }
    const turn = await persistSessionTranscriptTurn(scope, {
      ...(params.assertCurrent ? { assertCurrent: params.assertCurrent } : {}),
      expectedSessionId: params.expectedSessionId,
      expectedLifecycleRevision: params.expectedLifecycleRevision,
      updateMode: "inline",
      onMessageCommitted: params.onMessageCommitted,
      ...(params.abortMeta ? { runId: params.abortMeta.runId } : {}),
      touchSessionEntry: true,
      ...(params.config ? { config: params.config } : {}),
      messages: [
        {
          ...(params.notificationHash
            ? {
                message: { role: "assistant", idempotencyKey: params.idempotencyKey },
                preparation: { prepareMessage: async () => messageBody },
              }
            : { message: messageBody }),
          ...(params.eventId ? { eventId: params.eventId } : {}),
          idempotencyLookup: "scan-assistant",
          ...(params.abortMeta
            ? {
                predicate: {
                  kind: "latest-assistant-differs" as const,
                  runId: params.abortMeta.runId,
                  text: params.message.trim(),
                },
              }
            : {}),
          now,
          useRawWhenLinear: true,
        },
      ],
    });
    if (turn.rejectedReason) {
      return { ok: false, error: turn.rejectedReason };
    }
    const appended = turn.messages[0];
    if (!appended) {
      if (turn.predicateSkipped) {
        return { ok: true, skipped: true };
      }
      return { ok: false, error: "gateway-injected assistant message was not appended" };
    }
    return {
      ok: true,
      messageId: appended.messageId,
      message: projectAssistantDisplayContent(appended.message as Record<string, unknown>),
      ...(appended.appended ? {} : { replayed: true as const }),
    };
  } catch (err) {
    return {
      ok: false,
      error: formatErrorMessage(err),
      ...(err instanceof CommandTranscriptDestinationChangedError
        ? { destinationChanged: true }
        : {}),
    };
  }
}
