export class ConversationInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConversationInputError";
  }
}

export class ConversationOperationConflictError extends ConversationInputError {
  constructor(message: string) {
    super(message);
    this.name = "ConversationOperationConflictError";
  }
}

export class UnconfirmedQueuedStopError extends Error {
  constructor(cause: unknown) {
    super(
      "OpenClaw couldn't confirm that the queued message was stopped. It may still run. Check its status before resending or restarting OpenClaw.",
      { cause },
    );
  }
}
