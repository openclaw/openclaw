import crypto from "node:crypto";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  resolveInboundConversationResolution,
  resolveSpawnThreadBindingPlacement,
} from "../channels/conversation-resolution.js";
import {
  formatThreadBindingDisabledError,
  formatThreadBindingSpawnDisabledError,
  resolveThreadBindingSpawnPolicy,
} from "../channels/thread-bindings-policy.js";
import {
  DEFAULT_SUBAGENT_MAX_CHILDREN_PER_AGENT,
  DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH,
} from "../config/agent-limits.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  getSessionBindingService,
  listSessionBindingsBySessionAsync,
} from "../infra/outbound/session-binding-service.js";
import { resolveChildAdmission, type ChildAdmissionCap } from "./child-admission.js";
import { resolveSenderRestrictedSpawnError } from "./spawn-requester-policy.js";
import { countActiveRunsForSession } from "./subagents/registry/subagent-registry.js";
import { resolveSubagentCapabilities } from "./subagents/spawn/subagent-capabilities.js";
import { getSubagentDepthFromSessionStore } from "./subagents/spawn/subagent-depth.js";
import { resolveRequesterSpawnTargetPolicy } from "./subagents/spawn/subagent-target-policy.js";

type SpawnMode = "run" | "session";
type SpawnBackendKind = "subagent" | "acp";

export type PreparedSpawnThreadBinding = {
  channel: string;
  accountId: string;
  placement: "child";
  conversationId: string;
  parentConversationId?: string;
};

type SessionBindingService = Pick<
  ReturnType<typeof getSessionBindingService>,
  "getCapabilities"
> & {
  listBySession: typeof listSessionBindingsBySessionAsync;
};

export function resolveSpawnMode(params: {
  requestedMode?: SpawnMode;
  threadRequested: boolean;
}): SpawnMode {
  if (params.requestedMode === "run" || params.requestedMode === "session") {
    return params.requestedMode;
  }
  return params.threadRequested ? "session" : "run";
}

export function mintSpawnSessionKey(params: {
  targetAgentId: string;
  backend: SpawnBackendKind;
}): string {
  const kind = params.backend === "acp" ? "acp" : "subagent";
  return `agent:${params.targetAgentId}:${kind}:${crypto.randomUUID()}`;
}

export function resolveSpawnChannelAccountId(params: {
  cfg: OpenClawConfig;
  channel?: string;
  accountId?: string;
}): string | undefined {
  const channel = normalizeOptionalLowercaseString(params.channel);
  const explicitAccountId = normalizeOptionalString(params.accountId);
  if (explicitAccountId) {
    return explicitAccountId;
  }
  if (!channel) {
    return undefined;
  }
  const channels = params.cfg.channels as Record<string, { defaultAccount?: unknown } | undefined>;
  return normalizeOptionalString(channels?.[channel]?.defaultAccount) ?? "default";
}

async function resolveRequesterBoundConversationRef(params: {
  bindingService: SessionBindingService;
  requesterSessionKey?: string;
  channel: string;
  accountId: string;
  fallback?: { conversationId: string; parentConversationId?: string } | null;
}): Promise<{ conversationId: string; parentConversationId?: string } | null | undefined> {
  const requesterSessionKey = normalizeOptionalString(params.requesterSessionKey);
  if (!requesterSessionKey) {
    return undefined;
  }
  const activeBindings = (await params.bindingService.listBySession(requesterSessionKey)).filter(
    (record) =>
      record.status !== "ended" &&
      record.conversation.channel === params.channel &&
      (record.conversation.accountId ?? params.accountId) === params.accountId,
  );
  if (activeBindings.length === 0) {
    return undefined;
  }
  if (activeBindings.length > 1 && !params.fallback?.conversationId) {
    return null;
  }
  const matched =
    activeBindings.length === 1
      ? activeBindings
      : activeBindings.filter(
          (record) =>
            record.conversation.conversationId === params.fallback?.conversationId &&
            normalizeOptionalString(record.conversation.parentConversationId) ===
              normalizeOptionalString(params.fallback?.parentConversationId),
        );
  const conversation = matched.length === 1 ? matched[0]?.conversation : undefined;
  return conversation
    ? {
        conversationId: conversation.conversationId,
        ...(conversation.parentConversationId
          ? { parentConversationId: conversation.parentConversationId }
          : {}),
      }
    : activeBindings.length === 1
      ? undefined
      : null;
}

function buildThreadBindingUnavailableError(kind: SpawnBackendKind, mode: SpawnMode): string {
  if (kind === "acp") {
    return "thread=true for ACP sessions requires a channel context.";
  }
  if (mode === "session") {
    return (
      'sessions_spawn(mode="session") is only available on channels that open a separate thread for the worker (e.g. Discord or Matrix threads). ' +
      "This request is not running on a channel that can bind a subagent thread. " +
      'Use mode="run" for one-shot subagent work.'
    );
  }
  return (
    "thread=true is only available on channels that open a separate thread for the worker (e.g. Discord or Matrix threads). " +
    "This request is not running on a channel that can bind a subagent thread. " +
    "Retry without thread=true, or re-run sessions_spawn from a channel that supports threads."
  );
}

export async function prepareSpawnThreadBinding(params: {
  cfg: OpenClawConfig;
  kind: SpawnBackendKind;
  mode: SpawnMode;
  bindingService: SessionBindingService;
  requesterSessionKey?: string;
  channel?: string;
  accountId?: string;
  to?: string;
  threadId?: string | number;
  groupId?: string;
}): Promise<{ ok: true; binding: PreparedSpawnThreadBinding } | { ok: false; error: string }> {
  const channel = normalizeOptionalLowercaseString(params.channel);
  if (!channel) {
    return { ok: false, error: buildThreadBindingUnavailableError(params.kind, params.mode) };
  }
  const accountId = resolveSpawnChannelAccountId({
    cfg: params.cfg,
    channel,
    accountId: params.accountId,
  });
  const policy = resolveThreadBindingSpawnPolicy({
    cfg: params.cfg,
    channel,
    accountId,
    kind: params.kind,
  });
  if (!policy.enabled || !policy.spawnEnabled) {
    const formatError = policy.enabled
      ? formatThreadBindingSpawnDisabledError
      : formatThreadBindingDisabledError;
    return {
      ok: false,
      error: formatError({
        channel: policy.channel,
        accountId: policy.accountId,
        kind: params.kind,
      }),
    };
  }
  const capabilities = params.bindingService.getCapabilities({
    channel: policy.channel,
    accountId: policy.accountId,
  });
  if (!capabilities.adapterAvailable) {
    return {
      ok: false,
      error:
        params.kind === "acp"
          ? `Thread bindings are unavailable for ${policy.channel}.`
          : buildThreadBindingUnavailableError(params.kind, params.mode),
    };
  }
  const placement = resolveSpawnThreadBindingPlacement(policy.channel, capabilities.placements);
  if (placement !== "child") {
    return {
      ok: false,
      error:
        `thread=true on ${policy.channel} would bind this conversation to the worker instead of opening a separate thread. ` +
        'Retry without thread=true (mode="run"); the result is announced back here.',
    };
  }
  if (!capabilities.bindSupported || !capabilities.placements.includes(placement)) {
    return {
      ok: false,
      error: `Thread bindings do not support child placement for ${policy.channel}.`,
    };
  }
  const fallback = resolveInboundConversationResolution({
    cfg: params.cfg,
    channel: policy.channel,
    accountId: policy.accountId,
    to: params.to,
    threadId: params.threadId,
    groupId: params.groupId,
  });
  const requesterConversation =
    params.kind === "subagent"
      ? await resolveRequesterBoundConversationRef({
          bindingService: params.bindingService,
          requesterSessionKey: params.requesterSessionKey,
          channel: policy.channel,
          accountId: policy.accountId,
          fallback,
        })
      : undefined;
  if (requesterConversation === null) {
    return {
      ok: false,
      error: `Could not resolve a unique ${policy.channel} requester conversation for subagent thread spawn.`,
    };
  }
  const conversation = requesterConversation ?? fallback;
  if (!conversation?.conversationId) {
    return {
      ok: false,
      error: `Could not resolve a ${policy.channel} conversation for ${params.kind} thread spawn.`,
    };
  }
  return {
    ok: true,
    binding: {
      channel: policy.channel,
      accountId: policy.accountId,
      placement,
      conversationId: conversation.conversationId,
      ...(conversation.parentConversationId
        ? { parentConversationId: conversation.parentConversationId }
        : {}),
    },
  };
}

type SpawnAdmissionParams = {
  cfg: OpenClawConfig;
  inheritedToolPolicySource?: "sender";
  enabled?: boolean;
  collector?: {
    liveChildren: number;
    totalChildren: number;
    maxChildrenPerGroup: number;
    maxTotalPerGroup: number;
  };
  requesterSessionKey: string;
  requesterAgentId: string;
  targetAgentId: string;
  requestedAgentId?: string;
  configuredAgentIds: string[];
  additionalActiveChildren?: number;
  callerDepth?: number;
  countActiveRuns?: typeof countActiveRunsForSession;
};

type SpawnAdmissionResult =
  | {
      ok: true;
      maxSpawnDepth?: number;
      childSessionPatch?: {
        spawnDepth: number;
        subagentRole: "orchestrator" | "leaf" | null;
        subagentControlScope: "children" | "none";
      };
    }
  | { ok: false; governingCap?: ChildAdmissionCap; error: string };

export function resolveSpawnAdmission(params: SpawnAdmissionParams): SpawnAdmissionResult {
  const requesterPolicyError = resolveSenderRestrictedSpawnError(params);
  if (requesterPolicyError) {
    return { ok: false, error: requesterPolicyError };
  }
  if (params.enabled === false) {
    return { ok: true };
  }
  const callerDepth =
    params.callerDepth ??
    getSubagentDepthFromSessionStore(params.requesterSessionKey, {
      cfg: params.cfg,
      agentId: params.requesterAgentId,
    });
  const maxSpawnDepth = resolveMaxSpawnDepth(params.cfg);
  const childAdmission = resolveSpawnCapacity(params, callerDepth, maxSpawnDepth);
  if (!childAdmission.ok) {
    return childAdmission;
  }
  const targetPolicy = resolveRequesterSpawnTargetPolicy(params);
  if (!targetPolicy.ok) {
    return targetPolicy;
  }
  return {
    ok: true,
    maxSpawnDepth,
    childSessionPatch: resolveChildSessionPatch(params.cfg, callerDepth),
  };
}

function resolveMaxSpawnDepth(cfg: OpenClawConfig): number {
  return cfg.agents?.defaults?.subagents?.maxSpawnDepth ?? DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH;
}

/** Depth, role and control scope recorded on a child spawned by a caller at `callerDepth`. */
export function resolveChildSessionPatch(
  cfg: OpenClawConfig,
  callerDepth: number,
): NonNullable<Extract<SpawnAdmissionResult, { ok: true }>["childSessionPatch"]> {
  const capabilities = resolveSubagentCapabilities({
    depth: callerDepth + 1,
    maxSpawnDepth: resolveMaxSpawnDepth(cfg),
  });
  return {
    spawnDepth: capabilities.depth,
    subagentRole: capabilities.role === "main" ? null : capabilities.role,
    subagentControlScope: capabilities.controlScope,
  };
}

function resolveSpawnCapacity(
  params: SpawnAdmissionParams,
  callerDepth: number,
  maxSpawnDepth: number,
) {
  const collector = params.collector;
  // Build each mode's params in its own branch so collector counts can never
  // pair with the announce cap (or vice versa) through fallback chaining.
  return collector
    ? resolveChildAdmission({
        callerDepth,
        maxSpawnDepth,
        collect: true,
        activeChildren: collector.liveChildren,
        maxActiveChildren: collector.maxChildrenPerGroup,
        totalChildren: collector.totalChildren,
        maxTotalChildren: collector.maxTotalPerGroup,
      })
    : resolveChildAdmission({
        callerDepth,
        maxSpawnDepth,
        collect: false,
        activeChildren:
          (params.countActiveRuns ?? countActiveRunsForSession)(params.requesterSessionKey, {
            collect: false,
            requesterAgentId: params.requesterAgentId,
          }) + (params.additionalActiveChildren ?? 0),
        maxActiveChildren:
          params.cfg.agents?.defaults?.subagents?.maxChildrenPerAgent ??
          DEFAULT_SUBAGENT_MAX_CHILDREN_PER_AGENT,
      });
}

/** Retain admitted policy while pending launches refresh only live capacity. */
export function createSpawnAdmission(
  params: Omit<SpawnAdmissionParams, "collector" | "additionalActiveChildren"> & {
    readCollector?: () => SpawnAdmissionParams["collector"];
    countAdditionalActiveChildren?: (pendingChildSessionKeys?: ReadonlySet<string>) => number;
  },
) {
  let admitted: Extract<SpawnAdmissionResult, { ok: true }> | undefined;
  return (
    pendingChildren = 0,
    pendingChildSessionKeys?: ReadonlySet<string>,
  ): SpawnAdmissionResult => {
    const current = {
      ...params,
      collector: params.readCollector?.(),
      additionalActiveChildren:
        pendingChildren + (params.countAdditionalActiveChildren?.(pendingChildSessionKeys) ?? 0),
    };
    if (!admitted) {
      const result = resolveSpawnAdmission(current);
      if (result.ok) {
        admitted = result;
      }
      return result;
    }
    if (!admitted.childSessionPatch || admitted.maxSpawnDepth === undefined) {
      return admitted;
    }
    const capacity = resolveSpawnCapacity(
      current,
      admitted.childSessionPatch.spawnDepth - 1,
      admitted.maxSpawnDepth,
    );
    return capacity.ok ? admitted : capacity;
  };
}

export function resolveSpawnSandboxError(
  params:
    | {
        backend: "acp";
        requesterSandboxed: boolean;
        sandbox: "inherit" | "require";
      }
    | {
        backend: "subagent";
        requesterSandboxed: boolean;
        childSandboxed: boolean;
        sandbox: "inherit" | "require";
      },
): string | undefined {
  if (params.backend === "acp") {
    if (params.requesterSandboxed) {
      return 'Sandboxed sessions cannot spawn ACP sessions because runtime="acp" runs on the host. Use runtime="subagent" from sandboxed sessions.';
    }
    return params.sandbox === "require"
      ? 'sessions_spawn sandbox="require" is unsupported for runtime="acp" because ACP sessions run outside the sandbox. Use runtime="subagent" or sandbox="inherit".'
      : undefined;
  }
  if (params.childSandboxed || (!params.requesterSandboxed && params.sandbox !== "require")) {
    return undefined;
  }
  return params.requesterSandboxed
    ? "Sandboxed sessions cannot spawn unsandboxed subagents. Set a sandboxed target agent or use the same agent runtime."
    : 'sessions_spawn sandbox="require" needs a sandboxed target runtime. Pick a sandboxed agentId or use sandbox="inherit".';
}
