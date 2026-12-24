export class LocalWorkspaceConflictError extends Error {
  constructor() {
    super(
      "Local sandbox edits conflict with the managed workspace; pending changes were preserved. Resolve the workspace conflicts before retrying.",
    );
    this.name = "LocalWorkspaceConflictError";
  }
}
