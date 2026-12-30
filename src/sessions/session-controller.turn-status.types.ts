import type { CliBackendTurnAssessment } from "../plugins/cli-backend-turn-status.types.js";

export type ReplyBackendTurnAssessment =
  | CliBackendTurnAssessment
  | { state: "unknown"; basis: "timeout" | "failed" | "invalid" };

export type ReplyBackendTurnStatus = {
  capture():
    | {
        isCurrent(): boolean;
        assess(params: { signal: AbortSignal }): Promise<ReplyBackendTurnAssessment>;
      }
    | undefined;
};
