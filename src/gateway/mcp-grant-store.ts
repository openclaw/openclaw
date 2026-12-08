import crypto from "node:crypto";
import type { ProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import {
  getAdmittedRunDelegatedAuthority,
  type AdmittedRunContext,
} from "../agents/admitted-run-context.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { ExecElevatedDefaults } from "../agents/bash-tools.exec-types.js";
import type { DelegationCapability } from "../agents/delegation-capability.js";
import type { ExecPolicyOverrides, ExecSessionDefaults } from "../agents/exec-defaults.js";
import type { PreparedQuestionAnswerAuthority } from "../agents/harness/host-private-capabilities.js";
import type { RequesterOrigin } from "../agents/requester-origin.js";
import type { ScheduledToolPolicyContext } from "../agents/scheduled-tool-policy.js";
import type { TrustedSubagentCompletionHandoff } from "../agents/subagents/announce/subagent-announce-handoff.js";
import type { PreparedSessionPermissionPolicy } from "../agents/tool-fs-policy.types.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type {
  SourceReplyDeliveryMode,
  TaskSuggestionDeliveryMode,
} from "../auto-reply/get-reply-options.types.js";
import type { SessionEventSourcePolicy } from "../auto-reply/reply/session-event-contract.js";
import type { ChatType } from "../channels/chat-type.js";
import type { InboundEventKind } from "../channels/inbound-event/kind.js";
import { readRuntimeConfig } from "../config/runtime-snapshot.js";
import { captureRuntimeConfig } from "../config/runtime-source-projection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GroupToolPolicyConfig } from "../config/types.tools.js";
import type { CronScheduledToolCallerOrigin } from "../cron/scheduled-tool-policy.js";
import type { AgentRunDelegatedAuthority } from "../infra/agent-run-registry.js";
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
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import type { SkillLibraryAuthoringCapability } from "../skills/library/authoring.js";
import type { SkillSnapshot } from "../skills/types.js";
import type { CronCreatorAuthorityGrant } from "./cron-creator-authority-grant.types.js";

/** Set by MCP authentication; caller-token conversation headers cannot select a binding. */
export type McpCurrentConversationOrigin = "run-bound-grant" | "server-session" | "caller-token";

export type McpLoopbackRequestContext = {
  /** Host-captured tool-policy identity; never supplied by MCP clients. */
  requester?: PluginHookToolRequesterContext;
  /** Host-captured requester facts; child MCP input cannot supply or replace them. */
  requesterOrigin?: RequesterOrigin;
  operatorProfileId?: string;
  conversationId?: string | null;
  chatType?: ChatType;
  /** Recorded requester boundary captured by the host; never read from request headers. */
  sessionPermissionPolicy?: PreparedSessionPermissionPolicy;
  /** Host-prepared channel policy; never sourced from MCP request headers. */
  conversationToolPolicy?: GroupToolPolicyConfig;
  /** Host-verified completion context; never read from MCP request headers. */
  trustedInternalHandoff?: Omit<TrustedSubagentCompletionHandoff, "settleBatch">;
  inputProvenance?: InputProvenance;
  /** Factory metadata only; never a requester-policy input. */
  recordedInputProvenance?: InputProvenance;
  sessionKey: string;
  runtimePolicySessionKey?: string;
  /** Agent whose execution policy applies when it differs from the durable session owner. */
  runtimePolicyAgentId?: string;
  agentId?: string;
  sessionId?: string;
  runId?: string;
  /** Server-selected roots for mediated coding tools in this CLI run. */
  workspaceDir?: string;
  cwd?: string;
  modelProvider?: string;
  modelId?: string;
  webSearchModelSelection?: import("../plugins/web-provider-types.js").WebSearchProviderToolExecutionContext["modelSelection"];
  /** Prepared current-turn identity supplied only by the Gateway-launched run owner. */
  requesterModel?: ProviderModelRef;
  modelHasVision?: boolean;
  messageProvider?: string;
  clientCaps?: string[];
  gatewayUiCommandTarget?: import("./ui-command-target.types.js").GatewayUiCommandTarget;
  /** Host-selected pinned authoring capability; never sourced from MCP request headers. */
  pinnedWidgetAuthoring?: boolean;
  currentChannelId?: string;
  currentThreadTs?: string;
  currentMessageId?: string;
  currentConversationOrigin?: McpCurrentConversationOrigin;
  replyToMode?: "off" | "first" | "all" | "batched";
  currentInboundAudio?: boolean;
  accountId?: string;
  inboundEventKind?: InboundEventKind;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  /** Immutable completion-only authority; never sourced from MCP request headers. */
  sourceReplyOnly?: boolean;
  taskSuggestionDeliveryMode?: TaskSuggestionDeliveryMode;
  requireExplicitMessageTarget?: boolean;
  /**
   * Per-run allowlist of gateway tool names for this grant. When set, the
   * loopback surface lists and executes only these tools; CLI-side flags such
   * as `--allowedTools` are advisory under bypass permission modes, so the
   * grant is where restricted one-shot runs (e.g. active-memory recall) get
   * hard enforcement. Unset keeps the full session-scoped surface.
   */
  toolsAllow?: string[];
  /** Host-minted search exclusion; independent of coding-tool authority in toolsAllow. */
  webSearchDisabled?: true;
  /** Host-bound tool scope, such as a phone consult's active call; never read from headers. */
  toolBindings?: Readonly<Record<string, unknown>>;
  /** Canonical observed native authority; null awaits this turn's initialization. */
  nativeCronCreatorToolAllowlist?: string[] | null;
  /**
   * Host-minted for native control operations (manual compaction, session forks): the grant
   * lists the session's tools so the request prefix matches its turns, but only these run.
   */
  toolExecutionAllow?: string[];
  /**
   * Attempt-local authority to start or redirect delegated work, stamped into
   * the grant so a fallback completion-report turn running on a CLI backend
   * gets the same gate as an embedded attempt. The loopback surface enforces
   * it on both tools/list and tools/call, so CLI-side advisory flags cannot
   * reopen it. Unset keeps the full delegation surface.
   */
  delegationCapability?: DelegationCapability;
  scheduledToolPolicy?: ScheduledToolPolicyContext;
  /** Host-owned creator origin; child MCP request fields cannot widen it. */
  cronCreatorCallerOrigin?: CronScheduledToolCallerOrigin;
  senderIsOwner: boolean;
  /** Host-verified Git credit only; never sourced from MCP headers or used as authority. */
  gitContributorProfileId?: string;
  /** Capability minted only for Gateway-launched CLI backends. */
  nodeExecAllowed?: boolean;
  execSession?: ExecSessionDefaults;
  sessionProjectMoveEligible?: boolean;
  execOverrides?: ExecPolicyOverrides & { mode?: ExecMode };
  bashElevated?: ExecElevatedDefaults;
  trigger?: string;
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
  /** Opaque bearer presented as `Authorization: Bearer <token>`. */
  readonly token: string;
  /** The openclaw session this grant is bound to; tool scope is resolved for this key. */
  readonly sessionKey: string;
  /** Explicit agent owner for canonical global sessions, whose key cannot encode one. */
  readonly agentId?: string;
  /** Absolute expiry (ms epoch). */
  readonly expiresAtMs: number;
  /** Absolute mint time (ms epoch). */
  readonly issuedAtMs: number;
}

interface McpLoopbackClientGrant {
  /** Opaque bearer presented as `Authorization: Bearer <token>`. */
  readonly token: string;
  /** Gateway-selected request context; child-process headers cannot widen it. */
  readonly context: McpLoopbackRequestContext;
}

type McpLoopbackToolAuth = {
  agentDir?: string;
  store: AuthProfileStore;
};

type McpLoopbackClientGrantOwner = { bearerToken: string };

// The minted turn keeps its identity when a warm process keeps the bearer.
const mintedClientGrantOwners = new WeakMap<McpLoopbackClientGrant, McpLoopbackClientGrantOwner>();

type StoredMcpLoopbackClientGrant = McpLoopbackClientGrant & {
  owner: McpLoopbackClientGrantOwner;
  runtimeOwnerToken: string;
  /** Prepared execution configuration, retained only in the host-owned grant. */
  toolPolicyConfig: OpenClawConfig;
  /** Originating turn policy, independent of the bridge-only executable catalog. */
  sessionEventSourcePolicy?: SessionEventSourcePolicy;
  /** Exact host admission retained outside the child-visible request context. */
  admittedRunContext?: AdmittedRunContext;
  /** Live reply participants remain host-owned across CLI fallback and HTTP callbacks. */
  personalToolParticipants?: ReplyTurnParticipants;
  /** Minting request process custody, retained only in the host. */
  withExecRequestTurn?: <T>(run: () => Promise<T>) => Promise<T>;
  /** The minting run's Gateway request scope; the process-owned listener has none of its own. */
  requestScope?: PluginRuntimeGatewayRequestScope;
  /** Trusted source-turn authority retained only by the host. */
  messageActionTurnCapability?: string;
  /** Host-minted memory audience for the admitted CLI turn; its owner releases it at run end. */
  memoryAudience?: MemoryAudience;
  /** Original native creator scope, kept outside all child-visible context. */
  cronRequesterGrantIssuer?: (
    authority: AgentRunDelegatedAuthority,
    signal?: AbortSignal,
    isCurrent?: () => boolean,
  ) => CronCreatorAuthorityGrant;
  /** Exact Cron management scope for construction after native CLI admission. */
  withCronManagementToolConstruction?: <T>(run: () => T) => T;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  /** Original CLI policy, rebound only to this stored row's exact lifetime. */
  bindQuestionAnswerAuthority?: (assertActive: () => void) => PreparedQuestionAnswerAuthority;
  skillLibraryAuthoring?: SkillLibraryAuthoringCapability;
  skillsSnapshot?: SkillSnapshot;
  /** Configured MCP tools owned by the minting CLI run; disposed with that run. */
  bundledTools?: readonly AnyAgentTool[];
  activeCaptureKey?: string;
  /** The local user entry committed for this execution attempt. */
  userTurnEntryId?: string;
  /** Effective attempt authority, including plugin-owned timeout and cancellation. */
  assertCaptureCurrent?: () => void;
  toolAuth?: McpLoopbackToolAuth;
};

type McpLoopbackClientGrantRevocation = {
  token: string;
  runtimeOwnerToken: string;
};

const clientGrantRevocationListeners = new Set<(event: McpLoopbackClientGrantRevocation) => void>();

function notifyMcpLoopbackClientGrantRevoked(event: McpLoopbackClientGrantRevocation): void {
  for (const listener of clientGrantRevocationListeners) {
    listener(event);
  }
}

const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1h
const MAX_TTL_MS = 12 * 60 * 60 * 1000;

const grantsByToken = resolveGlobalMap<string, McpAttachGrant>(
  Symbol.for("openclaw.mcpAttachGrants"),
  "close-and-restart",
);
const clientGrantsByToken = resolveGlobalMap<string, StoredMcpLoopbackClientGrant>(
  Symbol.for("openclaw.mcpLoopbackClientGrants"),
  "close-and-restart",
);

/**
 * Deferreds for requests waiting on a grant's `nativeCronCreatorToolAllowlist`
 * to resolve away from its `null` placeholder. Keyed by the same token used in
 * `clientGrantsByToken`, so a grant that is transferred, deactivated, or
 * revoked can find (and settle) its own waiter rather than leaking one.
 */
const nativeToolAllowlistWaitersByToken = resolveGlobalMap<string, Deferred>(
  Symbol.for("openclaw.mcpNativeToolAllowlistWaiters"),
  "close-and-restart",
);

/** Settles and removes a token's pending native-allowlist waiter, if any. */
function settleNativeToolAllowlistWaiter(token: string): void {
  const waiter = nativeToolAllowlistWaitersByToken.get(token);
  if (!waiter) {
    return;
  }
  nativeToolAllowlistWaitersByToken.delete(token);
  waiter.resolve();
}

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
  // Mint sweeps stale entries so abandoned grants do not accumulate.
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

/** Revokes every attach grant minted for one session. Returns the count removed. */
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
    | "assertCaptureCurrent"
    | "toolPolicyConfig"
    | "withExecRequestTurn"
    | "skillsSnapshot"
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
    admittedRunContext: params.admittedRunContext,
    personalToolParticipants: params.personalToolParticipants,
    requestScope: getPluginRuntimeGatewayRequestScope(),
    withExecRequestTurn: bindExecRequestTurn(params.context),
    messageActionTurnCapability: params.messageActionTurnCapability || undefined,
    memoryAudience: params.memoryAudience,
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
  // Cached tools capture a row's authority even when token and capture strings stay unchanged.
  notifyMcpLoopbackClientGrantRevoked({
    token: grant.token,
    runtimeOwnerToken: grant.runtimeOwnerToken,
  });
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
  // Caller assertions can revoke or replace the row while checking their own owner.
  return (
    getAdmittedRunDelegatedAuthority(grant.admittedRunContext) === authority &&
    !grant.abortSignal?.aborted &&
    clientGrantsByToken.get(grant.token) === grant
  );
}

/** Attaches the exact late CLI admission before the grant can execute tools. */
export function bindMcpLoopbackClientGrantAdmission(params: {
  token: string;
  runtimeOwnerToken: string;
  admittedRunContext: AdmittedRunContext;
  skillsSnapshot?: SkillSnapshot;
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
  });
  return true;
}

/** Bind the active execution attempt's capture before its child process starts. */
export function activateMcpLoopbackClientGrantCapture(params: {
  token: string;
  runtimeOwnerToken: string;
  captureKey: string;
  userTurnEntryId?: string;
  assertCurrent?: () => void;
}): false | { captureNativeToolAuthority: (toolNames: readonly string[] | null) => boolean } {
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
    userTurnEntryId: params.userTurnEntryId,
    assertCaptureCurrent: params.assertCurrent,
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
  return {
    captureNativeToolAuthority: (toolNames) => {
      // The closure owns this exact activation, including across warm-process turns.
      // Rebinding, deactivation, or admission closure fences retained observers.
      if (
        !authority ||
        !admission ||
        !isMcpLoopbackClientGrantCurrent(activeGrant, authority) ||
        activeGrant.context.nativeCronCreatorToolAllowlist === undefined
      ) {
        return false;
      }
      const resolvedAllowlist = toolNames === null ? null : [...toolNames];
      activeGrant = {
        ...activeGrant,
        context: {
          ...activeGrant.context,
          nativeCronCreatorToolAllowlist: resolvedAllowlist,
        },
      };
      // Discovery can precede native initialization; discard its earlier cap snapshot.
      replaceMcpLoopbackClientGrant(activeGrant);
      if (resolvedAllowlist !== null) {
        // A real (possibly empty) allowlist landed. Wake anything waiting on
        // this token so it re-reads the live grant instead of the null
        // snapshot it started with. A caller that merely re-armed the null
        // placeholder (toolNames === null, used as a liveness probe above)
        // must not wake waiters — there is nothing new to observe yet.
        settleNativeToolAllowlistWaiter(params.token);
      }
      return true;
    },
  };
}

/** Release only the attempt that still owns this grant's active capture. */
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
    userTurnEntryId: _userTurnEntryId,
    assertCaptureCurrent: _assertCaptureCurrent,
    ...inactiveGrant
  } = grant;
  replaceMcpLoopbackClientGrant(inactiveGrant);
  // This capture attempt is over; no further captureNativeToolAuthority call
  // will land for it. Wake anything still waiting on it now rather than
  // stranding it until its own timeout — a re-activation later lazily creates
  // a fresh waiter under the same token if a new request needs one.
  settleNativeToolAllowlistWaiter(params.token);
  return true;
}

/** Move one prepared turn onto the bearer already held by a warm CLI child. */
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
  // The child cannot replace its bearer after launch. Turn cleanup may already
  // have revoked that bearer, so recreate it only from this fresh admitted grant.
  // An existing bearer owned by another runtime is never replaceable.
  const {
    activeCaptureKey: _activeCaptureKey,
    assertCaptureCurrent: _assertCaptureCurrent,
    ...inactiveSource
  } = source;
  clientGrantsByToken.set(params.targetToken, {
    ...inactiveSource,
    token: params.targetToken,
  });
  clientGrantsByToken.delete(params.sourceToken);
  source.owner.bearerToken = params.targetToken;
  // A request may be waiting on the source token for a native capture that
  // will now land under the target token instead. Move the waiter so it still
  // gets woken; if the target already has its own waiter (e.g. a second
  // request arrived after the transfer), settle the source one immediately
  // rather than leave it stranded on a token that no longer receives captures.
  const migratedWaiter = nativeToolAllowlistWaitersByToken.get(params.sourceToken);
  if (migratedWaiter) {
    nativeToolAllowlistWaitersByToken.delete(params.sourceToken);
    if (nativeToolAllowlistWaitersByToken.has(params.targetToken)) {
      migratedWaiter.resolve();
    } else {
      nativeToolAllowlistWaitersByToken.set(params.targetToken, migratedWaiter);
    }
  }
  // Both tokens may own cached server projections. Evict them only after the
  // map swap so a request can observe either the old grant or the new grant,
  // never a partially updated authority.
  notifyMcpLoopbackClientGrantRevoked({
    token: params.targetToken,
    runtimeOwnerToken: params.runtimeOwnerToken,
  });
  notifyMcpLoopbackClientGrantRevoked({
    token: params.sourceToken,
    runtimeOwnerToken: params.runtimeOwnerToken,
  });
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
      userTurnEntryId?: string;
      sessionEventSourcePolicy?: SessionEventSourcePolicy;
      admittedRunContext: AdmittedRunContext;
      personalToolParticipants?: ReplyTurnParticipants;
      requestScope?: PluginRuntimeGatewayRequestScope;
      withExecRequestTurn?: <T>(run: () => Promise<T>) => Promise<T>;
      messageActionTurnCapability?: string;
      memoryAudience?: MemoryAudience;
      mintCronRequesterGrant?: (signal?: AbortSignal) => CronCreatorAuthorityGrant;
      abortSignal?: AbortSignal;
      withCronManagementToolConstruction?: <T>(run: () => T) => T;
      questionAnswerAuthority?: PreparedQuestionAnswerAuthority;
      skillLibraryAuthoring?: SkillLibraryAuthoringCapability;
      skillsSnapshot?: SkillSnapshot;
      bundledTools?: readonly AnyAgentTool[];
      isCurrent: () => boolean;
      toolAuth?: McpLoopbackToolAuth;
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
    !grant.activeCaptureKey ||
    grant.activeCaptureKey !== captureKey
  ) {
    return undefined;
  }
  // Every bind, capture change, and transfer replaces the row, fencing even same-reference reuse.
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
  // Cached tools and OAuth refreshes must share the prepared store for this
  // grant; cloning on each request would discard refreshed credentials.
  return {
    context: structuredClone(grant.context),
    toolPolicyConfig: grant.toolPolicyConfig,
    captureKey: grant.activeCaptureKey,
    userTurnEntryId: grant.userTurnEntryId,
    sessionEventSourcePolicy: grant.sessionEventSourcePolicy,
    admittedRunContext,
    personalToolParticipants: grant.personalToolParticipants,
    requestScope: grant.requestScope,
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
    ...(grant.bundledTools ? { bundledTools: grant.bundledTools } : {}),
    isCurrent,

    ...(grant.toolAuth ? { toolAuth: grant.toolAuth } : {}),
  };
}

/**
 * Waits, bounded by `timeoutMs`, for a grant's native-tool allowlist to
 * resolve away from its initial `null` placeholder (set while a native CLI
 * backend's tool-capture handshake is still in flight; see
 * `activateMcpLoopbackClientGrantCapture`). Returns as soon as any of these
 * happens, whichever is first:
 *   - `captureNativeToolAuthority` lands a real (possibly empty) allowlist;
 *   - the grant is revoked, deactivated, or transferred away with no capture;
 *   - `timeoutMs` elapses with nothing resolved.
 * This function intentionally returns no value. Callers must re-resolve the
 * grant afterward via `resolveMcpLoopbackClientGrant`
 * — returning a value here would invite exactly the stale-snapshot bug this
 * primitive exists to avoid.
 */
export async function waitForMcpLoopbackClientGrantNativeToolAllowlist(params: {
  token: string;
  timeoutMs: number;
}): Promise<void> {
  const grant = clientGrantsByToken.get(params.token);
  if (!grant || grant.context.nativeCronCreatorToolAllowlist !== null) {
    // No grant to wait on, or it never gated on this field (non-native
    // backend), or it already resolved before we got here. Nothing to wait for.
    return;
  }
  let waiter = nativeToolAllowlistWaitersByToken.get(params.token);
  if (!waiter) {
    waiter = createDeferredCore();
    nativeToolAllowlistWaitersByToken.set(params.token, waiter);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, params.timeoutMs);
  });
  try {
    await Promise.race([waiter.promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Registers cleanup tied to the exact lifetime of loopback client grants. */
export function registerMcpLoopbackClientGrantRevocationListener(
  listener: (event: McpLoopbackClientGrantRevocation) => void,
): () => void {
  clientGrantRevocationListeners.add(listener);
  return () => clientGrantRevocationListeners.delete(listener);
}

/** Revoke only this minted turn, including after transfer to a warm process. */
export function revokeMintedMcpLoopbackClientGrant(grant: McpLoopbackClientGrant): boolean {
  const owner = mintedClientGrantOwners.get(grant);
  // A delayed predecessor cleanup must never revoke the next turn on the same bearer.
  if (!owner || clientGrantsByToken.get(owner.bearerToken)?.owner !== owner) {
    return false;
  }
  return revokeMcpLoopbackClientGrant(owner.bearerToken);
}

export function revokeMcpLoopbackClientGrant(token: string): boolean {
  const grant = clientGrantsByToken.get(token);
  if (!grant || !clientGrantsByToken.delete(token)) {
    return false;
  }
  // Revocation must also release server-owned projections whose closures retain
  // this grant's prepared credentials.
  notifyMcpLoopbackClientGrantRevoked({ token, runtimeOwnerToken: grant.runtimeOwnerToken });
  // The grant is gone; no capture will ever land for it. Wake anything still
  // waiting on its native-tool allowlist instead of leaving it pending until
  // its own bounded timeout.
  settleNativeToolAllowlistWaiter(token);
  return true;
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
