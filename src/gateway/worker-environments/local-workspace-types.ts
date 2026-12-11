import type { LocalWorkspacePausePhase } from "../../agents/sandbox/types.js";
import type {
  ManagedWorktreeRecord,
  WorktreeWorkerAuthority,
} from "../../agents/worktrees/types.js";

export type LocalWorkspaceOwner = {
  agentId: string;
  sessionKey: string;
  sessionId: string;
  lifecycleRevision: string | null;
  worktree: ManagedWorktreeRecord;
  /** Complete effect authority, including any allocation or caller authority in workerAuthority. */
  assertCurrent: () => void;
  workerAuthority?: WorktreeWorkerAuthority;
  reportNote?: (
    message: string,
    targets?: readonly ("canonical" | "projection")[],
  ) => Promise<void>;
  env?: NodeJS.ProcessEnv;
};

export type LocalWorkspaceCustody = {
  worktreeId: string;
  projectionPath?: string;
  projectionRevision?: number;
  archiveSnapshot?: (snapshot: string) => Promise<void>;
  canonicalPaths?: () => Promise<Set<string>>;
  /** Resume guest writes after settlement while retaining canonical workspace custody. */
  resume?: () => Promise<void>;
  synchronizeProjection?: () => Promise<void>;
  markPhase?: (phase: LocalWorkspacePausePhase) => void;
  assertCurrent: () => void;
  workerAuthority: WorktreeWorkerAuthority;
};
