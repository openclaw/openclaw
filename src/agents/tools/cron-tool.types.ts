// Cron tool type declarations shared with the cron tool implementation.
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CronRuntimeAuthority } from "../../cron/runtime-authority.js";
import type { CronCreatorAuthorityGrant } from "../../gateway/cron-creator-authority-grant.types.js";
import type { DeliveryContext } from "../../utils/delivery-context.shared.js";
import type { ExecPolicyOverrides, ExecSessionDefaults } from "../exec-defaults.js";
import type { SandboxContext } from "../sandbox/types.js";
import type { callGatewayTool } from "./gateway.js";

export type CronCreatorToolAllowlistEntry =
  | string
  | {
      /** Canonical policy name persisted into toolsAllow caps. */
      name: string;
      pluginId?: string;
      /** Node-claimed owners cannot grant plugin-scoped access. */
      ownerUnverified?: true;
      /** Runtime-specific alias the creator surface presented for this tool. */
      aliasName?: string;
      /** Runtime owner that supplied exec; required for process-bearing stream writes. */
      execOrigin?: "openclaw" | "native";
      /** Restrict-only execution policy carried by a host-created alias projection. */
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
  /** Opaque runtime-owned authority captured with the same exact executable surface. */
  runtimeAuthority?: CronRuntimeAuthority;
};

export type CronCreatorToolAuthoritySnapshot = Omit<
  CronCreatorToolAuthorityMaterialization,
  "runtimeAuthority"
> & {
  /** Gateway-process one-shot proof consumed only at the matching cron write. */
  grant: CronCreatorAuthorityGrant;
  /** The creator captured runtime app authority (Codex apps); its default list stays concrete. */
  holdsRuntimeAuthority?: true;
};

export type CronToolOptions = {
  modelContextWindowTokens?: number;
  getToolResultMaxBytes?: () => number | Promise<number>;
  /** A model-facing chat add must identify its slot before the scheduler can mutate. */
  requireCreationPlan?: boolean;
  /** Host-admitted restricted reminder surface. */
  personalReminder?: import("../../gateway/cron-creator-authority-grant.js").PersonalReminderOrigin;
  agentSessionKey?: string;
  agentId?: string;
  /** Authenticated source account; authority must not be inferred from delivery. */
  agentAccountId?: string;
  /**
   * Resolved config for the calling context. Shapes the advertised schema and
   * description: when cron.triggers.enabled is off, trigger-gated surfaces
   * (trigger, script payloads, stream schedules) are not advertised. Omitting
   * config keeps the full surface for config-less callers.
   */
  config?: OpenClawConfig;
  /** Exact session and run-local exec policy used by this creator turn. */
  execSession?: ExecSessionDefaults;
  execOverrides?: ExecPolicyOverrides;
  /** Whether auto host selection resolves into this turn's sandbox. */
  sandboxed?: boolean;
  /** Actual host-prepared target; a sandboxed flag cannot grant persistent execution. */
  sandboxContext?: SandboxContext;
  currentDeliveryContext?: DeliveryContext;
  /**
   * Effective tool surface visible to the caller that created or edited a cron job.
   * Cron agent turns and trigger scripts use fresh runtimes, so agent-origin jobs
   * need this cap persisted before the original session policy is lost.
   */
  creatorToolAllowlist?: CronCreatorToolAllowlistEntry[];
  /** Host-owned proof that creatorToolAllowlist reached the final executable surface. */
  creatorToolAllowlistCaptureRef?: CronToolsAllowCaptureRef;
  /** Attempt-cached authority resolved only when a mutation changes its tool cap. */
  resolveCreatorToolAuthority?: (options?: {
    signal?: AbortSignal;
  }) => Promise<CronCreatorToolAuthoritySnapshot>;
  /** Visible fail-closed reason when a queued local turn cannot retain fresh MCP authority. */
  creatorAuthorityUnavailableReason?: "queued-local-operator-configured-mcp";
  selfRemoveOnlyJobId?: string;
  runId?: string;
};

export type GatewayToolCaller = typeof callGatewayTool;

export type ChatMessage = {
  role?: unknown;
  content?: unknown;
};
