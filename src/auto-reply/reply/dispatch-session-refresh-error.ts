export class DispatchSessionRefreshRequiredError extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause });
    this.name = "DispatchSessionRefreshRequiredError";
  }
}
