import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";

type MatrixTarget = { kind: "room"; id: string } | { kind: "user"; id: string };
const MATRIX_PREFIX = "matrix:";
const ROOM_PREFIX = "room:";
const CHANNEL_PREFIX = "channel:";
const USER_PREFIX = "user:";

function stripKnownPrefixes(raw: string, prefixes: readonly string[]): string {
  let normalized = raw.trim();
  while (normalized) {
    const lowered = normalizeLowercaseStringOrEmpty(normalized);
    const matched = prefixes.find((prefix) => lowered.startsWith(prefix));
    if (!matched) {
      return normalized;
    }
    normalized = normalized.slice(matched.length).trim();
  }
  return normalized;
}

export function resolveMatrixTargetIdentity(raw: string): MatrixTarget | null {
  const normalized = stripKnownPrefixes(raw, [MATRIX_PREFIX]);
  if (!normalized) {
    return null;
  }
  const lowered = normalizeLowercaseStringOrEmpty(normalized);
  if (lowered.startsWith(USER_PREFIX)) {
    const id = normalized.slice(USER_PREFIX.length).trim();
    return id ? { kind: "user", id } : null;
  }
  if (lowered.startsWith(ROOM_PREFIX)) {
    const id = normalized.slice(ROOM_PREFIX.length).trim();
    return id ? { kind: "room", id } : null;
  }
  if (lowered.startsWith(CHANNEL_PREFIX)) {
    const id = normalized.slice(CHANNEL_PREFIX.length).trim();
    return id ? { kind: "room", id } : null;
  }
  if (isMatrixQualifiedUserId(normalized)) {
    return { kind: "user", id: normalized };
  }
  return { kind: "room", id: normalized };
}

export function isMatrixQualifiedUserId(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.startsWith("@") && trimmed.includes(":");
}

/**
 * Whether `raw` is already a literal room ID rather than a name/query to resolve.
 * Room version 12 (MSC4291) dropped the trailing ":server" from room IDs — they're
 * now a hash of the create event — so this must not require a colon the way user
 * IDs and aliases still do.
 */
export function isMatrixRoomId(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.startsWith("!") && trimmed.length > 1;
}

/**
 * Returns `raw` trimmed when it is a Matrix event ID, which every room version marks with
 * the `$` sigil. Reply and thread targets reach the plugin from any caller; clients such as
 * Element X cannot render an event whose relation names anything else (#210895).
 */
export function normalizeMatrixEventId(raw?: string | number | null): string | undefined {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed.startsWith("$") && trimmed.length > 1 ? trimmed : undefined;
}

/**
 * Whether `raw` is an invite auto-join target the room matcher can ever accept:
 * the wildcard, a literal room ID, or a full `#alias:server` with both a local
 * part and a server name. This is the shared contract for
 * `channels.matrix.autoJoinAllowlist`; the setup wizard rejects other values and
 * the invite handler reports them as inert.
 */
export function isMatrixInviteAutoJoinTarget(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === "*" || isMatrixRoomId(trimmed)) {
    return true;
  }
  if (!trimmed.startsWith("#")) {
    return false;
  }
  const [localPart, serverName] = trimmed.slice(1).split(":", 2);
  return Boolean(localPart) && Boolean(serverName);
}

export function normalizeMatrixResolvableTarget(raw: string): string {
  return stripKnownPrefixes(raw, [MATRIX_PREFIX, ROOM_PREFIX, CHANNEL_PREFIX]);
}

export function normalizeMatrixMessagingTarget(raw: string): string | undefined {
  const normalized = stripKnownPrefixes(raw, [
    MATRIX_PREFIX,
    ROOM_PREFIX,
    CHANNEL_PREFIX,
    USER_PREFIX,
  ]);
  return normalized || undefined;
}

export function resolveMatrixDirectUserId(params: {
  from?: string;
  to?: string;
  chatType?: string;
}): string | undefined {
  if (params.chatType !== "direct") {
    return undefined;
  }
  const roomId = normalizeMatrixResolvableTarget(params.to ?? "");
  if (!roomId.startsWith("!")) {
    return undefined;
  }
  const userId = stripKnownPrefixes(params.from ?? "", [MATRIX_PREFIX, USER_PREFIX]);
  return isMatrixQualifiedUserId(userId) ? userId : undefined;
}
