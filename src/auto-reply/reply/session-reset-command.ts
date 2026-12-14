import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { isSharedMainDmSession } from "../../config/sessions/private-session.js";
import { DEFAULT_RESET_TRIGGERS, type SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getSessionBindingService } from "../../infra/outbound/session-binding-service.js";
import { resolveResetCommandAccessForContext } from "../command-auth.js";
import { projectChannelCommandText, readChannelCommandSource } from "../command-source.js";
import { normalizeCommandBody } from "../commands-registry.js";
import { shouldHandleTextCommands } from "../commands-text-routing.js";
import type { MsgContext } from "../templating.js";
import { parseSoftResetCommand } from "./commands-reset-mode.js";
import { resolveConversationBindingContextFromMessage } from "./conversation-binding-input.js";
import {
  CURRENT_MESSAGE_MARKER,
  HISTORY_CONTEXT_MARKER,
  RECENT_HISTORY_CONTEXT_MARKER,
} from "./history.js";
import { stripMentions } from "./mentions.js";

const PRIVATE_SESSION_TRIGGERS = ["/private on", "/private off"] as const;

export function isInapplicablePrivateToggle(
  matchedResetTriggerLower: string | undefined,
  entry: Pick<SessionEntry, "privateSession"> | undefined,
): boolean {
  return matchedResetTriggerLower === "/private off" && entry?.privateSession !== true;
}

export function resolvePrivateSessionConversation(
  cfg: OpenClawConfig,
  ctx: MsgContext,
  mode: "on" | "off",
) {
  const conversation = resolveConversationBindingContextFromMessage({
    cfg,
    ctx,
    commandTo: normalizeOptionalString(ctx.To) ?? normalizeOptionalString(ctx.OriginatingTo),
  });
  return conversation &&
    (mode === "off" ||
      getSessionBindingService().getCapabilities(conversation).placements.includes("current"))
    ? conversation
    : null;
}

export function resolvePrivateSessionToggle(
  params: SessionResetCommandContext & { commandText: string; rawText: string },
): (typeof PRIVATE_SESSION_TRIGGERS)[number] | undefined {
  const body = normalizeLowercaseStringOrEmpty(
    normalizeCommandBody(resolveCommandTextForSession(params), {
      botUsername: params.ctx.BotUsername,
    }),
  );
  const toggle = PRIVATE_SESSION_TRIGGERS.find((trigger) => trigger === body);
  if (
    !toggle ||
    params.isGroup ||
    !resolvePrivateSessionConversation(
      params.cfg,
      params.ctx,
      toggle === "/private on" ? "on" : "off",
    ) ||
    !shouldHandleTextCommands({
      cfg: params.cfg,
      surface: normalizeLowercaseStringOrEmpty(params.ctx.Surface ?? params.ctx.Provider),
      commandSource: params.ctx.CommandSource,
    }) ||
    isSharedMainDmSession({
      cfg: params.cfg,
      agentId: params.agentId,
      sessionKey: params.ctx.SessionKey,
    }) ||
    normalizeLowercaseStringOrEmpty(
      resolveAnchoredResetPayload({ ...params, source: params.rawText, trigger: "/private" })
        ?.payload,
    ) !== toggle.slice("/private ".length)
  ) {
    return undefined;
  }
  return toggle;
}

type ResolvedSessionResetCommand = {
  matchedResetTriggerLower?: string;
  payload?: string;
  softResetMatched: boolean;
  triggerBodyNormalized: string;
};

type SessionResetCommandContext = {
  ctx: MsgContext;
  cfg: OpenClawConfig;
  agentId: string;
  isGroup: boolean;
};

type AnchoredResetCommand = SessionResetCommandContext & {
  source: string;
  trigger: string;
  commandText: string;
};

function skipWhitespace(source: string, start: number, whitespace = /\s/): number {
  let cursor = start;
  while (whitespace.test(source[cursor] ?? "")) {
    cursor += 1;
  }
  return cursor;
}

function startsWithHistoryMarker(source: string, start: number): boolean {
  return (
    source.startsWith(HISTORY_CONTEXT_MARKER, start) ||
    source.startsWith(RECENT_HISTORY_CONTEXT_MARKER, start) ||
    source.startsWith(CURRENT_MESSAGE_MARKER, start)
  );
}

function matchesKnownSenderPrefix(prefix: string, ctx: MsgContext): boolean {
  const normalizedPrefix = normalizeLowercaseStringOrEmpty(prefix);
  if (!normalizedPrefix) {
    return false;
  }
  const senderUsername = ctx.SenderUsername?.trim().replace(/^@/, "");
  const candidates = [
    ctx.SenderName,
    ctx.SenderTag,
    senderUsername,
    senderUsername ? `@${senderUsername}` : undefined,
    ctx.SenderName && senderUsername ? `${ctx.SenderName} (@${senderUsername})` : undefined,
  ];
  return candidates.some(
    (candidate) => normalizeLowercaseStringOrEmpty(candidate) === normalizedPrefix,
  );
}

function resolveExplicitMessageStart(source: string, ctx: MsgContext): number | undefined {
  let cursor = skipWhitespace(source, 0);
  if (startsWithHistoryMarker(source, cursor)) {
    return undefined;
  }

  while (source[cursor] === "[") {
    const lineEnd = source.indexOf("\n", cursor);
    const envelopeEnd = source.indexOf("]", cursor + 1);
    if (envelopeEnd === -1 || (lineEnd !== -1 && envelopeEnd > lineEnd)) {
      break;
    }
    if (startsWithHistoryMarker(source, cursor)) {
      return undefined;
    }
    cursor = skipWhitespace(source, envelopeEnd + 1, /[ \t]/);
  }

  const lineEnd = source.indexOf("\n", cursor);
  const effectiveLineEnd = lineEnd === -1 ? source.length : lineEnd;
  const senderPrefixEnd = source.indexOf(":", cursor);
  if (senderPrefixEnd !== -1 && senderPrefixEnd < effectiveLineEnd) {
    const senderPrefix = source.slice(cursor, senderPrefixEnd).trim();
    if (senderPrefix && senderPrefix.length <= 120 && matchesKnownSenderPrefix(senderPrefix, ctx)) {
      cursor = skipWhitespace(source, senderPrefixEnd + 1, /[ \t]/);
    }
  }

  return cursor;
}

function stripLeadingMention(params: AnchoredResetCommand & { start: number }): number | undefined {
  const triggerLower = normalizeLowercaseStringOrEmpty(params.trigger);
  const matchesTriggerAt = (index: number) =>
    normalizeLowercaseStringOrEmpty(params.source.slice(index, index + params.trigger.length)) ===
    triggerLower;
  if (matchesTriggerAt(params.start)) {
    return params.start;
  }
  if (!params.isGroup) {
    return undefined;
  }

  let triggerStart = -1;
  for (let index = params.start; index < params.source.length; index += 1) {
    if (matchesTriggerAt(index)) {
      triggerStart = index;
      break;
    }
  }
  if (triggerStart === -1) {
    return undefined;
  }
  const prefix = params.source.slice(params.start, triggerStart);
  if (prefix.includes("\n")) {
    return undefined;
  }
  if (!stripMentions(prefix, params.ctx, params.cfg, params.agentId).trim()) {
    return triggerStart;
  }
  return params.ctx.WasMentioned === true &&
    params.source.slice(triggerStart).trimEnd() === params.commandText.trim()
    ? triggerStart
    : undefined;
}

function isRecognizedCommandSuffix(
  params: SessionResetCommandContext & { suffix: string },
): boolean {
  const botUsername = params.ctx.BotUsername?.trim().replace(/^@/, "");
  if (
    botUsername &&
    normalizeLowercaseStringOrEmpty(params.suffix) === normalizeLowercaseStringOrEmpty(botUsername)
  ) {
    return true;
  }
  if (!params.isGroup) {
    return false;
  }
  return !stripMentions(`@${params.suffix}`, params.ctx, params.cfg, params.agentId).trim();
}

function resolveAnchoredResetPayload(
  params: AnchoredResetCommand,
): { start: number; payload: string } | undefined {
  const messageStart = resolveExplicitMessageStart(params.source, params.ctx);
  if (messageStart === undefined) {
    return undefined;
  }
  const triggerStart = stripLeadingMention({ ...params, start: messageStart });
  if (triggerStart === undefined) {
    return undefined;
  }

  let payloadStart = triggerStart + params.trigger.length;
  if (params.source[payloadStart] === "@") {
    const suffixStart = payloadStart + 1;
    payloadStart = suffixStart;
    while (/[^:\s]/.test(params.source[payloadStart] ?? "")) {
      payloadStart += 1;
    }
    const suffix = params.source.slice(suffixStart, payloadStart);
    if (!suffix || !isRecognizedCommandSuffix({ ...params, suffix })) {
      return undefined;
    }
  }

  const delimiter = params.source[payloadStart];
  if (delimiter === undefined) {
    return { start: params.source.length, payload: "" };
  }
  if (delimiter === ":") {
    payloadStart += 1;
  } else if (!/\s/.test(delimiter)) {
    return undefined;
  }
  return { start: payloadStart, payload: params.source.slice(payloadStart).trimStart() };
}

function resolveCommandTextForSession(
  params: SessionResetCommandContext & { commandText: string },
): string {
  const withoutMentions = params.isGroup
    ? stripMentions(params.commandText, params.ctx, params.cfg, params.agentId)
    : params.commandText;
  return withoutMentions.replace(/\\n/g, " ").trim();
}

export function resolveSessionResetCommand(
  params: SessionResetCommandContext & {
    commandText: string;
    rawText: string;
    resetTriggers: readonly string[];
    resetAuthorized: boolean;
    commandsAuthorized?: boolean;
  },
): ResolvedSessionResetCommand {
  const triggerBodyNormalized = resolveCommandTextForSession(params);
  const normalizedResetBody = normalizeCommandBody(triggerBodyNormalized, {
    botUsername: params.ctx.BotUsername,
  });
  const softResetMatched = parseSoftResetCommand(normalizedResetBody).matched;
  const result = {
    softResetMatched,
    triggerBodyNormalized,
  } satisfies ResolvedSessionResetCommand;

  if (
    !params.resetAuthorized ||
    softResetMatched ||
    (params.ctx.Transcript !== undefined &&
      params.commandText === params.ctx.Transcript.replace(/\\n/g, " ").trim())
  ) {
    return result;
  }

  const normalizedResetBodyLower = normalizeLowercaseStringOrEmpty(normalizedResetBody);
  if (PRIVATE_SESSION_TRIGGERS.some((trigger) => trigger === normalizedResetBodyLower)) {
    const privateToggle = params.commandsAuthorized
      ? resolvePrivateSessionToggle(params)
      : undefined;
    return privateToggle
      ? { ...result, matchedResetTriggerLower: privateToggle, payload: "" }
      : result;
  }
  for (const trigger of params.resetTriggers) {
    const triggerLower = normalizeLowercaseStringOrEmpty(trigger);
    if (
      !triggerLower ||
      ![triggerLower, normalizeLowercaseStringOrEmpty(normalizeCommandBody(trigger))].some(
        (candidate) =>
          normalizedResetBodyLower === candidate ||
          (normalizedResetBodyLower.startsWith(candidate) &&
            /\s/.test(normalizedResetBodyLower.charAt(candidate.length))),
      )
    ) {
      continue;
    }
    const source = readChannelCommandSource(params.ctx);
    const projection = source ? projectChannelCommandText(source) : undefined;
    const sourceMatches =
      projection !== undefined &&
      normalizeCommandBody(projection, {
        botUsername: params.ctx.BotUsername,
        preserveArguments: true,
      }).trim() === params.commandText.trim();
    const projectedPayload = sourceMatches
      ? resolveAnchoredResetPayload({ ...params, source: projection, trigger })
      : undefined;
    const payload =
      projectedPayload !== undefined && source
        ? source.text.slice(projectedPayload.start).trimStart()
        : resolveAnchoredResetPayload({ ...params, source: params.rawText, trigger })?.payload;
    if (payload === undefined) {
      continue;
    }
    return {
      ...result,
      matchedResetTriggerLower: triggerLower,
      payload,
    };
  }

  return result;
}

export async function resolveAuthorizedSessionResetCommand(
  params: SessionResetCommandContext & { commandAuthorized: boolean },
): Promise<{ resetAuthorized: boolean; resetCommand: ResolvedSessionResetCommand }> {
  const access = await resolveResetCommandAccessForContext(params);
  const resetAuthorized = access !== "denied";
  return {
    resetAuthorized,
    resetCommand: resolveSessionResetCommand({
      ...params,
      commandText: params.ctx.commandText ?? "",
      rawText: params.ctx.rawText ?? "",
      resetTriggers: params.cfg.session?.resetTriggers?.length
        ? params.cfg.session.resetTriggers
        : DEFAULT_RESET_TRIGGERS,
      resetAuthorized,
      commandsAuthorized: access === "commands",
    }),
  };
}
