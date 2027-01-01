import type { SafeBinProfile } from "../infra/exec-safe-bin-policy.js";
import type { ToolExecPolicyConfigEntry } from "../infra/process-exec-policy-types.js";
import type { SystemRunMutableFileBinding } from "../infra/system-run-approval-binding.js";
import type { ApprovedCwdSnapshot } from "../infra/system-run-cwd-binding.js";
import type { SpawnInitiation } from "../process/spawn-initiation.js";
import type { TargetLaunch } from "../process/supervisor/types.js";
import type { SecretEgressSentinelBinding } from "../secrets/egress-proxy/proxy-server.js";
import type { prepareHostExecSpawn } from "./bash-tools.exec-host-spawn.js";
import type { ExecToolDetails } from "./bash-tools.exec-result.types.js";
import type {
  DurableExecOptions,
  ExecHostCommandParams,
  ExecApprovalFollowupFactory,
} from "./bash-tools.exec-types.js";
import type { AgentToolResult } from "./runtime/index.js";

export type ProcessGatewayAllowlistParams = ExecHostCommandParams & {
  workdir: string;
  shellPathBaseline?: string;
  title?: string;
  legacyScratchRequestedEnv?: Record<string, string>;
  hostAddedEnvKeys?: readonly string[];
  secretEgressBindings?: readonly SecretEgressSentinelBinding[];
  durable?: DurableExecOptions;
  githubProfileDir?: string;
  pathPrepend?: string[];
  pty: boolean;
  safeBins: Set<string>;
  safeBinProfiles: Readonly<Record<string, SafeBinProfile>>;
  bypassApprovals?: boolean;
  processExecPolicies?: readonly ToolExecPolicyConfigEntry[];
  scopeKey?: string;
  approvalFollowupText?: string;
  approvalFollowup?: ExecApprovalFollowupFactory;
  maxOutput: number;
  pendingMaxOutput: number;
  cleanupMs?: number;
};

export type PreparedGatewayLaunch = {
  command: string;
  spec: Awaited<ReturnType<typeof prepareHostExecSpawn>>;
  binding: SystemRunMutableFileBinding;
  contentBinding: SystemRunMutableFileBinding;
  cwdSnapshot: ApprovedCwdSnapshot;
  reviewed: { ok: true; command: string };
  revalidate: () => Promise<void>;
};

export type GatewayLaunchOutcome =
  | TargetLaunch
  | "binding-changed"
  | "run-aborted"
  | "spawn-failed";

export type ProcessGatewayAllowlistResult = {
  preparedLaunch?: PreparedGatewayLaunch;
  settleLaunch?: (outcome: GatewayLaunchOutcome) => void;
  execCommandOverride?: string;
  allowWithoutEnforcedCommand?: boolean;
  revalidateBeforeExecution?: () => Promise<AgentToolResult<ExecToolDetails> | undefined>;
  assertCurrent?: () => void;
  initiateSpawn?: SpawnInitiation;
  releaseSpawn?: (reason?: "retry") => void;
  pendingResult?: AgentToolResult<ExecToolDetails>;
  deniedResult?: AgentToolResult<ExecToolDetails>;
};
