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
