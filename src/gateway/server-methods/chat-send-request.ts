import { createHmac } from "node:crypto";
import { performance } from "node:perf_hooks";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import type { Static } from "typebox";
import type { ChatAppContextAttachment } from "../../../packages/gateway-protocol/src/chat-app-context.js";
import {
  GATEWAY_CLIENT_CAPS,
  isControlUiClient,
  isNativeAppUiClient,
  hasGatewayClientCap,
  type GatewayClientInfo,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  formatValidationErrors,
  validateChatSendParams,
  type AgentMention,
  type AgentMentionsDelivery,
  type HumanMention,
} from "../../../packages/gateway-protocol/src/index.js";
import type {
  ChatSendParamsSchema,
  QueueMode,
} from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { SessionGoal } from "../../../packages/gateway-protocol/src/schema/sessions-goal.js";
import { isKnowledgeScribeScope } from "../../agents/knowledge-scribe-scope.js";
import { isAbortRequestText } from "../../auto-reply/reply/abort-primitives.js";
import { isBtwRequestText } from "../../auto-reply/reply/btw-command.js";
import {
  captureChatWorkContext,
  formatChatWorkContext,
  type AttachedChatWorkContext,
} from "../../chat/work-context.js";
import { captureSessionWorkTarget } from "../../config/sessions/session-work-start.js";
import type { OpenClawConfig } from "../../config/types.js";
import { loadChatRequestIdentityKeyAsync } from "../../infra/device-identity-async.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import {
  isProgressCardRefreshInputProvenance,
  normalizeInputProvenance,
} from "../../sessions/input-provenance.js";
import {
  readProviderReviewAcknowledgment,
  type ProviderReviewAcknowledgment,
} from "../../sessions/provider-review.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "../../talk/agent-consult-tool.js";
import {
  isBrowserCopilotClient,
  isBrowserOperatorUiClient,
  isOperatorUiClient,
} from "../../utils/message-channel.js";
import type { ChatAttachment } from "../chat-attachments.js";
import { sanitizeChatSendMessageInput } from "../chat-input-sanitize.js";
import { gatewayInputOriginScopeError } from "../operator-refusal.js";
import { readQueuedChatInputAdmission } from "../queued-chat-input-admission.js";
import { normalizeRpcAttachmentsToChatAttachments } from "./attachment-normalize.js";
import { normalizeChatAgentMentions } from "./chat-agent-mentions.js";
import { normalizeChatHumanMentions } from "./chat-human-mentions.js";
import {
  normalizeExplicitChatSendOrigin,
  normalizeOptionalChatSystemReceipt,
  type ChatSendExplicitOrigin,
} from "./chat-origin-routing.js";
import { resolveControlUiReconnectResumeParams } from "./chat-server-timing.js";
import { isSyntheticGatewayCaller } from "./gateway-personal-caller.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

// TypeBox validates these string enums narrowly but infers them as string.
type ChatSendRequestParams = Omit<
  Static<typeof ChatSendParamsSchema>,
  "queueMode" | "systemInputProvenance"
> & {
  queueMode?: QueueMode;
  systemInputProvenance?: InputProvenance;
};

export function isChatSendTextCommand(
  request: Pick<
    NormalizedChatSendRequest,
    "inboundMessage" | "suppressCommandInterpretation" | "participating"
  >,
) {
  return (
    !request.suppressCommandInterpretation &&
    !request.participating &&
    request.inboundMessage.trim().startsWith("/")
  );
}

export type NormalizedChatSendRequest = {
  activeSteer?: { runId: string; profileId: string };
  participating?: true;
  normalizeThinkingLevelOverride?: boolean;
  providerReviewAcknowledgment?: ProviderReviewAcknowledgment;
  goalStart?: Pick<SessionGoal, "objective"> & {
    expectedCompletedGoal?: Pick<SessionGoal, "id" | "updatedAt">;
  };
  goalContinuation?: true;
  chatSendReceivedAtMs: number;
  clientInfo?: GatewayClientInfo;
  supportsTaskSuggestions: boolean;
  p: ChatSendRequestParams;
  targetPrecondition?: ReturnType<typeof captureSessionWorkTarget>;
  explicitOrigin?: ChatSendExplicitOrigin;
  inboundMessage: string;
  systemInputProvenance?: InputProvenance;
  systemProvenanceReceipt?: string;
  suppressCommandInterpretation: boolean;
  /** True when p.widgetPrompt claimed agent-authored widget provenance. */
  widgetPrompt?: true;
  toolBindings?: Readonly<Record<string, unknown>>;
  stopCommand: boolean;
  turnKind: "btw" | "main";
  normalizedAttachments: ChatAttachment[];
  rawMessage: string;
  /** Submitted annotation identity is immutable even when profile aliases later merge. */
  requestIdentity?: string;
  mentions?: HumanMention[];
  /** Selected people are the recipients; the agent records the message without a turn. */
  humanAddressed?: true;
  /** Agents addressed with `@agentId`; never recipients of the human mention inbox. */
  agentMentions?: AgentMention[];
  /** Whether agent-to-agent policy lets this session reach every addressed agent. */
  agentMentionsDelivery?: AgentMentionsDelivery;
  appContext?: ChatAppContextAttachment[];
  workContext?: AttachedChatWorkContext;
  reconnectResumeRequested: boolean;
};

/** Talk settings are machine preferences, not user commands for a particular model. */
function shouldNormalizeTalkThinking(
  request: Pick<NormalizedChatSendRequest, "p" | "systemInputProvenance">,
): boolean {
  return (
    request.p.thinking !== undefined &&
    request.systemInputProvenance?.kind === "internal_system" &&
    request.systemInputProvenance.sourceTool === REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME
  );
}

type NormalizeChatSendRequestResult =
  | { ok: true; value: NormalizedChatSendRequest }
  | { ok: false; error: string; reason?: string };

/** Attach host-admitted participation after wire normalization, before session preparation. */
export function applyChatSendParticipation(
  request: NormalizedChatSendRequest,
): NormalizeChatSendRequestResult {
  const { p } = request;
  if (
    request.goalContinuation ||
    p.intent ||
    request.providerReviewAcknowledgment ||
    p.deliver === true ||
    request.explicitOrigin ||
    p.originatingChannel !== undefined ||
    p.originatingTo !== undefined ||
    p.originatingAccountId !== undefined ||
    p.originatingThreadId !== undefined ||
    request.toolBindings ||
    p.toolBindings ||
    p.thinking !== undefined ||
    p.fastMode !== undefined ||
    p.fastAutoOnSeconds !== undefined
  ) {
    return {
      ok: false,
      error:
        "Participating inputs cannot change goals, delivery routes, tool bindings, or runtime settings.",
    };
  }
  request.participating = true;
  request.suppressCommandInterpretation = true;
  request.stopCommand = false;
  request.turnKind = "main";
  return { ok: true, value: request };
}

/** Validate and normalize the wire request before session or lifecycle work begins. */
export function normalizeChatSendRequest(params: {
  params: Record<string, unknown>;
  client: GatewayRequestHandlerOptions["client"];
  trustedSystemInput?: boolean;
  talkSettings?: Pick<
    NonNullable<OpenClawConfig["talk"]>,
    "consultThinkingLevel" | "consultFastMode"
  >;
  activeSteer?: { runId: string; profileId: string };
  goalContinuation?: true;
  providerReviewAcknowledgment?: ProviderReviewAcknowledgment;
}): NormalizeChatSendRequestResult | Promise<NormalizeChatSendRequestResult> {
  const chatSendReceivedAtMs = performance.now();
  const reject = (error: string) => ({ ok: false as const, error });
  const client = params.client;
  const recoveredInput =
    typeof params.params.idempotencyKey === "string"
      ? readQueuedChatInputAdmission(params.params.idempotencyKey)
      : undefined;
  const clientInfo = client?.connect?.client;
  const supportsTaskSuggestions =
    (isOperatorUiClient(clientInfo) || isNativeAppUiClient(clientInfo)) &&
    params.client?.connect?.scopes?.includes("operator.admin") === true &&
    hasGatewayClientCap(params.client?.connect?.caps, GATEWAY_CLIENT_CAPS.TASK_SUGGESTIONS);
  const controlUiReconnectResume = resolveControlUiReconnectResumeParams(params.params, clientInfo);
  if (!validateChatSendParams(controlUiReconnectResume.params)) {
    return reject(
      `invalid chat.send params: ${formatValidationErrors(validateChatSendParams.errors)}`,
    );
  }

  const p = controlUiReconnectResume.params as ChatSendRequestParams;
  const providerReview = params.providerReviewAcknowledgment
    ? readProviderReviewAcknowledgment(params.providerReviewAcknowledgment)
    : undefined;
  if (
    providerReview &&
    (p.sessionId !== providerReview.target.sessionId ||
      p.idempotencyKey !== providerReview.nextRunId ||
      p.message !== providerReview.review.review?.continuation?.message ||
      p.attachments?.length ||
      p.intent ||
      p.queueMode ||
      p.toolBindings ||
      p.workContext ||
      p.appContext ||
      p.systemInputProvenance ||
      p.systemProvenanceReceipt ||
      p.suppressCommandInterpretation !== undefined ||
      p.useTalkSettings ||
      p.thinking !== undefined ||
      p.fastMode !== undefined ||
      p.timeoutMs !== undefined)
  ) {
    return reject("Provider continuation no longer matches the reviewed input.");
  }
  const suppressCommandInterpretation = p.suppressCommandInterpretation === true;
  // Agent-authored widget prompts are conversational text with the operator's
  // click as their only human gesture; they can never become commands or
  // directives, whatever the client-side filter allowed through. The claim is
  // one-way: it only removes command privilege, so any authenticated client
  // may set it and no scope gate is needed.
  const widgetPromptSuppression = p.widgetPrompt === true;
  const explicitOriginResult = normalizeExplicitChatSendOrigin({
    originatingChannel: p.originatingChannel,
    originatingTo: p.originatingTo,
    accountId: p.originatingAccountId,
    messageThreadId: p.originatingThreadId,
  });
  if (!explicitOriginResult.ok) {
    return explicitOriginResult;
  }
  if (p.systemInputProvenance || p.systemProvenanceReceipt || explicitOriginResult.value) {
    const error = gatewayInputOriginScopeError(
      params.client,
      params.trustedSystemInput,
      p.systemInputProvenance || p.systemProvenanceReceipt
        ? "system provenance"
        : "originating route",
    );
    if (error) {
      return reject(error);
    }
  }
  if (
    suppressCommandInterpretation &&
    recoveredInput?.target.message["__openclaw"]?.suppressCommandInterpretation !== true
  ) {
    const error = gatewayInputOriginScopeError(
      params.client,
      params.trustedSystemInput,
      "system provenance",
    );
    if (error) {
      return reject(error);
    }
  }

  const sanitizedMessageResult = sanitizeChatSendMessageInput(p.message);
  if (!sanitizedMessageResult.ok) {
    return sanitizedMessageResult;
  }
  if (
    p.intent &&
    (!p.message.trim() ||
      p.message.length > 16_000 ||
      p.idempotencyKey.length > 128 ||
      p.queueMode !== undefined ||
      p.systemInputProvenance !== undefined ||
      p.systemProvenanceReceipt !== undefined ||
      p.suppressCommandInterpretation !== undefined ||
      p.widgetPrompt !== undefined ||
      sanitizedMessageResult.message !== p.message.normalize("NFC"))
  ) {
    return reject(
      "Goal start requires a nonempty objective of at most 16000 characters, without queue or system-input options.",
    );
  }
  if (
    p.intent &&
    (explicitOriginResult.value !== undefined ||
      p.deliver === true ||
      p.toolBindings !== undefined ||
      p.thinking !== undefined ||
      p.fastMode !== undefined ||
      p.fastAutoOnSeconds !== undefined ||
      p.useTalkSettings ||
      p.timeoutMs !== undefined)
  ) {
    // Recovery reads the persisted input and session settings, not transient run overrides.
    return reject(
      "Goal start uses the session settings and local delivery; per-request runtime or routing overrides are not supported.",
    );
  }
  const systemReceiptResult = normalizeOptionalChatSystemReceipt(p.systemProvenanceReceipt);
  if (!systemReceiptResult.ok) {
    return systemReceiptResult;
  }

  const hasGoalOperation = params.goalContinuation === true || p.intent !== undefined;
  const commandInterpretationSuppressed =
    suppressCommandInterpretation ||
    widgetPromptSuppression ||
    hasGoalOperation ||
    providerReview !== undefined ||
    params.activeSteer !== undefined;
  // This text comes from the current provider review, not a browser-supplied command.
  const inboundMessage = p.intent || providerReview ? p.message : sanitizedMessageResult.message;
  const systemInputProvenance = params.goalContinuation
    ? { kind: "internal_system" as const, sourceTool: "session_goal_resume" }
    : normalizeInputProvenance(p.systemInputProvenance);
  if (!params.trustedSystemInput && isProgressCardRefreshInputProvenance(systemInputProvenance)) {
    return reject("Progress refresh input is reserved for progressCard.refresh.");
  }
  const systemProvenanceReceipt = systemReceiptResult.receipt;
  const stopCommand = !commandInterpretationSuppressed && isAbortRequestText(inboundMessage);
  if (p.toolBindings && Object.hasOwn(p.toolBindings, "knowledge_scribe")) {
    // The Scribes page starts a one-time run as its operator. No other bindings or
    // delegated caller may use this path, including a paired browser copilot.
    const scribe = p.toolBindings.knowledge_scribe;
    if (
      !client ||
      client.connect.role !== "operator" ||
      !isControlUiClient(clientInfo) ||
      isSyntheticGatewayCaller(client) ||
      Object.keys(p.toolBindings).length !== 1 ||
      !isKnowledgeScribeScope(scribe)
    ) {
      return reject("Start this Knowledge Scribe from the Scribes page.");
    }
  } else if (p.toolBindings) {
    if (
      !client ||
      !isBrowserCopilotClient(clientInfo) ||
      client.pairedClientId !== clientInfo?.id
    ) {
      return reject("run tool bindings require a paired browser copilot");
    }
    if (!hasGatewayClientCap(client.connect.caps, GATEWAY_CLIENT_CAPS.RUN_TOOL_BINDINGS)) {
      return reject("run tool bindings require client capability");
    }
  }
  if (
    isBrowserCopilotClient(clientInfo) &&
    !stopCommand &&
    (!p.toolBindings || !Object.hasOwn(p.toolBindings, "browser"))
  ) {
    return reject("browser copilot runs require an explicit browser tool binding");
  }
  // The browser plugin owns the binding schema and validates it while tools are
  // constructed, before model execution. Gateway owns only paired-client admission.
  const turnKind =
    !commandInterpretationSuppressed && isBtwRequestText(inboundMessage) ? "btw" : "main";
  const normalizedAttachments = normalizeRpcAttachmentsToChatAttachments(p.attachments);
  const rawMessage = hasGoalOperation || providerReview ? inboundMessage : inboundMessage.trim();
  if (!rawMessage && normalizedAttachments.length === 0) {
    return reject("message or attachment required");
  }
  const mentions = normalizeChatHumanMentions(
    p.message,
    p.mentions,
    sanitizedMessageResult.message,
  );
  if (!mentions.ok) {
    return mentions;
  }
  const ordinaryChat =
    !hasGoalOperation &&
    !stopCommand &&
    turnKind === "main" &&
    !rawMessage.startsWith("/") &&
    !rawMessage.startsWith("!");
  if (
    mentions.value &&
    (!(isBrowserOperatorUiClient(clientInfo) || isNativeAppUiClient(clientInfo)) ||
      !client?.authenticatedUserProfile ||
      client.internal?.syntheticClient ||
      client.internal?.senderAttribution ||
      systemInputProvenance ||
      systemProvenanceReceipt ||
      explicitOriginResult.value ||
      suppressCommandInterpretation ||
      !ordinaryChat)
  ) {
    return reject(
      "Human mentions require a signed-in chat in the OpenClaw app. Remove the selected mentions to use this mode.",
    );
  }
  const agentMentions = normalizeChatAgentMentions({
    text: p.message,
    agentMentions: p.agentMentions,
    sanitizedText: sanitizedMessageResult.message,
    // Both span sets are compared in the normalized message's coordinates.
    humanMentions: mentions.value,
  });
  if (!agentMentions.ok) {
    return agentMentions;
  }
  if (
    agentMentions.value &&
    (client?.internal?.syntheticClient ||
      systemInputProvenance ||
      systemProvenanceReceipt ||
      explicitOriginResult.value ||
      suppressCommandInterpretation ||
      !ordinaryChat)
  ) {
    return reject(
      "Agent mentions are only supported for ordinary chat messages. Remove the selected agents to use this mode.",
    );
  }
  const talkSettings = ordinaryChat && p.useTalkSettings ? params.talkSettings : undefined;
  const thinking = p.thinking ?? talkSettings?.consultThinkingLevel;
  const fastMode = p.fastMode ?? talkSettings?.consultFastMode;
  if (p.appContext && !ordinaryChat) {
    return reject("App context is only supported for ordinary chat messages.");
  }
  if (p.workContext && !ordinaryChat) {
    return reject("Working context is only supported for ordinary chat messages.");
  }
  const workContext = p.workContext
    ? { snapshot: captureChatWorkContext(p.workContext), text: rawMessage }
    : undefined;
  if (workContext && !workContext.snapshot.page) {
    return reject("Working context requires a nonempty page.");
  }
  const modelMessage = workContext
    ? [rawMessage, formatChatWorkContext(workContext.snapshot)].filter(Boolean).join("\n\n")
    : rawMessage;
  const targetPrecondition = captureSessionWorkTarget(p);
  const requestInput = JSON.stringify([
    p.message,
    ...(params.activeSteer
      ? [{ operation: "active-steer", sessionId: p.sessionId, ...params.activeSteer }]
      : []),
    p.mentions?.map(({ profileId, start, end }) => [profileId, start, end]) ?? [],
    // Absent agent mentions keep pre-existing request identities stable.
    ...(p.agentMentions?.length
      ? [{ agentMentions: p.agentMentions.map(({ agentId, start, end }) => [agentId, start, end]) }]
      : []),
    ...(p.toolBindings?.knowledge_scribe
      ? [{ knowledgeScribe: p.toolBindings.knowledge_scribe }]
      : []),
    ...(workContext ? [workContext.snapshot] : []),
    ...(p.useTalkSettings ? [{ useTalkSettings: true }] : []),
    ...(p.appContext ? [{ appContext: stableStringify(p.appContext) }] : []),
    ...(providerReview ? [providerReview.review.id, providerReview.target.sessionId] : []),
    ...(targetPrecondition ? [targetPrecondition.requestIdentity] : []),
  ]);

  const value: NormalizedChatSendRequest = {
    ...(params.activeSteer ? { activeSteer: params.activeSteer } : {}),
    chatSendReceivedAtMs,
    clientInfo,
    supportsTaskSuggestions,
    p: {
      ...p,
      ...(thinking !== undefined ? { thinking } : {}),
      ...(fastMode !== undefined ? { fastMode } : {}),
    },
    targetPrecondition,
    ...(params.providerReviewAcknowledgment
      ? { providerReviewAcknowledgment: params.providerReviewAcknowledgment }
      : {}),
    ...(params.goalContinuation ? { goalContinuation: true } : {}),
    ...(p.intent && !params.goalContinuation
      ? {
          goalStart: {
            objective: p.message,
            ...(p.intent.expectedCompletedGoal
              ? { expectedCompletedGoal: p.intent.expectedCompletedGoal }
              : {}),
          },
        }
      : {}),
    explicitOrigin: explicitOriginResult.value,
    inboundMessage: modelMessage,
    ...(workContext ? { workContext } : {}),
    ...(p.appContext ? { appContext: p.appContext } : {}),
    systemInputProvenance,
    normalizeThinkingLevelOverride:
      (p.thinking === undefined && talkSettings?.consultThinkingLevel !== undefined) ||
      shouldNormalizeTalkThinking({ p, systemInputProvenance }),
    systemProvenanceReceipt,
    suppressCommandInterpretation: commandInterpretationSuppressed,
    ...(widgetPromptSuppression ? { widgetPrompt: true } : {}),
    toolBindings: p.toolBindings,
    stopCommand,
    turnKind,
    normalizedAttachments,
    rawMessage: modelMessage,
    ...(mentions.value ? { mentions: mentions.value } : {}),
    ...(agentMentions.value ? { agentMentions: agentMentions.value } : {}),
    reconnectResumeRequested: controlUiReconnectResume.resumeRequested,
  };
  if (recoveredInput?.operatorAuthority?.participationCeiling) {
    const attached = applyChatSendParticipation(value);
    if (!attached.ok) {
      return attached;
    }
  }
  if (value.stopCommand) {
    return { ok: true, value };
  }
  if (recoveredInput) {
    // Approved text may differ from the submitted bytes; retries keep their original identity.
    const requestIdentity = recoveredInput.target.message["__openclaw"]?.chatRequestIdentity;
    return {
      ok: true,
      value: { ...value, ...(typeof requestIdentity === "string" ? { requestIdentity } : {}) },
    };
  }
  return loadChatRequestIdentityKeyAsync().then((key) => {
    // A keyed verifier survives redaction without storing an offline prompt digest.
    const request: NormalizedChatSendRequest = key
      ? { ...value, requestIdentity: createHmac("sha256", key).update(requestInput).digest("hex") }
      : value;
    return { ok: true as const, value: request };
  });
}
