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
  readonly authority: SqliteWorkerExecutionAuthority;
  assertCurrent(): void;
};

export type PostgresSessionLane = {
  readonly canUsePeer: boolean;
  readonly canUseStopPeer?: boolean;
  readonly index: 0 | 1 | 2 | undefined;
  acquire(selected: 0 | 1 | 2): void;
  assertCurrent(): void;
  release(): void;
};

export type AgentDatabaseRequestExecutionSource = {
  sessionWrite?: {
    kind: "append" | "terminal-cancellation" | "trajectory-append";
    sessionKey: string;
    sessionId: string;
    lane?: PostgresSessionLane;
    primaryPrepared?: Promise<void>;
  };
  readCustody?: readonly SessionStoreReadCustody[];
  workspaceEvidence?: readonly WorkspaceFilesystemEvidence[];
  assertCurrent(): void;
  onRegistryChange?: (change: AgentDatabaseRegistryChange) => void;
  createAdmission(params: {
    attachment: {
      kind: "agent-execution";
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
  captureGenerationClaim(): AgentDatabaseGenerationClaim;
  prepare(source: AgentDatabaseRequestExecutionSource, signal?: AbortSignal): Promise<void>;
};
