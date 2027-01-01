export type RestartReason =
  | "service-reloaded"
  | "runtime-retired"
  | "storage-stopped"
  | "registry-stopped";

export class KnowledgeRestartError extends Error {
  readonly code = "UNAVAILABLE";
  readonly retryable = true;
  constructor(
    readonly reason: RestartReason,
    message: string,
  ) {
    super(message);
    this.name = "KnowledgeRestartError";
  }
}
