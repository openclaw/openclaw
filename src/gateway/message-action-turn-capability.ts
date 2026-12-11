import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ScheduledToolPolicyContext } from "../agents/scheduled-tool-policy.js";
import type { DiscordReadAccountFor } from "../channels/scheduled-discord-read.js";
import type { InternalChannelThreadingToolContext } from "../channels/threading-tool-context-internal.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  readUserTurnPromptReactionSource,
  getUserTurnTranscriptAdmissionOwner,
  type CurrentPromptReaction,
  type UserTurnPromptReactionSource,
} from "../sessions/user-turn-transcript-admission.js";
import type { UserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.types.js";
import {
  isDeliverableMessageChannel,
  normalizeMessageChannel,
} from "../utils/message-channel-normalize.js";
import type { CronAuthenticatedChannelRequester } from "./cron-creator-authority-grant.types.js";

const DEFAULT_TTL_MS = 15 * 60_000;
const MAX_TTL_MS = 24 * 60 * 60_000;
const MAX_ACTIVE_CAPABILITIES = 4096;
const RUN_LIFETIME_EXPIRES_AT_MS = Number.MAX_SAFE_INTEGER;
const CAPABILITY_COMPLETION_GRACE_MS = 60_000;

/** Host-only scheduled grant; never serialized or passed to channel plugins. */
type ScheduledMessageActionAuthority = {
  policy: ScheduledToolPolicyContext;
  discordReadAccountFor?: DiscordReadAccountFor;
  assertCurrent: SessionSourceAssertion;
  assertSourceCurrent?: SessionSourceAssertion;
  channelRequester?: CronAuthenticatedChannelRequester;
};

/** Host-only delivery restriction; carries no channel, requester, or source privilege. */
type MessageActionDeliveryAttempt = {
  beforeAttempt: () => Promise<void>;
  assertCurrent: SessionSourceAssertion;
};

type PromptReactionBinding = {
  source: UserTurnPromptReactionSource;
  recorder: UserTurnTranscriptRecorder;
  react: CurrentPromptReaction;
};

/** Private handoff from authenticated dashboard admission to the exact reply run. */
export type DashboardMessageReadAdmission = Readonly<{
  agentId: string;
  runId: string;
  sessionKey: string;
  sessionId?: string;
  prepare?: () => Promise<void>;
  assertCurrent: () => void;
}>;

export type MessageActionAuthorization = {
  /** Native source redeemed only for provider-authorized reads. */
  channelReadSource?: Required<
    Pick<
      AgentRuntimeMessageActionContextBase,
      "requesterAccountId" | "requesterSenderId" | "toolContext"
    >
  >;
  requesterAccountId?: string;
  requesterSenderId?: string;
  toolContext?: InternalChannelThreadingToolContext;
  /** @internal Redeemed from the process-local turn capability. */
  scheduled?: ScheduledMessageActionAuthority;
  /** @internal Restricts writes independently of scheduled authorization. */
  deliveryAttempt?: MessageActionDeliveryAttempt;
  /** @internal Redeemed only by the host; never serialized or passed to plugins. */
  assertDashboardReadCurrent?: () => void;
};

type MessageActionRequesterIdentity = {
  requesterAccountId?: string;
  requesterSenderId?: string;
  requesterSenderName?: string;
  requesterSenderUsername?: string;
  requesterSenderE164?: string;
};

type AgentRuntimeMessageActionContextBase = MessageActionRequesterIdentity & {
  expiresAtMs: number;
  /** Process-local owner reference revalidated before privileged Gateway use. */
  turnCapability?: string;
  sessionId?: string;
  /** Durable session entry that owns restart-recovery receipt state. */
  sourceReplySessionKey?: string;
  toolContext?: InternalChannelThreadingToolContext;
};

export type AgentRuntimeMessageActionContext = AgentRuntimeMessageActionContextBase &
  (
    | {
        sourceReplyFinal: true;
        sourceReplyToolCallId: string;
      }
    | {
        sourceReplyFinal?: false;
        sourceReplyToolCallId?: string;
      }
  );

export function selectMessageActionRequesterIdentity(
  context: MessageActionRequesterIdentity | undefined,
): MessageActionRequesterIdentity {
  return {
    requesterAccountId: context?.requesterAccountId,
    requesterSenderId: context?.requesterSenderId,
    requesterSenderName: context?.requesterSenderName,
    requesterSenderUsername: context?.requesterSenderUsername,
    requesterSenderE164: context?.requesterSenderE164,
  };
}

type MessageActionTurnCapability = AgentRuntimeMessageActionContext & {
  agentId: string;
  runId: string;
  sessionKey: string;
  abortSignal?: AbortSignal;
  currentPromptReaction?: CurrentPromptReaction;
  promptReactionBinding?: PromptReactionBinding;
} & MessageActionAuthorization;

const capabilitiesByToken = new Map<string, MessageActionTurnCapability>();
type RetiredReason = "expired" | "revoked";
export type MessageActionTurnInactiveReason = RetiredReason | "missing" | "identity mismatch";
const retiredByToken = new Map<string, RetiredReason>();

function retireCapability(token: string, reason: RetiredReason): boolean {
  if (!capabilitiesByToken.delete(token)) {
    return false;
  }
  retiredByToken.set(token, reason);
  pruneMapToMaxSize(retiredByToken, MAX_ACTIVE_CAPABILITIES);
  return true;
}

function retirementReason(
  capability: MessageActionTurnCapability,
  nowMs: number,
): RetiredReason | undefined {
  return capability.abortSignal?.aborted
    ? "revoked"
    : nowMs >= capability.expiresAtMs
      ? "expired"
      : undefined;
}

export function inactiveMessageActionTurnError(reason: MessageActionTurnInactiveReason): Error {
  return new Error(`message action turn capability is no longer active (${reason})`);
}

const invocationConfig = new AsyncLocalStorage<{
  token: string;
  resolve: () => OpenClawConfig;
}>();

/** Bound local requests retain one admitted invocation's resolved configuration. */
export function withMessageActionInvocationConfig<T>(
  token: string | undefined,
  resolve: (() => OpenClawConfig) | undefined,
  run: () => T,
): T {
  return token && resolve ? invocationConfig.run({ token, resolve }, run) : run();
}

export function readMessageActionInvocationConfig(
  token: string | undefined,
): OpenClawConfig | undefined {
  const invocation = invocationConfig.getStore();
  return token && invocation?.token === token ? invocation.resolve() : undefined;
}

export function isTrustedMessageActionTurnIngress(provider: string | null | undefined): boolean {
  const normalized = normalizeMessageChannel(provider);
  return normalized !== undefined && isDeliverableMessageChannel(normalized);
}

function resolveTtlMs(value: number | undefined): number {
  if (!Number.isFinite(value) || value === undefined || value <= 0) {
    return DEFAULT_TTL_MS;
  }
  return Math.min(Math.trunc(value), MAX_TTL_MS);
}

/** Mirrors agent timeout semantics while leaving unlimited runs to explicit revocation. */
export function resolveMessageActionTurnCapabilityLifetime(
  timeoutMs: number,
): { expiresWithRun: true } | { ttlMs: number } {
  return Number.isFinite(timeoutMs) && timeoutMs > 0
    ? { ttlMs: timeoutMs + CAPABILITY_COMPLETION_GRACE_MS }
    : { expiresWithRun: true };
}

function copyToolContext(
  context: InternalChannelThreadingToolContext | undefined,
): InternalChannelThreadingToolContext | undefined {
  if (!context) {
    return undefined;
  }
  return {
    currentChannelId: normalizeOptionalString(context.currentChannelId),
    currentChatType: context.currentChatType,
    currentMessagingTarget: normalizeOptionalString(context.currentMessagingTarget),
    currentGraphChannelId: normalizeOptionalString(context.currentGraphChannelId),
    currentChannelProvider: context.currentChannelProvider,
    currentThreadTs: normalizeOptionalString(context.currentThreadTs),
    currentMessageId: context.currentMessageId,
    currentSourceTurnId: normalizeOptionalString(context.currentSourceTurnId),
    replyToMode: context.replyToMode,
    // Reply-to-first state is intentionally shared across actions in one turn.
    // Preserve only this trusted process-local mutable reference.
    hasRepliedRef: context.hasRepliedRef,
    sameChannelThreadRequired: context.sameChannelThreadRequired,
    skipCrossContextDecoration: context.skipCrossContextDecoration,
  };
}

function sweepInactiveMessageActionTurnCapabilities(nowMs: number): void {
  for (const [token, capability] of capabilitiesByToken) {
    const reason = retirementReason(capability, nowMs);
    if (reason) {
      retireCapability(token, reason);
    }
  }
}

type MessageActionTurnInput = {
  agentId: string;
  runId: string;
  sessionKey: string;
  sourceReplySessionKey?: string;
  sessionId?: string;
  promptReactionSource?: {
    source: UserTurnPromptReactionSource;
    recorder: UserTurnTranscriptRecorder;
  };
  abortSignal?: AbortSignal;
  expiresWithRun?: boolean;
  ttlMs?: number;
  nowMs?: number;
} & MessageActionAuthorization &
  MessageActionRequesterIdentity;

/**
 * Mint an opaque capability from admitted channel/dashboard input or a live cron occurrence.
 * Unattested Gateway agent requests never receive this token.
 */
export function mintMessageActionTurnCapability(params: MessageActionTurnInput): string {
  const agentId = normalizeAgentId(params.agentId);
  const runId = params.runId.trim();
  const sessionKey = params.sessionKey.trim();
  if (!agentId || !runId || !sessionKey) {
    throw new Error("message action turn capability requires agent, run, and session identity");
  }
  const nowMs = params.nowMs ?? Date.now();
  sweepInactiveMessageActionTurnCapabilities(nowMs);
  params.abortSignal?.throwIfAborted();
  if (capabilitiesByToken.size >= MAX_ACTIVE_CAPABILITIES) {
    throw new Error("message action turn capability registry is full");
  }
  const token = randomBytes(32).toString("base64url");
  const capability: MessageActionTurnCapability = {
    abortSignal: params.abortSignal,
    channelReadSource: params.channelReadSource,
    agentId,
    runId,
    sessionKey,
    expiresAtMs: params.expiresWithRun
      ? RUN_LIFETIME_EXPIRES_AT_MS
      : nowMs + resolveTtlMs(params.ttlMs),
    sessionId: normalizeOptionalString(params.sessionId),
    sourceReplySessionKey: normalizeOptionalString(params.sourceReplySessionKey),
    requesterAccountId: normalizeOptionalString(params.requesterAccountId),
    requesterSenderId: normalizeOptionalString(params.requesterSenderId),
    requesterSenderName: normalizeOptionalString(params.requesterSenderName),
    requesterSenderUsername: normalizeOptionalString(params.requesterSenderUsername),
    requesterSenderE164: normalizeOptionalString(params.requesterSenderE164),
    toolContext: copyToolContext(params.toolContext),
  };
  const assertActive = () => {
    const reason =
      capabilitiesByToken.get(token) === capability
        ? retirementReason(capability, Date.now())
        : (retiredByToken.get(token) ?? "missing");
    if (reason) {
      throw inactiveMessageActionTurnError(reason);
    }
  };
  const scheduled = params.scheduled;
  if (scheduled) {
    const assertSourceCurrent = scheduled.assertSourceCurrent;
    capability.scheduled = {
      policy: structuredClone(scheduled.policy),
      discordReadAccountFor: scheduled.discordReadAccountFor,
      ...(scheduled.channelRequester
        ? { channelRequester: structuredClone(scheduled.channelRequester) }
        : {}),
      assertCurrent: composeSessionSourceAssertion([scheduled.assertCurrent], (assertSource) => {
        assertActive();
        assertSource();
      }),
      ...(assertSourceCurrent
        ? {
            assertSourceCurrent: composeSessionSourceAssertion(
              [assertSourceCurrent],
              (assertSource) => {
                assertActive();
                assertSource();
              },
            ),
          }
        : {}),
    };
  }
  const deliveryAttempt = params.deliveryAttempt;
  if (deliveryAttempt) {
    capability.deliveryAttempt = {
      assertCurrent: composeSessionSourceAssertion(
        [deliveryAttempt.assertCurrent],
        (assertSource) => {
          assertActive();
          assertSource();
        },
      ),
      beforeAttempt: async () => {
        assertActive();
        deliveryAttempt.assertCurrent();
        await deliveryAttempt.beforeAttempt();
        assertActive();
        deliveryAttempt.assertCurrent();
      },
    };
  }
  const assertDashboardReadCurrent = params.assertDashboardReadCurrent;
  if (assertDashboardReadCurrent) {
    capability.assertDashboardReadCurrent = () => {
      assertActive();
      assertDashboardReadCurrent();
    };
  }
  const promptSource = params.promptReactionSource;
  if (
    promptSource &&
    promptSource.source.agentId === agentId &&
    promptSource.source.sessionKey === sessionKey &&
    readUserTurnPromptReactionSource(promptSource.recorder) === promptSource.source
  ) {
    capability.promptReactionBinding = {
      ...promptSource,
      react: promptSource.source.createReaction(promptSource.recorder),
    };
    capability.currentPromptReaction = (input) => {
      const binding = capability.promptReactionBinding;
      if (!binding) {
        throw new Error("Current prompt has no admitted WebChat reaction source.");
      }
      const assertCurrent = () => {
        assertActive();
        binding.source.assertCurrent();
        input.assertCurrent();
        if (capability.promptReactionBinding !== binding) {
          throw new Error("Current WebChat prompt changed before reaction mutation.");
        }
      };
      assertCurrent();
      return binding.react({ ...input, assertCurrent });
    };
  }
  capabilitiesByToken.set(token, capability);
  return token;
}

type MessageActionTurnCapabilityLookup = {
  token?: string;
  agentId: string;
  runId?: string;
  sessionKey: string;
  sessionId?: string;
  nowMs?: number;
};

function resolveStoredMessageActionTurnCapability(
  params: MessageActionTurnCapabilityLookup,
  onInactive?: (reason: MessageActionTurnInactiveReason) => void,
): MessageActionTurnCapability | undefined {
  const token = params.token?.trim();
  if (!token) {
    onInactive?.("missing");
    return undefined;
  }
  const capability = capabilitiesByToken.get(token);
  if (!capability) {
    onInactive?.(retiredByToken.get(token) ?? "missing");
    return undefined;
  }
  const reason = retirementReason(capability, params.nowMs ?? Date.now());
  if (reason) {
    retireCapability(token, reason);
    onInactive?.(reason);
    return undefined;
  }
  if (
    capability.agentId !== normalizeAgentId(params.agentId) ||
    capability.runId !== params.runId?.trim() ||
    capability.sessionKey !== params.sessionKey.trim() ||
    (capability.sessionId && capability.sessionId !== normalizeOptionalString(params.sessionId))
  ) {
    onInactive?.("identity mismatch");
    return undefined;
  }
  return capability;
}

/** Serializable context deliberately excludes host-only grants and their closures. */
export function resolveMessageActionTurnCapability(
  params: MessageActionTurnCapabilityLookup,
): AgentRuntimeMessageActionContext | undefined {
  const capability = resolveStoredMessageActionTurnCapability(params);
  if (!capability) {
    return undefined;
  }
  return copyMessageActionTurnContext(capability);
}

/** The caller's minted turn is still live; this checks no run authority. */
export function isMessageActionTurnCurrent(identity: {
  agentId: string;
  sessionKey: string;
  operationalRunInstance: { runId: string };
  messageActionContext?: AgentRuntimeMessageActionContext;
}): boolean {
  const messageActionContext = identity.messageActionContext;
  if (!messageActionContext) {
    return true;
  }
  if (!messageActionContext.turnCapability) {
    return false;
  }
  return Boolean(
    resolveMessageActionTurnCapability({
      token: messageActionContext.turnCapability,
      agentId: identity.agentId,
      runId: identity.operationalRunInstance.runId,
      sessionKey: identity.sessionKey,
      sessionId: messageActionContext.sessionId,
    }),
  );
}

function copyMessageActionTurnContext(
  capability: MessageActionTurnCapability,
): AgentRuntimeMessageActionContext {
  return {
    expiresAtMs: capability.expiresAtMs,
    sessionId: capability.sessionId,
    sourceReplySessionKey: capability.sourceReplySessionKey,
    ...selectMessageActionRequesterIdentity(capability),
    toolContext: copyToolContext(capability.toolContext),
  };
}

/** Redeems private authority only in the host that owns the opaque capability. */
export function resolveMessageActionTurnAuthorization(
  params: MessageActionTurnCapabilityLookup,
  onInactive?: (reason: MessageActionTurnInactiveReason) => void,
): (AgentRuntimeMessageActionContext & MessageActionAuthorization) | undefined {
  const capability = resolveStoredMessageActionTurnCapability(params, onInactive);
  return capability
    ? {
        ...copyMessageActionTurnContext(capability),
        channelReadSource: capability.channelReadSource,
        scheduled: capability.scheduled,
        deliveryAttempt: capability.deliveryAttempt,
        assertDashboardReadCurrent: capability.assertDashboardReadCurrent,
      }
    : undefined;
}

/** Publish only after the runtime has committed and consumed this exact user input. */
export function advanceMessageActionPrompt(params: {
  runId?: string;
  agentId?: string;
  sessionKey?: string;
  sessionId: string;
  recorder?: UserTurnTranscriptRecorder;
}): void {
  if (!params.runId || !params.agentId || !params.sessionKey) {
    return;
  }
  const source = readUserTurnPromptReactionSource(params.recorder);
  const receipt =
    params.recorder && getUserTurnTranscriptAdmissionOwner(params.recorder)?.receipt();
  for (const [token, capability] of capabilitiesByToken) {
    if (
      !capability.currentPromptReaction ||
      !resolveStoredMessageActionTurnCapability({
        token,
        agentId: params.agentId,
        runId: params.runId,
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
      })
    ) {
      continue;
    }
    // A new non-WebChat input must not leave the previous prompt target current.
    if (capability.promptReactionBinding?.recorder === params.recorder) {
      continue;
    }
    capability.promptReactionBinding =
      source &&
      params.recorder &&
      receipt &&
      receipt.sessionId === params.sessionId &&
      source.agentId === capability.agentId &&
      source.sessionKey === capability.sessionKey
        ? { source, recorder: params.recorder, react: source.createReaction(params.recorder) }
        : undefined;
  }
}

/** Current-prompt callbacks never enter channel authorization or serialized runtime context. */
export function resolveCurrentPromptReaction(
  params: MessageActionTurnCapabilityLookup,
): CurrentPromptReaction | undefined {
  return resolveStoredMessageActionTurnCapability(params)?.currentPromptReaction;
}

export function revokeMessageActionTurnCapability(token: string | undefined): boolean {
  return token ? retireCapability(token, "revoked") : false;
}
