
export type ToolOutcomeObservation = {
  toolName: string;
  toolCallOrdinal?: number;
  terminalPresentation?: string;
  presentationOnly?: boolean;
  changedPaths?: readonly string[];
  command?: { exited: boolean; sessionIds?: readonly string[] };
};

export type ToolOutcomeObserver = (observation: ToolOutcomeObservation) => void;
