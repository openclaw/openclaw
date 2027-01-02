import { normalizeOptionalStringifiedId } from "openclaw/plugin-sdk/string-coerce-runtime";

function parseZalouserMessageSidFull(
  value?: string | number | null,
): { msgId: string; cliMsgId: string } | null {
  const raw = normalizeOptionalStringifiedId(value) ?? "";
  if (!raw) {
    return null;
  }
  const [msgIdPart, cliMsgIdPart, extra] = raw.split(":").map((entry) => entry.trim());
  if (!msgIdPart || !cliMsgIdPart || extra !== undefined) {
    return null;
  }
  return { msgId: msgIdPart, cliMsgId: cliMsgIdPart };
}

export function resolveZalouserReactionMessageIds(params: {
  messageId?: string;
  cliMsgId?: string;
  currentMessageId?: string | number;
}): { msgId: string; cliMsgId: string } | null {
  const explicitMessageId = normalizeOptionalStringifiedId(params.messageId) ?? "";
  const explicitCliMsgId = normalizeOptionalStringifiedId(params.cliMsgId) ?? "";
  if (explicitMessageId.includes(":")) {
    const pair = parseZalouserMessageSidFull(explicitMessageId);
    return explicitCliMsgId && explicitCliMsgId !== pair?.cliMsgId ? null : pair;
  }
  if (explicitMessageId && explicitCliMsgId) {
    return { msgId: explicitMessageId, cliMsgId: explicitCliMsgId };
  }

  const parsedFromCurrent = parseZalouserMessageSidFull(params.currentMessageId);
  if (parsedFromCurrent) {
    if (
      (explicitMessageId && explicitMessageId !== parsedFromCurrent.msgId) ||
      (explicitCliMsgId && explicitCliMsgId !== parsedFromCurrent.cliMsgId)
    ) {
      return null;
    }
    return parsedFromCurrent;
  }

  const currentRaw = normalizeOptionalStringifiedId(params.currentMessageId) ?? "";
  if (!currentRaw) {
    return null;
  }
  return { msgId: explicitMessageId || currentRaw, cliMsgId: explicitCliMsgId || currentRaw };
}

export function formatZalouserMessageSidFull(params: {
  msgId?: string | null;
  cliMsgId?: string | null;
}): string | undefined {
  const msgId = normalizeOptionalStringifiedId(params.msgId) ?? "";
  const cliMsgId = normalizeOptionalStringifiedId(params.cliMsgId) ?? "";
  if (msgId && cliMsgId) {
    return `${msgId}:${cliMsgId}`;
  }
  return msgId || cliMsgId || undefined;
}

export function resolveZalouserMessageSid(params: {
  msgId?: string | null;
  cliMsgId?: string | null;
  fallback?: string | null;
}): string | undefined {
  const msgId = normalizeOptionalStringifiedId(params.msgId) ?? "";
  const cliMsgId = normalizeOptionalStringifiedId(params.cliMsgId) ?? "";
  if (msgId || cliMsgId) {
    return msgId || cliMsgId;
  }
  return normalizeOptionalStringifiedId(params.fallback);
}
