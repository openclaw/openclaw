export type ProjectedContinuationSource = "exec" | "restart" | "subagent";

export type PendingTurnBoundary =
  | boolean
  | ProjectedContinuationSource
  | { handoffSourceRunId: string };
