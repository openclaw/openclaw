import { safeParseJsonRecord } from "@openclaw/normalization-core";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  hasNonEmptyString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import { normalizeOutboundLocation } from "../channels/location.js";
import {
  listMessageReceiptSourceTargets,
  resolveMessageReceiptPrimaryId,
} from "../channels/message/receipt.js";
import type { MessageReceipt } from "../channels/message/types.js";
import {
  isQueuedMessageActionPayload,
  type MessageActionResult,
} from "../infra/outbound/message-action-contracts.js";
import type { MessagePollResult, MessageSendResult } from "../infra/outbound/message.js";
import { hasReplyPayloadContent } from "../interactive/payload.js";
import { copySentMediaDigests } from "../media/sent-media-digests.js";
import {
  readSourceReplyProgress,
  type ReplyOperation,
} from "../sessions/session-controller.contracts.js";
import {
  deliveredMessageRichContentKey,
  deliveredMessageTextKey,
  getProgressPost,
  visibleMessageText,
  progressPostKey,
  type ProgressPost,
  type MessagingToolEvidence,
} from "./embedded-agent-helpers/messaging-dedupe.js";
import {
  applyProgressPostMutation,
  readMessageReceiptTeamId,
} from "./embedded-agent-messaging-evidence.js";
import { MAX_MESSAGING_HISTORY_ENTRIES } from "./embedded-agent-messaging-history.js";
import { normalizeMessageDeliveryStatus } from "./embedded-agent-messaging-status.js";
import { isMessageToolConversationCreateActionName } from "./embedded-agent-messaging.js";
import type { AgentToolResult } from "./runtime/index.js";
import { markFinalSourceReplyResult } from "./tool-source-reply-completion.js";

export function readDeliveredMessageText(result: unknown): string | undefined {
  const fact = asOptionalRecord(
    asOptionalRecord(asOptionalRecord(result)?.details)?.messageDelivery,
  );
  return fact &&
    deliveredMessageTextKey in fact &&
    typeof fact[deliveredMessageTextKey] === "string"
    ? fact[deliveredMessageTextKey]
    : undefined;
}

function normalizeSettledPayloadLocation(rawLocation: unknown): boolean {
  if (
    rawLocation == null ||
    (typeof rawLocation === "string" && normalizeOptionalString(rawLocation) === undefined)
  ) {
    return false;
  }
  try {
    return normalizeOutboundLocation(rawLocation) !== undefined;
  } catch {
    return false;
  }
}

function hasSettledPayloadRichContent(payload: {
  presentation?: unknown;
  interactive?: unknown;
  channelData?: unknown;
  location?: unknown;
}): boolean {
  return (
    hasReplyPayloadContent({
      presentation: payload.presentation,
      interactive: payload.interactive,
      channelData: payload.channelData,
    }) || normalizeSettledPayloadLocation(payload.location)
  );
}

export function projectSettledMessageRichContent(result: MessageActionResult): boolean | undefined {
  if (result.kind !== "send" || result.dryRun) {
    return undefined;
  }
  if (result.deliveredPayloads?.length) {
    return result.deliveredPayloads.some((payload) => hasSettledPayloadRichContent(payload));
  }
  if (result.handledBy === "internal-source") {
    const sourceReply = asOptionalRecord(asOptionalRecord(result.payload)?.sourceReply);
    if (sourceReply) {
      return hasSettledPayloadRichContent({
        presentation: sourceReply.presentation,
        interactive: sourceReply.interactive,
        channelData: sourceReply.channelData,
        location: sourceReply.location,
      });
    }
  }
  return undefined;
}

export function attachDeliveredMessageRichContent(
  result: AgentToolResult<unknown>,
  hasRichContent: boolean | undefined,
): AgentToolResult<unknown> {
  if (hasRichContent === undefined) {
    return result;
  }
  const details = asOptionalRecord(result.details);
  const delivery = asOptionalRecord(details?.messageDelivery);
  const next: AgentToolResult<unknown> = {
    ...result,
    ...(details && delivery
      ? {
          details: {
            ...details,
            messageDelivery: Object.assign(
              { ...delivery },
              { [deliveredMessageRichContentKey]: hasRichContent },
            ),
          },
        }
      : {}),
  };
  return Object.assign(next, { [deliveredMessageRichContentKey]: hasRichContent });
}

export function readDeliveredMessageRichContent(result: unknown): boolean | undefined {
  const record = asOptionalRecord(result);
  if (
    record &&
    deliveredMessageRichContentKey in record &&
    typeof record[deliveredMessageRichContentKey] === "boolean"
  ) {
    return record[deliveredMessageRichContentKey];
  }
  const fact = asOptionalRecord(asOptionalRecord(record?.details)?.messageDelivery);
  return fact &&
    deliveredMessageRichContentKey in fact &&
    typeof fact[deliveredMessageRichContentKey] === "boolean"
    ? fact[deliveredMessageRichContentKey]
    : undefined;
}

const sentPostKey = Symbol.for("openclaw.messageAction.sentPost");

function confirmedMessagePost(
  result: Extract<MessageActionResult, { kind: "send" | "action" }>,
  delivery: EmbeddedMessageDeliveryFact,
  requestedText?: string,
) {
  if (result.kind === "action") {
    const receipt = asOptionalRecord(asOptionalRecord(result.payload)?.receipt);
    const channelId =
      delivery.deliveredTargets?.length === 1 ? delivery.deliveredTargets[0] : undefined;
    const messageIds = receipt?.platformMessageIds;
    if (
      !channelId ||
      !Array.isArray(messageIds) ||
      messageIds.length === 0 ||
      !messageIds.every((id): id is string => typeof id === "string")
    ) {
      return undefined;
    }
    return { channelId, messageIds, text: requestedText ?? "" };
  }
  if (result.handledBy === "plugin") {
    const native = result.toolResult;
    const post =
      native && sentPostKey in native ? asOptionalRecord(native[sentPostKey]) : undefined;
    if (
      !post ||
      typeof post.text !== "string" ||
      typeof post.channelId !== "string" ||
      !Array.isArray(post.messageIds) ||
      !post.messageIds.every((id): id is string => typeof id === "string")
    ) {
      return undefined;
    }
    return {
      channelId: post.channelId,
      teamId: typeof post.teamId === "string" ? post.teamId.toUpperCase() : undefined,
      messageIds: post.messageIds,
      text: post.text,
    };
  }
  if (result.deliveredText === undefined) {
    return undefined;
  }
  const physical = result.sendResult?.result;
  const receipt = physical && "receipt" in physical ? physical.receipt : undefined;
  const target = physical && "target" in physical ? physical.target : undefined;
  return {
    channelId: target?.kind === "channel" ? target.id : undefined,
    teamId: readMessageReceiptTeamId(receipt?.parts[0]),
    messageIds: receipt?.platformMessageIds.length
      ? receipt.platformMessageIds
      : delivery.primaryPlatformMessageId
        ? [delivery.primaryPlatformMessageId]
        : [],
    text: result.deliveredText,
  };
}

export type EmbeddedMessageDeliveryFact = {
  status: "settled" | "suppressed" | "dryRun" | "failed";
  sourceReplyDelivered?: true;
  primaryPlatformMessageId?: string;
  deliveredTargets?: string[];
  partialDelivery: boolean;
  createdThreadIds: string[];
};

export function recordSourceReplySettlement({
  result,
  delivery,
  requestedText,
  currentSourceReply,
  final,
  operation,
  progress: posts,
}: {
  result: MessageActionResult;
  delivery: (EmbeddedMessageDeliveryFact & MessagingToolEvidence) | undefined;
  requestedText?: string;
  currentSourceReply: boolean;
  final: boolean | undefined;
  operation: ReplyOperation | undefined;
  progress: ProgressPost[] | undefined;
}) {
  if (result.dryRun) {
    return;
  }
  if (result.kind === "action" && posts) {
    applyProgressPostMutation(
      posts,
      result.action,
      result.channel,
      result.accountId,
      result.toolResult,
    );
  }
  if (!currentSourceReply || delivery?.status !== "settled" || delivery.partialDelivery) {
    return;
  }
  const createsConversation = isMessageToolConversationCreateActionName(result.action);
  if (!createsConversation && final !== false) {
    delivery.sourceReplyDelivered = true;
    operation?.markSourceReplyDelivered();
  }
  if (result.kind !== "send" && (result.kind !== "action" || !createsConversation)) {
    return;
  }
  const confirmed = confirmedMessagePost(result, delivery, requestedText);
  if (!confirmed) {
    return;
  }
  if (!createsConversation) {
    delivery[deliveredMessageTextKey] = confirmed.text;
  }
  if (!posts || (!createsConversation && final !== false) || !confirmed.text) {
    return;
  }
  const text = readSourceReplyProgress(operation) === posts ? confirmed.text : "";
  const post: ProgressPost = {
    ...confirmed,
    channel: result.channel,
    accountId: result.accountId,
    ...visibleMessageText(text),
  };
  if (text) {
    posts.push(post);
    const expired = posts.length > MAX_MESSAGING_HISTORY_ENTRIES ? posts.shift() : undefined;
    if (expired) {
      Object.assign(expired, visibleMessageText(""));
    }
  }
  delivery[progressPostKey] = post;
}

const NON_DELIVERY_IDS = new Set(["skipped", "suppressed"]);
const NON_DELIVERY_STATUSES = new Set(["failed", ...NON_DELIVERY_IDS]);
const STATUSES = new Set(["settled", "suppressed", "dryRun", "failed"]);
const PLUGIN_ENVELOPE_KEYS = [
  "details",
  "payload",
  "result",
  "results",
  "sendResult",
  "toolResult",
];

const EMPTY_DELIVERY_FACT: Pick<
  EmbeddedMessageDeliveryFact,
  "partialDelivery" | "createdThreadIds"
> = {
  partialDelivery: false,
  createdThreadIds: [],
};

function isDeliveryStatus(value: unknown): value is EmbeddedMessageDeliveryFact["status"] {
  return typeof value === "string" && STATUSES.has(value);
}

function deliveryId(value: unknown): string | undefined {
  const id = typeof value === "string" ? value.trim() : "";
  return id && !NON_DELIVERY_IDS.has(id.toLowerCase()) ? id : undefined;
}

function projectReceiptDelivery(delivery?: {
  receipt?: MessageReceipt;
  messageId?: string;
  pollId?: string;
}): EmbeddedMessageDeliveryFact {
  const receipt = delivery?.receipt;
  const primaryPlatformMessageId = [
    receipt ? resolveMessageReceiptPrimaryId(receipt) : undefined,
    delivery?.messageId,
    delivery?.pollId,
    ...(receipt?.parts.map((part) => part.platformMessageId) ?? []),
  ]
    .map(deliveryId)
    .find(Boolean);
  const createdThreadIds = [
    receipt?.threadId,
    ...(receipt?.parts.map((part) => part.threadId) ?? []),
  ].flatMap((id) => (typeof id === "string" && id.trim() ? [id.trim()] : []));
  return {
    status: primaryPlatformMessageId ? "settled" : "failed",
    ...(primaryPlatformMessageId ? { primaryPlatformMessageId } : {}),
    partialDelivery: false,
    createdThreadIds: [...new Set(createdThreadIds)],
  };
}

type PluginEnvelopePredicate = (
  record: Record<string, unknown>,
  status: string | undefined,
) => boolean;

function visitPluginEnvelope(
  value: unknown,
  predicate: PluginEnvelopePredicate,
  depth = 0,
): boolean {
  if (depth > 4) {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => visitPluginEnvelope(item, predicate, depth + 1));
  }
  if (!isRecord(value)) {
    return false;
  }
  const status =
    normalizeMessageDeliveryStatus(value.deliveryStatus) ??
    normalizeMessageDeliveryStatus(value.status);
  if (predicate(value, status)) {
    return true;
  }
  if (typeof value.text === "string") {
    const parsed = safeParseJsonRecord(value.text);
    if (parsed && visitPluginEnvelope(parsed, predicate, depth + 1)) {
      return true;
    }
  }
  if (
    Array.isArray(value.content) &&
    value.content.some((item) => visitPluginEnvelope(item, predicate, depth + 1))
  ) {
    return true;
  }
  return PLUGIN_ENVELOPE_KEYS.some((key) => visitPluginEnvelope(value[key], predicate, depth + 1));
}

const PLUGIN_SIGNALS = {
  dryRun: (record: Record<string, unknown>, status: string | undefined) =>
    record.dryRun === true ||
    status === "dry_run" ||
    normalizeMessageDeliveryStatus(record.status) === "dry_run",
  failure: (record: Record<string, unknown>) =>
    record.ok === false ||
    record.success === false ||
    record.isError === true ||
    record.delivered === false ||
    record.complete === false ||
    Boolean(record.error) ||
    [record.status, record.deliveryStatus].some((value) => {
      const status = normalizeMessageDeliveryStatus(value);
      return (
        status === "error" ||
        status === "incomplete" ||
        status === "partial_failed" ||
        status === "dry_run" ||
        (status !== undefined && NON_DELIVERY_STATUSES.has(status))
      );
    }),
  partial: (record: Record<string, unknown>, status: string | undefined) =>
    record.sentBeforeError === true ||
    record.visibleReplySent === true ||
    status === "partial_failed",
  conversation: (record: Record<string, unknown>) =>
    [
      record.topicId,
      record.threadId,
      record.messageThreadId,
      asOptionalRecord(record.thread)?.id,
    ].some((id) => hasNonEmptyString(id) || (typeof id === "number" && Number.isFinite(id))),
  nonDelivery: (record: Record<string, unknown>, status: string | undefined) => {
    const id = normalizeMessageDeliveryStatus(record.messageId);
    return (
      (id !== undefined && NON_DELIVERY_IDS.has(id)) ||
      (status !== undefined && NON_DELIVERY_STATUSES.has(status))
    );
  },
  noOp: (record: Record<string, unknown>, status: string | undefined) => {
    const removed = record.removed;
    return (
      removed === null ||
      removed === false ||
      removed === 0 ||
      (Array.isArray(removed) && removed.length === 0) ||
      record.applied === false ||
      record.changed === false ||
      record.created === false ||
      record.deleted === false ||
      record.sent === false ||
      record.updated === false ||
      status === "noop" ||
      status === "no_op" ||
      status === "not_found"
    );
  },
  delivery: (record: Record<string, unknown>, status: string | undefined): boolean =>
    PLUGIN_SIGNALS.deliveryId(record) ||
    status === "sent" ||
    normalizeMessageDeliveryStatus(record.text) === "sent",
  deliveryId: (record: Record<string, unknown>) =>
    [record.messageId, record.pollId, asOptionalRecord(record.message)?.id]
      .map(normalizeMessageDeliveryStatus)
      .some((id) => Boolean(id && !NON_DELIVERY_IDS.has(id))),
  ok: (record: Record<string, unknown>) =>
    record.ok === true || normalizeMessageDeliveryStatus(record.text) === "ok",
} satisfies Record<string, PluginEnvelopePredicate>;

export function pluginEnvelopeHas(value: unknown, signal: keyof typeof PLUGIN_SIGNALS): boolean {
  return visitPluginEnvelope(value, PLUGIN_SIGNALS[signal]);
}

function readPluginDeliveryIdentity(records: readonly Record<string, unknown>[]) {
  let primaryPlatformMessageId: string | undefined;
  const deliveredTargets = new Set<string>();
  const createdThreadIds = new Set<string>();
  for (const record of records) {
    primaryPlatformMessageId ??= [
      record.messageId,
      record.pollId,
      asOptionalRecord(record.message)?.id,
    ]
      .map(deliveryId)
      .find(Boolean);
    for (const target of listMessageReceiptSourceTargets(record)) {
      deliveredTargets.add(target);
    }
    const receipt = asOptionalRecord(record.receipt);
    const parts = Array.isArray(receipt?.parts) ? receipt.parts : [];
    for (const id of [
      record.topicId,
      record.threadId,
      record.messageThreadId,
      asOptionalRecord(record.thread)?.id,
      receipt?.threadId,
      ...parts.map((part) => asOptionalRecord(part)?.threadId),
    ]) {
      if (hasNonEmptyString(id)) {
        createdThreadIds.add(id.trim());
      } else if (typeof id === "number" && Number.isFinite(id)) {
        createdThreadIds.add(String(id));
      }
    }
  }
  return {
    ...(primaryPlatformMessageId ? { primaryPlatformMessageId } : {}),
    ...(deliveredTargets.size ? { deliveredTargets: [...deliveredTargets] } : {}),
    createdThreadIds: [...createdThreadIds],
  };
}

export function projectPluginMessageDeliveryFact(
  value: unknown,
): EmbeddedMessageDeliveryFact | undefined {
  const envelopes: Array<{ record: Record<string, unknown>; status: string | undefined }> = [];
  visitPluginEnvelope(value, (record, status) => {
    envelopes.push({ record, status });
    return false;
  });
  const has = (signal: keyof typeof PLUGIN_SIGNALS) =>
    envelopes.some(({ record, status }) => PLUGIN_SIGNALS[signal](record, status));
  if (has("dryRun")) {
    return { status: "dryRun", ...EMPTY_DELIVERY_FACT };
  }
  if (has("partial")) {
    return { status: "settled", partialDelivery: true, createdThreadIds: [] };
  }
  if (has("nonDelivery")) {
    return { status: "suppressed", ...EMPTY_DELIVERY_FACT };
  }
  if (has("noOp") || has("failure")) {
    return { status: "failed", ...EMPTY_DELIVERY_FACT };
  }
  if (!has("delivery") && !has("ok")) {
    return undefined;
  }
  return {
    ...EMPTY_DELIVERY_FACT,
    ...readPluginDeliveryIdentity(envelopes.map(({ record }) => record)),
    status: "settled",
  };
}

export function pluginBroadcastHasDelivery(value: unknown): boolean {
  return visitPluginEnvelope(
    value,
    (record) =>
      Array.isArray(record.results) &&
      record.results.some((item) => {
        const entry = asOptionalRecord(item);
        if (!entry || entry.ok !== true || pluginEnvelopeHas(entry, "nonDelivery")) {
          return false;
        }
        return [entry.payload, entry.toolResult].some(
          (payload) => projectPluginMessageDeliveryFact(payload)?.status === "settled",
        );
      }),
  );
}

function projectSend(
  result: MessageSendResult,
  deliveredText?: string,
): EmbeddedMessageDeliveryFact {
  const delivery = result.result;
  const fact = projectReceiptDelivery(delivery);
  const partialDelivery =
    result.deliveryStatus === "partial_failed" || result.sentBeforeError === true;
  const nonDeliveryId =
    typeof delivery?.messageId === "string" &&
    NON_DELIVERY_IDS.has(delivery.messageId.trim().toLowerCase());
  const status = result.dryRun
    ? "dryRun"
    : partialDelivery
      ? "settled"
      : result.deliveryStatus === "suppressed" || nonDeliveryId
        ? "suppressed"
        : result.deliveryStatus === "sent" || fact.primaryPlatformMessageId
          ? "settled"
          : "failed";
  return {
    ...fact,
    status,
    partialDelivery,
    ...(status === "settled" && !partialDelivery && deliveredText
      ? { [deliveredMessageTextKey]: deliveredText }
      : {}),
  };
}

function projectPoll(result: MessagePollResult): EmbeddedMessageDeliveryFact {
  const fact = projectReceiptDelivery(result.result);
  return result.dryRun ? { ...fact, status: "dryRun" } : fact;
}

export function projectEmbeddedMessageDeliveryFact(
  result: MessageActionResult,
  currentSourceReply = false,
): EmbeddedMessageDeliveryFact | undefined {
  const payloadDelivery = result.dryRun
    ? undefined
    : projectPluginMessageDeliveryFact(result.payload);
  const partialDelivery = payloadDelivery?.partialDelivery ? payloadDelivery : undefined;
  if (
    result.handledBy === "plugin" &&
    (currentSourceReply ||
      (isMessageToolConversationCreateActionName(result.action) &&
        payloadDelivery?.primaryPlatformMessageId))
  ) {
    return result.dryRun ? { status: "dryRun", ...EMPTY_DELIVERY_FACT } : payloadDelivery;
  }
  if (result.kind === "send") {
    return result.handledBy === "core" && result.sendResult
      ? projectSend(result.sendResult, result.deliveredText)
      : result.handledBy === "internal-source"
        ? {
            status: result.dryRun ? "dryRun" : "settled",
            partialDelivery: false,
            createdThreadIds: [],
          }
        : partialDelivery;
  }
  if (result.kind === "poll") {
    return result.handledBy === "core" && result.pollResult
      ? projectPoll(result.pollResult)
      : partialDelivery;
  }
  if (result.kind !== "broadcast") {
    return partialDelivery;
  }
  const entries = result.payload.results.map((entry) => ({
    entry,
    fact:
      entry.ok && isQueuedMessageActionPayload(entry.payload)
        ? undefined
        : entry.result
          ? projectSend(entry.result)
          : entry.sentBeforeError
            ? { status: "settled" as const, partialDelivery: true, createdThreadIds: [] }
            : entry.ok
              ? projectPluginMessageDeliveryFact(entry.payload)
              : undefined,
  }));
  const facts = entries.flatMap(({ fact }) => (fact ? [fact] : []));
  const settled = facts.find((fact) => fact.status === "settled");
  if (settled) {
    return entries.some(({ entry }) => !entry.ok || isQueuedMessageActionPayload(entry.payload)) &&
      !settled.partialDelivery
      ? { ...settled, partialDelivery: true }
      : settled;
  }
  if (entries.some(({ entry, fact }) => entry.ok && !entry.result && !fact)) {
    return undefined;
  }
  return (
    facts.find((fact) => fact.status === "suppressed") ??
    facts.find((fact) => fact.status === "dryRun") ?? {
      status: "failed",
      partialDelivery: false,
      createdThreadIds: [],
    }
  );
}

export function hasAcceptedBroadcastDelivery(result: MessageActionResult): boolean {
  return (
    !result.dryRun &&
    result.kind === "broadcast" &&
    result.payload.results.some((entry) => entry.ok || entry.sentBeforeError)
  );
}

export function attachEmbeddedMessageDeliveryFact(
  result: AgentToolResult<unknown>,
  fact: EmbeddedMessageDeliveryFact | undefined,
): AgentToolResult<unknown> {
  const details = asOptionalRecord(result.details);
  if (!fact) {
    if (!details || !("messageDelivery" in details)) {
      return result;
    }
    const { messageDelivery: _reserved, ...rest } = details;
    return { ...result, details: rest };
  }
  const delivered = { ...result, details: { ...details, messageDelivery: fact } };
  return fact.sourceReplyDelivered === true && fact.status === "settled" && !fact.partialDelivery
    ? markFinalSourceReplyResult(delivered)
    : delivered;
}

export function isDeliveredCoreCurrentChannelWidgetResult(params: {
  coreBuiltinToolNames?: ReadonlySet<string>;
  sourceReplyDeliveryMode?: string;
  toolName: string;
  result: unknown;
  isToolError: boolean;
}): boolean {
  if (
    params.sourceReplyDeliveryMode !== "message_tool_only" ||
    params.toolName !== "show_widget" ||
    params.isToolError ||
    params.coreBuiltinToolNames?.has("show_widget") !== true
  ) {
    return false;
  }
  const details = asOptionalRecord(asOptionalRecord(params.result)?.details);
  const presentation = asOptionalRecord(details?.presentation);
  const receipt = asOptionalRecord(presentation?.receipt);
  if (details?.kind !== "widget" || presentation?.target !== "current_channel") {
    return false;
  }
  const receiptIds = [
    receipt?.primaryPlatformMessageId,
    ...(Array.isArray(receipt?.platformMessageIds) ? receipt.platformMessageIds : []),
    ...(Array.isArray(receipt?.parts)
      ? receipt.parts.map((part) => asOptionalRecord(part)?.platformMessageId)
      : []),
  ];
  return receiptIds.some((id) => hasNonEmptyString(id));
}

export function readEmbeddedMessageDeliveryFact(
  value: unknown,
): EmbeddedMessageDeliveryFact | undefined {
  const fact = asOptionalRecord(value);
  const createdThreadIds = filterStringEntries(fact?.createdThreadIds);
  if (
    !fact ||
    !isDeliveryStatus(fact.status) ||
    typeof fact.partialDelivery !== "boolean" ||
    !Array.isArray(fact.createdThreadIds) ||
    createdThreadIds.length !== fact.createdThreadIds.length ||
    (fact.primaryPlatformMessageId !== undefined &&
      typeof fact.primaryPlatformMessageId !== "string")
  ) {
    return undefined;
  }
  const post = getProgressPost(fact);
  return {
    status: fact.status,
    ...copySentMediaDigests(fact),
    ...(post ? { [progressPostKey]: post } : {}),
    ...(fact.status === "settled" && !fact.partialDelivery && fact.sourceReplyDelivered === true
      ? { sourceReplyDelivered: true as const }
      : {}),
    ...(fact.primaryPlatformMessageId
      ? { primaryPlatformMessageId: fact.primaryPlatformMessageId }
      : {}),
    partialDelivery: fact.partialDelivery,
    createdThreadIds,
  };
}
