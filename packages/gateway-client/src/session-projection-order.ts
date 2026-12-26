import { asNullableRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import { isWholeAnswerReceipt } from "./session-projection-final-identity.js";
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

export function insertSessionProjectionEntry(
  entries: readonly SessionProjectionEntry[],
  incoming: SessionProjectionEntry,
  runs?: Readonly<Record<string, SessionProjectionRun>>,
): SessionProjectionEntry[] {
  const sequence = incoming.identity?.sequence;
  let nextIndex =
    sequence == null
      ? -1
      : entries.findIndex(
          ({ identity }) => identity?.sequence != null && identity.sequence > sequence,
        );
  if (nextIndex < 0) {
    nextIndex = entries.length;
  }
  const runId = incoming.identity?.runId;
  if (
    sequence != null &&
    runId &&
    incoming.identity?.role === "assistant" &&
    !incoming.identity.isImported
  ) {
    while (nextIndex > 0) {
      const previous = entries[nextIndex - 1];
      if (previous?.identity?.sequence !== null) {
        break;
      }
      const pendingAnswer =
        !incoming.identity.idempotencyKey &&
        previous.identity.runId === runId &&
        isWholeAnswerReceipt(previous);
      if (!pendingAnswer && !isPendingSteerFor(previous, runId, runs?.[runId])) {
        break;
      }
      nextIndex--;
    }
  }
  if (runId && incoming.identity?.role === "user") {
    const run = runs?.[runId];
    const target =
      !incoming.pending && !incoming.identity.isImported
        ? readRecord(readRecord(incoming.message)?.["__openclaw"])?.steerTargetRunId
        : undefined;
    const belongsToRun = (entry: SessionProjectionEntry) =>
      (entry.identity?.role === "assistant" &&
        (entry.identity.runId === runId || entry.message === run?.message)) ||
      isPendingSteerFor(entry, runId, run) ||
      (typeof target === "string" && isPendingSteerFor(entry, target, runs?.[target]));
    if (sequence != null) {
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
    if (terminalIndex >= 0) {
      nextIndex = terminalIndex;
    }
  }
  return entries.toSpliced(nextIndex, 0, incoming);
}
