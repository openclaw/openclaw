import type { AgentTool } from "../../packages/agent-core/src/types.js";

export type ToolOutcomeObservation = {
  toolName: string;
  /** @deprecated The host no longer reports this field. */
  resultContentSource?: AgentTool["resultContentSource"];
  toolCallOrdinal?: number;
  terminalPresentation?: string;
  presentationOnly?: boolean;
  changedPaths?: readonly string[];
  command?: { exited: boolean; sessionIds?: readonly string[] };
};

export type ToolOutcomeObserver = (observation: ToolOutcomeObservation) => void;
