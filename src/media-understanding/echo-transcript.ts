import { createHash } from "node:crypto";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { tryResolveDefaultAgentId } from "../agents/agent-scope-config.js";
import type { MsgContext } from "../auto-reply/templating.js";
import { readConversationBindingRouteFacts } from "../channels/conversation-binding-route-facts.js";
import type { OpenClawConfig } from "../config/types.js";
import { logVerbose, shouldLogVerbose } from "../globals.js";
import type { HistoryDestinationSessionContext } from "../infra/outbound/session-context.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { isAcpSessionKey } from "../sessions/session-key-utils.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { isDeliverableMessageChannel } from "../utils/message-channel.js";

const loadMessageRuntime = createLazyRuntimeModule(() => import("../channels/message/runtime.js"));

export const DEFAULT_ECHO_TRANSCRIPT_FORMAT = '📝 "{transcript}"';

export { formatAudioTranscriptForAgent } from "../shared/audio-transcript.js";

const TELEGRAM_TRANSCRIPT_ECHO_INTENT_PREFIX = "transcript-echo:v1:";
const TELEGRAM_TRANSCRIPT_ECHO_COMPLETION_RETENTION = {
  idPrefix: TELEGRAM_TRANSCRIPT_ECHO_INTENT_PREFIX,
  maxAgeMs: 24 * 60 * 60_000,
  maxEntries: 2_000,
} as const;

function resolveEchoHistorySession(
  cfg: OpenClawConfig,
  ctx: MsgContext,
): HistoryDestinationSessionContext | undefined {
  const historySessionKey = ctx.SessionKey;
  const observed = readConversationBindingRouteFacts(ctx);
  if (
    !observed ||
    tryResolveDefaultAgentId(cfg) !== undefined ||
    !historySessionKey ||
    !parseAgentSessionKey(historySessionKey) ||
    isAcpSessionKey(historySessionKey)
  ) {
    return undefined;
  }
  return {
    historySessionKey,
    historySource:
      observed.kind === "unavailable"
        ? null
        : {
            conversation: observed.conversation,
            boundSessionKey:
              observed.kind === "agent" ? observed.targetSessionKey.trim() : undefined,
          },
  };
}

export async function sendTranscriptEcho(params: {
  ctx: MsgContext;
  cfg: OpenClawConfig;
  transcript: string;
  format?: string;
  logSuccess?: boolean;
  failureLogPrefix?: string;
}): Promise<void> {
  const { ctx, cfg, transcript } = params;
  const channel = ctx.Provider ?? ctx.Surface ?? "";
  const to = ctx.OriginatingTo ?? ctx.From ?? "";

  if (!channel || !to) {
    if (shouldLogVerbose()) {
      logVerbose("media: echo-transcript skipped (no channel/to resolved from ctx)");
    }
    return;
  }

  const normalizedChannel = normalizeLowercaseStringOrEmpty(channel);
  if (!isDeliverableMessageChannel(normalizedChannel)) {
    if (shouldLogVerbose()) {
      logVerbose(
        `media: echo-transcript skipped (channel "${normalizedChannel}" is not deliverable)`,
      );
    }
    return;
  }

  const text = (params.format ?? DEFAULT_ECHO_TRANSCRIPT_FORMAT).replace(
    "{transcript}",
    () => transcript,
  );
  let deliveryIntentId: string | undefined;
  if (normalizedChannel === "telegram") {
    const echoAccountId = ctx.AccountId;
    const echoMessageSid = ctx.MessageSid;
    const accountId = echoAccountId?.trim();
    const chatId = to
      .trim()
      .replace(/^telegram:/iu, "")
      .replace(/^(?:group|user):/iu, "")
      .replace(/:(?:direct-)?topic:[^:]+$/iu, "")
      .trim()
      .toLowerCase();
    const messageSid = echoMessageSid?.trim();
    if (accountId && chatId && !/\s/u.test(chatId) && messageSid) {
      const identity = JSON.stringify([accountId, chatId, messageSid]);
      const digest = createHash("sha256").update(identity).digest("hex");
      deliveryIntentId = `${TELEGRAM_TRANSCRIPT_ECHO_INTENT_PREFIX}${digest}`;
    }
  }

  const session =
    normalizedChannel === "telegram" ? resolveEchoHistorySession(cfg, ctx) : undefined;

  try {
    const { sendDurableMessageBatchCore } = await loadMessageRuntime();
    const send = await sendDurableMessageBatchCore({
      cfg,
      channel: normalizedChannel,
      to,
      accountId: ctx.AccountId ?? undefined,
      threadId: ctx.MessageThreadId ?? undefined,
      payloads: [{ text }],
      ...(session ? { session } : {}),
      bestEffort: !deliveryIntentId,
      durability: deliveryIntentId ? "required" : "best_effort",
      ...(deliveryIntentId
        ? {
            deliveryIntentId,
            completionRetention: TELEGRAM_TRANSCRIPT_ECHO_COMPLETION_RETENTION,
          }
        : {}),
    });
    if (send.status === "failed") {
      throw send.error;
    }
    if ((params.logSuccess ?? true) && shouldLogVerbose()) {
      logVerbose(`media: echo-transcript sent to ${normalizedChannel}/${to}`);
    }
  } catch (err) {
    const prefix = params.failureLogPrefix ?? "media: echo-transcript delivery failed";
    logVerbose(`${prefix}: ${String(err)}`);
  }
}
