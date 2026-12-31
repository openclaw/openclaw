import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  unwrapToolCallForDisplay,
  unwrapToolResultTextForDisplay,
} from "../../../../../src/agents/tool-display-call.js";
import { resolveWebSearchDetail } from "../../../../../src/agents/tool-display-web-search.js";
import { AUTOMATIONS_TOOL_NAME } from "../../../../../src/agents/tools/automations-tool-name.js";
import { truncateUtf16WithEllipsis } from "../../../../../src/shared/text-truncate.js";
import { registerChatToolOperationsEnglish } from "../../../i18n/locales/en-chat-tool-operations.ts";
import type { ToolCard, ToolCardOutcome } from "../../../lib/chat/chat-types.ts";
import { PATCH_TOOL_NAMES } from "../../../lib/chat/tool-call-input.ts";
import { resolveToolDisplayIdentity } from "../../../lib/chat/tool-display-identity.ts";
import { getLocale, registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { byOutcome, toolOperationLabel } from "./chat-tool-row-presentation.ts";

registerEnglishCatalog(registerChatToolOperationsEnglish);

export const resolveToolOperationLabel = toolOperationLabel.bind(null, secondaryToolOperationLabel);

export function secondaryToolOperationLabel(
  card: ToolCard,
  outcome: ToolCardOutcome,
  addressed: { name?: string; names?: string[] } | undefined,
  detail: string | undefined,
  toolName: string,
  args: Record<string, unknown> | null,
) {
  const name = toolName.trim().toLowerCase();
  if (name === "get_goal") {
    return t(`chat.toolCards.${byOutcome(outcome, "checkingGoal", "checkedGoal", "checkGoal")}`);
  }
  if (name === "sessions_send") {
    const result = {
      ...asNullableRecord(card.details),
      ...safeParseJsonRecord(unwrapToolResultTextForDisplay(card.outputText ?? "")),
    };
    let action = outcome === "running" ? "sending" : "send";
    if (
      (outcome === "failed" || outcome === "succeeded") &&
      result.sentBeforeError === true &&
      (result.status === "timeout" || result.status === "error")
    ) {
      action = result.status === "timeout" ? "replyTimedOut" : "unconfirmed";
    } else if (outcome === "succeeded") {
      action = "unconfirmed";
      if (result.status === "ok" || result.status === "no_reply" || result.status === "accepted") {
        action = "sent";
      } else if (result.status === "queued") {
        action = "queued";
      } else if (
        result.status === "started" &&
        asNullableRecord(result.retained)?.acceptance === "not_accepted"
      ) {
        action = "deferred";
      }
    }
    const targetName =
      addressed?.name ?? (typeof args?.label === "string" ? args.label.trim() : undefined);
    return t(`chat.toolCards.sessionSend.${action}${targetName ? "Named" : ""}`, {
      name: targetName ?? "",
    });
  }
  if (PATCH_TOOL_NAMES.has(name)) {
    return t(
      `chat.toolCards.${byOutcome(outcome, "changingFiles", "changedFiles", "fileChanges")}`,
    );
  }
  if (name === "view_image") {
    const key = byOutcome(outcome, "viewingImage", "viewedImage", "viewImage");
    return t(`chat.toolCards.${key}`);
  }
  if (name === "ask_user") {
    const key = byOutcome(outcome, "askingQuestion", "askedQuestion", "questionRequest");
    return t(
      `chat.toolCards.${key}${Array.isArray(args?.questions) && args.questions.length > 1 && key !== "questionRequest" ? "s" : ""}`,
    );
  }
  if (name === "agents_wait") {
    if (outcome === "running") {
      return t("chat.toolCards.waitingForAgents");
    }
    const action = outcome === "succeeded" ? "waitedFor" : "waitFor";
    return addressed?.names?.length
      ? t(`chat.toolCards.${action}NamedAgents`, {
          names: new Intl.ListFormat(getLocale(), { type: "conjunction" }).format(addressed.names),
        })
      : t(`chat.toolCards.${action}Agents`);
  }
  if (name === "skills_search" || name === "skills_read") {
    const action =
      name === "skills_search"
        ? byOutcome(outcome, "searchingSkills", "searchedSkills", "skillSearch")
        : byOutcome(outcome, "readingSkill", "readSkill", "readSkill");
    const skillTarget = name === "skills_search" ? args?.query : args?.name;
    return [
      t(`chat.toolCards.${action}`),
      typeof skillTarget === "string" ? skillTarget.trim() : undefined,
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (name === "subagents" && args?.action === "list") {
    return t(
      `chat.toolCards.${byOutcome(outcome, "listingSubagents", "listedSubagents", "listSubagents")}`,
    );
  }
  const sessionLabel =
    name === "sessions_history"
      ? byOutcome(outcome, "readingChat", "readChat", "chatRead")
      : name === "sessions_search"
        ? byOutcome(outcome, "searchingChats", "searchedChats", "chatSearch")
        : undefined;
  const context = name === "sessions_history" || addressed ? addressed?.name : detail;
  const action = !sessionLabel ? catalogToolOperation(card, outcome, addressed) : undefined;
  if (action) {
    return context && !action.hasTarget
      ? t("chat.toolCards.namedOperation", { action: action.label, name: context })
      : action.label;
  }
  return [
    sessionLabel ? t(`chat.toolCards.${sessionLabel}`) : resolveToolDisplayIdentity(toolName).label,
    context,
  ]
    .filter(Boolean)
    .join(" ");
}

const catalog: Readonly<Record<string, object>> =
  registerChatToolOperationsEnglish.catalog.chat.toolCards.operationLabels;

export function defaultAutomationLabel() {
  return t("chat.toolCards.operationLabels.automations.default.action");
}

function readToolReceipt(card: ToolCard): Record<string, unknown> {
  const details = asNullableRecord(card.details);
  return {
    ...safeParseJsonRecord(unwrapToolResultTextForDisplay(card.outputText ?? "")),
    ...(asNullableRecord(asNullableRecord(details?.result)?.details) ?? details),
  };
}

function readMessageReceipt(card: ToolCard): Record<string, unknown> | undefined {
  const receipt = readToolReceipt(card);
  if (receipt.status === "review_pending" && receipt.delivered === false) {
    return receipt;
  }
  if (receipt.ok === false) {
    return { ok: false };
  }
  return receipt.ok === true ? receipt : undefined;
}

function browserOperation(args: Record<string, unknown> | null, labels: object): string {
  const kind = asNullableRecord(args?.request)?.kind ?? args?.kind;
  if (typeof kind !== "string") {
    return "act";
  }
  const key = `act_${kind}`;
  return Object.hasOwn(labels, key) ? key : "act";
}

function describedNodeName(selector: unknown, details: unknown): string | undefined {
  if (typeof selector !== "string") {
    return undefined;
  }
  const node = selector.trim();
  if (!/^\p{L}[\p{L}\p{M}\p{N} '’-]*$/u.test(node)) {
    return undefined;
  }
  if (node.includes(" ")) {
    return node;
  }
  const receipt = asNullableRecord(details);
  const described = asNullableRecord(asNullableRecord(receipt?.result)?.details) ?? receipt;
  return node === described?.displayName && node !== described.nodeId ? node : undefined;
}

function completedMediaGenerationPhase(card: ToolCard, kind: string) {
  const details = asNullableRecord(card.details);
  const receipt = asNullableRecord(asNullableRecord(details?.result)?.details) ?? details;
  if (receipt?.action === "status" || receipt?.duplicateGuard === true) {
    return "action";
  }
  if (receipt?.async === true && typeof receipt.status === "string") {
    return receipt.status === "started" ? "requested" : "action";
  }
  if (Array.isArray(receipt?.attachments)) {
    return receipt.async !== true && receipt.attachments.length > 0 ? "done" : "action";
  }
  const output = unwrapToolResultTextForDisplay(card.outputText ?? "");
  const startedKind =
    /^(?:Review-before-delivery is enabled\.[^\n]*\n)?Background task started for (image|music|video) generation \([^\s()]+\)\./u.exec(
      output,
    )?.[1];
  if (startedKind === kind) {
    return "requested";
  }
  const generatedUnit =
    /^Generated [1-9]\d* (image|track|video)s? with [^/\n]+\/[^\n]+\.(?:\r?\n|$)/u.exec(
      output,
    )?.[1];
  return receipt?.async !== true && generatedUnit === (kind === "music" ? "track" : kind)
    ? "done"
    : "action";
}

function completedCrabboxPhase(card: ToolCard, operation: "create" | "stop") {
  const details = asNullableRecord(card.details);
  const receipt = asNullableRecord(asNullableRecord(details?.result)?.details) ?? details;
  if (operation === "create" && typeof receipt?.reused === "boolean") {
    return receipt.reused ? "reused" : "done";
  }
  if (operation === "stop" && receipt?.stopped === true && asNullableRecord(receipt.environment)) {
    return "done";
  }
  const output = unwrapToolResultTextForDisplay(card.outputText ?? "");
  if (operation === "create") {
    if (/^Reusing Crabbox \S+\.(?:\r?\n|$)/u.test(output)) {
      return "reused";
    }
    return /^Created Crabbox \S+\.(?:\r?\n|$)/u.test(output) ? "done" : "action";
  }
  if (/^Crabbox \S+ is detached from this conversation\.(?:\r?\n|$)/u.test(output)) {
    return "done";
  }
  return receipt?.stopped === true ||
    output.trim() === "No Crabbox is attached to this conversation. Nothing to stop."
    ? "nothingToStop"
    : "action";
}

const knowledgePublicationTools = new Set([
  "knowledge_annotate",
  "knowledge_correct",
  "knowledge_create_claim",
  "knowledge_create_relationship",
  "knowledge_edit_body",
  "knowledge_extract_section",
  "knowledge_merge",
  "knowledge_publish_batch",
  "knowledge_recall",
  "knowledge_reconcile_evidence",
  "knowledge_resume",
  "knowledge_save_page",
  "knowledge_supersede",
  "knowledge_unmerge",
  "knowledge_withdraw",
]);

function knowledgePublicationQualifier(receipt: Record<string, unknown> | null | undefined) {
  switch (receipt?.state) {
    case "published":
      return undefined;
    case "accepted":
      return "operationPendingPublication";
    case "conflict":
    case "rejected":
      return "operationNotApplied";
    case undefined:
      if (
        typeof receipt?.id === "string" &&
        /^\S{1,96}$/u.test(receipt.id) &&
        typeof receipt.revision === "number" &&
        Number.isSafeInteger(receipt.revision) &&
        receipt.revision > 0 &&
        typeof receipt.hash === "string" &&
        /^[a-f0-9]{64}$/u.test(receipt.hash)
      ) {
        return undefined;
      }
  }
  return "operationUnknown";
}

export function catalogToolOperation(
  card: ToolCard,
  outcome: ToolCardOutcome,
  addressed?: { name?: string },
): { label: string; hasTarget?: boolean; showOutcome?: true; reviewId?: string } | undefined {
  const call = unwrapToolCallForDisplay(card);
  const name = call.name.trim().toLowerCase();
  const args = asNullableRecord(
    name === AUTOMATIONS_TOOL_NAME && typeof call.args === "string"
      ? safeParseJsonRecord(call.args)
      : call.args,
  );
  const mediaGenerator =
    name === "image_generate" || name === "music_generate" || name === "video_generate";
  if (name === "toolsearch" || name === "tool_search") {
    const selecting =
      name === "toolsearch" &&
      typeof args?.query === "string" &&
      args.query.trim().startsWith("select:");
    const action = selecting
      ? outcome === "running"
        ? "selectingTools"
        : outcome === "succeeded"
          ? "selectedTools"
          : "selectTools"
      : outcome === "running"
        ? "searchingTools"
        : outcome === "succeeded"
          ? "searchedTools"
          : "searchTools";
    return { label: t(`chat.toolCards.${action}`) };
  }
  if (name === "sessions_list") {
    return {
      label: t(
        `chat.toolCards.${outcome === "running" ? "listingChats" : outcome === "succeeded" ? "listedChats" : "listChats"}`,
      ),
    };
  }
  const model = name === "session_status" ? normalizeOptionalString(args?.model) : undefined;
  if (model) {
    return {
      label: t("chat.toolCards.namedOperation", {
        action: resolveToolDisplayIdentity(call.name).label,
        name: model,
      }),
      hasTarget: true,
      showOutcome: true,
    };
  }
  if (outcome === "succeeded" && (name === "conversations_send" || name === "conversations_turn")) {
    const status =
      asNullableRecord(card.details)?.status ??
      safeParseJsonRecord(unwrapToolResultTextForDisplay(card.outputText ?? ""))?.status;
    const receipt =
      status === "sent" ||
      status === "queued" ||
      status === "suppressed" ||
      (name === "conversations_turn" && (status === "replied" || status === "timeout"))
        ? status
        : "unknown";
    return { label: t(`chat.toolCards.conversationDelivery.${receipt}`) };
  }
  let labelName = name;
  if (name === "knowledge_merge" && args?.undo === true) {
    labelName = "knowledge_unmerge";
  } else if (name === "knowledge_history" && typeof args?.sequence === "number") {
    labelName = "knowledge_revision";
  } else if (name === "knowledge_status" && args?.view === "diagnostics") {
    labelName = "knowledge_diagnostics";
  } else if (name === "knowledge_timeline" && args?.mode === "last_seen") {
    labelName = "knowledge_chronicle_last_seen";
  } else if (name === "knowledge_timeline" && args?.mode === "day" && args.week !== true) {
    labelName = "knowledge_chronicle_day";
  }
  const labels = Object.hasOwn(catalog, labelName) ? catalog[labelName] : undefined;
  if (!labels) {
    return undefined;
  }
  let action = typeof args?.action === "string" ? args.action : undefined;
  if (name === "message" && action === "react") {
    const receipt =
      outcome === "succeeded" && args?.dryRun !== true ? readMessageReceipt(card) : undefined;
    const removed = receipt?.removed;
    const clearCount = Array.isArray(removed)
      ? removed.length
      : typeof removed === "number"
        ? removed
        : undefined;
    if (args?.remove === true || receipt?.remove === true || removed === null) {
      action = "remove_reaction";
    } else if (
      clearCount !== undefined ||
      (typeof args?.emoji === "string"
        ? !args.emoji.trim()
        : args?.channel === "feishu" && args.clearAll === true)
    ) {
      action = "clear_reactions";
    }
    if (receipt?.ok === false || receipt?.dryRun === true) {
      return { label: t(`chat.toolCards.operationLabels.message.${action}.action`) };
    }
    if (receipt?.changed === false || removed === null || clearCount === 0) {
      return { label: t(`chat.toolCards.operationLabels.message.${action}.unchanged`) };
    }
  }
  if (name === "workboard_board_archive") {
    action = args?.archived === false ? "restore" : undefined;
  } else if (name === "workboard_verify") {
    action = args?.outcome === "confirmed" ? "confirmed" : undefined;
  } else if (name === "lobster" && action === "resume") {
    if (args?.cancel === true) {
      action = "cancel";
    } else if (args?.approve === false) {
      action = "decline";
    }
  }
  const key =
    name === "update_goal" && typeof args?.status === "string"
      ? `status_${args.status}`
      : name === "browser" && action === "act"
        ? browserOperation(args, labels)
        : name === "local_image" && args?.task === "ocr"
          ? "task_ocr"
          : mediaGenerator && args
            ? action?.trim().toLowerCase() || "generate"
            : action?.replaceAll(".", "_");
  let operation = key && Object.hasOwn(labels, key) ? key : "default";
  if (name === "browser" && operation === "navigate" && outcome === "succeeded") {
    const details = asNullableRecord(card.details);
    const receipt = asNullableRecord(asNullableRecord(details?.result)?.details) ?? details;
    if (receipt?.browserDownload === true || asNullableRecord(receipt?.download)) {
      operation = "download";
    }
  }
  if (name === "knowledge_attach" && args?.final === true) {
    operation = "final";
  } else if (
    (name === "knowledge_relink" || name === "knowledge_reconcile_evidence") &&
    args?.dryRun === true
  ) {
    operation = "preview";
  } else if (name === "knowledge_supersede" && args?.undo === true) {
    operation = "restore";
  }
  if (!Object.hasOwn(labels, operation)) {
    return undefined;
  }
  let qualifier: ReturnType<typeof knowledgePublicationQualifier>;
  const preview = args?.dryRun === true && operation !== "preview";
  let phase = preview
    ? "action"
    : outcome === "running"
      ? "running"
      : outcome === "succeeded"
        ? "done"
        : "action";
  if (name === "dismiss_task" && phase === "done" && readToolReceipt(card).dismissed === false) {
    phase = "action";
  }
  if (name === "session_project" && operation === "move" && phase === "done") {
    const status =
      asNullableRecord(card.details)?.status ?? safeParseJsonRecord(card.outputText ?? "")?.status;
    phase = status === "started" ? "requested" : status === "moved" ? "done" : "action";
  }
  if (mediaGenerator && operation === "generate" && phase === "done") {
    phase = completedMediaGenerationPhase(card, name.slice(0, -"_generate".length));
  }
  if (name === "crabbox" && phase === "done" && (operation === "create" || operation === "stop")) {
    phase = completedCrabboxPhase(card, operation);
  }
  if (name === "message" && phase === "done" && (operation === "send" || operation === "reply")) {
    const receipt = readMessageReceipt(card);
    if (receipt?.status === "review_pending") {
      return {
        label: t("chat.toolCards.waitingForReview"),
        reviewId: normalizeOptionalString(receipt.reviewId),
      };
    }
  }
  if (name === "message" && operation === "reply" && phase === "done") {
    const receipt = readMessageReceipt(card);
    const messageId = normalizeOptionalString(receipt?.messageId);
    if (
      !normalizeOptionalString(receipt?.repliedTo) ||
      !messageId ||
      ["ok", "unknown", "skipped", "suppressed"].includes(messageId) ||
      receipt?.dryRun === true ||
      receipt?.status === "suppressed"
    ) {
      phase = "action";
    }
  }
  const remember = name === "knowledge_remember";
  if (phase === "done" && (remember || knowledgePublicationTools.has(name))) {
    const details = asNullableRecord(card.details);
    const structured = asNullableRecord(asNullableRecord(details?.result)?.details) ?? details;
    const result =
      structured &&
      (remember ? "receipt" in structured : "state" in structured || "revision" in structured)
        ? structured
        : safeParseJsonRecord(unwrapToolResultTextForDisplay(card.outputText ?? ""));
    const receipt = remember ? asNullableRecord(result?.receipt) : result;
    const allDuplicates =
      remember &&
      result?.receipt === null &&
      Array.isArray(result.items) &&
      result.items.length > 0 &&
      result.items.every((item: unknown) => asNullableRecord(item)?.status === "duplicate");
    if (name === "knowledge_reconcile_evidence" && receipt?.state === "preview") {
      operation = "preview";
    } else if (!allDuplicates) {
      qualifier =
        operation === "preview" ? "operationUnknown" : knowledgePublicationQualifier(receipt);
      if (qualifier) {
        phase = "action";
      }
    }
  } else if (phase === "done" && (name === "knowledge_relink" || name === "knowledge_verify")) {
    const details = asNullableRecord(card.details);
    const result = {
      ...(asNullableRecord(asNullableRecord(details?.result)?.details) ?? details),
      ...safeParseJsonRecord(unwrapToolResultTextForDisplay(card.outputText ?? "")),
    };
    if (name === "knowledge_relink") {
      if (result.dryRun === true) {
        operation = "preview";
      } else if (
        operation !== "preview" &&
        typeof result.linked === "number" &&
        result.linked > 0
      ) {
        phase = "linked";
      }
    } else {
      phase =
        result.failed === 0 && typeof result.passed === "number" && result.passed > 0
          ? "done"
          : "checked";
    }
  }
  const queryBatch =
    name === "web_search" && Array.isArray(args?.queries) && args.queries.length > 1;
  const input =
    !queryBatch &&
    (name === "web_search" || name === "memory_search") &&
    typeof args?.query === "string"
      ? args.query
      : name === "wiki_get" && typeof args?.lookup === "string"
        ? args.lookup
        : undefined;
  const query = input
    ? truncateUtf16WithEllipsis(input.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim(), 120) ||
      undefined
    : undefined;
  const actionLabel = t(
    `chat.toolCards.operationLabels.${labelName}.${operation}.${phase}${query ? "WithQuery" : ""}`,
    query ? { query } : undefined,
  );
  const label = preview
    ? t("chat.toolCards.operationPreview", { action: actionLabel })
    : actionLabel;
  const target = queryBatch
    ? resolveWebSearchDetail(args)
    : name === "nodes" && operation === "describe"
      ? describedNodeName(args?.node, card.details)
      : addressed?.name;
  const named = target
    ? t("chat.toolCards.namedOperation", { action: label, name: target })
    : label;
  const hasTarget = Boolean(query || target);
  return qualifier
    ? { label: t(`chat.toolCards.${qualifier}`, { action: named }), hasTarget }
    : { label: named, hasTarget, showOutcome: true };
}
