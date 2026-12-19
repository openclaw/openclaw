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
import { isNoFinalCompletion } from "./native-subagent-notification.js";
import type { CodexServerNotification, CodexTurn, JsonObject } from "./protocol.js";
import { isJsonObject } from "./protocol.js";

const THREAD_READ_TIMEOUT_MS = 30_000;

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

  private requestThreadRead(childThreadId: string, includeTurns: boolean) {
    return this.client.request(
      "thread/read",
      {
        threadId: childThreadId,
        includeTurns,
      },
      {
        timeoutMs: THREAD_READ_TIMEOUT_MS,
      },
    );
  }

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

  async isNativeChildThread(threadId: string): Promise<boolean> {
    if (this.knownChildren.has(threadId)) {
      return true;
    }
    const response = await this.requestThreadRead(threadId, false);
    return response.thread.id === threadId && Boolean(readThreadParentThreadId(response.thread));
  }

  async readRolloutPath(threadId: string): Promise<string | undefined> {
    const response = await this.requestThreadRead(threadId, false).catch(() => undefined);
    const thread = isJsonObject(response?.thread) ? response.thread : undefined;
    return thread && readString(thread, "id")?.trim() === threadId
      ? normalizeOptionalString(readString(thread, "path"))
      : undefined;
  }

  async read(
    assignment: NativeSubagentAssignment & Pick<ChildState, "nativeParentThreadId">,
    options: {
      resumeInterrupted: boolean;
      predecessorNativeTurnId?: string;
      initialAssignment?: boolean;
      pendingInitialReceipt?: boolean;
      recordedCompletion?: RecoveredCompletion;
      savedTurnIds?: readonly string[];
    },
  ): Promise<ThreadRecovery> {
    const { childThreadId } = assignment;
    const { recordedCompletion } = options;
    const response = await this.requestThreadRead(childThreadId, true).catch((error: unknown) => {
      if (!recordedCompletion && options.predecessorNativeTurnId) {
        throw error;
      }
      return this.requestThreadRead(childThreadId, false);
    });
    const thread = isJsonObject(response.thread) ? response.thread : undefined;
    if (!thread || readString(thread, "id")?.trim() !== childThreadId) {
      return { resumable: false, threadState: "unavailable", observedPendingTurns: [] };
    }
    const identity = {
      parentThreadId: readThreadParentThreadId(thread),
      agentPath: normalizeOptionalString(readString(readThreadSpawnSource(thread), "agent_path")),
    };
    let rawTurns = Array.isArray(thread.turns) ? thread.turns : [];
    const needsInitial =
      options.initialAssignment && !assignment.nativeTurnId && !recordedCompletion;
    const forkedFromId = readString(thread, "forkedFromId");
    let initialTurnId = forkedFromId
      ? undefined
      : readString(
          rawTurns.find((turn) => readString(turn, "id")),
          "id",
        );
    // A notification can be for a later request on this worker. Require
    // independent oldest-turn evidence before binding the initial row.
    const initialPage =
      needsInitial &&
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
    if (needsInitial && !initialTurnId) {
      return {
        parentThreadId: identity.parentThreadId,
        awaitingTurn: forkedFromId ? "fork" : "history",
        resumable: false,
        threadState: "unavailable",
        observedPendingTurns: [],
      };
    }
    const turnId = assignment.nativeTurnId ?? (needsInitial ? initialTurnId : undefined);
    const pendingTurnIds = new Set(
      this.knownChildren.get(childThreadId)?.pendingTurns.map((turn) => turn.turnId) ?? [],
    );
    const unresolvedAssignment = options.resumeInterrupted && !turnId && pendingTurnIds.size > 0;
    for (const id of options.savedTurnIds ?? []) {
      pendingTurnIds.add(id);
    }
    const observedPendingTurns: ThreadRecovery["observedPendingTurns"] = [];
    for (const turn of rawTurns) {
      const pendingTurnId = readString(turn, "id");
      if (pendingTurnId && pendingTurnIds.has(pendingTurnId)) {
        observedPendingTurns.push({ turnId: pendingTurnId, state: readNativeTurnState(turn) });
      }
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
    let recovery = readTurnRecovery(undefined, childThreadId);
    let precedingTurnIds: Set<string> | undefined;
    let interruptedTurnIds: Set<string> | undefined;
    let priorInterruptions: string[] | undefined;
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
      for (let i = index - 1; i >= 0 && readNativeTurnEnd(turns[i]) === "interrupted"; i--) {
        const id = readString(turns[i], "id");
        if (id) {
          (priorInterruptions ??= []).push(id);
        }
      }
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
      const currentId = this.knownChildren.get(childThreadId)?.assignment.nativeTurnId;
      for (let i = 0; i < index; i++) {
        const id = readString(turns[i], "id");
        if (id && (id === currentId || id === initialTurnId || pendingTurnIds.has(id))) {
          (precedingTurnIds ??= new Set()).add(id);
        }
      }
      const turn = turns[index];
      const turnStatus = normalizeIdentifier(readString(turn, "status"));
      recovery = readTurnRecovery(turn, childThreadId);
      if (recovery.resumable) {
        interruptedSuccessorId = readString(turns[index + 1], "id");
      }
      threadState = turnStatus === "inprogress" ? "active" : turnStatus ? "other" : "unavailable";
    } else if (threadStatus === "active") {
      const turn = rawTurns.at(-1);
      if (normalizeIdentifier(readString(turn, "status")) === "inprogress") {
        recovery.nativeTurnId = readString(turn, "id");
        recovery.nativeTurnState = "active";
      }
    } else if (threadStatus !== "systemerror") {
      recovery = readTurnRecovery(rawTurns.findLast(isJsonObject), childThreadId);
    }
    if (
      !unresolvedAssignment &&
      threadStatus === "systemerror" &&
      (!turnId || (threadState === "unavailable" && !recovery.completion))
    ) {
      const turnsResponse = await this.client
        .request(
          "thread/turns/list",
          { threadId: childThreadId, limit: 1, sortDirection: "desc", itemsView: "full" },
          { timeoutMs: THREAD_READ_TIMEOUT_MS },
        )
        .catch(() => undefined);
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
          recovery = readTurnRecovery(latestTurn, childThreadId);
        } else if (latestTurnStatus === "failed") {
          recovery.completion = readTurnCompletion(latestTurn, childThreadId);
        }
      }
      const current = !latestTurn ? this.knownChildren.get(childThreadId)?.assignment : undefined;
      const unresolvedCurrentAssignment =
        current?.runId === assignment.runId &&
        this.children.get(current.runId)?.nativeTurnState !== "completed";
      if (latestTurnStatus === "inprogress" && matchesAssignment) {
        recovery.nativeTurnId = readString(latestTurn, "id");
        recovery.nativeTurnState = "active";
        threadState = "active";
      } else if (
        !recovery.completion &&
        !recovery.resumable &&
        latestTurnStatus !== "inprogress" &&
        (!turnId || (!latestTurn && unresolvedCurrentAssignment))
      ) {
        fallbackCompletion = systemErrorFallbackCompletion(childThreadId);
      }
    }
    if (
      recordedCompletion &&
      (!turnId ||
        !recovery.completion ||
        isNoFinalCompletion(recovery.completion) ||
        recovery.completion.status !== recordedCompletion.status)
    ) {
      recovery.completion = recordedCompletion;
      if (!turnId) {
        recovery.nativeTurnId = undefined;
        recovery.nativeTurnState = undefined;
      }
      fallbackCompletion = undefined;
      recovery.resumable = false;
      threadState = "other";
    }
    // A partial read can start at a follow-up. Do not transfer a wait
    // or retire the unbound row using the first visible turn alone.
    let confirmedInitialTurnId: string | undefined;
    const resumedInitial = needsInitial && initialTurnId && interruptedTurnIds?.has(initialTurnId);
    const pendingWait = options.pendingInitialReceipt && assignment.nativeTurnId === initialTurnId;
    if (
      initialTurnId &&
      (pendingWait ||
        resumedInitial ||
        (needsInitial &&
          options.savedTurnIds?.includes(initialTurnId) &&
          recovery.nativeTurnId === initialTurnId &&
          recovery.nativeTurnState))
    ) {
      const oldest = initialPage ?? (await this.firstTurn(childThreadId, "notLoaded"));
      const expected = interruptedTurnIds?.has(initialTurnId)
        ? "interrupted"
        : recovery.nativeTurnState;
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
      nativeTurnId: recovery.nativeTurnId,
      nativeTurnState: recovery.nativeTurnState,
      interruptedSuccessorId,
      observedPendingTurns,
      precedingTurnIds,
      initialTurnId,
      forkedFromId,
      interruptedTurnIds,
      priorInterruptions,
      completion: recovery.completion,
      fallbackCompletion,
      resumable: recovery.resumable,
      threadState,
    };
  }
}

function readTurnRecovery(
  turn: CodexTurn | JsonObject | undefined,
  childThreadId: string,
): Pick<ThreadRecovery, "completion" | "resumable" | "nativeTurnId" | "nativeTurnState"> {
  return turn
    ? {
        nativeTurnId: readString(turn, "id"),
        nativeTurnState: readNativeTurnState(turn),
        completion: isJsonObject(turn) ? readTurnCompletion(turn, childThreadId) : undefined,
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

export function systemErrorFallbackCompletion(childThreadId: string): RecoveredCompletion {
  return {
    childThreadId,
    status: "failed",
    statusLabel: "system_error",
    result: "Subagent runtime reported a system error.",
  };
}

export function awaitsFinalMessage(child: ChildState): boolean {
  return Boolean(
    child.nativeTurnId && child.fallbackCompletion && isNoFinalCompletion(child.fallbackCompletion),
  );
}

export function retainTurnCompletion(
  target: { completion?: CodexServerNotification; completionSource?: "history" },
  notification: CodexServerNotification,
  source?: "history",
): boolean {
  const previous = target.completion?.params;
  if (isJsonObject(previous) && isJsonObject(previous.turn)) {
    if (readNativeTurnEnd(previous.turn) !== "completed" || readLastAgentMessage(previous.turn)) {
      return false;
    }
    const params = notification.params;
    const turn = isJsonObject(params) && isJsonObject(params.turn) ? params.turn : undefined;
    const end = readNativeTurnEnd(turn);
    if (
      !turn ||
      turn.id !== previous.turn.id ||
      (end !== "failed" && (end !== "completed" || !readLastAgentMessage(turn)))
    ) {
      return false;
    }
  }
  target.completion = notification;
  target.completionSource = source;
  return true;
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
  if (status === "failed") {
    const error = isJsonObject(turn.error) ? turn.error : undefined;
    return {
      childThreadId,
      status: "failed",
      statusLabel: source === "history" ? "task_failed" : "turn_failed",
      result:
        normalizeOptionalString(readString(error, "message")) ??
        normalizeOptionalString(
          isJsonObject(error?.codexErrorInfo)
            ? readString(error.codexErrorInfo, "message")
            : undefined,
        ) ??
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
