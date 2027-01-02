import type { FileIdentityStat } from "@openclaw/fs-safe/advanced";
import type { FsSafeNativeMode } from "@openclaw/fs-safe/config";
import type { FsSafeErrorCode } from "../infra/fs-safe.js";
import type { NativeWorkerFailure } from "../infra/worker-native-error.js";
import type { SandboxStateOwnerPath } from "./sandbox/state-owner-path.js";
import type { WorkspaceFilesystemEvidence } from "./workspace-state-guard.js";

export type SharedWorkspaceAccount = { backend: "docker" | "podman"; user?: string };

export type WorkspaceFilesystemMutation =
  | { kind: "mkdir"; dir: string }
  | {
      kind: "tool-file";
      dir: string;
      workspace: string;
      filePath: string;
      relativePath: string;
      strictWorkspaceRoot?: boolean;
      boundary: "workspace" | "sandbox";
      effect:
        | { type: "write" | "create"; content: string; executableBits?: number }
        | { type: "remove" | "mkdir" };
    }
  | {
      kind: "publish" | "seed" | "purpose";
      dir: string;
      name: string;
      content: string | Uint8Array;
    }
  | { kind: "remove"; dir: string; name: string }
  | {
      kind: "stage-input";
      dir: string;
      sourcePath: string;
      destination: string;
      prepareDirectory?: string;
      reuseKey?: string;
      maxBytes: number;
    }
  | { kind: "remove-empty-input"; dir: string; directory: string }
  | { kind: "copy"; dir: string; seed?: string; sharedAccount?: SharedWorkspaceAccount }
  | { kind: "git-init"; dir: string };

export type LegacyWorkspaceResetPlan = {
  candidates: {
    root: WorkspaceFilesystemEvidence | { workspaceDir: string; error: string };
    sourcePath: string;
    requireAttestationHeader: boolean;
  }[];
};

export type LegacyWorkspaceResetResult = { removedPaths: string[]; warnings: string[] };

export type WorkspaceLegacyResetOperation = {
  kind: "legacy-reset";
  plan: LegacyWorkspaceResetPlan;
  dryRun?: boolean;
};

export type WorkspaceFilesystemOperation =
  | WorkspaceFilesystemMutation
  | WorkspaceLegacyResetOperation;

export type WorkspaceFilesystemCommand = {
  type: "workspace";
  nativeMode: FsSafeNativeMode;
  operation: WorkspaceFilesystemOperation;
  filesystem: WorkspaceFilesystemEvidence[];
  stateOwnerPath?: SandboxStateOwnerPath;
  decision: SharedArrayBuffer;
};

export type WorkspaceFilesystemReply =
  | {
      type: "workspace";
      created: boolean;
      stagedPath?: string;
      filesystem: WorkspaceFilesystemEvidence[];
    }
  | {
      type: "workspace-legacy-reset";
      removedPaths: string[];
      warnings: {
        sourcePath: string;
        action: "inspect" | "remove";
        error: string;
        authorityRefused?: boolean;
      }[];
    }
  | {
      type: "workspace-failed";
      error: NativeWorkerFailure;
      fsCode?: FsSafeErrorCode;
      details?: Readonly<Record<string, unknown>>;
      alias?: { aliasPath: string; storedWorkspacePath: string; currentWorkspacePath: string };
    };

export type WorkspaceFileSourceIdentity = readonly [
  canonicalPath: string,
  stat: FileIdentityStat | undefined,
];

export type WorkspaceGuardedReadResult =
  | { ok: true; content: string; sourceIdentity: WorkspaceFileSourceIdentity }
  | { ok: false; reason: "path" | "validation" | "io"; error?: unknown };

export type WorkspaceFilesystemReadCommand = {
  type: "workspace-read";
  nativeMode: FsSafeNativeMode;
  workspaceDir: string;
  filePaths: string[];
  rejectAliases?: boolean;
};

export type WorkspaceFilesystemReadReply = {
  type: "workspace-read";
  results: Array<
    | Extract<WorkspaceGuardedReadResult, { ok: true }>
    | {
        ok: false;
        reason: "path" | "validation" | "io";
        error?: NativeWorkerFailure;
        fsCode?: FsSafeErrorCode;
        details?: Readonly<Record<string, unknown>>;
      }
  >;
};
