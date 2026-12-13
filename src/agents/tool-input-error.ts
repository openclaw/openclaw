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

export function isTrustedToolInputError(error: unknown): boolean {
  return typeof error === "object" && error !== null && trustedToolInputErrors.has(error);
}
