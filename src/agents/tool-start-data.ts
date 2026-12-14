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

export const toolStartData = new Map<string, ToolStartRecord>();

export function buildToolStartKey(runId: string, toolCallId: string): string {
  return `${runId}:${toolCallId}`;
}
