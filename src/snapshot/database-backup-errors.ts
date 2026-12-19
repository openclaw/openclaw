export class PostgresRecoveryDatabaseMismatchError extends Error {
  constructor() {
    super("Prepared PostgreSQL recovery belongs to a different database connection");
    this.name = "PostgresRecoveryDatabaseMismatchError";
  }
}

export type PostgresRetirementReply = void | { retirement: "database-mismatch" };
