import type { OpenClawAgentDatabaseReadOnlyResult } from "../../state/openclaw-agent-db-readonly-open.js";

export class SessionTranscriptStorageUnavailableError extends Error {
  constructor(
    readonly reason?: Extract<
      OpenClawAgentDatabaseReadOnlyResult<never>,
      { found: false }
    >["reason"],
  ) {
    super("Session transcript storage is unavailable; open the source gateway and retry.");
    this.name = "SessionTranscriptStorageUnavailableError";
  }
}

export {
  SessionTranscriptProjectionUnavailableError,
  isSessionTranscriptProjectionUnavailableError,
} from "./session-transcript-projection-unavailable.js";
