import { WorktreeRepositoryError } from "./errors.js";

export class WorktreeNotGitError extends WorktreeRepositoryError {
  readonly code = "OPENCLAW_GIT_NOT_CHECKOUT";
}

export class WorktreeMetadataUnavailableError extends Error {
  readonly code = "OPENCLAW_GIT_METADATA_UNAVAILABLE";

  constructor(message: string) {
    super(message);
    this.name = "WorktreeMetadataUnavailableError";
  }
}

export class WorktreeObjectsUnavailableError extends Error {
  readonly code = "OPENCLAW_GIT_OBJECTS_MISSING";

  constructor(message: string) {
    super(message);
    this.name = "WorktreeObjectsUnavailableError";
  }
}
