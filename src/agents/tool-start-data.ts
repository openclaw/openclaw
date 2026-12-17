import type { AssistantHistoryMessage } from "../llm/types.js";

type ToolStartRecord = {
  startTime: number;
  toolUsageId?: string;
  args: unknown;
  hideFromChannelProgress?: boolean;
  parentToolCallId?: string;
  codeModeReadResult?: object;
  issuingAssistant?: AssistantHistoryMessage;
  hasRepliedRef?: { value: boolean };
};

const runs = new Map<string, Map<string, ToolStartRecord>>();

export const setToolStartData = (runId: string, toolCallId: string, record: ToolStartRecord) => {
  const map = runs.get(runId) ?? new Map<string, ToolStartRecord>();
  runs.set(runId, map.set(toolCallId, record));
};

export const getToolStartData = (runId: string, toolCallId: string) =>
  runs.get(runId)?.get(toolCallId);

export const consumeToolStartData = (runId: string, toolCallId: string) => {
  const map = runs.get(runId);
  const record = map?.get(toolCallId);
  if (map && map.delete(toolCallId) && map.size === 0) {
    runs.delete(runId);
  }
  return record;
};

export const countActiveToolExecutions = (runId: string) => runs.get(runId)?.size ?? 0;

/** Cleans up tool start data for a run that has been unsubscribed or aborted. */
export const cleanupRunToolStartData = (runId: string) => {
  runs.delete(runId);
};
