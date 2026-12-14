import type { AgentTool } from "../../packages/agent-core/src/types.js";

export type ToolOutcomeObservation = {
  toolName: string;
  resultContentSource?: AgentTool["resultContentSource"];
  toolCallOrdinal?: number;
  terminalPresentation?: string;
  presentationOnly?: boolean;
};

export type ToolOutcomeObserver = (observation: ToolOutcomeObservation) => void;
