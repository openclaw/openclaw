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
  assertCurrent: () => void;
  workerAuthority?: WorktreeWorkerAuthority;
  reportNote?: (message: string, omissionId: string) => Promise<void>;
  env?: NodeJS.ProcessEnv;
};

type PendingFileConflict = { ref: string; paths: readonly string[] };
export type ReadFileConflict = () => Promise<PendingFileConflict | undefined>;

export type LocalWorkspaceCustody = {
  worktreeId: string;
  projectionPath?: string;
  projectionRevision?: number;
  archiveSnapshot?: (snapshot: string) => Promise<void>;
  canonicalPaths?: () => Promise<Set<string>>;
  resume?: () => Promise<void>;
  synchronizeProjection?: () => Promise<void>;
  fileConflict?: PendingFileConflict & {
    reserve: (path: string, sha256: string, mode: number) => Promise<void>;
    settle: (path: string) => Promise<void>;
  };
  markPhase?: (phase: LocalWorkspacePausePhase) => void;
  assertCurrent: () => void;
  workerAuthority: WorktreeWorkerAuthority;
};
