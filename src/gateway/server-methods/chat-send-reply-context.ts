import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveEnvelopeFormatOptions } from "../../auto-reply/envelope.js";
import { buildInboundUserContext } from "../../auto-reply/reply/inbound-meta.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sanitizeAssistantVisibleTextWithProfile } from "../../shared/text/assistant-visible-text.js";
import { resolveAssistantIdentityName } from "../assistant-identity.js";
import { projectChatDisplayMessage } from "../chat-display-projection.js";
import {
  readSessionMessageByIdAsync,
  type SessionTranscriptReadScope,
} from "../session-transcript-readers.js";

const REPLY_CONTEXT_BODY_MAX_CHARS = 2000;

export type ChatSendReplyContextFields = Partial<
  Pick<MsgContext, "ReplyToId" | "ReplyToBody" | "ReplyToSender"> & { answersAsyncQuestion: true }
>;

type ChatSendReplyContextParams = {
  replyToId: string | undefined;
  cfg: OpenClawConfig;
  agentId?: string;
  sessionKey: string;
  sessionEntry?: SessionTranscriptReadScope["sessionEntry"];
  storePath: string | undefined;
  warn?: (message: string) => void;
};

export function buildChatSendReplyInjectionText(params: {
  body: string;
  cfg: OpenClawConfig;
  ctx: MsgContext;
  sessionEntry?: Parameters<typeof buildInboundUserContext>[2];
}): string {
  const prefix = buildInboundUserContext(
    params.ctx,
    resolveEnvelopeFormatOptions(params.cfg),
    params.sessionEntry,
  ).text;
  return prefix ? `${prefix}\n\n${params.body}` : params.body;
}

function extractReplyTargetText(entry: Record<string, unknown>): string | undefined {
  if (typeof entry.text === "string" && entry.text.trim()) {
    return entry.text;
  }
  if (typeof entry.content === "string" && entry.content.trim()) {
    return entry.content;
  }
  if (!Array.isArray(entry.content)) {
    return undefined;
  }
  const parts = entry.content
    .map((block) => {
      const record = asOptionalRecord(block);
      return record && typeof record.text === "string" ? record.text : "";
    })
    .filter((text) => text.trim());
  return parts.length > 0 ? parts.join("\n") : undefined;
}

export function applyChatSendReplyContextFields(
  ctx: MsgContext,
  fields: ChatSendReplyContextFields,
): void {
  for (const key of ["ReplyToId", "ReplyToBody", "ReplyToSender"] as const) {
    if (fields[key] !== undefined) {
      ctx[key] = fields[key];
    }
  }
}

export async function resolveChatSendReplyContext(
  params: ChatSendReplyContextParams,
): Promise<ChatSendReplyContextFields> {
  const replyToId = params.replyToId?.trim();
  if (!replyToId) {
    return {};
  }
  const fields: ChatSendReplyContextFields = { ReplyToId: replyToId };
  const sessionId = params.sessionEntry?.sessionId;
  if (!sessionId) {
    return fields;
  }
  try {
    const resolved = await readSessionMessageByIdAsync(
      {
        agentId: params.agentId,
        sessionEntry: params.sessionEntry,
        sessionId,
        sessionKey: params.sessionKey,
        storePath: params.storePath,
      },
      replyToId,
      { allowResetArchiveFallback: true },
    );
    if (!resolved.found) {
      return fields;
    }
    if (asOptionalRecord(asOptionalRecord(resolved.message)?.openclawAsyncDelivery)?.questions) {
      fields.answersAsyncQuestion = true;
    }
    const displayMessage = projectChatDisplayMessage(resolved.message, {
      resolveCronJobName: () => undefined,
    });
    if (!displayMessage) {
      return fields;
    }
    const rawBody = extractReplyTargetText(displayMessage)?.trim();
    const body =
      rawBody && displayMessage.role === "assistant"
        ? sanitizeAssistantVisibleTextWithProfile(rawBody, "history").trim()
        : rawBody;
    if (!body) {
      return fields;
    }
    fields.ReplyToBody = truncateUtf16Safe(body, REPLY_CONTEXT_BODY_MAX_CHARS);
    if (displayMessage.role === "assistant") {
      fields.ReplyToSender = (
        await resolveAssistantIdentityName({ cfg: params.cfg, agentId: params.agentId })
      ).name;
    } else {
      const metadata = asOptionalRecord(displayMessage["__openclaw"]);
      fields.ReplyToSender =
        normalizeOptionalString(metadata?.senderName) ??
        normalizeOptionalString(metadata?.senderUsername) ??
        normalizeOptionalString(displayMessage.senderLabel) ??
        "User";
    }
    return fields;
  } catch (err) {
    params.warn?.(`chat.send reply context hydration failed for ${replyToId}: ${String(err)}`);
    return fields;
  }
}
