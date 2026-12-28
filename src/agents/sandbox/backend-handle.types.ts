import type { SpawnProcessAdapter } from "../../process/supervisor/types.js";
import type { SandboxFsBridge, SandboxFsPreparation } from "./fs-bridge.types.js";

export type SandboxBackendId = string;

export type SandboxBackendExecSpec = {
  argv: string[];
  launch?: (signal: AbortSignal) => Promise<SpawnProcessAdapter>;
  env: NodeJS.ProcessEnv;
  cwd?: string;
  stdinMode: "pipe-open" | "pipe-closed";
  prepareCurrent?: () => Promise<void>;
  assertCurrent?: () => void;
  finalizeToken?: unknown;
};

export type SandboxBackendWorkdirValidation = "host" | "backend";

export type SandboxBackendWorkdirValidator = (workdir: string) => Promise<string | null>;
export type SandboxBackendPreparedWorkdirDiscarder = (workdir: string) => void;

export type SandboxBackendCommandParams = {
  /** Only for managed probes, never for arbitrary guest scripts. */
  diagnoseTransport?: boolean;
  script: string;
  args?: string[];
  stdin?: Buffer | string;
  allowFailure?: boolean;
  signal?: AbortSignal;
};

export type SandboxBackendCommandResult = {
  /** SSH transport diagnosis, when available. Do not infer it from a guest exit code. */
  sshConnectionReason?: "dns" | "refused" | "timeout" | "routing";
  sshFailure?:
    | "SANDBOX_SSH_IDENTITY"
    | "SANDBOX_SSH_AUTH"
    | "SANDBOX_SSH_HOST_KEY"
    | "SANDBOX_SSH_CONNECTION";
  stdout: Buffer;
  stderr: Buffer;
  code: number;
};

export type SandboxFsBridgeContext = {
  fsPreparation?: SandboxFsPreparation;
  workspaceDir: string;
  agentWorkspaceDir: string;
  skillsWorkspaceDir?: string;
  readOnlyResourceMounts?: Array<{ hostPath: string; containerPath: string }>;
  workspaceAccess: "none" | "ro" | "rw";
  containerName: string;
  containerWorkdir: string;
  docker: {
    binds?: string[];
    tmpfs?: string[];
  };
  backend?: {
    runShellCommand(params: SandboxBackendCommandParams): Promise<SandboxBackendCommandResult>;
  };
};

export type SandboxBackendHandle = {
  id: SandboxBackendId;
  runtimeId: string;
  runtimeLabel: string;
  workdir: string;
  env?: Record<string, string>;
  configLabel?: string;
  configLabelKind?: string;
  workdirValidation?: SandboxBackendWorkdirValidation;
  validateWorkdir?: SandboxBackendWorkdirValidator;
  discardPreparedWorkdir?: SandboxBackendPreparedWorkdirDiscarder;
  workdirRoots?: readonly string[];
  capabilities?: {
    browser?: boolean;
    readOnlyResourceMounts?: boolean;
  };
  buildExecSpec(params: {
    command: string;
    argv?: readonly string[];
    workdir?: string;
    env: Record<string, string>;
    usePty: boolean;
    stdin?: boolean;
  }): Promise<SandboxBackendExecSpec>;
  finalizeExec?: (params: {
    status: "completed" | "failed";
    exitCode: number | null;
    timedOut: boolean;
    token?: unknown;
  }) => Promise<void>;
  prepareProcessCleanup?: (env: Record<string, string>) => {
    env: Record<string, string>;
    terminate: () => Promise<void>;
    interrupt: (timeoutMs: number) => Promise<boolean>;
  };
  runShellCommand(params: SandboxBackendCommandParams): Promise<SandboxBackendCommandResult>;
  /** Share workspace preparation only within one directory resolution and listing. */
  withDirectoryListing?: <T>(list: () => Promise<T>) => Promise<T>;
  createFsBridge?: (params: { sandbox: SandboxFsBridgeContext }) => SandboxFsBridge;
};
