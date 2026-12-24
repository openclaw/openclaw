import type { FsSafeNativeMode } from "@openclaw/fs-safe/config";
import type { SandboxStateOwnerPath } from "../agents/sandbox/state-owner-path.js";
import type { WorkspaceFilesystemEvidence } from "../agents/workspace-state-guard.js";
import type {
  GitWorktreeEffects,
  GitWorktreeOperations,
} from "../agents/worktrees/git-worktree-operations.js";
import type {
  WorkspaceInventoryComputationOperations,
  WorkspaceInventoryHostEffects,
} from "../gateway/worker-environments/workspace-inventory-computation.js";
import type {
  WorkspaceManifestComputationOperations,
  WorkspaceManifestHostEffects,
} from "../gateway/worker-environments/workspace-manifest-computation.js";
import type { WorkspaceArtifactReadOperations } from "../gateway/worker-environments/workspace-result-inventory.js";
import type { BufferedCommandOptions, BufferedCommandResult } from "../process/exec.js";
import type { DiffReadTiming } from "./diff-read-timing.js";
import type { GitCommandBytesResult, GitCommandOptions, WorkspaceGitCommand } from "./git-exec.js";
import type { GitReadOperations } from "./git-read-operations.js";
import { resolveEnvironmentValue } from "./process-env.js";

export function captureGitCheckoutDiscovery(env: NodeJS.ProcessEnv) {
  return {
    hasGitDir: Boolean(resolveEnvironmentValue(env, "GIT_DIR")),
    ceilings: resolveEnvironmentValue(env, "GIT_CEILING_DIRECTORIES"),
    acrossFilesystem: resolveEnvironmentValue(env, "GIT_DISCOVERY_ACROSS_FILESYSTEM"),
  };
}

export type GitCheckoutDiscovery = ReturnType<typeof captureGitCheckoutDiscovery>;

export type GitWorkerOperations = Omit<
  GitReadOperations,
  "pull-request.branch-facts" | "checkout.diff" | "repository.branches"
> & {
  "github.profile-token": {
    input: { profileDir: string; nativeMode: FsSafeNativeMode };
    output: string | undefined;
  };
  "github.profile-stage": {
    input: {
      profileDir: string;
      identity: { login: string; token: string };
      nativeMode: FsSafeNativeMode;
    };
    output: void;
  };
  "github.profile-refresh": {
    input: {
      profileDir: string;
      identity: { login: string; token: string };
      nativeMode: FsSafeNativeMode;
    };
    output: void;
  };
  "checkout.bootstrap-workspace": {
    input: { root: string; workspace: string };
    output: boolean;
  };
  "repository.branches": {
    input: GitReadOperations["repository.branches"]["input"];
    output: GitReadOperations["repository.branches"]["output"] & {
      observation?: { root: string; gitDir: string; commonDir: string };
    };
  };
  "checkout.diff": {
    input: GitReadOperations["checkout.diff"]["input"] & {
      worktreeStatus?: NonNullable<
        GitReadOperations["checkout.revision"]["output"]
      >["worktreeStatus"];
    };
    output: GitReadOperations["checkout.diff"]["output"];
  };
  "pull-request.branch-comparison": {
    input: Omit<GitReadOperations["pull-request.branch-facts"]["input"], "refreshIndex">;
    output: {
      statsBase: string | null;
      creatable: boolean;
      equalPushedTips: boolean;
      complete: boolean;
    };
  };
  "pull-request.branch-facts": {
    input: GitReadOperations["pull-request.branch-facts"]["input"] & {
      comparison: GitWorkerOperations["pull-request.branch-comparison"]["output"];
    };
    output: GitReadOperations["pull-request.branch-facts"]["output"];
  };
} & GitWorktreeOperations &
  WorkspaceArtifactReadOperations &
  WorkspaceInventoryComputationOperations &
  WorkspaceManifestComputationOperations;
export type GitWorkerCommand = {
  [K in keyof GitWorkerOperations]: {
    type: K;
    input: GitWorkerOperations[K]["input"];
    filesystemRefs?: string;
    checkoutDiscovery?: GitCheckoutDiscovery;
    workspaceGitBroker?: true;
    mutationAuthority?: SharedArrayBuffer;
    mutation?: {
      decision: SharedArrayBuffer;
      filesystem: readonly WorkspaceFilesystemEvidence[];
      stateOwnerPath?: SandboxStateOwnerPath;
      nativeMode: FsSafeNativeMode;
    };
  };
}[keyof GitWorkerOperations];
export type GitWorkerResult = GitWorkerOperations[keyof GitWorkerOperations]["output"];

export type GitWorkerEffects = GitWorktreeEffects &
  WorkspaceManifestHostEffects &
  WorkspaceInventoryHostEffects & {
    "git.temporary-directory": {
      input: { workspace?: "patch" | "recovery" | "apply" };
      output: string;
    };
    "compute.acquire": {
      input: { requested: number };
      output: { grantId: number; granted: number };
    };
    "compute.release": {
      input: { grantId: number };
      output: undefined;
    };
  };
export type GitWorkerEffect = {
  [K in keyof GitWorkerEffects]: { type: K; input: GitWorkerEffects[K]["input"] };
}[keyof GitWorkerEffects];
type GitWorkerTextOptions = Omit<GitCommandOptions, "signal" | "beforeRun">;
type GitWorkerBufferOptions = Omit<BufferedCommandOptions, "signal">;
export type GitWorkerGitCommands = {
  "git.workspace": {
    input: WorkspaceGitCommand;
    output: { stdout: string; outputLimitExceeded?: true };
  };
  "git.text": {
    input: { cwd: string; args: string[]; options: GitWorkerTextOptions };
    output: GitCommandBytesResult;
  };
  "git.buffer": {
    input: { cwd: string; args: string[]; options: GitWorkerBufferOptions };
    output: BufferedCommandResult;
  };
};
export type GitWorkerGitCommand = {
  [K in keyof GitWorkerGitCommands]: { type: K; input: GitWorkerGitCommands[K]["input"] };
}[keyof GitWorkerGitCommands];
export type GitWorkerHostRequest = GitWorkerGitCommand | GitWorkerEffect;
export type GitWorkerHostBatch = { type: "git.batch"; input: { requests: GitWorkerHostRequest[] } };
export const GIT_WORKER_HOST_BATCH_LIMIT = 16;
export const WORKSPACE_GIT_INPUT_REFUSED = "workspace-git-input-refused";

export type GitWorkerFailure = {
  name: string;
  message: string;
  code?: string | number;
  origin?: number;
};
export type GitWorkerReply<T> =
  | {
      ok: true;
      value: T;
      revisionUnavailableReason?: DiffReadTiming["revisionUnavailableReason"];
    }
  | { ok: false; error: GitWorkerFailure };
