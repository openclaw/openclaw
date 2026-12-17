import { randomUUID } from "node:crypto";
import type {
  TaskSuggestion,
  TaskSuggestionsCreateParams,
  TaskSuggestionsListParams,
} from "../../packages/gateway-protocol/src/index.js";

const MAX_TASK_SUGGESTIONS = 100;
const MAX_TASK_SUGGESTION_RETAINED_BYTES = 2 * 1024 * 1024;
type TaskSuggestionRecord =
  | { status: "pending" | "accepting" | "dismissed"; suggestion: TaskSuggestion }
  | { status: "accepted"; suggestion: TaskSuggestion; sessionKey: string };

const suggestions = new Map<string, TaskSuggestionRecord>();
let retainedSuggestionBytes = 0;

function retainedBytesForSuggestion(suggestion: TaskSuggestion): number {
  return Buffer.byteLength(JSON.stringify(suggestion)) + 1;
}

type CreateTaskSuggestionResult =
  | {
      status: "created";
      suggestion: TaskSuggestion;
      evictedPendingSuggestions: Array<Pick<TaskSuggestion, "id" | "sessionKey" | "agentId">>;
    }
  | { status: "full" };

function planTaskSuggestionEvictions(
  suggestionBytes: number,
): Array<[string, TaskSuggestionRecord, number]> | null {
  let projectedCount = suggestions.size + 1;
  let projectedBytes = retainedSuggestionBytes + suggestionBytes + 1;
  const planned: Array<[string, TaskSuggestionRecord, number]> = [];
  for (const status of ["dismissed", "accepted", "pending"] as const) {
    for (const [taskId, record] of suggestions) {
      if (
        projectedCount <= MAX_TASK_SUGGESTIONS &&
        projectedBytes <= MAX_TASK_SUGGESTION_RETAINED_BYTES
      ) {
        return planned;
      }
      if (record.status !== status) {
        continue;
      }
      const bytes = retainedBytesForSuggestion(record.suggestion);
      planned.push([taskId, record, bytes]);
      projectedCount -= 1;
      projectedBytes -= bytes;
    }
  }
  return projectedCount <= MAX_TASK_SUGGESTIONS &&
    projectedBytes <= MAX_TASK_SUGGESTION_RETAINED_BYTES
    ? planned
    : null;
}

export function createTaskSuggestion(
  params: TaskSuggestionsCreateParams,
): CreateTaskSuggestionResult {
  const suggestion: TaskSuggestion = {
    id: `task_${randomUUID()}`,
    title: params.title.trim(),
    prompt: params.prompt.trim(),
    tldr: params.tldr.trim(),
    cwd: params.cwd,
    sessionKey: params.sessionKey,
    ...(params.agentId ? { agentId: params.agentId } : {}),
    createdAt: Date.now(),
  };
  const suggestionBytes = retainedBytesForSuggestion(suggestion);
  const plannedEvictions = planTaskSuggestionEvictions(suggestionBytes);
  if (!plannedEvictions) {
    return { status: "full" };
  }
  const evictedPendingSuggestions: Array<Pick<TaskSuggestion, "id" | "sessionKey" | "agentId">> =
    [];
  for (const [taskId, record, bytes] of plannedEvictions) {
    retainedSuggestionBytes -= bytes;
    suggestions.delete(taskId);
    if (record.status === "pending") {
      evictedPendingSuggestions.push(record.suggestion);
    }
  }
  suggestions.set(suggestion.id, { status: "pending", suggestion });
  retainedSuggestionBytes += suggestionBytes;
  return { status: "created", suggestion, evictedPendingSuggestions };
}

export function listTaskSuggestions(params: TaskSuggestionsListParams): TaskSuggestion[] {
  return [...suggestions.values()]
    .filter((record) => record.status === "pending")
    .map((record) => record.suggestion)
    .filter(
      (suggestion) =>
        (!params.sessionKey || suggestion.sessionKey === params.sessionKey) &&
        (!params.agentId || suggestion.agentId === params.agentId),
    )
    .toReversed();
}

export function getTaskSuggestion(
  taskId: string,
): Pick<TaskSuggestion, "id" | "sessionKey" | "agentId"> | undefined {
  return suggestions.get(taskId)?.suggestion;
}

type TaskSuggestionAcceptance =
  | { status: "claimed"; suggestion: TaskSuggestion }
  | { status: "accepted"; sessionKey: string }
  | { status: "accepting" | "dismissed" | "missing" };

export function beginTaskSuggestionAcceptance(taskId: string): TaskSuggestionAcceptance {
  const record = suggestions.get(taskId);
  if (!record) {
    return { status: "missing" };
  }
  if (record.status === "accepted") {
    return { status: "accepted", sessionKey: record.sessionKey };
  }
  if (record.status !== "pending") {
    return { status: record.status };
  }
  suggestions.set(taskId, { status: "accepting", suggestion: record.suggestion });
  return { status: "claimed", suggestion: record.suggestion };
}

export function cancelTaskSuggestionAcceptance(taskId: string): TaskSuggestion | undefined {
  const record = suggestions.get(taskId);
  if (record?.status === "accepting") {
    suggestions.set(taskId, { status: "pending", suggestion: record.suggestion });
    return record.suggestion;
  }
  return undefined;
}

export function abandonTaskSuggestionAcceptance(taskId: string): boolean {
  const record = suggestions.get(taskId);
  if (record?.status !== "accepting") {
    return false;
  }
  suggestions.set(taskId, { status: "dismissed", suggestion: record.suggestion });
  return true;
}

export function completeTaskSuggestionAcceptance(taskId: string, sessionKey: string): void {
  const record = suggestions.get(taskId);
  if (record?.status === "accepting") {
    suggestions.set(taskId, { status: "accepted", suggestion: record.suggestion, sessionKey });
  }
}

export function dismissTaskSuggestion(taskId: string): boolean {
  const record = suggestions.get(taskId);
  if (record?.status !== "pending") {
    return false;
  }
  suggestions.set(taskId, { status: "dismissed", suggestion: record.suggestion });
  return true;
}
