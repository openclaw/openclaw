import { createHash } from "node:crypto";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolveConversationBindingContextFromMessage } from "../auto-reply/reply/conversation-binding-input.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.js";
import { logVerbose, shouldLogVerbose } from "../globals.js";
import { getSessionBindingService } from "../infra/outbound/session-binding-service.js";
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

/** Names the session that received the source, so the echo is recorded there. */
async function resolveEchoHistorySession(
  cfg: OpenClawConfig,
  ctx: MsgContext,
): Promise<HistoryDestinationSessionContext | undefined> {
  const historySessionKey = ctx.SessionKey;
  if (
    !historySessionKey ||
    !parseAgentSessionKey(historySessionKey) ||
    isAcpSessionKey(historySessionKey)
  ) {
    return undefined;
  }
  const conversation = resolveConversationBindingContextFromMessage({ cfg, ctx });
  if (!conversation) {
    return { historySessionKey };
  }
  try {
    const binding = await getSessionBindingService().resolveByConversationAsync(conversation);
    return {
      historySessionKey,
      historySource: { conversation, boundSessionKey: binding?.targetSessionKey },
    };
  } catch (err) {
    // The echo still goes out. Without a binding answer its history session is not known.
    logVerbose(`media: echo-transcript history session unknown: ${String(err)}`);
    return undefined;
  }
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
    normalizedChannel === "telegram" ? await resolveEchoHistorySession(cfg, ctx) : undefined;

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
