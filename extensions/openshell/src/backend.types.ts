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
   * publisher created and cleared an empty root, `incomplete` when an upload
   * failed after at least one staged entry was published, and `absent` when an
   * enclosing publication cleared the root and no skills publication has
   * settled since.
   */
  skillsWorkspacePublication?: () => OpenShellSkillsWorkspacePublication | undefined;
  /**
   * Re-publish the configured materialized skills view so a mirror attached
   * after restart can establish settled guest state before serving copies.
   */
  recoverSkillsWorkspacePublication?: () => Promise<void>;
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
