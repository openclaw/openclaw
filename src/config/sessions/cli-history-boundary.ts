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
  const boundary = readCliHistoryBoundary(parent);
  return boundary ? { ...boundary, sessionId } : undefined;
}

export function readCliHistoryBoundary(
  entry: Pick<InternalSessionEntry, "sessionId" | "cliHistoryBoundary"> | undefined,
): CliHistoryBoundary | undefined {
  const boundary = entry?.cliHistoryBoundary;
  return boundary && boundary.sessionId === entry?.sessionId ? boundary : undefined;
}
