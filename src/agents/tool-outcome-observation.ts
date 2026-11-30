import type { ObservedToolResultContentSource } from "../../packages/agent-core/src/types.js";

export type ToolOutcomeObservation = {
  toolName: string;
  resultContentSource?: ObservedToolResultContentSource;
  /** Monotonic model-call order within the owning embedded run. */
  toolCallOrdinal?: number;
  terminalPresentation?: string;
  presentationOnly?: boolean;
};

export type ToolOutcomeObserver = (observation: ToolOutcomeObservation) => void;
