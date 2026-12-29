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
  publicationPlan?: ReturnType<typeof import("./workspace-roots.js").openShellPublicationPlan>;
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
   * Reports verified entries during partial recovery or until a complete
   * inventory is persisted. Keys are `<type>:<path>` where type is `d` or `f`
   * and path is relative to the materialized skills workspace root. Directory
   * keys certify complete guest subtrees; the root key is `d:`.
   */
  skillsWorkspacePublicationAvailableEntries?: () => ReadonlySet<string> | undefined;
  resolveLegacySkillsWorkspacePublication?: (
    signal?: AbortSignal,
    allowTransient?: boolean,
  ) => Promise<void>;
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
  syncLocalPathToRemote(
    localPath: string,
    remotePath: string,
    context: OpenShellMirrorSyncContext,
  ): Promise<void>;
};

export type OpenShellMirrorSyncContext = {
  localRoot: string;
  depthOffset: number;
};
