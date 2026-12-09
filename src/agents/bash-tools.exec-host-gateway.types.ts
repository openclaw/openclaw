import type { SafeBinProfile } from "../infra/exec-safe-bin-policy.js";
import type { SpawnInitiation } from "../process/spawn-initiation.js";
import type { SecretEgressSentinelBinding } from "../secrets/egress-proxy/proxy-server.js";
import type { ExecToolDetails } from "./bash-tools.exec-result.types.js";
import type {
  DurableExecOptions,
  ExecHostCommandParams,
  ExecApprovalFollowupFactory,
} from "./bash-tools.exec-types.js";
import type { IsolatedLocalToolRunner } from "./isolated-local-tool-runner.js";
import type { AgentToolResult } from "./runtime/index.js";

export type ProcessGatewayAllowlistParams = ExecHostCommandParams & {
  /** Both isolated placements keep any required approval foreground and one-shot. */
  isolatedProfile?: IsolatedLocalToolRunner["profile"];
  workdir: string;
  title?: string;
  /** Released scratch-bound grants only; never sent to approval creation. */
  legacyScratchRequestedEnv?: Record<string, string>;
  hostAddedEnvKeys?: readonly string[];
  secretEgressBindings?: readonly SecretEgressSentinelBinding[];
  durable?: DurableExecOptions;
  githubProfileDir?: string;
  pathPrepend?: string[];
  pty: boolean;
  safeBins: Set<string>;
  safeBinProfiles: Readonly<Record<string, SafeBinProfile>>;
  scopeKey?: string;
  approvalFollowupText?: string;
  approvalFollowup?: ExecApprovalFollowupFactory;
  maxOutput: number;
  pendingMaxOutput: number;
  cleanupMs?: number;
};

/** Gateway allowlist outcome before command execution continues. */
export type ProcessGatewayAllowlistResult = {
  execCommandOverride?: string;
  allowWithoutEnforcedCommand?: boolean;
  revalidateBeforeExecution?: () => Promise<AgentToolResult<ExecToolDetails> | undefined>;
  assertCurrent?: () => void;
  initiateSpawn?: SpawnInitiation;
  releaseSpawn?: (reason?: "retry") => void;
  pendingResult?: AgentToolResult<ExecToolDetails>;
  deniedResult?: AgentToolResult<ExecToolDetails>;
};
