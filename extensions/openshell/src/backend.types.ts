import type { RemoteShellSandboxHandle, SandboxBackendHandle } from "openclaw/plugin-sdk/sandbox";

export type OpenShellFsBridgeContext = Parameters<
  NonNullable<SandboxBackendHandle["createFsBridge"]>
>[0]["sandbox"];

export type OpenShellSandboxBackend = SandboxBackendHandle &
  RemoteShellSandboxHandle & {
    mode: "mirror" | "remote";
  };

export type OpenShellSkillsWorkspacePublication = "uploaded" | "empty" | "absent" | "incomplete";

export type OpenShellMirrorBackend = {
  remoteAgentWorkspaceDir: string;
  /**
   * Reports the settled view of the materialized skills guest root:
   * `uploaded` when host skills content was uploaded, `empty` when the
   * publisher created and cleared an empty root, `incomplete` while a
   * destructive clear or upload is unsettled, and `absent` when an enclosing
   * publication cleared the root and no skills publication has settled since.
   */
  skillsWorkspacePublication?: () => OpenShellSkillsWorkspacePublication | undefined;
  /**
   * Ensures a tracking mirror has a settled materialized-skills view by
   * re-publishing it when no record exists. Returns the raw failure for
   * operator-side context (undefined when no recovery was needed or it
   * succeeded). The caller holds the workspace operation lease.
   */
  ensureSkillsWorkspacePublication?: () => Promise<unknown>;
  mkdirpRemotePath(remotePath: string, signal?: AbortSignal): Promise<void>;
  removeRemotePath(
    remotePath: string,
    params?: {
      recursive?: boolean;
      signal?: AbortSignal;
      ignoreMissing?: boolean;
    },
  ): Promise<void>;
  renameRemotePath(
    fromRemotePath: string,
    toRemotePath: string,
    signal?: AbortSignal,
  ): Promise<void>;
  syncLocalPathToRemote(localPath: string, remotePath: string): Promise<void>;
};
