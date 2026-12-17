import type { SandboxContainerEngineTarget } from "./container-engine.js";
import type { SandboxBrowserRegistryEntry, SandboxRegistryEntry } from "./registry.types.js";

export type SharedWorkspaceRuntime =
  | { kind: "container"; entry: SandboxRegistryEntry }
  | { kind: "browser"; entry: SandboxBrowserRegistryEntry };
export type SharedWorkspaceRecoveryFile = { path: string; bytes: number; sha256: string };
export type SharedWorkspaceMigration = {
  key: string;
  phase: "pending" | "recovered" | "retained" | "completed";
  rootDir: string;
  kind: SharedWorkspaceRuntime["kind"];
  containerName: string;
  createdAtMs: number;
  id: string;
  engineId: "docker" | "podman";
  engineTarget?: SandboxContainerEngineTarget;
  engineStore?: string;
  recoveryDirectory: string;
  files: SharedWorkspaceRecoveryFile[];
  pausedByMigration?: boolean;
  archiveRecovery?: boolean;
  retainedName?: string;
  retainedAtMs?: number;
  replacementReadyAtMs?: number;
  mountSources?: string[];
  runtime?: SharedWorkspaceRuntime;
};

export type SharedWorkspaceFilesMigration = {
  key: string;
  phase?: "pending" | "completed";
  rootDir: string;
  workspaceDir: string;
  protectedPaths?: string[];
  skipped: string[];
};
