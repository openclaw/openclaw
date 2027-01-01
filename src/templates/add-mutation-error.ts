export const TEMPLATE_EXISTING_SESSION_CONFLICT_CODE = "existing_session_conflict" as const;

export const TEMPLATE_EXISTING_SESSION_CONFLICT_MESSAGE =
  "The target agent ID already has an existing main session. Existing history was left unchanged; choose an unused agent ID and try again.";

export class TemplateAddMutationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "TemplateAddMutationError";
  }
}

export function throwIfTemplateSessionConflict(existingSessionConflict?: boolean): void {
  if (existingSessionConflict) {
    throw new TemplateAddMutationError(
      TEMPLATE_EXISTING_SESSION_CONFLICT_CODE,
      TEMPLATE_EXISTING_SESSION_CONFLICT_MESSAGE,
    );
  }
}

export function isTemplateExistingSessionConflictError(
  error: unknown,
): error is TemplateAddMutationError {
  return (
    error instanceof TemplateAddMutationError &&
    error.code === TEMPLATE_EXISTING_SESSION_CONFLICT_CODE
  );
}
