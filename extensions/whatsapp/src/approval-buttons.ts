import { randomUUID } from "node:crypto";
import type { proto } from "baileys";
import type { ExecApprovalPendingView } from "openclaw/plugin-sdk/approval-handler-runtime";
import type { ExecApprovalReplyDecision } from "openclaw/plugin-sdk/approval-reply-runtime";
import { formatApprovalDisplayPath } from "openclaw/plugin-sdk/approval-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";

const BUTTON_PREFIX = "oc:exec:";
const LABELS = {
  "allow-once": "Allow once",
  deny: "Deny",
};

export function isWhatsAppExecShortcut(decision: ExecApprovalReplyDecision) {
  return decision === "allow-once" || decision === "deny";
}

export function approvalButtonId(token: string, decision: keyof typeof LABELS): string {
  return `${BUTTON_PREFIX}${token}:${decision}`;
}

export function formatWhatsAppApprovalFallback(
  approvalId: string,
  decisions: readonly ExecApprovalReplyDecision[],
): string {
  const example = decisions.includes("deny")
    ? "deny"
    : decisions.includes("allow-once")
      ? "allow-once"
      : decisions[0];
  const alternatives = decisions.filter((decision) => decision !== example);
  const command = `Reply with:\n/approve ${approvalId} ${example}`;
  return alternatives.length
    ? `${command}\nOr replace ${example} with ${alternatives.join(" or ")}.`
    : command;
}

export function buildWhatsAppApprovalCard(params: {
  view: ExecApprovalPendingView;
  agentName?: string;
  decisions: readonly ExecApprovalReplyDecision[];
}) {
  const { view, decisions } = params;
  const buttonDecisions = decisions.filter(isWhatsAppExecShortcut);
  const scope = view.metadata.find((entry) => entry.label === "Scope")?.value;
  if (!buttonDecisions.length || !view.commandText || (view.scope && !scope)) {
    return undefined;
  }
  const name = params.agentName?.trim() || view.agentId || "OpenClaw";
  const title = `${name} requests permission`;
  if (
    [title, view.cwd, view.host, view.nodeId, scope, ...(view.envKeys ?? [])].some(
      (field) => field && /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(field),
    )
  ) {
    return undefined;
  }
  const target =
    view.host === "gateway"
      ? "the gateway host"
      : view.host === "node"
        ? "a paired node"
        : view.host;
  const warnings = [view.warningText, ...(view.commandAnalysis?.warningLines ?? [])]
    .filter(Boolean)
    .join("\n");
  const details = [
    view.nodeId && `Node ID: ${view.nodeId}`,
    view.cwd && `Folder: ${formatApprovalDisplayPath(view.cwd)}`,
    view.envKeys?.length && `Environment overrides: ${view.envKeys.join(", ")}`,
    scope,
    view.ask === "always" && "Each run needs approval.",
  ]
    .filter(Boolean)
    .join("\n");
  const body = [
    target ? `Run this command on ${target}?` : "Run this command?",
    warnings && `*Warning:* ${warnings}`,
    `\`\`\`\n${view.commandText}\n\`\`\``,
    details,
    formatWhatsAppApprovalFallback(view.approvalId, decisions),
  ]
    .filter(Boolean)
    .join("\n\n");
  if (title.length > 60 || body.length > 1024 || view.commandText.includes("```")) {
    return undefined;
  }
  const token = randomUUID();
  return {
    token,
    title,
    body,
    expiresAtMs: view.expiresAtMs,
    buttons: buttonDecisions.map((decision) => ({
      id: approvalButtonId(token, decision),
      text: LABELS[decision],
    })),
  };
}

export type WhatsAppApprovalCard = NonNullable<ReturnType<typeof buildWhatsAppApprovalCard>>;

export function readWhatsAppApprovalButton(message: proto.IMessage | null | undefined) {
  const template = message?.templateButtonReplyMessage;
  const buttons = message?.buttonsResponseMessage;
  const interactive = message?.interactiveResponseMessage;
  if (!template && !buttons && !interactive) {
    return undefined;
  }
  const flow = interactive?.nativeFlowResponseMessage;
  const id = [
    template?.selectedId,
    buttons?.selectedButtonId,
    flow?.name === "quick_reply" && flow.paramsJson
      ? asOptionalRecord(safeParseJson(flow.paramsJson))?.id
      : undefined,
  ].find((value): value is string => typeof value === "string" && value.startsWith(BUTTON_PREFIX));
  if (!id) {
    return undefined;
  }
  const context = (template ?? buttons ?? interactive)?.contextInfo;
  const ambiguous = [template, buttons, interactive].filter(Boolean).length !== 1;
  return { id, messageId: ambiguous || context?.isForwarded ? undefined : context?.stanzaId };
}
