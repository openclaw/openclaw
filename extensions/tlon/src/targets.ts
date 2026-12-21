import { scot } from "@urbit/aura";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
type TlonTarget =
  | { kind: "dm"; ship: string }
  | { kind: "club"; clubId: string }
  | { kind: "group"; nest: string; hostShip: string; channelName: string };

const SHIP_RE = /^~?[a-z-]+$/i;
const NEST_RE = /^chat\/([^/]+)\/([^/]+)$/i;

export const TLON_CLUB_ID_RE = /^0v(?:0|[1-9a-v][0-9a-v]{0,4}(?:\.[0-9a-v]{5})*)$/;

export function normalizeShip(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return trimmed;
  }
  return trimmed.startsWith("~") ? trimmed : `~${trimmed}`;
}

export function parseChannelNest(raw: string): { hostShip: string; channelName: string } | null {
  const match = NEST_RE.exec(raw.trim());
  if (!match) {
    return null;
  }
  const hostShip = normalizeShip(expectDefined(match[1], "channel host capture"));
  const channelName = expectDefined(match[2], "channel name capture");
  return { hostShip, channelName };
}

function makeGroupTarget(parsed: { hostShip: string; channelName: string }): TlonTarget {
  return {
    kind: "group",
    nest: `chat/${parsed.hostShip}/${parsed.channelName}`,
    hostShip: parsed.hostShip,
    channelName: parsed.channelName,
  };
}

export function parseTlonTarget(raw?: string | null): TlonTarget | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  const withoutPrefix = trimmed.replace(/^tlon:/i, "");

  if (withoutPrefix.startsWith("club:")) {
    const clubId = withoutPrefix.slice(5);
    return TLON_CLUB_ID_RE.test(clubId) ? { kind: "club", clubId } : null;
  }

  const dmPrefix = withoutPrefix.match(/^dm[/:](.+)$/i);
  if (dmPrefix) {
    return { kind: "dm", ship: normalizeShip(expectDefined(dmPrefix[1], "DM ship capture")) };
  }

  const groupPrefix = withoutPrefix.match(/^(group|room)[/:](.+)$/i);
  if (groupPrefix) {
    const groupTarget = expectDefined(groupPrefix[2], "group target capture").trim();
    if (groupTarget.startsWith("chat/")) {
      const parsed = parseChannelNest(groupTarget);
      if (!parsed) {
        return null;
      }
      return makeGroupTarget(parsed);
    }
    const parts = groupTarget.split("/");
    if (parts.length === 2) {
      const hostShip = normalizeShip(expectDefined(parts[0], "two-part group host"));
      const channelName = expectDefined(parts[1], "two-part group channel");
      return makeGroupTarget({ hostShip, channelName });
    }
    return null;
  }

  if (withoutPrefix.startsWith("chat/")) {
    const parsed = parseChannelNest(withoutPrefix);
    if (!parsed) {
      return null;
    }
    return makeGroupTarget(parsed);
  }

  if (SHIP_RE.test(withoutPrefix)) {
    return { kind: "dm", ship: normalizeShip(withoutPrefix) };
  }

  return null;
}

export function requireTlonTarget(raw: unknown) {
  const parsed = typeof raw === "string" && parseTlonTarget(raw);
  if (!parsed) {
    throw new Error(`Invalid Tlon target. Use ${formatTargetHint()}`);
  }
  return parsed;
}

export function resolveTlonOutboundTarget(to?: string | null) {
  const parsed = parseTlonTarget(to ?? "");
  if (!parsed) {
    return {
      ok: false as const,
      error: new Error(`Invalid Tlon target. Use ${formatTargetHint()}`),
    };
  }
  return { ok: true as const, to: tlonTargetId(parsed) };
}

export function tlonTargetId(target: TlonTarget) {
  return target.kind === "dm"
    ? target.ship
    : target.kind === "club"
      ? `club:${target.clubId}`
      : target.nest;
}

export function formatTargetHint(): string {
  return "dm/~sampel-palnet | ~sampel-palnet | club:0v1.abcde | chat/~host-ship/channel | group:~host-ship/channel";
}

export function normalizeTlonPostId(input: unknown): string | undefined {
  if (typeof input !== "string" && !Number.isSafeInteger(input)) {
    return undefined;
  }
  const raw = String(input).trim();
  const postId = raw.includes(".") ? raw : raw.replace(/^0+/u, "");
  if (!/^(?:[1-9]\d{0,38}|[1-9]\d{0,2}(?:\.\d{3}){1,12})$/u.test(postId)) {
    return undefined;
  }
  return postId.replaceAll(".", "");
}

export function normalizeTlonChatPostId(input: unknown) {
  if (typeof input !== "string") {
    return undefined;
  }
  const match = /^(~[a-z]+(?:-{1,2}[a-z]+)*)\/([\d.]+)$/u.exec(input.trim());
  const id = match?.[2] && normalizeTlonPostId(match[2]);
  return match && id ? `${match[1]}/${scot("ud", BigInt(id))}` : undefined;
}

export function isTlonDmPost(id: string, peer: string, ownShip: string) {
  return id.startsWith(peer + "/") || id.startsWith(ownShip + "/");
}

// Numeric chat quotes lack an author. They can neither start a DM or
// club thread nor replace a root already supplied by the conversation.
function isNumericChatQuote(target: TlonTarget, replyTo: unknown) {
  return target.kind !== "group" && normalizeTlonPostId(replyTo) !== undefined;
}

export function resolveTlonSelectedRoot(target: TlonTarget, threadId: unknown, replyTo: unknown) {
  if (threadId == null && isNumericChatQuote(target, replyTo)) {
    return undefined;
  }
  return resolveTlonThreadRoot(target, threadId ?? replyTo, replyTo, undefined, "explicit");
}

export function resolveTlonReplyTransport(params: {
  to?: string;
  threadId?: string | number | null;
  currentMessageId?: string;
  replyToId?: string | null;
  replyToIsExplicit?: boolean;
}) {
  const { threadId, currentMessageId } = params;
  const peer = params.replyToIsExplicit ? parseTlonTarget(params.to) : null;
  const replyToId =
    peer && isNumericChatQuote(peer, params.replyToId) ? undefined : params.replyToId;

  const normalize = (value: unknown) =>
    normalizeTlonPostId(value) ?? normalizeTlonChatPostId(value);
  const quote = normalize(replyToId);
  // Both reply tags can be present. The parser already chose the explicit
  // ID, so only its identity can tell us to keep the current thread.
  const current =
    replyToId === currentMessageId ||
    (quote !== undefined && quote === normalize(currentMessageId));
  if (threadId == null) {
    if (!peer || replyToId == null || (peer.kind !== "group" && current)) {
      return null;
    }
    // Duplicate checks also project this route. Carry malformed selections
    // to delivery admission for rejection without dropping the reply batch.
    const root = quote ?? replyToId;
    return { threadId: root, replyToId: root };
  }
  const selected = params.replyToIsExplicit && !current && replyToId != null ? replyToId : threadId;
  const root = normalize(selected) ?? selected;
  return { threadId: root, replyToId: String(root) };
}

export function resolveTlonThreadRoot(
  target: TlonTarget,
  threadId?: unknown,
  replyTo?: unknown,
  ownShip?: string,
  replyToIdSource?: "explicit" | "implicit",
) {
  const chatReply = replyToIdSource === "explicit" ? replyTo : undefined;
  const input = target.kind === "group" ? (replyTo ?? threadId) : threadId;
  if (input == null) {
    return undefined;
  }
  if (target.kind !== "group") {
    const root = normalizeTlonChatPostId(input);
    if (!root || (chatReply != null && root !== normalizeTlonChatPostId(chatReply))) {
      throw new Error("Use one Tlon root post ID in the form ~author/1.234 for DMs and clubs.");
    }
    if (
      target.kind === "dm" &&
      ownShip !== undefined &&
      !isTlonDmPost(root, target.ship, ownShip)
    ) {
      throw new Error("The Tlon root author must be a participant in the selected DM.");
    }
    return root;
  }
  const root = normalizeTlonPostId(input);
  if (!root) {
    throw new Error(
      "Use one numeric Tlon root post ID. A channel reply cannot target a nested reply.",
    );
  }
  return root;
}
