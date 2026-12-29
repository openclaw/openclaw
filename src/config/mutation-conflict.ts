export class ConfigMutationConflictError extends Error {
  readonly retryable: boolean;
  readonly details = {
    code: "CONFIG_MUTATION_CONFLICT",
    mutationAccepted: false,
  } as const;

  constructor(message: string, params: { retryable?: boolean } = {}) {
    super(message);
    this.name = "ConfigMutationConflictError";
    this.retryable = params.retryable ?? true;
  }
}
export const GUARDED_CONFIG_INCLUDE_WRITE_ERROR =
  "This approved operation cannot update include-owned configuration. Use a trusted shell for this change.";
