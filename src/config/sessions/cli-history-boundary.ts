import type { InternalSessionEntry } from "./types.js";

export type CliHistoryBoundary =
  | { version: 1; sessionId: string; state: "unknown" | "mixed" }
  | { version: 1; sessionId: string; state: "known"; authFingerprint: string };

export function isKnownCliHistoryBoundary(
  boundary: CliHistoryBoundary | undefined,
): boundary is Extract<CliHistoryBoundary, { state: "known" }> {
  return (
    boundary?.version === 1 &&
    boundary.state === "known" &&
    typeof boundary.sessionId === "string" &&
    boundary.sessionId.length > 0 &&
    typeof boundary.authFingerprint === "string" &&
    /^[a-f0-9]{64}$/.test(boundary.authFingerprint)
  );
}

export function forkCliHistoryBoundary(
  parent: InternalSessionEntry | undefined,
  sessionId: string,
): CliHistoryBoundary | undefined {
  const boundary = parent?.cliHistoryBoundary;
  return boundary && boundary.sessionId === parent.sessionId
    ? { ...boundary, sessionId }
    : undefined;
}
