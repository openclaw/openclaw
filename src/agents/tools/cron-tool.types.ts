import type { ChatType } from "../../channels/chat-type.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { cronJobReadView } from "../../cron/job-read-view.js";
import type { CronRuntimeAuthority } from "../../cron/runtime-authority.js";
import type { CronCreatorAuthorityGrant } from "../../gateway/cron-creator-authority-grant.types.js";
import type { DeliveryContext } from "../../utils/delivery-context.shared.js";
import type { ExecPolicyOverrides, ExecSessionDefaults } from "../exec-defaults.js";
import type { SandboxContext } from "../sandbox/types.js";
import type { callGatewayTool } from "./gateway.js";

export type CronCreatorToolAllowlistEntry =
  | string
  | {
      name: string;
      pluginId?: string;
      ownerUnverified?: true;
      aliasName?: string;
      execOrigin?: "openclaw" | "native";
      execTarget?: { host: "gateway"; ask?: "always" };
    };

type CronToolsAllowCaptureProvenance = {
  version: 1;
  source: "final-executable-surface";
};

export type CronToolsAllowCaptureRef = {
  value?: CronToolsAllowCaptureProvenance;
};

export type CronCreatorToolAuthorityMaterialization = {
  tools: readonly CronCreatorToolAllowlistEntry[];
  provenance: CronToolsAllowCaptureProvenance;
  runtimeAuthority?: CronRuntimeAuthority;
};

export type CronCreatorToolAuthoritySnapshot = Omit<
  CronCreatorToolAuthorityMaterialization,
  "runtimeAuthority"
> & {
  grant: CronCreatorAuthorityGrant;
  holdsRuntimeAuthority?: true;
};

export type CronJobForUpdate = ReturnType<typeof cronJobReadView>;

export type CronToolOptions = {
  modelContextWindowTokens?: number;
  getToolResultMaxBytes?: () => number | Promise<number>;
  requireCreationPlan?: boolean;
  agentSessionKey?: string;
  agentId?: string;
  agentAccountId?: string;
  config?: OpenClawConfig;
  execSession?: ExecSessionDefaults;
  execOverrides?: ExecPolicyOverrides;
  sandboxed?: boolean;
  sandboxContext?: SandboxContext;
  currentDeliveryContext?: DeliveryContext;
  repairsAutomation?: boolean;
  currentChatType?: ChatType;
  creatorToolAllowlist?: CronCreatorToolAllowlistEntry[];
  creatorToolAllowlistCaptureRef?: CronToolsAllowCaptureRef;
  resolveCreatorToolAuthority?: (options?: {
    signal?: AbortSignal;
    toolsAllow?: string[];
    toolScope?: "visible" | "all";
  }) => Promise<CronCreatorToolAuthoritySnapshot>;
  creatorAuthorityUnavailableReason?: "queued-local-operator-configured-mcp";
  selfRemoveOnlyJobId?: string;
  runId?: string;
};

export type GatewayToolCaller = typeof callGatewayTool;

export type ChatMessage = {
  role?: unknown;
  content?: unknown;
};
