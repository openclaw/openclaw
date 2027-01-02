import crypto from "node:crypto";
import type { ProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { AgentToolSurfacePresentation } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import {
  getAdmittedRunDelegatedAuthority,
  type AdmittedRunContext,
} from "../agents/admitted-run-context.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { ExecElevatedDefaults } from "../agents/bash-tools.exec-types.js";
import type { DelegationCapability } from "../agents/delegation-capability.js";
import type { ExecPolicyOverrides, ExecSessionDefaults } from "../agents/exec-defaults.js";
import type { PreparedQuestionAnswerAuthority } from "../agents/harness/host-private-capabilities.js";
import type { ConversationScribeWork } from "../agents/knowledge-conversation-scribe.js";
import type { MemoryScribeWork } from "../agents/knowledge-memory-scribe.js";
import type { OpenClawSharedToolsOptions } from "../agents/openclaw-tools.types.js";
import type { RequesterOrigin } from "../agents/requester-origin.js";
import type { SandboxContext } from "../agents/sandbox/types.js";
import type { ScheduledToolPolicyContext } from "../agents/scheduled-tool-policy.js";
import type { TrustedSubagentCompletionHandoff } from "../agents/subagents/announce/subagent-announce-handoff.js";
import type { PreparedSessionPermissionPolicy } from "../agents/tool-fs-policy.types.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type {
  SourceReplyDeliveryMode,
  TaskSuggestionDeliveryMode,
} from "../auto-reply/get-reply-options.types.js";
import { bindGroupThreadTurn } from "../auto-reply/group-thread-context.js";
import type { SessionEventSourcePolicy } from "../auto-reply/reply/session-event-contract.js";
import type { ChatType } from "../channels/chat-type.js";
import type { InboundEventKind } from "../channels/inbound-event/kind.js";
import { readRuntimeConfig } from "../config/runtime-snapshot.js";
import { captureRuntimeConfig } from "../config/runtime-source-projection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GroupToolPolicyConfig } from "../config/types.tools.js";
import type { CronScheduledToolCallerOrigin } from "../cron/scheduled-tool-policy.js";
import type { AgentRunDelegatedAuthority } from "../infra/agent-run-registry.js";
import {
  getActiveDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import type { ExecMode } from "../infra/exec-approvals.js";
import { bindExecRequestTurn } from "../infra/exec-request-context.js";
import type {
  PluginHookChannelContext,
  PluginHookToolRequesterContext,
} from "../plugins/hook-types.js";
import type { MemoryAudience } from "../plugins/memory-provider-types.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import type { PluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.types.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { ReplyTurnParticipants } from "../sessions/session-controller.contracts.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import type { SkillLibraryAuthoringCapability } from "../skills/library/authoring.js";
import type { SkillEnv } from "../skills/runtime/env-overrides.js";
import type { SkillSnapshot } from "../skills/types.js";
import type { CronCreatorAuthorityGrant } from "./cron-creator-authority-grant.types.js";

export type McpCurrentConversationOrigin = "run-bound-grant" | "server-session" | "caller-token";

export type McpLoopbackRequestContext = {
  requester?: PluginHookToolRequesterContext;
  requesterOrigin?: RequesterOrigin;
  toolPolicyCeilingOrigin?: RequesterOrigin;
  operatorProfileId?: string;
  conversationId?: string | null;
  chatType?: ChatType;
  sessionPermissionPolicy?: PreparedSessionPermissionPolicy;
  conversationToolPolicy?: GroupToolPolicyConfig;
  trustedInternalHandoff?: Omit<TrustedSubagentCompletionHandoff, "settleBatch">;
  inputProvenance?: InputProvenance;
  recordedInputProvenance?: InputProvenance;
  sessionKey: string;
  runtimePolicySessionKey?: string;
  sessionReadScopeKey?: string;
  runtimePolicyAgentId?: string;
  agentId?: string;
  sessionId?: string;
  runId?: string;
  workspaceDir?: string;
  cwd?: string;
  modelProvider?: string;
  modelId?: string;
  webSearchModelSelection?: import("../plugins/web-provider-types.js").WebSearchProviderToolExecutionContext["modelSelection"];
  requesterModel?: ProviderModelRef;
  modelHasVision?: boolean;
  messageProvider?: string;
  clientCaps?: string[];
  gatewayUiCommandTarget?: import("./ui-command-target.types.js").GatewayUiCommandTarget;
  pinnedWidgetAuthoring?: boolean;
  progressCardVisibleInChat?: boolean;
  currentChannelId?: string;
  currentMessagingTarget?: string;
  nativeChannelId?: string;
  currentThreadTs?: string;
  currentMessageId?: string;
  currentConversationOrigin?: McpCurrentConversationOrigin;
  replyToMode?: "off" | "first" | "all" | "batched";
  currentInboundAudio?: boolean;
  accountId?: string;
  inboundEventKind?: InboundEventKind;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  sourceReplyOnly?: boolean;
  taskSuggestionDeliveryMode?: TaskSuggestionDeliveryMode;
  requireExplicitMessageTarget?: boolean;
  toolsAllow?: string[];
  toolsAllowCatalogOnly?: true;
  /** Present only for native agent runs. Empty still opts into the agent's Lean policy. */
  localModelLeanPreserveToolNames?: string[];
  webSearchDisabled?: true;
  excludedToolNames?: string[];
  toolSurfacePresentation?: AgentToolSurfacePresentation;
  toolBindings?: Readonly<Record<string, unknown>>;
  nativeSpawnToolAllowlist?: string[];
  nativeCronCreatorToolAllowlist?: string[] | null;
  toolExecutionAllow?: string[];
  delegationCapability?: DelegationCapability;
  scheduledToolPolicy?: ScheduledToolPolicyContext;
  cronCreatorCallerOrigin?: CronScheduledToolCallerOrigin;
  senderIsOwner: boolean;
  gitContributorProfileId?: string;
  nodeExecAllowed?: boolean;
  execSession?: ExecSessionDefaults;
  sessionProjectMoveEligible?: boolean;
  execOverrides?: ExecPolicyOverrides & { mode?: ExecMode };
  bashElevated?: ExecElevatedDefaults;
  trigger?: string;
  scheduledRun?: true;
  approvalReviewerDeviceId?: string;
  channelContext?: PluginHookChannelContext;
  senderName?: string;
  senderUsername?: string;
  senderE164?: string;
  groupId?: string;
  groupChannel?: string;
  groupSpace?: string;
  spawnedBy?: string;
};

interface McpAttachGrant {
  readonly token: string;
  readonly sessionKey: string;
  readonly agentId?: string;
  readonly expiresAtMs: number;
  readonly issuedAtMs: number;
}

interface McpLoopbackClientGrant {
  readonly token: string;
  readonly context: McpLoopbackRequestContext;
}

type McpLoopbackToolAuth = {
  agentDir?: string;
  store: AuthProfileStore;
};

type McpLoopbackClientGrantOwner = { bearerToken: string };

export const MCP_WORKSPACE_BINDING_ARGUMENT = "__openclaw_workspace_binding";

type McpWorkspace = Readonly<{ workspaceDir: string; cwd: string; isCurrent: () => boolean }>;
type McpWorkspaceBinding = McpWorkspace & { rows: WeakMap<object, object> };

export type McpWorkspaceBindingOwner = Readonly<{ binding: string; revoke: () => void }>;

const mintedClientGrantOwners = new WeakMap<McpLoopbackClientGrant, McpLoopbackClientGrantOwner>();

type StoredMcpLoopbackClientGrant = McpLoopbackClientGrant & {
  owner: McpLoopbackClientGrantOwner;
  runtimeOwnerToken: string;
  toolPolicyConfig: OpenClawConfig;
  sessionEventSourcePolicy?: SessionEventSourcePolicy;
  sessionEventSteerEligible?: true;
  sessionEventSteerNarrowed?: true;
  admittedRunContext?: AdmittedRunContext;
  personalToolParticipants?: ReplyTurnParticipants;
  withExecRequestTurn?: <T>(run: () => Promise<T>) => Promise<T>;
  withGroupThreadTurn?: <T>(run: () => Promise<T>) => Promise<T>;
  requestScope?: PluginRuntimeGatewayRequestScope;
  messageActionTurnCapability?: string;
  memoryAudience?: MemoryAudience;
  conversationScribe?: ConversationScribeWork;
  observeMemoryImport?: MemoryScribeWork["observe"];
  cronRequesterGrantIssuer?: (
    authority: AgentRunDelegatedAuthority,
    signal?: AbortSignal,
    isCurrent?: () => boolean,
  ) => CronCreatorAuthorityGrant;
  withCronManagementToolConstruction?: <T>(run: () => T) => T;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  bindQuestionAnswerAuthority?: (assertActive: () => void) => PreparedQuestionAnswerAuthority;
  skillLibraryAuthoring?: SkillLibraryAuthoringCapability;
  skillsSnapshot?: SkillSnapshot;
  skillEnv?: SkillEnv;
  bundledTools?: readonly AnyAgentTool[];
  preparedSandbox?: SandboxContext;
  activeCaptureKey?: string;
  activeCaptureTrace?: DiagnosticTraceContext;
  workspaceBindings?: Map<string, McpWorkspaceBinding>;
  userTurnEntryId?: string;
  getCurrentUserMessages?: OpenClawSharedToolsOptions["getCurrentUserMessages"];
  assertCaptureCurrent?: () => void;
  toolCallsAllowed?: () => boolean;
  admissionClosed?: AbortSignal;
  toolAuth?: McpLoopbackToolAuth;
};

const DEFAULT_TTL_MS = 60 * 60 * 1000;
const MAX_TTL_MS = 12 * 60 * 60 * 1000;

const grantsByToken = resolveGlobalMap<string, McpAttachGrant>(
  Symbol.for("openclaw.mcpAttachGrants"),
  "close-and-restart",
);
const clientGrantsByToken = resolveGlobalMap<string, StoredMcpLoopbackClientGrant>(
  Symbol.for("openclaw.mcpLoopbackClientGrants"),
  "close-and-restart",
);

function clampTtlMs(ttlMs: number | undefined): number {
  if (ttlMs === undefined || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    return DEFAULT_TTL_MS;
  }
  return Math.min(ttlMs, MAX_TTL_MS);
}

export function mintAttachGrant(params: {
  sessionKey: string;
  agentId?: string;
  ttlMs?: number;
  nowMs?: number;
}): McpAttachGrant {
  const sessionKey = params.sessionKey?.trim() ?? "";
  if (!sessionKey) {
    throw new Error("mintAttachGrant: sessionKey is required");
  }
  const agentId = sessionKey === "global" ? params.agentId?.trim() || undefined : undefined;
  const nowMs = params.nowMs ?? Date.now();
  sweepExpiredAttachGrants(nowMs);
  const grant: McpAttachGrant = {
    token: crypto.randomBytes(32).toString("hex"),
    sessionKey,
    ...(agentId ? { agentId } : {}),
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + clampTtlMs(params.ttlMs),
  };
  grantsByToken.set(grant.token, grant);
  return grant;
}

export function resolveAttachGrant(
  token: string,
  nowMs: number = Date.now(),
): McpAttachGrant | undefined {
  const grant = grantsByToken.get(token);
  if (!grant) {
    return undefined;
  }
  if (nowMs >= grant.expiresAtMs) {
    grantsByToken.delete(token);
    return undefined;
  }
  return grant;
}

export function revokeAttachGrant(token: string): boolean {
  return grantsByToken.delete(token);
}

export function revokeAttachGrantsForSession(sessionKey: string): number {
  const key = sessionKey.trim();
  let removed = 0;
  for (const [token, grant] of grantsByToken) {
    if (grant.sessionKey === key) {
      grantsByToken.delete(token);
      removed += 1;
    }
  }
  return removed;
}

function sweepExpiredAttachGrants(nowMs: number = Date.now()): void {
  for (const [token, grant] of grantsByToken) {
    if (nowMs >= grant.expiresAtMs) {
      grantsByToken.delete(token);
    }
  }
}

export function mintMcpLoopbackClientGrant(
  params: Omit<
    StoredMcpLoopbackClientGrant,
    | "token"
    | "owner"
    | "activeCaptureKey"
    | "activeCaptureTrace"
    | "workspaceBindings"
    | "assertCaptureCurrent"
    | "toolCallsAllowed"
    | "admissionClosed"
    | "toolPolicyConfig"
    | "withExecRequestTurn"
    | "withGroupThreadTurn"
    | "skillsSnapshot"
    | "skillEnv"
  > & { toolPolicyConfig?: OpenClawConfig },
): McpLoopbackClientGrant {
  const sessionKey = params.context.sessionKey.trim();
  if (!sessionKey) {
    throw new Error("mintMcpLoopbackClientGrant: context.sessionKey is required");
  }
  const runtimeOwnerToken = params.runtimeOwnerToken.trim();
  if (!runtimeOwnerToken) {
    throw new Error("mintMcpLoopbackClientGrant: runtimeOwnerToken is required");
  }
  const owner = { bearerToken: crypto.randomBytes(32).toString("hex") };
  const grant: StoredMcpLoopbackClientGrant = {
    token: owner.bearerToken,
    owner,
    context: structuredClone({ ...params.context, sessionKey }),
    runtimeOwnerToken,
    toolPolicyConfig: captureRuntimeConfig(params.toolPolicyConfig ?? readRuntimeConfig()),
    sessionEventSourcePolicy: params.sessionEventSourcePolicy,
    sessionEventSteerEligible: params.sessionEventSteerEligible,
    sessionEventSteerNarrowed: params.sessionEventSteerNarrowed,
    preparedSandbox: params.preparedSandbox,
    admittedRunContext: params.admittedRunContext,
    personalToolParticipants: params.personalToolParticipants,
    requestScope: getPluginRuntimeGatewayRequestScope(),
    withExecRequestTurn: bindExecRequestTurn(params.context),
    withGroupThreadTurn: bindGroupThreadTurn(),
    messageActionTurnCapability: params.messageActionTurnCapability || undefined,
    memoryAudience: params.memoryAudience,
    conversationScribe: params.conversationScribe,
    observeMemoryImport: params.observeMemoryImport,
    cronRequesterGrantIssuer: params.cronRequesterGrantIssuer,
    withCronManagementToolConstruction: params.withCronManagementToolConstruction,
    abortSignal: params.abortSignal,
    assertCurrent: params.assertCurrent,
    bindQuestionAnswerAuthority: params.bindQuestionAnswerAuthority,
    skillLibraryAuthoring: params.skillLibraryAuthoring,
    ...(params.bundledTools?.length ? { bundledTools: params.bundledTools } : {}),
    ...(params.toolAuth ? { toolAuth: structuredClone(params.toolAuth) } : {}),
  };
  clientGrantsByToken.set(grant.token, grant);
  const minted = structuredClone({ token: grant.token, context: grant.context });
  mintedClientGrantOwners.set(minted, owner);
  return minted;
}

function replaceMcpLoopbackClientGrant(grant: StoredMcpLoopbackClientGrant): void {
  clientGrantsByToken.set(grant.token, grant);
}

function isMcpLoopbackClientGrantCurrent(
  grant: StoredMcpLoopbackClientGrant,
  authority: AgentRunDelegatedAuthority | undefined,
): boolean {
  if (!grant.admittedRunContext || !authority || grant.abortSignal?.aborted) {
    return false;
  }
  try {
    grant.assertCurrent?.();
    grant.assertCaptureCurrent?.();
  } catch {
    return false;
  }
  return (
    getAdmittedRunDelegatedAuthority(grant.admittedRunContext) === authority &&
    !grant.abortSignal?.aborted &&
    clientGrantsByToken.get(grant.token) === grant
  );
}

export function bindMcpLoopbackClientGrantAdmission(params: {
  token: string;
  runtimeOwnerToken: string;
  admittedRunContext: AdmittedRunContext;
  skillsSnapshot?: SkillSnapshot;
  skillEnv?: SkillEnv;
}): boolean {
  const grant = clientGrantsByToken.get(params.token);
  if (
    !grant ||
    grant.runtimeOwnerToken !== params.runtimeOwnerToken ||
    (grant.admittedRunContext && grant.admittedRunContext !== params.admittedRunContext)
  ) {
    return false;
  }
  replaceMcpLoopbackClientGrant({
    ...grant,
    admittedRunContext: params.admittedRunContext,
    skillsSnapshot: params.skillsSnapshot,
    skillEnv: params.skillEnv,
  });
  return true;
}

export function activateMcpLoopbackClientGrantCapture(params: {
  token: string;
  runtimeOwnerToken: string;
  captureKey: string;
  userTurnEntryId?: string;
  getCurrentUserMessages?: OpenClawSharedToolsOptions["getCurrentUserMessages"];
  admissionClosed?: AbortSignal;
  assertCurrent?: () => void;
  toolCallsAllowed?: () => boolean;
}):
  | false
  | {
      captureNativeToolAuthority: (toolNames: readonly string[] | null) => boolean;
      prepareWorkspaceBinding: () => (workspace: McpWorkspace) => McpWorkspaceBindingOwner;
    } {
  const captureKey = params.captureKey.trim();
  if (!captureKey) {
    throw new Error("activateMcpLoopbackClientGrantCapture: captureKey is required");
  }
  const grant = clientGrantsByToken.get(params.token);
  if (!grant || grant.runtimeOwnerToken !== params.runtimeOwnerToken) {
    return false;
  }
  let activeGrant = {
    ...grant,
    activeCaptureKey: captureKey,
    activeCaptureTrace: getActiveDiagnosticTraceContext(),
    workspaceBindings: new Map<string, McpWorkspaceBinding>(),
    userTurnEntryId: params.userTurnEntryId,
    getCurrentUserMessages: params.getCurrentUserMessages,
    assertCaptureCurrent: params.assertCurrent,
    toolCallsAllowed: params.toolCallsAllowed,
    admissionClosed: params.admissionClosed,
    context: {
      ...grant.context,
      ...(grant.context.nativeCronCreatorToolAllowlist !== undefined
        ? { nativeCronCreatorToolAllowlist: null }
        : {}),
    },
  };
  replaceMcpLoopbackClientGrant(activeGrant);
  const admission = grant.admittedRunContext;
  const authority = admission && getAdmittedRunDelegatedAuthority(admission);
  const assertWorkspaceEligible = () => {
    if (!authority || !isMcpLoopbackClientGrantCurrent(activeGrant, authority)) {
      throw new Error("This task cannot bind another workspace. Start a new turn.");
    }
    if (activeGrant.preparedSandbox) {
      throw new Error(
        "This task’s sandbox cannot use a host worktree. Use OpenClaw’s managed worktree action.",
      );
    }
  };
  return {
    prepareWorkspaceBinding: () => {
      assertWorkspaceEligible();
      return (workspace) => {
        assertWorkspaceEligible();
        const binding = crypto.randomUUID();
        activeGrant.workspaceBindings.set(binding, { ...workspace, rows: new WeakMap() });
        return { binding, revoke: () => activeGrant.workspaceBindings.delete(binding) };
      };
    },
    captureNativeToolAuthority: (toolNames) => {
      if (
        !authority ||
        !admission ||
        !isMcpLoopbackClientGrantCurrent(activeGrant, authority) ||
        activeGrant.context.nativeCronCreatorToolAllowlist === undefined
      ) {
        return false;
      }
      activeGrant = {
        ...activeGrant,
        context: {
          ...activeGrant.context,
          nativeCronCreatorToolAllowlist: toolNames === null ? null : [...toolNames],
        },
      };
      replaceMcpLoopbackClientGrant(activeGrant);
      return true;
    },
  };
}

export function deactivateMcpLoopbackClientGrantCapture(params: {
  token: string;
  runtimeOwnerToken: string;
  captureKey: string;
}): boolean {
  const grant = clientGrantsByToken.get(params.token);
  if (
    !grant ||
    grant.runtimeOwnerToken !== params.runtimeOwnerToken ||
    grant.activeCaptureKey !== params.captureKey
  ) {
    return false;
  }
  const {
    activeCaptureKey: _activeCaptureKey,
    activeCaptureTrace: _activeCaptureTrace,
    workspaceBindings: _workspaceBindings,
    userTurnEntryId: _userTurnEntryId,
    getCurrentUserMessages: _getCurrentUserMessages,
    assertCaptureCurrent: _assertCaptureCurrent,
    toolCallsAllowed: _toolCallsAllowed,
    admissionClosed: _admissionClosed,
    ...inactiveGrant
  } = grant;
  replaceMcpLoopbackClientGrant(inactiveGrant);
  return true;
}

export function transferMcpLoopbackClientGrant(params: {
  sourceToken: string;
  targetToken: string;
  runtimeOwnerToken: string;
}): boolean {
  const source = clientGrantsByToken.get(params.sourceToken);
  const target = clientGrantsByToken.get(params.targetToken);
  if (
    !source ||
    source.runtimeOwnerToken !== params.runtimeOwnerToken ||
    (target && target.runtimeOwnerToken !== params.runtimeOwnerToken)
  ) {
    return false;
  }
  if (params.sourceToken === params.targetToken) {
    return true;
  }
  const {
    activeCaptureKey: _activeCaptureKey,
    activeCaptureTrace: _activeCaptureTrace,
    workspaceBindings: _workspaceBindings,
    assertCaptureCurrent: _assertCaptureCurrent,
    toolCallsAllowed: _toolCallsAllowed,
    admissionClosed: _admissionClosed,
    ...inactiveSource
  } = source;
  clientGrantsByToken.set(params.targetToken, {
    ...inactiveSource,
    token: params.targetToken,
  });
  clientGrantsByToken.delete(params.sourceToken);
  source.owner.bearerToken = params.targetToken;
  return true;
}

export function resolveMcpLoopbackClientGrant(params: {
  token: string;
  runtimeOwnerToken: string;
  captureKey: string;
}):
  | {
      context: McpLoopbackRequestContext;
      toolPolicyConfig: OpenClawConfig;
      captureKey: string;
      activeCaptureTrace?: DiagnosticTraceContext;
      userTurnEntryId?: string;
      getCurrentUserMessages?: OpenClawSharedToolsOptions["getCurrentUserMessages"];
      sessionEventSourcePolicy?: SessionEventSourcePolicy;
      sessionEventSteerEligible?: true;
      sessionEventSteerNarrowed?: true;
      admittedRunContext: AdmittedRunContext;
      personalToolParticipants?: ReplyTurnParticipants;
      requestScope?: PluginRuntimeGatewayRequestScope;
      withExecRequestTurn?: <T>(run: () => Promise<T>) => Promise<T>;
      withGroupThreadTurn?: <T>(run: () => Promise<T>) => Promise<T>;
      messageActionTurnCapability?: string;
      memoryAudience?: MemoryAudience;
      conversationScribe?: ConversationScribeWork;
      observeMemoryImport?: MemoryScribeWork["observe"];
      mintCronRequesterGrant?: (signal?: AbortSignal) => CronCreatorAuthorityGrant;
      abortSignal?: AbortSignal;
      withCronManagementToolConstruction?: <T>(run: () => T) => T;
      questionAnswerAuthority?: PreparedQuestionAnswerAuthority;
      skillLibraryAuthoring?: SkillLibraryAuthoringCapability;
      skillsSnapshot?: SkillSnapshot;
      skillEnv?: SkillEnv;
      bundledTools?: readonly AnyAgentTool[];
      preparedSandbox?: SandboxContext;
      isCurrent: () => boolean;
      toolCallsAllowed?: () => boolean;
      resolveWorkspace: (
        binding: string,
      ) =>
        | { context: McpLoopbackRequestContext; row: object; isCurrent: () => boolean }
        | undefined;
      toolAuth?: McpLoopbackToolAuth;
      row: object;
    }
  | undefined {
  const { token, runtimeOwnerToken, captureKey } = params;
  const grant = clientGrantsByToken.get(token);
  const admittedRunContext = grant?.admittedRunContext;
  const delegatedAuthority =
    admittedRunContext && getAdmittedRunDelegatedAuthority(admittedRunContext);
  if (
    !grant ||
    grant.runtimeOwnerToken !== runtimeOwnerToken ||
    !admittedRunContext ||
    !delegatedAuthority ||
    grant.admissionClosed?.aborted ||
    !grant.activeCaptureKey ||
    grant.activeCaptureKey !== captureKey
  ) {
    return undefined;
  }
  const isCurrent = () => isMcpLoopbackClientGrantCurrent(grant, delegatedAuthority);
  if (!isCurrent()) {
    return undefined;
  }
  const questionAnswerAuthority = grant.bindQuestionAnswerAuthority?.(() => {
    if (!isCurrent()) {
      throw new Error("question creator MCP grant is no longer active");
    }
  });
  const issueCronRequesterGrant = grant.cronRequesterGrantIssuer;
  const withCronManagementToolConstruction = grant.withCronManagementToolConstruction;
  return {
    context: structuredClone(grant.context),
    toolPolicyConfig: grant.toolPolicyConfig,
    captureKey: grant.activeCaptureKey,
    activeCaptureTrace: grant.activeCaptureTrace,
    userTurnEntryId: grant.userTurnEntryId,
    getCurrentUserMessages: grant.getCurrentUserMessages,
    sessionEventSourcePolicy: grant.sessionEventSourcePolicy,
    sessionEventSteerEligible: grant.sessionEventSteerEligible,
    sessionEventSteerNarrowed: grant.sessionEventSteerNarrowed,
    preparedSandbox: grant.preparedSandbox,
    admittedRunContext,
    personalToolParticipants: grant.personalToolParticipants,
    requestScope: grant.requestScope,
    withGroupThreadTurn: grant.withGroupThreadTurn,
    withExecRequestTurn: grant.withExecRequestTurn
      ? <T>(run: () => Promise<T>): Promise<T> => {
          if (!isCurrent()) {
            throw new Error("MCP exec request grant ended");
          }
          return grant.withExecRequestTurn!(run);
        }
      : undefined,
    messageActionTurnCapability: grant.messageActionTurnCapability || undefined,
    memoryAudience: grant.memoryAudience,
    conversationScribe: grant.conversationScribe,
    observeMemoryImport: grant.observeMemoryImport,
    abortSignal: grant.abortSignal,
    withCronManagementToolConstruction: withCronManagementToolConstruction
      ? <T>(run: () => T): T => {
          if (!isCurrent()) {
            throw new Error("cron management MCP grant is no longer active");
          }
          return withCronManagementToolConstruction(run);
        }
      : undefined,
    mintCronRequesterGrant: issueCronRequesterGrant
      ? (signal?: AbortSignal) => {
          if (!isCurrent()) {
            throw new Error("cron requester MCP grant is no longer active");
          }
          return issueCronRequesterGrant(delegatedAuthority, signal, isCurrent);
        }
      : undefined,
    questionAnswerAuthority,
    skillLibraryAuthoring: grant.skillLibraryAuthoring,
    skillsSnapshot: grant.skillsSnapshot,
    skillEnv: grant.skillEnv,
    ...(grant.bundledTools ? { bundledTools: grant.bundledTools } : {}),
    isCurrent,
    ...(grant.toolCallsAllowed ? { toolCallsAllowed: grant.toolCallsAllowed } : {}),
    resolveWorkspace: (binding) => {
      const workspace = grant.workspaceBindings?.get(binding);
      if (!workspace || !isCurrent()) {
        return undefined;
      }
      const workspaceIsCurrent = () => {
        if (!isCurrent() || grant.workspaceBindings?.get(binding) !== workspace) {
          return false;
        }
        if (!workspace.isCurrent()) {
          grant.workspaceBindings?.delete(binding);
          return false;
        }
        return true;
      };
      if (!workspaceIsCurrent()) {
        return undefined;
      }
      let row = workspace.rows.get(grant);
      if (!row) {
        row = {};
        workspace.rows.set(grant, row);
      }
      return {
        context: structuredClone({
          ...grant.context,
          workspaceDir: workspace.workspaceDir,
          cwd: workspace.cwd,
          ...(grant.context.sessionPermissionPolicy
            ? {
                sessionPermissionPolicy: {
                  ...grant.context.sessionPermissionPolicy,
                  root: workspace.workspaceDir,
                },
              }
            : {}),
          sessionProjectMoveEligible: false,
        }),
        row,
        isCurrent: workspaceIsCurrent,
      };
    },
    ...(grant.toolAuth ? { toolAuth: grant.toolAuth } : {}),
    row: grant,
  };
}

export function revokeMintedMcpLoopbackClientGrant(grant: McpLoopbackClientGrant): boolean {
  const owner = mintedClientGrantOwners.get(grant);
  if (!owner || clientGrantsByToken.get(owner.bearerToken)?.owner !== owner) {
    return false;
  }
  return revokeMcpLoopbackClientGrant(owner.bearerToken);
}

export function revokeMcpLoopbackClientGrant(token: string): boolean {
  return clientGrantsByToken.delete(token);
}

export function revokeMcpLoopbackClientGrantsForRuntime(runtimeOwnerToken: string): number {
  let removed = 0;
  for (const [token, grant] of clientGrantsByToken) {
    if (grant.runtimeOwnerToken === runtimeOwnerToken) {
      removed += revokeMcpLoopbackClientGrant(token) ? 1 : 0;
    }
  }
  return removed;
}
