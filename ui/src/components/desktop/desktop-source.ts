import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import type { GatewaySessionRow } from "../../api/types.ts";

export type DesktopTarget =
  | string
  | { sessionKey: string; sessionId: string; agentId?: string }
  | null;

export function sameDesktopTarget(a: DesktopTarget, b: DesktopTarget): boolean {
  if (!a || !b || typeof a === "string" || typeof b === "string") {
    return a === b;
  }
  return a.sessionKey === b.sessionKey && a.sessionId === b.sessionId && a.agentId === b.agentId;
}

export function resolveChatPaneDesktopTarget(
  session: GatewaySessionRow | undefined,
  agentId = session?.agentId,
): DesktopTarget {
  if (!session) {
    return null;
  }
  const placement = session.placement;
  if (placement && placement.state !== "local") {
    // Wait for the active owner; starting or reclaimed sessions do not own a desktop yet.
    if (placement.state !== "active") {
      return null;
    }
    if (placement.runner?.kind === "device") {
      const nodeId = normalizeOptionalString(placement.runner.deviceId);
      return placement.runner.status === "available" && nodeId ? `node:${nodeId}` : null;
    }
    return normalizeOptionalString(placement.environmentId) ?? null;
  }
  const execNode = normalizeOptionalString(session.execNode);
  if (execNode) {
    return `node:${execNode}`;
  }
  // A persistent local chat can own a secondary desktop without moving its workspace.
  return session.sessionId && !session.incognito && !isIncognitoSessionKey(session.key)
    ? { sessionKey: session.key, sessionId: session.sessionId, agentId }
    : "gateway";
}

export function desktopNodeId(source: string): string | undefined {
  return source.startsWith("node:") && source.length > "node:".length
    ? source.slice("node:".length)
    : undefined;
}
