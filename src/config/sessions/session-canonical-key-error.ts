export class SessionCanonicalKeyMigrationRequiredError extends Error {
  readonly code = "SESSION_CANONICAL_KEY_MIGRATION_REQUIRED";
  constructor(
    readonly detail: string,
    readonly invalidRow = false,
  ) {
    super(`${detail}; stop the Gateway and run openclaw doctor --fix`);
    this.name = "SessionCanonicalKeyMigrationRequiredError";
  }
}
