import type { ExactFileIdentity } from "@openclaw/fs-safe/advanced";
import type { FsSafeNativeMode } from "@openclaw/fs-safe/config";
import type { CloneFileMetadata, TreeCloneBackend } from "@openclaw/fs-safe/copy";
import type { FsSafeErrorCode } from "@openclaw/fs-safe/errors";
import type { DarwinAclInspection } from "@openclaw/fs-safe/permissions";
import type { FileStorePruneOptions } from "@openclaw/fs-safe/store";
import type {
  WorkspaceFilesystemCommand,
  WorkspaceFilesystemReadCommand,
  WorkspaceFilesystemReadReply,
  WorkspaceFilesystemReply,
} from "../agents/workspace-filesystem.types.js";
import type { WorktreeWorkerAuthority } from "../agents/worktrees/types.js";
import type { BundledPluginRuntimeIdentity } from "../plugins/plugin-runtime-artifact-fingerprint.js";
import type { SavedOutputResult } from "./saved-output-files.js";
import type { ScratchTreeResult } from "./scratch-cleanup-tree.js";
import type { NativeWorkerFailure } from "./worker-native-error.js";
export type { CloneFileMetadata } from "@openclaw/fs-safe/copy";

export type FsSafeCopyRead =
  | { type: "probe"; parent: string }
  | { type: "acl"; path: string }
  | { type: "metadata"; paths: string[] };

export type PluginCaptureReclaimCandidate = {
  directory: string;
  identity: { dev: number; ino: number; uid: number };
  kind: "managed" | "legacy";
};

export type FsSafeCopyWrite =
  | { type: "reclaim-plugin-captures"; candidates: readonly PluginCaptureReclaimCandidate[] }
  | { type: "create"; destination: string }
  | { type: "remove"; destination: string }
  | { type: "copy"; source: string; destination: string };

export type FsSafeStoreOperation = { rootDir: string } & (
  | { type: "remove-store-file"; relativePath: string }
  | { type: "prune-store"; options: FileStorePruneOptions }
);
export type FsSafeStoreCommand = (
  | FsSafeStoreOperation
  | {
      type: "create-host-file-exclusive";
      filePath: string;
      content: string;
      mode: number;
      decision: SharedArrayBuffer;
    }
  | {
      type: "publish-guarded-media-buffer";
      dir: string;
      id: string;
      bytes: Uint8Array;
      decision: SharedArrayBuffer;
    }
) & { nativeMode: FsSafeNativeMode };

export type FsSafeExecCommand = {
  type: "exec-scratch";
  workspaceDir: string;
  allowMissingWorkspace?: boolean;
  stateDir: string;
  preferredDir: string;
  nativeMode: FsSafeNativeMode;
};
export type FsSafeExecReply = { type: "exec-scratch"; directory: string };

export const SESSION_MEMORY_LOCK_WAIT_MS = 30_000;

export type FsSafeSessionMemoryCommand = {
  type: "publish-session-memory-note";
  memoryDir: string;
  basename: string;
  content: string;
  nativeMode: FsSafeNativeMode;
};
type FsSafeSessionMemoryReply = { type: "publish-session-memory-note"; path: string };

export type FsSafeBundledIdentityCommand = {
  type: "bundled-plugin-identity";
  pluginId: string;
  rootDir: string;
  nativeMode: FsSafeNativeMode;
};
export type FsSafeBundledIdentityReply = {
  type: "bundled-plugin-identity";
  identity: BundledPluginRuntimeIdentity;
};

export type FsSafeCanonicalPathsCommand = {
  type: "canonical-path-pair";
  paths: readonly [string, string];
  requireExistingRoot?: true;
  nativeMode: FsSafeNativeMode;
};
export type FsSafeCanonicalPathsReply = { type: "canonical-path-pair"; paths: [string, string] };

export type WorkspaceObservationRoot = ExactFileIdentity & { path: string };
export type FsSafeWorkspaceObservationCommand = { nativeMode: FsSafeNativeMode } & (
  | {
      type: "probe-workspace-file";
      rootDir?: string;
      path: string;
      workspaceKey?: string;
      deadline?: number;
    }
  | {
      type: "search-workspace-text";
      rootDir: string;
      paths: string[];
      queries: string[];
      maxBytes: number;
      workspaceKey: string;
      deadline: number;
    }
  | {
      type: "inspect-workspace-directory";
      rootDir: string;
      rootIdentity?: WorkspaceObservationRoot;
      path: string;
      maxEntries: number;
      deadline: number;
    }
);
export type FsSafeWorkspaceObservationReply =
  | {
      type: "probe-workspace-file";
      stat?: { size: number; mtimeMs: number };
      retryable?: true;
    }
  | {
      type: "search-workspace-text";
      matches?: { file: number; query: number; line: number; text: string }[];
      failed?: number[];
      retryable?: true;
    }
  | {
      type: "inspect-workspace-directory";
      listing?: {
        rootIdentity: WorkspaceObservationRoot;
        entries: { name: string; isFile: boolean; isDirectory: boolean }[];
      };
    };

export type FsSafeFilesystemCommand =
  | WorkspaceFilesystemCommand
  | WorkspaceFilesystemReadCommand
  | FsSafeStoreCommand
  | FsSafeBundledIdentityCommand
  | FsSafeExecCommand
  | FsSafeSessionMemoryCommand
  | FsSafeCanonicalPathsCommand
  | FsSafeWorkspaceObservationCommand;
export type FsSafeStoreReply = Extract<FsSafeCopyReply, { type: "written" | "failed" }>;
export type FsSafeFilesystemReply =
  | WorkspaceFilesystemReply
  | WorkspaceFilesystemReadReply
  | FsSafeStoreReply
  | FsSafeBundledIdentityReply
  | FsSafeExecReply
  | FsSafeSessionMemoryReply
  | FsSafeCanonicalPathsReply
  | FsSafeWorkspaceObservationReply;

export type FsSafeProvisionCopy = FsSafeProvisionCopyInput & { decision: SharedArrayBuffer };

export type FsSafeProvisionCopyInput = Pick<
  WorktreeWorkerAuthority,
  "workspaceEvidence" | "stateOwnerPath"
> & {
  source: string;
  destination: string;
  paths: readonly string[];
} & ({ type: "provision" } | { type: "refs-copy"; nativeMode: FsSafeNativeMode });

export type ProvisionCopyDetails = {
  copier: "linux-batched" | "portable";
  fallbackReason?:
    | "platform"
    | "procfs-unavailable"
    | "proc-descriptors-unavailable"
    | "gnu-cp-unavailable"
    | "helper-unavailable";
  batchCount: number;
  sourceBytes: number;
  clonedFiles?: number;
  clonedBytes?: number;
  copiedFiles?: number;
  copiedBytes?: number;
  unreportedFiles?: number;
  unreportedBytes?: number;
  reflinkFallbackReason?: string;
  reflinkFallbackRootHash?: string;
  reflinkFallbackPrefixHash?: string;
  reflinkFallbackErrno?: "EOPNOTSUPP" | "EINVAL" | "EXDEV" | "unknown";
  reflinkFallbackProbeErrno?: "EOPNOTSUPP" | "EINVAL" | "EXDEV" | "unknown" | "clone-succeeded";
  spawnCount: number;
  spawnMs: number;
  childMs: number;
  authorityChecks: number;
  authorityMs: number;
};

export type FsSafeCopyReply =
  | ScratchTreeResult
  | SavedOutputResult
  | { type: "captures-reclaimed"; failures: number; firstFailure?: string }
  | WorkspaceFilesystemReply
  | WorkspaceFilesystemReadReply
  | FsSafeBundledIdentityReply
  | FsSafeExecReply
  | FsSafeSessionMemoryReply
  | FsSafeCanonicalPathsReply
  | FsSafeWorkspaceObservationReply
  | { type: "probe"; backend: TreeCloneBackend | undefined; nativeMode: FsSafeNativeMode }
  | { type: "metadata"; entries: (CloneFileMetadata | undefined)[] }
  | { type: "acl"; acl: DarwinAclInspection }
  | {
      type: "written";
      cloneWriteBytes?: number;
      workspaceEvidence?: WorktreeWorkerAuthority["workspaceEvidence"];
    }
  | {
      type: "provisioned";
      paths: string[];
      copyDetails?: ProvisionCopyDetails;
      workspaceEvidence?: WorktreeWorkerAuthority["workspaceEvidence"];
    }
  | {
      type: "failed";
      message: string;
      code?: string;
      fsSafeCode?: FsSafeErrorCode;
      details?: Readonly<Record<string, unknown>>;
      cause?: NativeWorkerFailure;
      copyDetails?: ProvisionCopyDetails;
    };
