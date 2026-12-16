import {
  asFiniteNumber,
  normalizeOptionalString,
  readStringField as readString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  findCodexNativeSuccessorTurn,
  normalizeIdentifier,
  readThreadParentThreadId,
  readThreadSpawnSource,
  type NativeSubagentAssignment,
} from "./native-subagent-assignment.js";
import type {
  ChildState,
  KnownChild,
  NativeSubagentMonitorClient,
  NativeTurnEnd,
  NativeTurnState,
  RecoveredCompletion,
  ThreadRecovery,
} from "./native-subagent-monitor-types.js";
import { logRecoveryFailure } from "./native-subagent-recovery-coordinator.js";
import type { CodexThread, CodexTurn, JsonObject } from "./protocol.js";
import { isJsonObject } from "./protocol.js";
import { CodexThreadHistory } from "./thread-history.js";

const THREAD_READ_TIMEOUT_MS = 30_000;

type HistoryReadOptions = {
  resumeInterrupted: boolean;
  predecessorNativeTurnId?: string;
  initialAssignment?: boolean;
  recordedCompletion?: RecoveredCompletion;
  restoreParentThreadId?: string;
};

export class CodexNativeSubagentHistoryRecovery {
  constructor(
    private readonly client: Pick<NativeSubagentMonitorClient, "request">,
    private readonly knownChildren: ReadonlyMap<string, KnownChild>,
    private readonly children: ReadonlyMap<string, ChildState>,
  ) {}

  async isNativeChildThread(threadId: string): Promise<boolean> {
    if (this.knownChildren.has(threadId)) {
      return true;
    }
    const response = await this.client.request(
      "thread/read",
      { threadId, includeTurns: false },
      { timeoutMs: THREAD_READ_TIMEOUT_MS },
    );
    return response.thread.id === threadId && Boolean(readThreadParentThreadId(response.thread));
  }

  async read(
    assignment: NativeSubagentAssignment,
    options: HistoryReadOptions,
  ): Promise<ThreadRecovery> {
    const { childThreadId } = assignment;
    const { recordedCompletion, predecessorNativeTurnId, restoreParentThreadId } = options;
    const history = new CodexThreadHistory(this.client, childThreadId);
    const pendingTurnIds = new Set(
      this.knownChildren.get(childThreadId)?.pendingTurns.map((turn) => turn.turnId) ?? [],
    );
    const recordedOnly = recordedCompletion && !assignment.nativeTurnId && !predecessorNativeTurnId;
    const thread = await history.readThread({
      metadataOnly: Boolean(recordedOnly && !pendingTurnIds.size),
      onLegacyReadFailure(error, metadata) {
        if (
          predecessorNativeTurnId ||
          (!restoreParentThreadId && metadata.status?.type !== "systemError")
        ) {
          throw error;
        }
        logRecoveryFailure(childThreadId, error);
      },
    });
    const parentThreadId = readThreadParentThreadId(thread);
    if (recordedOnly && !pendingTurnIds.size) {
      return withoutTurn(thread, recordedCompletion);
    }
    try {
      return await this.recoverTurns(assignment, options, history, thread, pendingTurnIds);
    } catch (error) {
      if (
        !restoreParentThreadId ||
        parentThreadId !== restoreParentThreadId ||
        predecessorNativeTurnId
      ) {
        throw error;
      }
      logRecoveryFailure(childThreadId, error);
      return withoutTurn(thread, recordedCompletion);
    }
  }

  private async recoverTurns(
    assignment: NativeSubagentAssignment,
    options: HistoryReadOptions,
    history: CodexThreadHistory,
    thread: CodexThread,
    pendingTurnIds: Set<string>,
  ): Promise<ThreadRecovery> {
    const { childThreadId } = assignment;
    const { recordedCompletion, predecessorNativeTurnId } = options;
    const needFirst = options.initialAssignment && !assignment.nativeTurnId && !recordedCompletion;
    const rawTurns = await history.turns(
      thread,
      [predecessorNativeTurnId ?? assignment.nativeTurnId, ...pendingTurnIds].filter(
        (id) => !predecessorNativeTurnId || id !== assignment.nativeTurnId,
      ),
      {
        needFirst,
        allowMissingLatest:
          !needFirst &&
          !predecessorNativeTurnId &&
          !pendingTurnIds.size &&
          thread.status?.type === "systemError",
      },
    );
    if (options.predecessorNativeTurnId) {
      const turns = rawTurns.filter(isJsonObject);
      if (
        !findCodexNativeSuccessorTurn(
          turns,
          options.predecessorNativeTurnId,
          assignment.nativeTurnId,
        )
      ) {
        return { resumable: false, threadState: "unavailable", observedPendingTurns: [] };
      }
    }
    let initialTurnId: string | undefined;
    if (needFirst) {
      const forkedFromId = readString(thread, "forkedFromId");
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
    const unresolvedAssignment = options.resumeInterrupted && !turnId && pendingTurnIds.size > 0;
    const observedPendingTurns: ThreadRecovery["observedPendingTurns"] = [];
    for (const turn of rawTurns) {
      const pendingTurnId = readString(turn, "id");
      if (pendingTurnId && pendingTurnIds.has(pendingTurnId)) {
        observedPendingTurns.push({ turnId: pendingTurnId, state: readNativeTurnState(turn) });
      }
    }
    if (recordedCompletion && !turnId) {
      return { ...withoutTurn(thread, recordedCompletion), observedPendingTurns };
    }
    const threadStatus = isJsonObject(thread.status)
      ? normalizeIdentifier(readString(thread.status, "type"))
      : undefined;
    let selected: CodexTurn | undefined;
    let fallbackCompletion: RecoveredCompletion | undefined;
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
      selected = turn;
      threadState = turnStatus === "inprogress" ? "active" : turnStatus ? "other" : "unavailable";
    } else if (threadStatus === "active") {
      const turn = rawTurns.at(-1);
      if (normalizeIdentifier(readString(turn, "status")) === "inprogress") {
        selected = turn;
      }
    } else if (threadStatus !== "systemerror") {
      selected = rawTurns.findLast(isJsonObject);
    }
    if (
      !unresolvedAssignment &&
      threadStatus === "systemerror" &&
      (!turnId || threadState === "unavailable")
    ) {
      const paginated = thread.historyMode === "paginated";
      const latest = paginated
        ? rawTurns.at(-1)
        : (
            await this.client
              .request(
                "thread/turns/list",
                { threadId: childThreadId, limit: 1, sortDirection: "desc", itemsView: "full" },
                { timeoutMs: THREAD_READ_TIMEOUT_MS },
              )
              .catch(() => undefined)
          )?.data?.[0];
      const latestTurn = isJsonObject(latest) ? latest : undefined;
      const latestTurnId = readString(latestTurn, "id");
      if (!paginated && latestTurnId && pendingTurnIds.has(latestTurnId)) {
        observedPendingTurns.push({ turnId: latestTurnId, state: readNativeTurnState(latestTurn) });
      }
      const latestTurnStatus = normalizeIdentifier(readString(latestTurn, "status"));
      const matchesAssignment = !turnId || latestTurnId === turnId;
      if (latestTurn && matchesAssignment && (turnId || latestTurnStatus === "failed")) {
        selected = latestTurn;
      }
      const current = !latestTurn ? this.knownChildren.get(childThreadId)?.assignment : undefined;
      const unresolvedCurrentAssignment =
        current?.runId === assignment.runId &&
        this.children.get(current.runId)?.nativeTurnState !== "completed";
      if (latestTurnStatus === "inprogress" && matchesAssignment) {
        selected = latestTurn;
        threadState = "active";
      } else if (
        !selected &&
        latestTurnStatus !== "inprogress" &&
        (!turnId || (!latestTurn && unresolvedCurrentAssignment))
      ) {
        fallbackCompletion = systemErrorFallbackCompletion(childThreadId);
      }
    }
    const nativeTurnState = readNativeTurnState(selected);
    let completion: RecoveredCompletion | undefined;
    if (isJsonObject(selected)) {
      const recovered = await readHistoryCompletion(history, thread, selected, {
        recordedCompletion,
        retryMissingItems: options.restoreParentThreadId
          ? options.restoreParentThreadId === readThreadParentThreadId(thread)
          : Boolean(
              (!predecessorNativeTurnId && turnId) ||
              (recordedCompletion && selected.id === assignment.nativeTurnId) ||
              selected.status === "failed",
            ),
      });
      completion = recovered.completion;
      fallbackCompletion = recovered.fallbackCompletion;
    }
    if (recordedCompletion && completion?.status !== recordedCompletion.status) {
      completion = recordedCompletion;
      fallbackCompletion = undefined;
      threadState = "other";
    }
    return {
      parentThreadId: readThreadParentThreadId(thread),
      agentPath: normalizeOptionalString(readString(readThreadSpawnSource(thread), "agent_path")),
      nativeTurnId: readString(selected, "id"),
      nativeTurnState,
      observedPendingTurns,
      completion,
      fallbackCompletion,
      resumable: !completion && nativeTurnState === "interrupted",
      threadState,
    };
  }
}

export type HistoryCompletion = Pick<ThreadRecovery, "completion" | "fallbackCompletion">;

export async function readHistoryCompletion(
  history: CodexThreadHistory,
  thread: CodexThread,
  turn: CodexTurn,
  options: { retryMissingItems: boolean; recordedCompletion?: RecoveredCompletion },
): Promise<HistoryCompletion> {
  const { recordedCompletion } = options;
  let detailed = turn;
  if (
    thread.historyMode === "paginated" &&
    (turn.status === "completed" || (turn.status === "failed" && !readTurnErrorMessage(turn.error)))
  ) {
    try {
      detailed = await history.withItems(thread, turn);
    } catch (error) {
      if (!options.retryMissingItems) {
        throw error;
      }
      logRecoveryFailure(thread.id, error);
      return turn.status === "failed"
        ? {
            fallbackCompletion: readTurnCompletion(
              { ...turn, items: [] },
              thread.id,
              "history",
              recordedCompletion,
            ),
          }
        : {};
    }
  }
  return { completion: readTurnCompletion(detailed, thread.id, "history", recordedCompletion) };
}

function withoutTurn(thread: CodexThread, completion?: RecoveredCompletion): ThreadRecovery {
  return {
    parentThreadId: readThreadParentThreadId(thread),
    agentPath: normalizeOptionalString(readString(readThreadSpawnSource(thread), "agent_path")),
    completion,
    resumable: false,
    threadState: completion ? "other" : "unavailable",
    observedPendingTurns: [],
  };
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

export function systemErrorFallbackCompletion(childThreadId: string): RecoveredCompletion {
  return {
    childThreadId,
    status: "failed",
    statusLabel: "system_error",
    result: "Subagent runtime reported a system error.",
  };
}

function readTurnErrorMessage(value: unknown): string | undefined {
  const error = isJsonObject(value) ? value : undefined;
  return (
    normalizeOptionalString(readString(error, "message")) ??
    normalizeOptionalString(
      isJsonObject(error?.codexErrorInfo) ? readString(error.codexErrorInfo, "message") : undefined,
    )
  );
}

export function readTurnCompletion(
  turn: CodexTurn | JsonObject,
  childThreadId: string,
  source: "history" | "notification" = "history",
  recordedCompletion?: RecoveredCompletion,
): RecoveredCompletion | undefined {
  const status = normalizeIdentifier(readString(turn, "status"));
  if (status === "inprogress" || !status) {
    return undefined;
  }
  const completedAtSeconds = asFiniteNumber(turn.completedAt);
  const timestamp =
    source === "history"
      ? {
          completedAt:
            completedAtSeconds === undefined ? undefined : Math.round(completedAtSeconds * 1_000),
        }
      : {};
  if (status === "completed") {
    const result = readLastAgentMessage(turn);
    if (!result && recordedCompletion) {
      return recordedCompletion;
    }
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
  if (status === "failed") {
    const result =
      readTurnErrorMessage(turn.error) ??
      (source === "history" ? readLastAgentMessage(turn) : undefined);
    if (!result && recordedCompletion) {
      return recordedCompletion;
    }
    return {
      childThreadId,
      status: "failed",
      statusLabel: source === "history" ? "task_failed" : "turn_failed",
      result: result ?? "Subagent failed.",
      ...timestamp,
    };
  }
  return undefined;
}

function readLastAgentMessage(turn: CodexTurn | JsonObject): string | undefined {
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
