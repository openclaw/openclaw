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
  /** @internal Records only provider-confirmed messages sent by this exact turn. */
  recordSessionOpeningDelivery?: (delivery: SessionOpeningDelivery) => void;
};

type SessionOpeningDelivery =
  | {
      kind: "root";
      channel: string;
      accountId: string;
      conversationSessionKey: string;
      messageId: string;
      parentSessionKey: string;
      parentSessionId: string;
      title: string;
    }
  | {
      kind: "reply";
      channel: string;
      accountId: string;
      conversationSessionKey: string;
      threadId: string;
    };

export type SessionOpeningReceipt = Readonly<{
  channel: string;
  accountId: string;
  conversationSessionKey: string;
  messageId: string;
  parentSessionKey: string;
  parentSessionId: string;
  title: string;
  firstReplyConfirmed: boolean;
}>;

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
  currentPromptReaction?: CurrentPromptReaction;
  promptReactionBinding?: PromptReactionBinding;
  sessionOpeningReceipts?: Map<string, SessionOpeningReceipt>;
  sessionOpeningCreations?: Map<string, Promise<unknown>>;
} & MessageActionAuthorization;

function sessionOpeningDestinationKey(params: {
  channel: string;
  accountId: string;
  conversationSessionKey: string;
  messageId: string;
}): string {
  return JSON.stringify([
    params.channel.trim(),
    params.accountId.trim(),
    params.conversationSessionKey.trim(),
    params.messageId.trim(),
  ]);
}

function resolveUniqueSessionOpeningReceipt(
  capability: MessageActionTurnCapability,
  messageId: string,
): SessionOpeningReceipt | undefined {
  const matches = Array.from(capability.sessionOpeningReceipts?.values() ?? []).filter(
    (receipt) => receipt.messageId === messageId,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

const capabilitiesByToken = new Map<string, MessageActionTurnCapability>();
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

function sweepExpiredMessageActionTurnCapabilities(nowMs: number): void {
  for (const [token, capability] of capabilitiesByToken) {
    if (nowMs >= capability.expiresAtMs) {
      capabilitiesByToken.delete(token);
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
  sweepExpiredMessageActionTurnCapabilities(nowMs);
  // A bounded fail-closed store prevents abandoned long-running turns from
  // growing process memory without creating a second persistent state path.
  pruneMapToMaxSize(capabilitiesByToken, MAX_ACTIVE_CAPABILITIES - 1);
  const token = randomBytes(32).toString("base64url");
  const capability: MessageActionTurnCapability = {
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
    if (capabilitiesByToken.get(token) !== capability || Date.now() >= capability.expiresAtMs) {
      throw new Error("message action turn capability is no longer active");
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
  capability.recordSessionOpeningDelivery = (delivery) => {
    assertActive();
    if (delivery.kind === "root") {
      const channel = delivery.channel.trim();
      const accountId = delivery.accountId.trim();
      const conversationSessionKey = delivery.conversationSessionKey.trim();
      const messageId = delivery.messageId.trim();
      const parentSessionKey = delivery.parentSessionKey.trim();
      const parentSessionId = delivery.parentSessionId.trim();
      const title = delivery.title.trim();
      if (
        !channel ||
        !conversationSessionKey ||
        !messageId ||
        !parentSessionKey ||
        !parentSessionId ||
        !title
      ) {
        return;
      }
      const receipts = (capability.sessionOpeningReceipts ??= new Map());
      const key = sessionOpeningDestinationKey({
        channel,
        accountId,
        conversationSessionKey,
        messageId,
      });
      const previous = receipts.get(key);
      receipts.set(key, {
        channel,
        accountId,
        conversationSessionKey,
        messageId,
        parentSessionKey,
        parentSessionId,
        title,
        firstReplyConfirmed:
          previous?.parentSessionKey === parentSessionKey &&
          previous.parentSessionId === parentSessionId &&
          previous.firstReplyConfirmed === true,
      });
      return;
    }
    const channel = delivery.channel.trim();
    const accountId = delivery.accountId.trim();
    const conversationSessionKey = delivery.conversationSessionKey.trim();
    const threadId = delivery.threadId.trim();
    if (!channel || !conversationSessionKey || !threadId) {
      return;
    }
    const key = sessionOpeningDestinationKey({
      channel,
      accountId,
      conversationSessionKey,
      messageId: threadId,
    });
    const receipt = capability.sessionOpeningReceipts?.get(key);
    if (receipt && !receipt.firstReplyConfirmed) {
      capability.sessionOpeningReceipts?.set(key, {
        ...receipt,
        firstReplyConfirmed: true,
      });
    }
  };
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
): MessageActionTurnCapability | undefined {
  const token = params.token?.trim();
  if (!token) {
    return undefined;
  }
  const capability = capabilitiesByToken.get(token);
  if (!capability) {
    return undefined;
  }
  const nowMs = params.nowMs ?? Date.now();
  if (nowMs >= capability.expiresAtMs) {
    capabilitiesByToken.delete(token);
    return undefined;
  }
  if (
    capability.agentId !== normalizeAgentId(params.agentId) ||
    capability.runId !== params.runId?.trim() ||
    capability.sessionKey !== params.sessionKey.trim() ||
    (capability.sessionId && capability.sessionId !== normalizeOptionalString(params.sessionId))
  ) {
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
): (AgentRuntimeMessageActionContext & MessageActionAuthorization) | undefined {
  const capability = resolveStoredMessageActionTurnCapability(params);
  return capability
    ? {
        ...copyMessageActionTurnContext(capability),
        channelReadSource: capability.channelReadSource,
        scheduled: capability.scheduled,
        deliveryAttempt: capability.deliveryAttempt,
        assertDashboardReadCurrent: capability.assertDashboardReadCurrent,
        recordSessionOpeningDelivery: capability.recordSessionOpeningDelivery,
      }
    : undefined;
}

/** Resolves a provider-confirmed root and first reply from this exact admitted turn. */
export function resolveSessionOpeningReceipt(
  params: MessageActionTurnCapabilityLookup & { messageId: string },
): SessionOpeningReceipt | undefined {
  const capability = resolveStoredMessageActionTurnCapability(params);
  const messageId = params.messageId.trim();
  if (!capability || !messageId) {
    return undefined;
  }
  const receipt = resolveUniqueSessionOpeningReceipt(capability, messageId);
  return receipt ? { ...receipt } : undefined;
}

/**
 * Runs one persistent-session creation for a provider-confirmed root in this exact turn.
 * The process-local capability is also the retry owner for unlinked channel callers,
 * so deduplication does not require manufacturing a human or device identity.
 */
export async function runSessionOpeningCreationOnce<T>(
  params: MessageActionTurnCapabilityLookup & { messageId: string },
  create: () => Promise<T>,
  retain: (result: T) => boolean = () => true,
): Promise<T> {
  const capability = resolveStoredMessageActionTurnCapability(params);
  const messageId = params.messageId.trim();
  if (!capability || !messageId) {
    throw new Error("The session-opening turn capability is unavailable.");
  }
  const receipt = resolveUniqueSessionOpeningReceipt(capability, messageId);
  if (!receipt) {
    throw new Error("The session-opening root receipt is unavailable or ambiguous.");
  }
  const creationKey = JSON.stringify([
    sessionOpeningDestinationKey(receipt),
    receipt.parentSessionKey,
    receipt.parentSessionId,
  ]);
  const creations = (capability.sessionOpeningCreations ??= new Map());
  const existing = creations.get(creationKey);
  if (existing) {
    return (await existing) as T;
  }
  const pending = Promise.resolve().then(create);
  creations.set(creationKey, pending);
  try {
    const result = await pending;
    if (!retain(result) && creations.get(creationKey) === pending) {
      creations.delete(creationKey);
    }
    return result;
  } catch (error) {
    if (creations.get(creationKey) === pending) {
      creations.delete(creationKey);
    }
    throw error;
  }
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
  return token ? capabilitiesByToken.delete(token) : false;
}
