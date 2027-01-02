import { resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getSessionEntryAsync } from "openclaw/plugin-sdk/session-store-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import type { CoreConfig } from "../../types.js";
import { formatMatrixMessageText } from "../media-text.js";
import { formatPollAsText, isPollStartType, parsePollStart } from "../poll-types.js";
import { RelationType } from "../send/types.js";
import { resolveMatrixStoredSessionMeta } from "../session-store-metadata.js";
import { isMatrixAudioContent } from "./preflight-audio.js";
import type { RoomMessageEventContent, MatrixRawEvent } from "./types.js";

const MATRIX_TOOL_PROGRESS_MAX_CHARS = 300;
const MAX_TRACKED_SHARED_DM_CONTEXT_NOTICES = 512;
type MatrixAllowBotsMode = "off" | "mentions" | "all";

export function resolveMatrixCurrentContent(
  content: RoomMessageEventContent,
): RoomMessageEventContent {
  if (!content["m.relates_to"]?.["m.in_reply_to"]?.event_id) {
    return content;
  }
  const { body, formatted_body: html } = content;
  const plain =
    typeof body === "string" && /^> (?:\* )?<@[^>\n]+>/.test(body)
      ? body.replace(/^(?:> .*(?:\n|$))+\n?/, "")
      : body;
  const formatted =
    content.format === "org.matrix.custom.html"
      ? html?.replace(/^<mx-reply>[\s\S]*?<\/mx-reply>/i, "")
      : html;
  return plain === body && formatted === html
    ? content
    : { ...content, body: plain, formatted_body: formatted };
}

export function resolveMatrixMentionPrecheckText(params: {
  eventType: string;
  content: RoomMessageEventContent;
  locationText?: string | null;
}): string {
  if (params.locationText?.trim()) {
    return params.locationText.trim();
  }
  if (typeof params.content.body === "string" && params.content.body.trim()) {
    return params.content.body.trim();
  }
  if (isPollStartType(params.eventType)) {
    const parsed = parsePollStart(params.content as never);
    if (parsed) {
      return formatPollAsText(parsed);
    }
  }
  return "";
}

export function hasBundledMatrixReplacementRelation(event: MatrixRawEvent) {
  const relations = event.unsigned?.["m.relations"];
  if (!relations || typeof relations !== "object") {
    return false;
  }
  return relations[RelationType.Replace] !== undefined;
}

export function markTrackedRoomIfFirst(set: Set<string>, roomId: string): boolean {
  if (set.has(roomId)) {
    return false;
  }
  set.add(roomId);
  if (set.size > MAX_TRACKED_SHARED_DM_CONTEXT_NOTICES) {
    const oldest = set.keys().next().value;
    if (typeof oldest === "string") {
      set.delete(oldest);
    }
  }
  return true;
}

export async function resolveMatrixSharedDmContextNotice(params: {
  storePath: string;
  sessionKey: string;
  roomId: string;
  accountId: string;
  dmSessionScope?: "per-user" | "per-room";
  sentRooms: Set<string>;
  logVerboseMessage: (message: string) => void;
}): Promise<string | null> {
  if ((params.dmSessionScope ?? "per-user") === "per-room") {
    return null;
  }
  if (params.sentRooms.has(params.roomId)) {
    return null;
  }

  try {
    const currentSession = resolveMatrixStoredSessionMeta(
      await getSessionEntryAsync({
        storePath: params.storePath,
        sessionKey: params.sessionKey,
      }),
    );
    if (!currentSession) {
      return null;
    }
    if (currentSession.channel && currentSession.channel !== "matrix") {
      return null;
    }
    if (currentSession.accountId && currentSession.accountId !== params.accountId) {
      return null;
    }
    if (!currentSession.directUserId) {
      return null;
    }
    if (!currentSession.roomId || currentSession.roomId === params.roomId) {
      return null;
    }

    return [
      "This Matrix DM is sharing a session with another Matrix DM room.",
      "Set channels.matrix.dm.sessionScope to per-room to isolate each Matrix DM room.",
    ].join(" ");
  } catch (err) {
    params.logVerboseMessage(
      `matrix: failed checking shared DM session notice room=${params.roomId} (${String(err)})`,
    );
    return null;
  }
}

export async function resolveMatrixReasoningPayloadsEnabled(params: {
  cfg: OpenClawConfig;
  agentId: string;
  storePath: string;
  sessionKey?: string;
}): Promise<boolean> {
  const configDefault =
    resolveAgentConfig(params.cfg, params.agentId)?.reasoningDefault ??
    params.cfg.agents?.defaults?.reasoningDefault;
  if (!params.sessionKey) {
    return configDefault === "on";
  }
  try {
    const level = (
      await getSessionEntryAsync({ storePath: params.storePath, sessionKey: params.sessionKey })
    )?.reasoningLevel;
    return (
      (level === "on" || level === "stream" || level === "off" ? level : configDefault) === "on"
    );
  } catch {
    return false;
  }
}

export function resolveMatrixPendingHistoryText(params: {
  mentionPrecheckText: string;
  content: RoomMessageEventContent;
  mediaUrl?: string;
}): string {
  if (!params.mediaUrl) {
    return params.mentionPrecheckText;
  }
  const body = typeof params.content.body === "string" ? params.content.body : undefined;
  const filename =
    typeof params.content.filename === "string" ? params.content.filename : undefined;
  const msgtype = typeof params.content.msgtype === "string" ? params.content.msgtype : undefined;
  return formatMatrixMessageText({ body, filename, msgtype }) ?? params.mentionPrecheckText;
}

export function resolveMatrixInboundMediaContent(content: RoomMessageEventContent) {
  const file = content.file && typeof content.file === "object" ? content.file : undefined;
  const info =
    content.info && typeof content.info === "object"
      ? (content.info as { mimetype?: string; size?: number })
      : undefined;
  const body = normalizeOptionalString(content.body);

  return {
    url: normalizeOptionalString(content.url) ?? normalizeOptionalString(file?.url),
    file,
    body: body ?? "",
    contentType: info?.mimetype,
    sizeBytes: typeof info?.size === "number" ? info.size : undefined,
    originalFilename: normalizeOptionalString(content.filename) ?? body,
  };
}

export function isMatrixAudioMediaEnabled(cfg: CoreConfig): boolean {
  return cfg.tools?.media?.audio?.enabled !== false;
}

export function shouldDeferMatrixAudioPreflightForRoomIngress(params: {
  content: RoomMessageEventContent;
  cfg: CoreConfig;
}): boolean {
  if (!isMatrixAudioMediaEnabled(params.cfg)) {
    return false;
  }
  const mediaContent = resolveMatrixInboundMediaContent(params.content);
  return (
    mediaContent.url?.startsWith("mxc://") === true &&
    isMatrixAudioContent({
      msgtype: typeof params.content.msgtype === "string" ? params.content.msgtype : undefined,
      mimetype: mediaContent.contentType,
    })
  );
}

export function resolveMatrixAllowBotsMode(value?: boolean | "mentions"): MatrixAllowBotsMode {
  if (value === true) {
    return "all";
  }
  if (value === "mentions") {
    return "mentions";
  }
  return "off";
}

export function formatMatrixToolProgressMarkdownCode(text: string): string {
  const clipped =
    text.length <= MATRIX_TOOL_PROGRESS_MAX_CHARS
      ? text
      : `${truncateUtf16Safe(text, MATRIX_TOOL_PROGRESS_MAX_CHARS - 1).trimEnd()}...`;
  const safe = clipped.replaceAll("`", "'");
  return `\`${safe}\``;
}
