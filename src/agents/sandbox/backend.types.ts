import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import type { SandboxRegistryEntry } from "./registry.js";
import type { SandboxConfig } from "./types.js";

export type SandboxBackendRuntimeInfo = {
  running: boolean;
  actualConfigLabel?: string;
  configLabelMatch: boolean;
};

export type SandboxBackendManager = {
  sharedRuntimeIdV1?: string;
  describeRuntime(params: {
    entry: SandboxRegistryEntry;
    config: OpenClawConfig;
    agentId?: string;
  }): Promise<SandboxBackendRuntimeInfo>;
  removeRuntime(params: {
    entry: SandboxRegistryEntry;
    config: OpenClawConfig;
    agentId?: string;
    explicitRecreate?: boolean;
  }): Promise<void>;
};

type SharedSandboxWorkspaceV1 = {
  bind(runtimeId: string, identity: string): { registered: boolean; instanceId?: string };
  provision(create: () => Promise<string | undefined>, pendingInstanceId?: string): Promise<void>;
};

export type CreateSandboxBackendParams = {
  sessionKey: string;
  scopeKey: string;
  registeredRuntimeIds?: readonly string[];
  setupSignal?: AbortSignal;
  sharedWorkspaceV1?: SharedSandboxWorkspaceV1;
  runtimeId?: string;
  assertRuntimeCurrent?: () => void;
  workspaceDir: string;
  workspaceSource?: "managed-worktree";
  agentWorkspaceDir: string;
  skillsWorkspaceDir?: string;
  readOnlyResourceMounts?: Array<{ hostPath: string; containerPath: string }>;
  cfg: SandboxConfig;
  requireCurrentConfig?: boolean;
};

export type SandboxBackendFactory = (
  params: CreateSandboxBackendParams,
) => Promise<SandboxBackendHandle>;

export type CreateReservedSandboxBackendParamsV1 = CreateSandboxBackendParams & {
  runtimeId: string;
  assertRuntimeCurrent: () => void;
};

export type ReservedSandboxBackendFactoryV1 = (
  params: CreateReservedSandboxBackendParamsV1,
) => Promise<SandboxBackendHandle>;

export type SandboxBackendWorkdirResolver = (params: CreateSandboxBackendParams) => string;

export type SandboxBackendRegistration = SandboxBackendFactory | RegisteredSandboxBackend;

export type RegisteredSandboxBackend = {
  manager?: SandboxBackendManager;
  resolveWorkdir?: SandboxBackendWorkdirResolver;
  capabilities?: {
    readOnlyResourceMounts?: boolean;
  };
} & (
  | { factory: SandboxBackendFactory; reserveRuntimeId?: undefined }
  | {
      factory: ReservedSandboxBackendFactoryV1;
      reserveRuntimeId: (params: CreateSandboxBackendParams) => string;
    }
);

export type { SandboxBackendHandle, SandboxBackendId } from "./backend-handle.types.js";
export type { SandboxBackendWorkdirValidation } from "./backend-handle.types.js";
