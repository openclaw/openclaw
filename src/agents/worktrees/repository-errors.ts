import { formatRunFailurePresentationText } from "../../shared/run-failure-notice.js";
import { WorktreeRepositoryError } from "./errors.js";
import { worktreeSourceFailures } from "./source-inspection-failures.js";

export class WorktreeSourceInspectionTimeoutError extends Error {
  constructor() {
    super(formatRunFailurePresentationText(worktreeSourceFailures.inspectionTimeout));
    this.name = "WorktreeSourceInspectionTimeoutError";
  }
}

export class WorktreeNotGitError extends WorktreeRepositoryError {
  readonly code = "ERR_WORKTREE_GIT_NOT_CHECKOUT";
}

export class WorktreeMetadataUnavailableError extends Error {
  readonly code = "ERR_WORKTREE_GIT_METADATA_UNAVAILABLE";

  constructor(message: string) {
    super(message);
    this.name = "WorktreeMetadataUnavailableError";
  }
}

export class WorktreeObjectsUnavailableError extends Error {
  readonly code = "ERR_WORKTREE_GIT_OBJECTS_MISSING";

  constructor(message: string) {
    super(message);
    this.name = "WorktreeObjectsUnavailableError";
  }
}
