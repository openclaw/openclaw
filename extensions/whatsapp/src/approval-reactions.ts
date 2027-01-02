import type { WAMessage } from "baileys";
import type { ChannelApprovalKind } from "openclaw/plugin-sdk/approval-handler-runtime";
import {
  approvalReactionDecisionSetsMatch,
  buildApprovalReactionDeliveredBindingMarker,
  createApprovalReactionTargetStore,
  readApprovalReactionTargetRecord,
  settleApprovalReaction,
  listApprovalReactionBindings,
  readApprovalReactionDecisionList,
  readApprovalReactionDeliveredBinding,
  readApprovalReactionPresentationBinding,
  resolveTypedApprovalReactionTarget,
  type ApprovalReactionDeliveryBinding,
  type ApprovalReactionTargetRecord,
} from "openclaw/plugin-sdk/approval-reaction-runtime";
import type { ExecApprovalReplyDecision } from "openclaw/plugin-sdk/approval-reply-runtime";
import type { OutboundDeliveryResult } from "openclaw/plugin-sdk/channel-send-result";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { MessagePresentation } from "openclaw/plugin-sdk/interactive-runtime";
import { createPluginStateErrorReporter } from "openclaw/plugin-sdk/plugin-state-runtime";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import {
  isRecord,
  normalizeUniqueTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveWhatsAppAccount } from "./accounts.js";
import { getWhatsAppApprovalApprovers, whatsappApprovalAuth } from "./approval-auth.js";
import {
  approvalButtonId,
  formatWhatsAppApprovalFallback,
  isWhatsAppExecShortcut,
  readWhatsAppApprovalButton,
} from "./approval-buttons.js";
import { projectWhatsAppInboundMessage } from "./inbound/extract.js";
import { listWhatsAppDeliveredMessageIdentities } from "./inbound/send-result.js";
import {
  isDirectUserJid,
  isWhatsAppGroupJid,
  normalizeWhatsAppTarget,
} from "./normalize-target.js";
import { buildWhatsAppReactionTargetKey } from "./reaction-target.js";
import { getOptionalWhatsAppRuntime } from "./runtime.js";

const PERSISTENT_NAMESPACE = "whatsapp.approval-reactions";
const PERSISTENT_MAX_ENTRIES = 1000;
const DEFAULT_REACTION_TARGET_TTL_MS = 24 * 60 * 60 * 1000;
const DELIVERY_BINDING_CHANNEL_DATA_KEY = "whatsappApprovalReactionBindingV1";

type WhatsAppApprovalReactionResolution = {
  approvalId: string;
  approvalKind: ChannelApprovalKind;
  decision: ExecApprovalReplyDecision;
};

type WhatsAppApprovalReactionTarget = ApprovalReactionTargetRecord & {
  approvalKind: ChannelApprovalKind;
  buttonToken?: string;
};

type ResolvedWhatsAppApprovalReactionTarget = WhatsAppApprovalReactionResolution & {
  remoteJid: string;
};

const reportPersistentApprovalReactionError = createPluginStateErrorReporter(
  getOptionalWhatsAppRuntime,
  "whatsapp",
  "approval-reaction-state",
  "WhatsApp persistent approval reaction state failed",
);

const whatsappApprovalReactionTargets =
  createApprovalReactionTargetStore<WhatsAppApprovalReactionTarget>({
    namespace: PERSISTENT_NAMESPACE,
    maxEntries: PERSISTENT_MAX_ENTRIES,
    defaultTtlMs: DEFAULT_REACTION_TARGET_TTL_MS,
    openStore: (storeParams) => getOptionalWhatsAppRuntime()?.state.openKeyedStoreV2(storeParams),
    logPersistentError: reportPersistentApprovalReactionError,
    readPersistedTarget: (value) => {
      const target = readApprovalReactionTargetRecord(value);
      return target && isRecord(value) && typeof value.buttonToken === "string"
        ? { ...target, buttonToken: value.buttonToken }
        : target;
    },
  });

function reportApprovalBindingCorrelationMismatch(binding: {
  approvalId: string;
  approvalKind: string;
}): void {
  try {
    getOptionalWhatsAppRuntime()
      ?.logging.getChildLogger({ plugin: "whatsapp", feature: "approval-reaction-state" })
      .warn("WhatsApp approval prompt text failed binding correlation; reactions disabled", {
        approvalId: binding.approvalId,
        approvalKind: binding.approvalKind,
      });
  } catch {}
}

const APPROVAL_ID_LINE_RE = /^\s*ID:\s*(\S(?:.*\S)?)\s*$/i;
const APPROVAL_KIND_LINE_RE = /^\s*(?:\S+\s+)?(Exec|Plugin) approval required\s*$/i;

function visibleApprovalBindingMatches(
  text: string | null | undefined,
  binding: ApprovalReactionDeliveryBinding,
): boolean {
  const body = text?.trimEnd() ?? "";
  const lines = body.split(/\r?\n/).map((line) => line.replace(/\*\*/g, ""));
  const kindMatches = lines
    .map((line) => line.match(APPROVAL_KIND_LINE_RE))
    .filter((match): match is RegExpMatchArray => Boolean(match));
  const idMatches = lines
    .map((line) => line.match(APPROVAL_ID_LINE_RE))
    .filter((match): match is RegExpMatchArray => Boolean(match));
  const visibleKind = kindMatches[0]?.[1]?.toLowerCase();
  if (kindMatches.length !== 1 || visibleKind !== binding.approvalKind) {
    return false;
  }
  if (binding.approvalKind === "exec") {
    const expected = formatWhatsAppApprovalFallback(binding.approvalId, binding.allowedDecisions);
    if (
      idMatches.length !== 0 ||
      !body.endsWith(`\n${expected}`) ||
      lines.filter((line) => /^\s*(?:Reply with:\s*)?\/approve\b/i.test(line)).length !== 1
    ) {
      return false;
    }
  } else if (idMatches.length !== 1 || idMatches[0]?.[1] !== binding.approvalId) {
    return false;
  }

  const hintIndices = lines.flatMap((line, index) =>
    line.trim().toLowerCase() === "react with:" ? [index] : [],
  );
  if (hintIndices.length !== 1) {
    return false;
  }
  const hintIndex = hintIndices[0];
  if (hintIndex === undefined) {
    return false;
  }
  let cursor = hintIndex + 1;
  while (cursor < lines.length && !lines[cursor]?.trim()) {
    cursor += 1;
  }
  const decisionLines: string[] = [];
  while (cursor < lines.length) {
    const decisionLine = lines[cursor]?.trim();
    if (!decisionLine) {
      break;
    }
    decisionLines.push(decisionLine);
    cursor += 1;
  }
  const knownBindings = listApprovalReactionBindings({
    allowedDecisions: ["allow-once", "allow-always", "deny"],
  });
  const visibleDecisions = decisionLines.map(
    (line) => knownBindings.find((entry) => `${entry.emoji} ${entry.label}` === line)?.decision,
  );
  const decisions = readApprovalReactionDecisionList(visibleDecisions);
  if (!decisions) {
    return false;
  }
  const expected =
    binding.approvalKind === "exec"
      ? binding.allowedDecisions.filter(isWhatsAppExecShortcut)
      : binding.allowedDecisions;
  return approvalReactionDecisionSetsMatch(expected, decisions);
}

export function prepareWhatsAppApprovalPayloadForDelivery(params: {
  payload: ReplyPayload;
  presentation: MessagePresentation;
}): ReplyPayload | null {
  const binding = readApprovalReactionPresentationBinding(params);
  if (!binding) {
    return null;
  }
  if (!visibleApprovalBindingMatches(params.payload.text, binding)) {
    reportApprovalBindingCorrelationMismatch(binding);
    return null;
  }
  return {
    ...params.payload,
    channelData: {
      ...params.payload.channelData,
      [DELIVERY_BINDING_CHANNEL_DATA_KEY]: buildApprovalReactionDeliveredBindingMarker(binding),
    },
  };
}

export async function registerWhatsAppApprovalReactionTarget(params: {
  accountId: string;
  remoteJid: string;
  messageId: string;
  approvalId: string;
  approvalKind: ChannelApprovalKind;
  allowedDecisions: readonly ExecApprovalReplyDecision[];
  buttonToken?: string;
  ttlMs?: number;
}): Promise<WhatsAppApprovalReactionTarget | null> {
  const key = buildWhatsAppReactionTargetKey(params);
  const approvalId = params.approvalId.trim();
  const allowedDecisions = listApprovalReactionBindings({
    allowedDecisions: params.allowedDecisions,
  }).map((binding) => binding.decision);
  if (
    !key ||
    !approvalId ||
    (params.approvalKind !== "exec" &&
      params.approvalKind !== "plugin" &&
      params.approvalKind !== "system-agent") ||
    allowedDecisions.length === 0
  ) {
    return null;
  }
  const target: WhatsAppApprovalReactionTarget = {
    approvalId,
    approvalKind: params.approvalKind,
    allowedDecisions,
    ...(params.buttonToken ? { buttonToken: params.buttonToken } : {}),
  };
  await whatsappApprovalReactionTargets.register(key, target, { ttlMs: params.ttlMs });
  return target;
}

export async function registerWhatsAppApprovalReactionTargetForDeliveredPayload(params: {
  cfg: OpenClawConfig;
  target: { channel: string; to: string; accountId?: string | null };
  payload: ReplyPayload;
  results: readonly OutboundDeliveryResult[];
  ttlMs?: number;
}): Promise<boolean> {
  if (params.target.channel.trim().toLowerCase() !== "whatsapp") {
    return false;
  }
  const binding = readApprovalReactionDeliveredBinding({
    payload: params.payload,
    channelDataKey: DELIVERY_BINDING_CHANNEL_DATA_KEY,
  });
  if (!binding) {
    return false;
  }
  if (!visibleApprovalBindingMatches(params.payload.text, binding)) {
    reportApprovalBindingCorrelationMismatch(binding);
    return false;
  }
  const accountId = resolveWhatsAppAccount({
    cfg: params.cfg,
    accountId: params.target.accountId,
  }).accountId;
  const registrations: Promise<WhatsAppApprovalReactionTarget | null>[] = [];
  for (const { messageId, remoteJid } of listWhatsAppDeliveredMessageIdentities(
    params.results,
    (channel) => !channel || channel === "whatsapp",
  )) {
    registrations.push(
      registerWhatsAppApprovalReactionTarget({
        accountId,
        remoteJid,
        messageId,
        approvalId: binding.approvalId,
        approvalKind: binding.approvalKind,
        allowedDecisions: binding.allowedDecisions,
        ttlMs: params.ttlMs,
      }),
    );
  }
  return (await Promise.all(registrations)).some(Boolean);
}

export async function unregisterWhatsAppApprovalReactionTarget(params: {
  accountId: string;
  remoteJid: string;
  messageId: string;
}): Promise<void> {
  const key = buildWhatsAppReactionTargetKey(params);
  if (!key) {
    return;
  }
  await whatsappApprovalReactionTargets.delete(key);
}

export async function resolveWhatsAppApprovalReactionTargetWithPersistence(params: {
  accountId: string;
  remoteJid: string;
  messageId: string;
  reactionKey: string;
  buttonId?: string;
}): Promise<WhatsAppApprovalReactionResolution | null> {
  const key = buildWhatsAppReactionTargetKey(params);
  if (!key) {
    return null;
  }
  const target = await whatsappApprovalReactionTargets.lookup(key);
  if (params.buttonId) {
    const token = target?.buttonToken;
    if (!token || target?.approvalKind !== "exec") {
      return null;
    }
    const decision = target.allowedDecisions.find(
      (choice) =>
        isWhatsAppExecShortcut(choice) && approvalButtonId(token, choice) === params.buttonId,
    );
    return decision
      ? { approvalId: target.approvalId, approvalKind: target.approvalKind, decision }
      : null;
  }
  const resolved = resolveTypedApprovalReactionTarget({ target, reactionKey: params.reactionKey });
  if (
    !resolved ||
    (resolved.approvalKind === "exec" && !isWhatsAppExecShortcut(resolved.decision))
  ) {
    return null;
  }
  return {
    approvalId: resolved.approvalId,
    approvalKind: resolved.approvalKind,
    decision: resolved.decision,
  };
}
function isUnambiguousButtonEnvelope(raw: WAMessage["message"], content: WAMessage["message"]) {
  let current: unknown = raw;
  while (isRecord(current)) {
    const fields = Object.entries(current).filter(
      ([key, value]) => key !== "messageContextInfo" && value != null,
    );
    const [field] = fields;
    if (
      !field ||
      fields.length !== 1 ||
      field[0] === "editedMessage" ||
      field[0] === "protocolMessage"
    ) {
      return false;
    }
    if (current === content) {
      return true;
    }
    const wrapper = field[1];
    if (!isRecord(wrapper) || (isRecord(wrapper.contextInfo) && wrapper.contextInfo.isForwarded)) {
      return false;
    }
    current = wrapper.message;
  }
  return false;
}

export async function maybeResolveWhatsAppApprovalReaction(params: {
  cfg: OpenClawConfig;
  accountId: string;
  msg: WAMessage;
  selfJid?: string | null;
  selfLid?: string | null;
  resolveInboundJid: (jid: string | null | undefined) => Promise<string | null>;
  resolveReactionTargetJids?: (jid: string) => Promise<readonly string[]>;
  logVerboseMessage?: (message: string) => void;
}): Promise<boolean> {
  const { msg, selfJid, selfLid } = params;
  const reaction = msg.message?.reactionMessage;
  const content = projectWhatsAppInboundMessage(msg.message ?? undefined).at(-1);
  const button = readWhatsAppApprovalButton(content);
  if (!reaction && !button) {
    return false;
  }
  const reactionKey = reaction?.text?.trim() ?? "";
  const messageId = button ? button.messageId : reaction?.key?.id?.trim();
  const conversationId = normalizeWhatsAppTarget(msg.key?.remoteJid ?? "");
  if (
    button &&
    (reaction ||
      !isUnambiguousButtonEnvelope(msg.message, content) ||
      messageId !== messageId?.trim() ||
      !isDirectUserJid(msg.key?.remoteJid ?? ""))
  ) {
    return true;
  }
  const remoteJids = normalizeUniqueTrimmedStringList([
    reaction?.key?.remoteJid,
    msg.key?.remoteJid,
  ]);
  const actorJid =
    (!button && msg.key?.participant?.trim()) ||
    (msg.key?.fromMe
      ? (selfLid?.trim() ?? selfJid?.trim() ?? "")
      : (msg.key?.remoteJid?.trim() ?? ""));
  if ((!button && !reactionKey) || !messageId || remoteJids.length === 0 || !actorJid) {
    return Boolean(button);
  }
  const { accountId, resolveReactionTargetJids, logVerboseMessage } = params;
  const candidateRemoteJids: string[] = [];
  for (const observedRemoteJid of remoteJids) {
    candidateRemoteJids.push(observedRemoteJid);
    try {
      candidateRemoteJids.push(...((await resolveReactionTargetJids?.(observedRemoteJid)) ?? []));
    } catch (error) {
      logVerboseMessage?.(
        `whatsapp: approval reaction target JID mapping failed for ${observedRemoteJid}: ${String(error)}`,
      );
    }
  }

  let matchedTarget: ResolvedWhatsAppApprovalReactionTarget | null = null;
  for (const remoteJid of normalizeUniqueTrimmedStringList(candidateRemoteJids)) {
    if (
      (isWhatsAppGroupJid(remoteJid) || (conversationId && isWhatsAppGroupJid(conversationId))) &&
      normalizeWhatsAppTarget(remoteJid) !== conversationId
    ) {
      continue;
    }
    const candidateTarget = await resolveWhatsAppApprovalReactionTargetWithPersistence({
      accountId,
      remoteJid,
      messageId,
      reactionKey,
      buttonId: button?.id,
    });
    if (candidateTarget) {
      matchedTarget = { ...candidateTarget, remoteJid };
      break;
    }
  }
  const target = matchedTarget;
  if (!target) {
    return Boolean(button);
  }

  const actorId = await params.resolveInboundJid(actorJid);
  if (!actorId) {
    params.logVerboseMessage?.(
      `whatsapp: approval reaction ignored for ${target.approvalId}; missing actor identity`,
    );
    return true;
  }

  await settleApprovalReaction({
    request: {
      cfg: params.cfg,
      approvalId: target.approvalId,
      approvalKind: target.approvalKind,
      decision: target.decision,
      channel: "whatsapp",
      accountId: params.accountId,
      senderId: actorId,
      conversationId: target.remoteJid,
    },
    approvers: getWhatsAppApprovalApprovers({ cfg: params.cfg, accountId: params.accountId }),
    authorizeActorAction: (input) => whatsappApprovalAuth.authorizeActorActionAsync(input),
    loadResolver: async () =>
      (await import("openclaw/plugin-sdk/approval-gateway-runtime")).resolveApprovalOverGateway,
    clearTarget: () =>
      unregisterWhatsAppApprovalReactionTarget({
        accountId: params.accountId,
        remoteJid: target.remoteJid,
        messageId,
      }),
    onResolved: (result) => {
      const canonicalDecision =
        "decision" in result.approval ? ` decision=${result.approval.decision}` : "";
      params.logVerboseMessage?.(
        result.applied
          ? `whatsapp: approval reaction applied id=${target.approvalId} sender=${actorId} status=${result.approval.status}${canonicalDecision}`
          : `whatsapp: approval reaction already resolved id=${target.approvalId} sender=${actorId} status=${result.approval.status}${canonicalDecision}`,
      );
    },
    logVerboseMessage: params.logVerboseMessage,
  });
  return true;
}
