/**
 * Shared contracts for before_tool_call policy and execution handling.
 * Kept separate from the facade so implementation modules do not import back
 * through the barrel that re-exports them.
 */
import type { WorkerToolAttempt } from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import type { PluginHookRunSource } from "../auto-reply/reply/source-turn-id.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { DiagnosticToolTerminalReason } from "../infra/diagnostic-events.js";
import type { DiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import type {
  PluginApprovalResolution,
  PluginHookBeforeToolCallResult,
} from "../plugins/hook-before-tool-call-result.js";
import type { PluginHookToolRequesterContext } from "../plugins/hook-tool-context.types.js";
import type { SessionControllerWatchdogAttempt } from "../sessions/session-controller.watchdog.js";
import type { SkillSnapshot, SkillTelemetrySource, SkillUsagePath } from "../skills/types.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.js";
import type { ToolOutcomeObserver } from "./tool-outcome-observation.js";

export type HookContext = {
  /** Host-owned workspace attribution barrier, captured for this exact run. */
  awaitSessionDiffBaseline?: () => Promise<void>;
  watchdogAttempt?: SessionControllerWatchdogAttempt;
  /** The execution owner's live deadline, excluding lane cleanup grace. */
  getRunAbortDeadlineAtMs?: () => number | undefined;
  agentId?: string;
  config?: OpenClawConfig;
  /** Selected tool registration owner; independent of the hook requesting approval. */
  toolOwnerPluginId?: string;
  /** Tool execution cwd for host-derived path facts. */
  cwd?: string;
  /** True when cwd is on a remote worker and must not be probed on the Gateway host FS. */
  remoteCwd?: boolean;
  /** Host workspace used to resolve relative tool params for diagnostics only. */
  workspaceDir?: string;
  sessionKey?: string;
  /** Ephemeral session UUID — regenerated on /new and /reset. */
  sessionId?: string;
  runId?: string;
  hookRunSource?: PluginHookRunSource;
  /** What initiated this run, used to reject approvals on unattended surfaces. */
  trigger?: string;
  /** Device-scoped operator session allowed to review approvals initiated by this run. */
  approvalReviewerDeviceId?: string;
  trace?: DiagnosticTraceContext;
  channelId?: string;
  /** Host-derived message requester for sender-aware tool hooks. */
  requester?: PluginHookToolRequesterContext;
  /** Originating channel for approval delivery routing; mirrors exec approval turn-source fields. */
  turnSourceChannel?: string;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
  onToolOutcome?: ToolOutcomeObserver;
  /** Worker-local tools report attempt observations through the admitted live turn. */
  reportToolAttempt?: (event: WorkerToolAttempt) => void;
  /** Worker-local placement tools request Gateway before_tool_call admission before starting. */
  admitToolCall?: (request: {
    toolName: string;
    params: unknown;
    toolCallId?: string;
    attemptId?: string;
    signal?: AbortSignal;
  }) => Promise<HookOutcome>;
  allocateToolOutcomeOrdinal?: (toolCallId?: string) => number;
  skillsSnapshot?: SkillSnapshot;
  skillUsagePaths?: SkillUsagePath[];
  skillCommand?: {
    commandName: string;
    skillFile?: string;
    skillName: string;
    skillSource?: SkillTelemetrySource;
    toolName?: string;
  };
  sandbox?: {
    root: string;
    bridge: SandboxFsBridge;
  };
};

export type BeforeToolCallFailureDisposition = "blocked" | DiagnosticToolTerminalReason;

type PluginApprovalRequest = NonNullable<PluginHookBeforeToolCallResult["requireApproval"]>;

export type DeferredPluginToolApproval = {
  approval: PluginApprovalRequest;
  toolName: string;
  toolCallId?: string;
  ctx?: HookContext;
  baseParams: unknown;
  overrideParams?: unknown;
};

export type BeforeToolCallPolicyDiagnosticState = {
  hasBeforeToolCallHook: boolean;
  trustedToolPolicies: Array<{
    id: string;
    pluginId: string;
    pluginName?: string;
  }>;
};

export type HookBlockedReason =
  | "plugin-before-tool-call"
  | "plugin-approval"
  | "plugin-approval-unavailable";

type HookBlockedOutcome = {
  blocked: true;
  deniedReason?: HookBlockedReason;
  reason: string;
  params?: unknown;
};

export type HookOutcome =
  | (HookBlockedOutcome & { kind: "veto"; genericDecision?: true })
  | (HookBlockedOutcome & {
      kind: "failure";
      disposition: BeforeToolCallFailureDisposition;
    })
  | {
      blocked: false;
      params: unknown;
      /** A prepared placement call can wait for other tools before its source starts. */
      assertAdmissionCurrent?: () => void;
      ownerDecision?: true;
      approvalResolution?: PluginApprovalResolution;
      deferredApproval?: DeferredPluginToolApproval;
    };
