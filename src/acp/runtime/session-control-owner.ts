import type { SessionEntry } from "../../config/sessions/types.js";
import type {
  AcpSessionRuntimeLocator,
  AcpSessionControlBinding,
} from "./session-meta-control.types.js";

export function matchesAcpSessionRuntimeLocator(
  current: AcpSessionRuntimeLocator | undefined,
  expected: AcpSessionRuntimeLocator,
): boolean {
  return (
    current?.backend === expected.backend &&
    current.runtimeSessionName === expected.runtimeSessionName
  );
}

export function resolveAcpSessionControlOwner(
  entry: Pick<SessionEntry, "spawnedBy" | "parentSessionKey"> | undefined,
): string | undefined {
  return entry?.spawnedBy?.trim() || entry?.parentSessionKey?.trim();
}

export function matchesAcpSessionControlBinding(
  entry: SessionEntry | undefined,
  expected: AcpSessionControlBinding,
): boolean {
  return Boolean(
    entry &&
    entry.sessionId === expected.sessionId &&
    entry.lifecycleRevision === expected.lifecycleRevision &&
    (expected.lifecycleRevision !== undefined ||
      entry.sessionStartedAt === expected.sessionStartedAt) &&
    resolveAcpSessionControlOwner(entry) === expected.ownerKey,
  );
}
