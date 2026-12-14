import type { DoctorModelReplacement } from "./doctor/shared/model-replacement.js";

export type DoctorOptions = {
  watchExitAfterComplete?: boolean;
  modelReplacements?: readonly DoctorModelReplacement[];
  workspaceSuggestions?: boolean;
  yes?: boolean;
  nonInteractive?: boolean;
  deep?: boolean;
  /** Live integrity scope; only the explicit `openclaw doctor` command sets it. */
  integrityCheck?: "quick" | "full";
  repair?: boolean;
  externallyManaged?: boolean;
  force?: boolean;
  generateGatewayToken?: boolean;
  allowExec?: boolean;
  postUpgrade?: boolean;
  stateSqlite?: "compact";
  sessionSqlite?: "dry-run" | "import" | "validate" | "inspect" | "compact" | "restore" | "recover";
  sessionSqliteStore?: string;
  sessionSqliteAgent?: string;
  sessionSqliteAllAgents?: boolean;
  sessionSqliteGithubIssue?: boolean;
  json?: boolean;
};
