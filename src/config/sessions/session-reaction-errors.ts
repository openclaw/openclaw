export class SessionReactionLimitError extends Error {
  constructor() {
    super("reaction limit reached");
    this.name = "SessionReactionLimitError";
  }
}

export class SessionReactionMessageMissingError extends Error {
  constructor() {
    super("unknown message");
    this.name = "SessionReactionMessageMissingError";
  }
}
