const VISITOR_FAILURE_MESSAGE =
  "Visitor access operation failed. Check gateway health and retry; use visitor_list to inspect drift.";

export class VisitorAccessError extends Error {}

export class VisitorAmbiguousGrantError extends VisitorAccessError {}

export class VisitorStaleGrantError extends VisitorAccessError {}

export class VisitorMutationRejected extends VisitorAccessError {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : VISITOR_FAILURE_MESSAGE, { cause });
  }
}

export function visitorErrorText(error: unknown, apiToken: string): string {
  const cause = error instanceof VisitorMutationRejected ? error.cause : error;
  const message = cause instanceof VisitorAccessError ? cause.message : VISITOR_FAILURE_MESSAGE;
  return message.replaceAll(apiToken, "[redacted]");
}
