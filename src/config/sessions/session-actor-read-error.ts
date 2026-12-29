export class SessionActorReadInvalidatedError extends Error {
  constructor() {
    super("Session actor changed before its read could publish");
    this.name = "SessionActorReadInvalidatedError";
  }
}
