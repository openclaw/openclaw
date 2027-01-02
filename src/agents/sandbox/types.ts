import type { SchemaContract } from "../../../packages/gateway-protocol/src/schema-contract.js";
import type { AgentSandboxConfig } from "../../config/types.agents-shared.js";
import type { SandboxDockerSettings } from "../../config/types.sandbox.js";
import type { SkillEligibilityContext, SkillUsagePath } from "../../skills/types.js";
import type {
  SandboxBackendHandle,
  SandboxBackendId,
  SandboxInstalledSkillAttestation,
} from "./backend-handle.types.js";
import type { SandboxFsBridge, SandboxFsPreparation } from "./fs-bridge.types.js";

export type LocalWorkspacePausePhase =
  | "pause"
  | "operation"
  | "operation.gitState"
  | "operation.pristine"
  | "operation.snapshot"
  | "operation.commit"
  | "operation.callback"
  | "operation.sourceAdmission"
  | "operation.gitPolicy"
  | "operation.snapshotSafety"
  | "operation.snapshotIndex"
  | "operation.snapshotStage"
  | "operation.snapshotAdmission"
  | "operation.snapshotVerification"
  | "operation.snapshotCleanup"
  | "recovery"
  | "capture"
  | "scan"
  | "staging"
  | "materialization"
  | "preflight"
  | "patch"
  | "apply"
  | "acceptance"
  | "verification"
  | "cleanup"
  | "resume"
  | "resumeInspect"
  | "resumeAuthority"
  | "unpause";

type RequiredDockerConfigKeys =
  | "image"
  | "containerPrefix"
  | "workdir"
  | "readOnlyRoot"
  | "tmpfs"
  | "network"
  | "capDrop";

export type SandboxDockerConfig = Omit<SandboxDockerSettings, RequiredDockerConfigKeys> &
  Required<Pick<SandboxDockerSettings, RequiredDockerConfigKeys>> & {
    agentBindSource?: {
      agentId: string;
      startIndex?: number;
      externalSourcesDisabled: boolean;
      reservedTargetsDisabled: boolean;
    };
  };

export const SANDBOX_DEFAULT_TOOL_ALLOW = Symbol.for("openclaw.sandbox.defaultToolAllow");

export type SandboxToolPolicy = {
  [SANDBOX_DEFAULT_TOOL_ALLOW]?: readonly string[];
  allow?: string[];
  deny?: string[];
};

export type SandboxToolPolicySource = {
  source: "agent" | "global" | "default";
  key: string;
};

export type SandboxToolPolicyResolved = SandboxToolPolicy & {
  allow: string[];
  deny: string[];
  sources: {
    allow: SandboxToolPolicySource;
    deny: SandboxToolPolicySource;
  };
};

export type SandboxWorkspaceAccess = NonNullable<AgentSandboxConfig["workspaceAccess"]>;

export type SandboxIsolationSubject =
  | { kind: "profile"; profileId: string }
  | { kind: "session"; sessionKey: string };

type SandboxBrowserSettings = SchemaContract<NonNullable<AgentSandboxConfig["browser"]>>;
export type SandboxBrowserConfig = Required<
  Omit<SandboxBrowserSettings, "cdpSourceRange" | "binds">
> &
  Pick<SandboxBrowserSettings, "cdpSourceRange" | "binds">;

export type SandboxPruneConfig = Required<SchemaContract<NonNullable<AgentSandboxConfig["prune"]>>>;

export type SandboxSshConfig = {
  target?: string;
  command: string;
  workspaceRoot: string;
  strictHostKeyChecking: boolean;
  updateHostKeys: boolean;
  identityFile?: string;
  certificateFile?: string;
  knownHostsFile?: string;
  identityData?: string;
  certificateData?: string;
  knownHostsData?: string;
};

export type SandboxScope = NonNullable<AgentSandboxConfig["scope"]>;

export type SandboxConfig = {
  mode: "off" | "non-main" | "all";
  backend: SandboxBackendId;
  dangerous_network_mode?: boolean;
  scope: SandboxScope;
  workspaceAccess: SandboxWorkspaceAccess;
  workspaceRoot: string;
  dockerTmpfsSource: "default" | "configured";
  docker: SandboxDockerConfig;
  ssh: SandboxSshConfig;
  browser: SandboxBrowserConfig;
  tools: SandboxToolPolicy;
  prune: SandboxPruneConfig;
};

export type SandboxBrowserContext = {
  bridgeUrl: string;
  noVncUrl?: string;
  containerName: string;
};

export type SandboxContext = {
  fsPreparation?: SandboxFsPreparation;
  attestedSkills?: Array<
    SandboxInstalledSkillAttestation & { name: string; sourceFile: string; containerRoot: string }
  >;
  [Symbol.dispose]?: () => void;
  enabled: boolean;
  required?: true;
  workspaceSource?: "managed-worktree";
  workspaceCwd?: string;
  backendId: SandboxBackendId;
  sessionKey: string;
  agentId?: string;
  workspaceDir: string;
  agentWorkspaceDir: string;
  skillsWorkspaceDir?: string;
  skillsEligibility?: SkillEligibilityContext;
  skillUsagePaths?: SkillUsagePath[];
  skillsSelectionBound?: boolean;
  skillsPending?: string;
  readOnlyResourceMounts?: Array<{ hostPath: string; containerPath: string }>;
  workspaceAccess: SandboxWorkspaceAccess;
  runtimeId: string;
  runtimeLabel: string;
  containerName: string;
  containerWorkdir: string;
  docker: SandboxDockerConfig;
  tools: SandboxToolPolicy;
  browserAllowHostControl: boolean;
  browser?: SandboxBrowserContext;
  fsBridge?: SandboxFsBridge;
  backend?: SandboxBackendHandle;
  /** Copies sandbox changes to the project folder. Without `defer`, every operation waits for it. */
  workspaceSync?: {
    defer: () => void;
    /** Resolves when the project folder has all changes. Rejects as long as they cannot be copied. */
    settle: () => Promise<void>;
    /** Ends `defer`, waits, and reports a failure in the chat. */
    finish: () => Promise<void>;
  };
  placement?: true;
  /** Paired node hosting a placed session; its commands are reviewed as host=node commands. */
  placementNodeId?: string;
};

export type SandboxWorkspaceInfo = {
  backendId?: SandboxBackendId;
  workspaceDir: string;
  containerWorkdir?: string;
  skillsWorkspaceDir?: string;
  skillsEligibility?: SkillEligibilityContext;
  skillUsagePaths?: SkillUsagePath[];
  skillsSelectionBound?: boolean;
  skillsPending?: string;
  readOnlyResourceMounts?: Array<{ hostPath: string; containerPath: string }>;
  workspaceAccess?: SandboxWorkspaceAccess;
};
