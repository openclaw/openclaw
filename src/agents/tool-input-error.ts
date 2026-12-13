const trustedToolInputErrors = new WeakSet<object>();

export class ToolInputError extends Error {
  readonly status: number = 400;

  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
    trustedToolInputErrors.add(this);
  }
}

export class ToolAuthorizationError extends ToolInputError {
  override readonly status = 403;

  constructor(message: string) {
    super(message);
    this.name = "ToolAuthorizationError";
  }
}

/**
 * A dispatcher (dispatch_action/tool_call) whose catalog id named no tool. The target never
 * resolved, so nothing ran. Distinct from a resolved target that threw during execution:
 * both produce an empty tool result, so the terminal observer needs this positive signal to
 * recover only the true miss and keep a real target failure pending.
 */
export class UnknownToolIdError extends ToolInputError {
  constructor(message: string) {
    super(message);
    this.name = "UnknownToolIdError";
  }
}

/**
 * A dispatcher whose catalog id named more than one tool. Like an unknown id, nothing ran:
 * the lookup rejected before an entry resolved. The model is told to retry with an exact id,
 * so this counts as a recoverable miss too — a later successful exact-id dispatch clears it.
 */
export class AmbiguousToolIdError extends ToolInputError {
  constructor(message: string) {
    super(message);
    this.name = "AmbiguousToolIdError";
  }
}

export function isTrustedToolInputError(error: unknown): boolean {
  return typeof error === "object" && error !== null && trustedToolInputErrors.has(error);
}
