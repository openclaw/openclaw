import { asNullableRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionProjectionEntry } from "./session-projection-message-identity.js";
import type { SessionProjectionRun } from "./session-projection.js";

function isPendingSteerFor(
  entry: SessionProjectionEntry,
  runId: string,
  run: SessionProjectionRun | undefined,
) {
  if (!entry.pending || entry.identity?.role !== "user" || entry.identity.isImported) {
    return false;
  }
  const metadata = readRecord(readRecord(entry.message)?.["__openclaw"]);
  return (
    metadata?.steerTargetRunId === runId ||
    (metadata?.steerTargetRunId === undefined &&
      metadata?.kind === "pending-send" &&
      metadata.state === "sending" &&
      entry.pendingRunId !== runId &&
      run?.status === "streaming")
  );
}

export function precedesSessionProjectionEntry(
  incoming: SessionProjectionEntry,
  entry: SessionProjectionEntry,
  runs?: Readonly<Record<string, SessionProjectionRun>>,
) {
  const runId = incoming.identity?.runId;
  if (!runId) {
    return false;
  }
  const run = runs?.[runId];
  if (incoming.identity?.role === "assistant") {
    return !incoming.identity.isImported && isPendingSteerFor(entry, runId, run);
  }
  if (incoming.identity?.role !== "user") {
    return false;
  }
  const target =
    !incoming.pending && !incoming.identity.isImported && entry.pending
      ? readRecord(readRecord(incoming.message)?.["__openclaw"])?.steerTargetRunId
      : undefined;
  return (
    (entry.identity?.role === "assistant" &&
      (entry.identity.runId === runId || entry.message === run?.message)) ||
    isPendingSteerFor(entry, runId, run) ||
    (typeof target === "string" && isPendingSteerFor(entry, target, runs?.[target]))
  );
}

export function insertSessionProjectionEntry(
  entries: readonly SessionProjectionEntry[],
  incoming: SessionProjectionEntry,
  runs?: Readonly<Record<string, SessionProjectionRun>>,
): SessionProjectionEntry[] {
  const sequence = incoming.identity?.sequence;
  let nextIndex =
    sequence === undefined || sequence === null
      ? -1
      : entries.findIndex((entry) => {
          const candidate = entry.identity?.sequence;
          return candidate !== undefined && candidate !== null && candidate > sequence;
        });
  if (sequence !== undefined && sequence !== null && nextIndex < 0) {
    nextIndex = entries.length;
  }
  const runId = incoming.identity?.runId;
  if (runId && incoming.identity?.role === "assistant" && !incoming.identity.isImported) {
    while (nextIndex > 0) {
      const previous = entries[nextIndex - 1];
      if (
        previous?.identity?.sequence !== null ||
        !precedesSessionProjectionEntry(incoming, previous, runs)
      ) {
        break;
      }
      nextIndex--;
    }
  }
  if (runId && incoming.identity?.role === "user") {
    const belongsToRun = (entry: SessionProjectionEntry) =>
      precedesSessionProjectionEntry(incoming, entry, runs);
    if (sequence !== undefined && sequence !== null) {
      const before: SessionProjectionEntry[] = [];
      const dependents: SessionProjectionEntry[] = [];
      for (const entry of entries.slice(0, nextIndex)) {
        (entry.identity?.sequence === null && belongsToRun(entry) ? dependents : before).push(
          entry,
        );
      }
      return [...before, incoming, ...dependents, ...entries.slice(nextIndex)];
    }
    const terminalIndex = entries.findIndex(belongsToRun);
    if (terminalIndex >= 0 && (nextIndex < 0 || terminalIndex < nextIndex)) {
      nextIndex = terminalIndex;
    }
  }
  return nextIndex < 0
    ? [...entries, incoming]
    : [...entries.slice(0, nextIndex), incoming, ...entries.slice(nextIndex)];
}
