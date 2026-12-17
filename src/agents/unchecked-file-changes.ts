import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readApplyPatchSummary } from "./apply-patch-summary.js";
import type { ToolOutcomeObservation } from "./tool-outcome-observation.js";

const MAX_LISTED_PATHS = 5;

type FileCheckEvidence = Pick<ToolOutcomeObservation, "changedPaths" | "command">;

function readExitedSessionIds(details: Record<string, unknown> | undefined): string[] {
  const listed = Array.isArray(details?.sessions) ? details.sessions : [details];
  return listed.flatMap((entry) => {
    const session = asOptionalRecord(entry);
    return typeof session?.exitCode === "number" && typeof session.sessionId === "string"
      ? [session.sessionId]
      : [];
  });
}

export function readFileCheckEvidence(
  toolName: string,
  params: unknown,
  result: unknown,
): FileCheckEvidence {
  const input = asOptionalRecord(params);
  const details = asOptionalRecord(asOptionalRecord(result)?.details);
  const exited = typeof details?.exitCode === "number";
  const sessionId = typeof details?.sessionId === "string" ? details.sessionId : undefined;
  switch (toolName) {
    case "write":
    case "edit":
      return typeof input?.path === "string" && input.path && details?.changed !== false
        ? { changedPaths: [input.path] }
        : {};
    case "apply_patch": {
      const summary = readApplyPatchSummary(result);
      const changedPaths = summary
        ? [...new Set([...summary.added, ...summary.modified, ...summary.deleted])]
        : [];
      return changedPaths.length > 0 ? { changedPaths } : {};
    }
    case "exec":
    case "bash":
      if (input?.command === undefined) {
        return {};
      }
      if (exited) {
        return { command: { exited: true } };
      }
      return details?.status === "running" && sessionId
        ? { command: { exited: false, sessionIds: [sessionId] } }
        : {};
    case "process": {
      const sessionIds = readExitedSessionIds(details);
      return sessionIds.length > 0 ? { command: { exited: true, sessionIds } } : {};
    }
    default:
      return {};
  }
}

export type UncheckedFileChanges = ReturnType<typeof createUncheckedFileChanges>;

export function createUncheckedFileChanges() {
  const changedAt = new Map<string, number>();
  const backgroundStarts = new Map<string, number>();
  let latestOrdinal = -1;
  let ranCommand = false;
  let noticeTaken = false;
  return {
    observe(observation: ToolOutcomeObservation, startedOrdinals?: number): void {
      const ordinal = observation.toolCallOrdinal ?? latestOrdinal + 1;
      latestOrdinal = Math.max(latestOrdinal, ordinal);
      const settledAt = Math.max(ordinal, (startedOrdinals ?? 0) - 1);
      for (const path of observation.changedPaths ?? []) {
        changedAt.set(path, Math.max(changedAt.get(path) ?? settledAt, settledAt));
      }
      const command = observation.command;
      if (!command) {
        return;
      }
      if (!command.exited) {
        for (const sessionId of command.sessionIds ?? []) {
          backgroundStarts.set(sessionId, ordinal);
        }
        return;
      }
      const starts = command.sessionIds
        ? command.sessionIds.flatMap((sessionId) => backgroundStarts.get(sessionId) ?? [])
        : [ordinal];
      if (starts.length === 0) {
        return;
      }
      const startedAt = Math.max(...starts);
      ranCommand = true;
      for (const [path, at] of changedAt) {
        if (at < startedAt) {
          changedAt.delete(path);
        }
      }
    },
    takeNotice(toolsAvailable = true): string | undefined {
      if (noticeTaken || !ranCommand || changedAt.size === 0) {
        return undefined;
      }
      noticeTaken = true;
      const paths = [...changedAt.keys()];
      const listed = paths.slice(0, MAX_LISTED_PATHS).join(", ");
      const more =
        paths.length > MAX_LISTED_PATHS ? `, and ${paths.length - MAX_LISTED_PATHS} more` : "";
      const count = paths.length === 1 ? "1 file" : `${paths.length} files`;
      const ask = toolsAvailable
        ? "Re-run the relevant check, or say these changes are untested. Reply with the corrected final answer."
        : "Say which of these changes are untested in your final answer.";
      return `Runtime notice: ${count} changed after your last command ran (${listed}${more}). ${ask}`;
    },
  };
}
