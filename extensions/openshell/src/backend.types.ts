import type { RemoteShellSandboxHandle, SandboxBackendHandle } from "openclaw/plugin-sdk/sandbox";

export type OpenShellFsBridgeContext = Parameters<
  NonNullable<SandboxBackendHandle["createFsBridge"]>
>[0]["sandbox"];

export type OpenShellSandboxBackend = SandboxBackendHandle &
  RemoteShellSandboxHandle & {
    mode: "mirror" | "remote";
  };

export type OpenShellMirrorBackend = {
  remoteAgentWorkspaceDir: string;
  /**
   * Reports whether the last mirror sync uploaded the configured materialized
   * skills source. `false` means the publisher only created and cleared an
   * empty guest skills root; `undefined` means the backend does not track it.
   */
  isSkillsWorkspacePublished?: () => boolean | undefined;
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
