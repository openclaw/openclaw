export type {
  CreateSandboxBackendParams,
  CreateReservedSandboxBackendParamsV1,
  ReservedSandboxBackendFactoryV1,
  SandboxBackendCommandParams,
  SandboxBackendCommandResult,
  SandboxBackendExecSpec,
  SandboxBackendFactory,
  SandboxBackendHandle,
  SandboxBackendId,
  SandboxBackendManager,
  SandboxBackendPreparedWorkdirDiscarder,
  SandboxBackendRegistration,
  SandboxBackendRuntimeInfo,
  SandboxBackendWorkdirValidation,
  SandboxBackendWorkdirResolver,
  SandboxBackendWorkdirValidator,
} from "../agents/sandbox/backend.js";
export type { RemoteShellSandboxHandle } from "../agents/sandbox/remote-fs-bridge.js";
export type {
  RunSshSandboxCommandParams,
  SshSandboxSession,
  SshSandboxSettings,
} from "../agents/sandbox/ssh.js";
export type {
  SandboxFsBridge,
  SandboxFsStat,
  SandboxResolvedPath,
} from "../agents/sandbox/fs-bridge.js";
export type { SandboxContext, SandboxSshConfig } from "../agents/sandbox/types.js";
export type { OpenClawConfig } from "../config/config.js";
export type {
  OpenClawPluginToolSandbox,
  OpenClawPluginToolModelExecution,
} from "../plugins/tool-types.js";
export type { DirectoryEntry } from "../infra/directory-entries.js";
export { prepareSandboxProcessCleanup } from "../agents/sandbox/process-cleanup.js";
export { resolveReadOnlyWorkspaceSkillMounts } from "../agents/sandbox/workspace-mounts.js";
export { SANDBOX_COMMAND_MAX_BUFFER_BYTES } from "../agents/sandbox/constants.js";

export {
  buildExecRemoteCommand,
  buildRemoteWorkdirValidationCommand,
  buildRemoteCommand,
  buildValidatedExecRemoteCommand,
  createSshSandboxSessionFromConfigText,
  disposeSshSandboxSession,
  prepareSshSandboxExec,
  runSshSandboxCommand,
  shellEscape,
} from "../agents/sandbox/ssh.js";
export { createRemoteShellSandboxFsBridge } from "../agents/sandbox/remote-fs-bridge.js";
export { createWritableRenameTargetResolver } from "../agents/sandbox/fs-bridge-rename-targets.js";
export {
  getSandboxBackendFactory,
  getSandboxBackendManager,
  getSandboxBackendWorkdirResolver,
  registerSandboxBackend,
  requireSandboxBackendFactory,
} from "../agents/sandbox/backend.js";
export { isToolAllowed } from "../agents/sandbox/tool-policy.js";
export {
  resolveSandboxRuntimeStatusAsync,
  resolvePreparedSandboxRuntimeStatus,
} from "../agents/sandbox/runtime-status.js";
export { sanitizeEnvVars } from "../agents/sandbox/sanitize-env-vars.js";

export {
  runPluginCommandWithTimeout,
  type PluginCommandRunOptions,
  type PluginCommandRunResult,
} from "./run-command.js";
export { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
export {
  tempWorkspaceSync,
  type TempWorkspaceOptions,
  type TempWorkspaceSync,
  withTempWorkspaceSync,
} from "@openclaw/fs-safe/temp";

export {
  tempWorkspace,
  withTempWorkspace,
  type CompatibleTempWorkspace as TempWorkspace,
} from "../infra/fs-safe-compat.js";
export { SandboxRuntimeRetiredError } from "../agents/sandbox/provisioning-error.js";
export {
  createRemoteShellSandboxBackend,
  type RemoteShellSandboxBackendOptions,
} from "../agents/sandbox/remote-shell-backend.js";
export {
  createRemoteShellSandboxSession,
  type RemoteShellCommandSpec,
  type RemoteShellSandboxSession,
  type RemoteShellSessionOptions,
} from "../agents/sandbox/remote-shell-transport.js";

export { resolveSandboxRuntimeStatusLegacy as resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.legacy.js";

/** Static, path-free OpenShell creation remedies. Never return caller-provided text. */
export function resolveSandboxCreationGuidance(code: unknown): string | undefined {
  switch (code) {
    case "SANDBOX_UNTRUSTED_CREATION_SOURCE":
      return "OpenShell creation source is not operator-owned. Ask the operator to move it outside agent workspaces and configure its trusted path.";
    case "SANDBOX_CREATION_SOURCE_FILE":
      return "OpenShell creation source is not operator-owned or has unsafe file permissions. Use a private, single-link regular file owned by the operator or root and remove group and other write access.";
    case "SANDBOX_CREATION_SOURCE_PARENT":
      return "OpenShell creation source has an unsafe parent directory. Check parent ownership and remove group and other write access or choose a trusted directory.";
    case "SANDBOX_CREATION_SOURCE_UNREADABLE":
      return "OpenShell creation source is unreadable. Ask the operator to check the Gateway service account's read access to the configured policy or rootfs archive.";
    case "SANDBOX_ROOTFS_MISSING":
      return "OpenShell rootfs archive not found. Ask the operator to restore the archive or correct its configured location.";
    case "SANDBOX_CREATION_POLICY_MISSING":
      return "OpenShell creation policy file not found. Ask the operator to restore the policy file or configure its correct trusted path.";
    case "SANDBOX_LOCAL_IMAGE_UNSUPPORTED":
      return "OpenShell no longer builds local Dockerfiles or directories. Build and tag the image with the gateway's container engine, then configure its image reference.";
    case "SANDBOX_POLICY_STORAGE":
      return "OpenShell policy staging ran out of temporary space. Ask the operator to free space in the Gateway temporary directory and retry.";
    default:
      return undefined;
  }
}
