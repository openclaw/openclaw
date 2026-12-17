import type { SqliteReadOnlyOperationExecutionContext } from "../../../infra/sqlite-readonly-operation-types.js";
import type { DatabaseFileIdentity } from "../../../infra/sqlite-worker-identity.js";

export type StartupSessionReadHandlers = {
  "startupSessions.repairs": (
    input: { agentId: string; expectedIdentity: DatabaseFileIdentity },
    context: SqliteReadOnlyOperationExecutionContext,
  ) => Promise<{
    runKeys: Set<string>;
    cutKeys: Set<string>;
    tombstones: Set<string>;
    warnings: Map<string, string>;
    terminalUnmatched: number;
    embeddedAcpSessionKey?: string;
  }>;
};
