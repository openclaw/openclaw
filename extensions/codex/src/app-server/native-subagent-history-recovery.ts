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
import {
  isNoFinalCompletion,
  type CodexNativeSubagentCompletion,
} from "./native-subagent-notification.js";
import {
  sameRunId,
  type CodexNativeSubagentPendingAssignment,
} from "./native-subagent-pending-assignments.js";
import { logRecoveryFailure } from "./native-subagent-recovery-coordinator.js";
import type { CodexServerNotification, CodexThread, CodexTurn, JsonObject } from "./protocol.js";
import { isJsonObject } from "./protocol.js";
import { CodexThreadHistory } from "./thread-history.js";

const THREAD_READ_TIMEOUT_MS = 30_000;

type HistoryReadOptions = {
  isCurrent?: () => boolean;
  savedAssignments?: readonly Pick<
    CodexNativeSubagentPendingAssignment,
    "runId" | "nativeTurnId" | "submission" | "recordedCompletion"
  >[];
  resumeInterrupted: boolean;
  predecessorNativeTurnId?: string;
  initialAssignment?: boolean;
  pendingInitialReceipt?: boolean;
  recordedCompletion?: RecoveredCompletion;
  restoreParentThreadId?: string;
};

export class CodexNativeSubagentHistoryRecovery {
  constructor(
    private readonly client: Pick<NativeSubagentMonitorClient, "request">,
    private readonly knownChildren: ReadonlyMap<string, KnownChild>,
    private readonly children: ReadonlyMap<string, ChildState>,
    private readonly hasSubmission: (
      childThreadId: string,
      turnId: string | undefined,
      interrupted: ReadonlySet<string> | undefined,
    ) => boolean,
  ) {}

  private async firstTurn(childThreadId: string, itemsView: "notLoaded" | "full") {
    const page = await this.client
      .request(
        "thread/turns/list",
        {
          threadId: childThreadId,
          sortDirection: "asc",
          limit: 1,
          itemsView,
        },
        { timeoutMs: THREAD_READ_TIMEOUT_MS },
      )
      .catch(() => undefined);
    const [first] = Array.isArray(page?.data) && page.data.length === 1 ? page.data : [];
    return isJsonObject(first) ? first : undefined;
  }

  async readRestartInterruption(
    { childThreadId, nativeParentThreadId }: ChildState,
    startedAt = Infinity,
  ): Promise<CodexNativeSubagentCompletion | undefined> {
    if (startedAt * 1_000 >= performance.timeOrigin) {
      return undefined;
    }
    const page = await this.client
      .request(
        "thread/turns/list",
        { threadId: nativeParentThreadId, sortDirection: "desc", limit: 100, itemsView: "full" },
        { timeoutMs: THREAD_READ_TIMEOUT_MS },
      )
      .catch(() => undefined);
    const since = page?.data.filter((turn) => (turn.completedAt ?? Infinity) >= startedAt);
    const stopped = since?.some(({ items }) =>
      items.some((item) => item.kind === "interrupted" && item.agentThreadId === childThreadId),
    );
    return !since || stopped || (page?.nextCursor && since.length === page.data.length)
      ? undefined
      : {
          childThreadId,
          status: "failed",
          statusLabel: "interrupted",
          result:
            "A Gateway restart interrupted this subagent before it finished. It worked outside the Gateway, and that work may have gone on. Before you repeat it, check what it changed.",
        };
  }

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
    assignment: NativeSubagentAssignment & Pick<ChildState, "nativeParentThreadId">,
    options: HistoryReadOptions,
  ): Promise<ThreadRecovery> {
    const { childThreadId } = assignment;
    const { recordedCompletion, predecessorNativeTurnId, restoreParentThreadId } = options;
    const history = new CodexThreadHistory(this.client, childThreadId, options.isCurrent);
    const pendingTurnIds = new Set(
      this.knownChildren.get(childThreadId)?.pendingTurns.map((turn) => turn.turnId) ?? [],
    );
    const recordedOnly = recordedCompletion && !assignment.nativeTurnId && !predecessorNativeTurnId;
    const needFirst = options.initialAssignment && !assignment.nativeTurnId && !recordedCompletion;
    const needsIdentity = predecessorNativeTurnId || needFirst;
    const unboundFork = (thread: CodexThread) =>
      Boolean(needFirst && readString(thread, "forkedFromId"));
    const thread = await history.readThread({
      metadataOnly: (metadata) =>
        Boolean(recordedOnly && !pendingTurnIds.size) || unboundFork(metadata),
      onLegacyReadFailure(error, metadata) {
        const saved =
          recordedCompletion &&
          restoreParentThreadId &&
          readThreadParentThreadId(metadata) === restoreParentThreadId;
        if (
          (predecessorNativeTurnId && !saved) ||
          (!restoreParentThreadId && metadata.status?.type !== "systemError")
        ) {
          throw error;
        }
        logRecoveryFailure(childThreadId, error);
      },
    });
    const parentThreadId = readThreadParentThreadId(thread);
    if (unboundFork(thread)) {
      return {
        parentThreadId,
        awaitingTurn: "fork",
        resumable: false,
        threadState: "unavailable",
        observedPendingTurns: [],
      };
    }
    if (recordedOnly && !pendingTurnIds.size) {
      return withoutTurn(thread, recordedCompletion);
    }
    try {
      return await this.recoverTurns(assignment, options, history, thread, pendingTurnIds);
    } catch (error) {
      if (!restoreParentThreadId || parentThreadId !== restoreParentThreadId || needsIdentity) {
        throw error;
      }
      logRecoveryFailure(childThreadId, error);
      return withoutTurn(thread, recordedCompletion);
    }
  }

  private async recoverTurns(
    assignment: NativeSubagentAssignment & Pick<ChildState, "nativeParentThreadId">,
    options: HistoryReadOptions,
    history: CodexThreadHistory,
    thread: CodexThread,
    pendingTurnIds: Set<string>,
  ): Promise<ThreadRecovery> {
    const { childThreadId } = assignment;
    const { recordedCompletion, predecessorNativeTurnId } = options;
    const needFirst = options.initialAssignment && !assignment.nativeTurnId && !recordedCompletion;
    const known = this.knownChildren.get(childThreadId)?.assignment;
    const currentId =
      known?.terminal && options.restoreParentThreadId ? known.nativeTurnId : undefined;
    const saved = options.savedAssignments ?? [];
    const needsOrder = saved.length > 1;
    const paginated = thread.historyMode === "paginated";
    const forkedFromId = readString(thread, "forkedFromId");
    const lookup = [predecessorNativeTurnId, currentId, ...pendingTurnIds];
    if (!predecessorNativeTurnId || recordedCompletion) {
      lookup.push(assignment.nativeTurnId);
    }
    const savedTurnIds = new Set<string>();
    let replacesRecorded = false;
    let hasUnbound = false;
    for (const row of saved) {
      if (currentId && known && row.recordedCompletion && sameRunId(row, known)) {
        replacesRecorded = true;
      }
      const prior = row.submission?.predecessorNativeTurnId;
      if (prior) {
        savedTurnIds.add(prior);
        lookup.push(prior);
      }
      if (row.nativeTurnId) {
        savedTurnIds.add(row.nativeTurnId);
        if (!prior || row.recordedCompletion) {
          lookup.push(row.nativeTurnId);
        }
      } else if (!row.recordedCompletion) {
        hasUnbound = true;
      }
    }
    const {
      turns: historyTurns,
      reachedStart,
      older,
    } = await history.turns(thread, lookup, {
      needFirst: needFirst || (!forkedFromId && (options.pendingInitialReceipt || hasUnbound)),
      activeTurnId:
        options.restoreParentThreadId &&
        !predecessorNativeTurnId &&
        (!currentId || replacesRecorded) &&
        !pendingTurnIds.size &&
        !recordedCompletion
          ? assignment.nativeTurnId
          : undefined,
      allowMissingLatest:
        !needsOrder &&
        !needFirst &&
        !predecessorNativeTurnId &&
        !pendingTurnIds.size &&
        thread.status?.type === "systemError",
    });
    let rawTurns = historyTurns;
    const identity = {
      parentThreadId: readThreadParentThreadId(thread),
      agentPath: normalizeOptionalString(readString(readThreadSpawnSource(thread), "agent_path")),
    };
    let initialTurnId =
      !reachedStart || forkedFromId
        ? undefined
        : readString(
            rawTurns.find((turn) => readString(turn, "id")),
            "id",
          );
    // A notification can be for a later request on this worker. Require
    // independent oldest-turn evidence before binding the initial row.
    const initialPage =
      !paginated &&
      needFirst &&
      !initialTurnId &&
      !forkedFromId &&
      identity.parentThreadId === assignment.nativeParentThreadId
        ? await this.firstTurn(childThreadId, "full")
        : undefined;
    if (initialPage) {
      const status = readNativeTurnState(initialPage);
      const terminal = status === "completed" || status === "failed";
      if (
        status === "active" ||
        (terminal && initialPage.itemsView === "full" && Array.isArray(initialPage.items))
      ) {
        initialTurnId = readString(initialPage, "id");
        rawTurns = [initialPage];
      }
    }
    if (needFirst && !initialTurnId) {
      return {
        parentThreadId: identity.parentThreadId,
        awaitingTurn: forkedFromId ? "fork" : "history",
        resumable: false,
        threadState: "unavailable",
        observedPendingTurns: [],
      };
    }
    const turnId = assignment.nativeTurnId ?? (needFirst ? initialTurnId : undefined);
    const unresolvedAssignment = options.resumeInterrupted && !turnId && pendingTurnIds.size > 0;
    for (const id of savedTurnIds) {
      pendingTurnIds.add(id);
    }
    const observedPendingTurns: ThreadRecovery["observedPendingTurns"] = [];
    for (const turn of rawTurns) {
      const pendingTurnId = readString(turn, "id");
      if (pendingTurnId && pendingTurnIds.has(pendingTurnId)) {
        observedPendingTurns.push({ turnId: pendingTurnId, state: readNativeTurnState(turn) });
      }
    }
    if (recordedCompletion && !turnId && !predecessorNativeTurnId) {
      return { ...withoutTurn(thread, recordedCompletion), observedPendingTurns };
    }
    if (options.predecessorNativeTurnId) {
      const turns = rawTurns.filter(isJsonObject);
      if (
        !findCodexNativeSuccessorTurn(
          turns,
          options.predecessorNativeTurnId,
          assignment.nativeTurnId,
        )
      ) {
        const missing = !turns.some((turn) => readString(turn, "id") === assignment.nativeTurnId);
        const predecessor = turns.find(
          (turn) => readString(turn, "id") === options.predecessorNativeTurnId,
        );
        const prior = readNativeTurnEnd(predecessor);
        const canSubmit = prior === "completed" || prior === "failed";
        // The recorded answer already belongs to this request. Missing history
        // can hide the pair, but cannot authorize raw output or override a conflict.
        if (recordedCompletion && (!predecessor || (missing && canSubmit))) {
          return {
            ...identity,
            nativeTurnId: assignment.nativeTurnId,
            completion: recordedCompletion,
            resumable: false,
            threadState: "other",
            observedPendingTurns,
          };
        }
        return {
          ...(missing || prior === undefined
            ? {
                parentThreadId: identity.parentThreadId,
                awaitingTurn: canSubmit ? "submission" : "history",
              }
            : {}),
          resumable: false,
          threadState: "unavailable",
          observedPendingTurns: [],
        };
      }
    }
    const threadStatus = isJsonObject(thread.status)
      ? normalizeIdentifier(readString(thread.status, "type"))
      : undefined;
    let selected: CodexTurn | undefined;
    let precedingTurnIds: Set<string> | undefined;
    let interruptedTurnIds: Set<string> | undefined;
    let priorInterruptions: string[] | undefined;
    let interruptedToPageEdge = false;
    let fallbackCompletion: RecoveredCompletion | undefined;
    let interruptedSuccessorId: string | undefined;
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
      let before = index;
      while (before > 0 && readNativeTurnEnd(turns[before - 1]) === "interrupted") {
        before -= 1;
        const id = readString(turns[before], "id");
        if (id) {
          (priorInterruptions ??= []).push(id);
        }
      }
      interruptedToPageEdge = before === 0;
      while (
        options.resumeInterrupted &&
        index >= 0 &&
        index + 1 < turns.length &&
        normalizeIdentifier(readString(turns[index], "status")) === "interrupted"
      ) {
        const interrupted = readString(turns[index], "id");
        if (interrupted) {
          (interruptedTurnIds ??= new Set()).add(interrupted);
        }
        if (
          this.hasSubmission(childThreadId, readString(turns[index + 1], "id"), interruptedTurnIds)
        ) {
          break;
        }
        index += 1;
      }
      const observedCurrentId = this.knownChildren.get(childThreadId)?.assignment.nativeTurnId;
      for (let i = 0; i < index; i++) {
        const id = readString(turns[i], "id");
        if (id && (id === observedCurrentId || id === initialTurnId || pendingTurnIds.has(id))) {
          (precedingTurnIds ??= new Set()).add(id);
        }
      }
      const turn = turns[index];
      const turnStatus = normalizeIdentifier(readString(turn, "status"));
      selected = turn;
      if (turnStatus === "interrupted") {
        interruptedSuccessorId = readString(turns[index + 1], "id");
      }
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
        current &&
        sameRunId(current, assignment) &&
        !awaitsTurnDetails(this.children.get(current.runId));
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
              (!predecessorNativeTurnId && (turnId || selected.status === "completed")) ||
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
    const activeAfterDelivery = nativeTurnState === "active" && replacesRecorded;
    if (
      older &&
      interruptedToPageEdge &&
      (!activeAfterDelivery || priorInterruptions) &&
      options.restoreParentThreadId &&
      identity.parentThreadId === options.restoreParentThreadId
    ) {
      try {
        for await (const { data } of older) {
          const end = data.findIndex((turn) => turn.status !== "interrupted");
          for (const turn of end < 0 ? data : data.slice(0, end)) {
            (priorInterruptions ??= []).push(turn.id);
          }
          if (end >= 0) {
            break;
          }
        }
      } catch (error) {
        logRecoveryFailure(childThreadId, error);
      }
    }
    // A partial read can start at a follow-up. Do not transfer a wait
    // or retire the unbound row using the first visible turn alone.
    let confirmedInitialTurnId: string | undefined;
    const resumedInitial = needFirst && initialTurnId && interruptedTurnIds?.has(initialTurnId);
    const pendingWait = options.pendingInitialReceipt && assignment.nativeTurnId === initialTurnId;
    if (
      initialTurnId &&
      (pendingWait ||
        resumedInitial ||
        (needFirst &&
          savedTurnIds.has(initialTurnId) &&
          readString(selected, "id") === initialTurnId &&
          nativeTurnState))
    ) {
      const oldest = paginated
        ? rawTurns[0]
        : (initialPage ?? (await this.firstTurn(childThreadId, "notLoaded")));
      const expected = interruptedTurnIds?.has(initialTurnId) ? "interrupted" : nativeTurnState;
      if (oldest?.id === initialTurnId && expected && readNativeTurnState(oldest) === expected) {
        confirmedInitialTurnId = initialTurnId;
      } else if (resumedInitial || (pendingWait && (!oldest?.id || oldest.id === initialTurnId))) {
        return {
          parentThreadId: readThreadParentThreadId(thread),
          awaitingTurn: "history",
          resumable: false,
          threadState: "unavailable",
          observedPendingTurns: [],
        };
      }
    }
    return {
      confirmedInitialTurnId,
      ...identity,
      nativeTurnId: readString(selected, "id"),
      nativeTurnStartedAt: asFiniteNumber(selected?.startedAt),
      nativeTurnState,
      interruptedSuccessorId,
      observedPendingTurns,
      precedingTurnIds,
      initialTurnId,
      forkedFromId,
      interruptedTurnIds,
      priorInterruptions,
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
): Promise<HistoryCompletion & { turn: CodexTurn }> {
  const { recordedCompletion } = options;
  let detailed = turn;
  if (
    thread.historyMode === "paginated" &&
    (turn.status === "completed" || (turn.status === "failed" && !readTurnErrorMessage(turn.error)))
  ) {
    try {
      let candidate: CodexTurn["items"][number] | undefined;
      for await (const page of history.itemPages(turn.id)) {
        const final = page.find((item) => readAgentReply(item)?.final);
        if (final) {
          candidate = final;
          break;
        }
        candidate ??= page.find(readAgentReply);
      }
      detailed = { ...turn, items: candidate ? [candidate] : [] };
    } catch (error) {
      if (!options.retryMissingItems) {
        throw error;
      }
      logRecoveryFailure(thread.id, error);
      return turn.status === "failed"
        ? {
            turn,
            fallbackCompletion: readTurnCompletion(
              { ...turn, items: [] },
              thread.id,
              "history",
              recordedCompletion,
            ),
          }
        : { turn };
    }
  }
  return {
    turn: detailed,
    completion: readTurnCompletion(detailed, thread.id, "history", recordedCompletion),
  };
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

export function hasTurnFallback(child: ChildState): boolean {
  const pending = child.fallbackCompletion;
  return Boolean(
    child.nativeTurnId &&
    pending &&
    (pending.statusLabel === "task_failed" || isNoFinalCompletion(pending)),
  );
}

export function awaitsTurnDetails(child: ChildState | undefined): boolean {
  if (!child) {
    return false;
  }
  return (
    child.nativeTurnState === "completed" ||
    child.nativeTurnState === "failed" ||
    hasTurnFallback(child)
  );
}

export function readEmptyCompletedTurn(notification: CodexServerNotification) {
  const params = notification.params;
  const turn = isJsonObject(params) && isJsonObject(params.turn) ? params.turn : undefined;
  return turn && readNativeTurnEnd(turn) === "completed" && !readLastAgentMessage(turn)
    ? turn
    : undefined;
}

export function retainTurnCompletion(
  target: { completion?: CodexServerNotification; completionSource?: "history" },
  notification: CodexServerNotification,
  source?: "history",
): boolean {
  if (target.completion) {
    const previous = readEmptyCompletedTurn(target.completion);
    if (!previous) {
      return false;
    }
    const params = notification.params;
    const turn = isJsonObject(params) && isJsonObject(params.turn) ? params.turn : undefined;
    const end = readNativeTurnEnd(turn);
    if (
      !turn ||
      turn.id !== previous.id ||
      (end !== "failed" && (end !== "completed" || !readLastAgentMessage(turn)))
    ) {
      return false;
    }
  }
  target.completion = notification;
  target.completionSource = source;
  return true;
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

export function readTurnFailure(turn: CodexTurn | JsonObject, source: "history" | "notification") {
  return (
    readTurnErrorMessage(turn.error) ??
    (source === "history" ? readLastAgentMessage(turn) : undefined)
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
    const result = readTurnFailure(turn, source);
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

function readAgentReply(item: unknown) {
  if (!isJsonObject(item) || normalizeIdentifier(readString(item, "type")) !== "agentmessage") {
    return undefined;
  }
  const text = readString(item, "text")?.trim();
  const phase = normalizeIdentifier(readString(item, "phase"));
  const final = phase === "finalanswer";
  if (!text || (phase && !final)) {
    return undefined;
  }
  return { text, final };
}

function readLastAgentMessage(turn: CodexTurn | JsonObject): string | undefined {
  const items = Array.isArray(turn.items) ? turn.items : [];
  let legacyResult: string | undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const reply = readAgentReply(items[index]);
    if (reply?.final) {
      return reply.text;
    }
    legacyResult ??= reply?.text;
  }
  return legacyResult;
}
