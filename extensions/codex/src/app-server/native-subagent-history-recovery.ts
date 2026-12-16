import {
  asFiniteNumber,
  normalizeOptionalString,
  readStringField as readString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  normalizeIdentifier,
  readThreadParentThreadId,
  readThreadSpawnSource,
  type NativeSubagentAssignment,
} from "./native-subagent-assignment.js";
import type {
  NativeSubagentMonitorClient,
  NativeTurnEnd,
  NativeTurnState,
  RecoveredCompletion,
  ThreadRecovery,
} from "./native-subagent-monitor-types.js";
import type { JsonObject } from "./protocol.js";
import { isJsonObject } from "./protocol.js";
import { listCodexUpstreamTurns } from "./upstream-fork-boundary.js";

type NativeSubagentCurrentAssignmentState = {
  runId: string | undefined;
  nativeTurnState: NativeTurnState | undefined;
};

type NativeSubagentHistoryQueries = {
  getPendingTurnIds: (childThreadId: string) => readonly string[];
  getCurrentAssignmentState: (
    childThreadId: string,
  ) => NativeSubagentCurrentAssignmentState | undefined;
};

const THREAD_READ_TIMEOUT_MS = 30_000;

// A *single* child turn can contain more tool output than the shared socket
// accepts. A full read disconnects the parent as well, before a catch/retry
// can help. Both assignment recovery and follow-up admission need lineage,
// ordered turn states and final answers, never the commands or tool results.
export async function readNativeSubagentThread(
  client: Pick<NativeSubagentMonitorClient, "request">,
  threadId: string,
) {
  const options = { timeoutMs: THREAD_READ_TIMEOUT_MS };
  const { thread } = await client.request(
    "thread/read",
    { threadId, includeTurns: false },
    options,
  );
  if (!isJsonObject(thread) || thread.id !== threadId) {
    return undefined;
  }
  const turns = await listCodexUpstreamTurns(
    {
      listTurnPage: (request) =>
        client.request("thread/turns/list", { ...request, limit: 16 }, options),
    },
    threadId,
    "summary",
  ).catch(() => []);
  // A fresh thread may expose lineage before its running turn materializes.
  // Keep the lineage for the next poll, not a stale terminal snapshot.
  if (thread.status?.type === "active" && turns.at(-1)?.status !== "inProgress") {
    return { ...thread, turns: [] };
  }
  return { ...thread, turns };
}

export class CodexNativeSubagentHistoryRecovery {
  constructor(
    private readonly client: Pick<NativeSubagentMonitorClient, "request">,
    private readonly queries: NativeSubagentHistoryQueries,
  ) {}

  private requestLatestThreadTurn(childThreadId: string) {
    return this.client.request(
      "thread/turns/list",
      {
        threadId: childThreadId,
        limit: 1,
        sortDirection: "desc",
        itemsView: "summary",
      },
      { timeoutMs: THREAD_READ_TIMEOUT_MS },
    );
  }

  async read(
    assignment: NativeSubagentAssignment,
    options: {
      resumeInterrupted: boolean;
      predecessorNativeTurnId?: string;
      initialAssignment?: boolean;
      recordedCompletion?: RecoveredCompletion;
    },
  ): Promise<ThreadRecovery> {
    const { childThreadId } = assignment;
    const { recordedCompletion } = options;
    const thread = await readNativeSubagentThread(this.client, childThreadId);
    if (!thread) {
      return { resumable: false, threadState: "unavailable", observedPendingTurns: [] };
    }
    const rawTurns = thread.turns;
    if (options.predecessorNativeTurnId) {
      const turns = rawTurns.filter(isJsonObject);
      const predecessor = turns.findIndex(
        (turn) => readString(turn, "id") === options.predecessorNativeTurnId,
      );
      const target = turns.findIndex((turn) => readString(turn, "id") === assignment.nativeTurnId);
      if (
        predecessor < 0 ||
        target <= predecessor ||
        !["completed", "failed"].includes(readString(turns[predecessor], "status") ?? "")
      ) {
        return { resumable: false, threadState: "unavailable", observedPendingTurns: [] };
      }
    }
    let initialTurnId: string | undefined;
    if (options.initialAssignment && !assignment.nativeTurnId && !recordedCompletion) {
      const forkedFromId = readString(thread, "forkedFromId");
      // Fork history contains a parent's immutable prefix, not child results.
      // Only an observed turn or native completion receipt can anchor that child.
      initialTurnId = forkedFromId
        ? undefined
        : readString(
            rawTurns.find((turn) => readString(turn, "id")),
            "id",
          );
      if (!initialTurnId) {
        return {
          parentThreadId: readThreadParentThreadId(thread),
          resumable: false,
          threadState: "unavailable",
          observedPendingTurns: [],
        };
      }
    }
    const turnId = assignment.nativeTurnId ?? initialTurnId;
    const pendingTurnIds = new Set(this.queries.getPendingTurnIds(childThreadId));
    const unresolvedAssignment = options.resumeInterrupted && !turnId && pendingTurnIds.size > 0;
    const observedPendingTurns: ThreadRecovery["observedPendingTurns"] = [];
    for (const turn of rawTurns) {
      const pendingTurnId = readString(turn, "id");
      if (pendingTurnId && pendingTurnIds.has(pendingTurnId)) {
        observedPendingTurns.push({ turnId: pendingTurnId, state: readNativeTurnState(turn) });
      }
    }
    const threadStatus = isJsonObject(thread.status)
      ? normalizeIdentifier(readString(thread.status, "type"))
      : undefined;
    let completion: RecoveredCompletion | undefined;
    let fallbackCompletion: RecoveredCompletion | undefined;
    let nativeTurnId: string | undefined;
    let nativeTurnState: NativeTurnState | undefined;
    let resumable = false;
    let threadState: ThreadRecovery["threadState"] =
      threadStatus === "active"
        ? "active"
        : threadStatus === "systemerror"
          ? "system_error"
          : threadStatus
            ? "other"
            : "unavailable";
    if (unresolvedAssignment) {
      threadState = "unavailable";
    } else if (turnId) {
      const turns = rawTurns.filter(isJsonObject);
      let index = turns.findIndex((turn) => readString(turn, "id") === turnId);
      // A missed resume notification can leave an unfinished assignment on an
      // interrupted turn. Stop at its first terminal turn, before any later assignment.
      while (
        options.resumeInterrupted &&
        index >= 0 &&
        index + 1 < turns.length &&
        normalizeIdentifier(readString(turns[index], "status")) === "interrupted"
      ) {
        index += 1;
      }
      const turn = turns[index];
      const turnStatus = normalizeIdentifier(readString(turn, "status"));
      nativeTurnId = readString(turn, "id");
      nativeTurnState = readNativeTurnState(turn);
      completion = isJsonObject(turn) ? readTurnCompletion(turn, childThreadId) : undefined;
      resumable = turnStatus === "interrupted";
      threadState = turnStatus === "inprogress" ? "active" : turnStatus ? "other" : "unavailable";
    } else if (threadStatus === "active") {
      const turn = rawTurns.at(-1);
      if (normalizeIdentifier(readString(turn, "status")) === "inprogress") {
        nativeTurnId = readString(turn, "id");
        nativeTurnState = "active";
      }
    } else if (threadStatus !== "systemerror") {
      const turnRecovery = readThreadTurnRecovery(rawTurns, childThreadId);
      nativeTurnId = turnRecovery.nativeTurnId;
      nativeTurnState = turnRecovery.nativeTurnState;
      completion = turnRecovery.completion;
      resumable = turnRecovery.resumable;
    }
    if (
      !unresolvedAssignment &&
      (threadStatus === "systemerror" || (threadStatus === "idle" && turnId)) &&
      (!turnId || (threadState === "unavailable" && !completion))
    ) {
      // The pinned protocol's paged history distinguishes the failed current
      // turn from earlier persisted results. An idle runtime can also lose its
      // live history writer after shutdown while its exact turn remains durable.
      const turnsResponse = await this.requestLatestThreadTurn(childThreadId).catch(
        () => undefined,
      );
      const data =
        isJsonObject(turnsResponse) && Array.isArray(turnsResponse.data) ? turnsResponse.data : [];
      const latestTurn = isJsonObject(data[0]) ? data[0] : undefined;
      const latestTurnId = readString(latestTurn, "id");
      if (latestTurnId && pendingTurnIds.has(latestTurnId)) {
        observedPendingTurns.push({ turnId: latestTurnId, state: readNativeTurnState(latestTurn) });
      }
      const latestTurnStatus = normalizeIdentifier(readString(latestTurn, "status"));
      const matchesAssignment = !turnId || readString(latestTurn, "id") === turnId;
      if (latestTurn && matchesAssignment) {
        if (turnId) {
          const turnRecovery = readThreadTurnRecovery([latestTurn], childThreadId);
          nativeTurnId = turnRecovery.nativeTurnId;
          nativeTurnState = turnRecovery.nativeTurnState;
          completion = turnRecovery.completion;
          resumable = turnRecovery.resumable;
        } else if (latestTurnStatus === "failed") {
          completion = readTurnCompletion(latestTurn, childThreadId);
        }
      }
      const current = !latestTurn
        ? this.queries.getCurrentAssignmentState(childThreadId)
        : undefined;
      const unresolvedCurrentAssignment =
        current?.runId === assignment.runId && current?.nativeTurnState !== "completed";
      if (latestTurnStatus === "inprogress" && matchesAssignment) {
        nativeTurnId = readString(latestTurn, "id");
        nativeTurnState = "active";
        threadState = "active";
      } else if (
        threadStatus === "systemerror" &&
        !completion &&
        !resumable &&
        latestTurnStatus !== "inprogress" &&
        (!turnId || (!latestTurn && unresolvedCurrentAssignment))
      ) {
        // A missing live snapshot must still settle: retry briefly, then report
        // the current assignment's error without failing an older pending result.
        fallbackCompletion = systemErrorFallbackCompletion(childThreadId);
      }
    }
    if (
      recordedCompletion &&
      (!turnId || !completion || completion.status !== recordedCompletion.status)
    ) {
      completion = recordedCompletion;
      if (!turnId) {
        nativeTurnId = undefined;
        nativeTurnState = undefined;
      }
      fallbackCompletion = undefined;
      resumable = false;
      threadState = "other";
    }
    const lineage = {
      parentThreadId: readThreadParentThreadId(thread),
      agentPath: normalizeOptionalString(readString(readThreadSpawnSource(thread), "agent_path")),
    };
    return {
      ...lineage,
      nativeTurnId,
      nativeTurnState,
      observedPendingTurns,
      completion,
      fallbackCompletion,
      resumable,
      threadState,
    };
  }
}

function readThreadTurnRecovery(
  turns: readonly unknown[],
  childThreadId: string,
): Pick<ThreadRecovery, "completion" | "resumable" | "nativeTurnId" | "nativeTurnState"> {
  const turn = turns.findLast(isJsonObject);
  return turn
    ? {
        nativeTurnId: readString(turn, "id"),
        nativeTurnState: readNativeTurnState(turn),
        completion: readTurnCompletion(turn, childThreadId),
        resumable: normalizeIdentifier(readString(turn, "status")) === "interrupted",
      }
    : { resumable: false };
}

export function readNativeTurnEnd(
  turn: Record<string, unknown> | undefined,
): NativeTurnEnd | undefined {
  const status = normalizeIdentifier(readString(turn, "status"));
  return status === "completed" || status === "failed" || status === "interrupted"
    ? status
    : undefined;
}

function readNativeTurnState(
  turn: Record<string, unknown> | undefined,
): NativeTurnState | undefined {
  return normalizeIdentifier(readString(turn, "status")) === "inprogress"
    ? "active"
    : readNativeTurnEnd(turn);
}

function readTurnErrorMessage(turn: JsonObject): string | undefined {
  const error = isJsonObject(turn.error) ? turn.error : undefined;
  return (
    normalizeOptionalString(readString(error, "message")) ??
    normalizeOptionalString(
      isJsonObject(error?.codexErrorInfo) ? readString(error.codexErrorInfo, "message") : undefined,
    )
  );
}

export function systemErrorFallbackCompletion(childThreadId: string): RecoveredCompletion {
  return {
    childThreadId,
    status: "failed",
    statusLabel: "system_error",
    result: "Subagent runtime reported a system error.",
  };
}

export function readTurnCompletion(
  turn: JsonObject,
  childThreadId: string,
  source: "history" | "notification" = "history",
): RecoveredCompletion | undefined {
  const status = normalizeIdentifier(readString(turn, "status"));
  if (status === "inprogress" || !status) {
    return undefined;
  }
  const result = readLastAgentMessage(turn);
  const completedAtSeconds = asFiniteNumber(turn.completedAt);
  const timestamp =
    source === "history"
      ? {
          completedAt:
            completedAtSeconds === undefined ? undefined : Math.round(completedAtSeconds * 1_000),
        }
      : {};
  if (status === "completed") {
    return {
      childThreadId,
      status: "succeeded",
      statusLabel: result
        ? source === "history"
          ? "task_complete"
          : "turn_completed"
        : "completed_without_final_message",
      result: result ?? "Subagent completed without a final assistant message.",
      ...timestamp,
    };
  }
  // Codex keeps interrupted subagents resumable. They remain a running task
  // until a later turn reaches an authoritative terminal state.
  if (status === "interrupted") {
    return undefined;
  }
  if (status === "failed") {
    return {
      childThreadId,
      status: "failed",
      statusLabel: source === "history" ? "task_failed" : "turn_failed",
      result:
        readTurnErrorMessage(turn) ??
        (source === "history" ? result : undefined) ??
        "Subagent failed.",
      ...timestamp,
    };
  }
  return undefined;
}

function readLastAgentMessage(turn: JsonObject): string | undefined {
  const items = Array.isArray(turn.items) ? turn.items : [];
  let legacyResult: string | undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!isJsonObject(item)) {
      continue;
    }
    if (normalizeIdentifier(readString(item, "type")) !== "agentmessage") {
      continue;
    }
    const text = readString(item, "text")?.trim();
    if (!text) {
      continue;
    }
    const phase = normalizeIdentifier(readString(item, "phase"));
    if (phase === "finalanswer") {
      return text;
    }
    if (!phase) {
      legacyResult ??= text;
    }
  }
  return legacyResult;
}
