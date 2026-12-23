export const COMMITTED_COMMAND_DESTINATION_CHANGED = "Committed chat input session changed";

export class CommandTranscriptDestinationChangedError extends Error {
  constructor() {
    super(COMMITTED_COMMAND_DESTINATION_CHANGED);
    this.name = "CommandTranscriptDestinationChangedError";
  }
}
