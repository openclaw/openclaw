import type { WorkspaceFilesystemEvidence } from "../agents/workspace-state-guard.js";
import type { SessionStoreReadCustody } from "../config/sessions/session-store-read-candidates.js";
import type { SqliteWorkerExecutionAuthority } from "../infra/sqlite-worker-contract.js";
import type {
  SqliteWorkerAdmissionFactory,
  SqliteWorkerAdmissionRequest,
} from "../infra/sqlite-worker-operation-admission.js";
import type { AgentDatabaseRegistryChange } from "./openclaw-agent-db-contract.js";

export type AgentDatabaseGenerationClaim = {
  readonly identity: string;
  readonly incarnation: string;
  readonly postgresWriter?: number;
  readonly authority: SqliteWorkerExecutionAuthority;
  assertCurrent(): void;
};

export type AgentDatabaseRequestExecutionSource = {
  readCustody?: readonly SessionStoreReadCustody[];
  workspaceEvidence?: readonly WorkspaceFilesystemEvidence[];
  assertCurrent(): void;
  onRegistryChange?: (change: AgentDatabaseRegistryChange) => void;
  createAdmission(params: {
    attachment: {
      kind: "agent-execution";
      transcriptStorage?: "v1" | "v2";
      startupJournal: boolean;
      readCustody?: readonly SessionStoreReadCustody[];
      workspaceEvidence?: readonly WorkspaceFilesystemEvidence[];
    };
    nativeLocations: readonly string[];
    authorize(request: SqliteWorkerAdmissionRequest): void;
    assertCurrent(): void;
  }): SqliteWorkerAdmissionFactory;
};

export type OpenClawAgentDatabaseAdmissionExecution = {
  readonly agentId: string;
  readonly path: string;
  assertCurrent(): void;
  captureGenerationClaim(previous?: AgentDatabaseGenerationClaim): AgentDatabaseGenerationClaim;
  prepare(source: AgentDatabaseRequestExecutionSource, signal?: AbortSignal): Promise<void>;
};
