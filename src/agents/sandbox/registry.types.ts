import type { SandboxContainerEngineTarget } from "./container-engine.js";

export type SandboxRegistryEntry = {
  containerName: string;
  backendId?: string;
  backendTarget?: SandboxContainerEngineTarget;
  dockerDaemonId?: string;
  instanceId?: string;
  retainedParent?: true;
  retainedFrom?: string;
  sharedWorkspaceAccess?: "none" | "ro" | "rw";
  runtimeLabel?: string;
  sessionKey: string;
  createdAtMs: number;
  lastUsedAtMs: number;
  image: string;
  configLabelKind?: string;
  configHash?: string;
  workspaceDir?: string;
  workspaceSource?: "managed-worktree";
  idleStoppedAtLastUsedMs?: number;
  runtimeState?: "pending" | "ready" | "removing" | "removing-pending";
};

export type SandboxRegistry = {
  entries: SandboxRegistryEntry[];
};

export type SandboxBrowserRegistryEntry = {
  backendTarget?: SandboxContainerEngineTarget;
  dockerDaemonId?: string;
  instanceId?: string;
  retainedParent?: true;
  retainedFrom?: string;
  sharedWorkspaceAccess?: "none" | "ro" | "rw";
  workspaceDir?: string;
  containerName: string;
  sessionKey: string;
  createdAtMs: number;
  lastUsedAtMs: number;
  image: string;
  configHash?: string;
  cdpPort: number;
  noVncPort?: number;
};

export type SandboxBrowserRegistry = {
  entries: SandboxBrowserRegistryEntry[];
};
