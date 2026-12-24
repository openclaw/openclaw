export type CliBackendTurnAssessment =
  | { state: "closed"; basis: "process_exited" | "transport_closed" }
  | {
      state: "unknown";
      basis: "process_present" | "status_unsupported" | "busy" | "transient_error";
    };

export type CliBackendTurnStatus = {
  capture():
    | {
        isCurrent(): boolean;
        assess(params: { signal: AbortSignal }): Promise<CliBackendTurnAssessment>;
      }
    | undefined;
};
