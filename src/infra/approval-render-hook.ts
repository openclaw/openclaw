import type { ApprovalResolveResult } from "../../packages/gateway-protocol/src/schema/approvals.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import type {
  PluginHookApprovalRenderContext,
  PluginHookApprovalRenderEvent,
  PluginHookApprovalRenderResult,
} from "../plugins/hook-types.js";
import type { HookRunner } from "../plugins/hooks.js";
import type { ApprovalViewModel } from "./approval-view-model.types.js";
import type { ExecApprovalDecision } from "./exec-approvals-core.js";

const log = createSubsystemLogger("approvals/render-hook");

/** Telegram's text limit is the tightest native card limit; keep the whole card deliverable. */
export const APPROVAL_RENDER_TEXT_MAX_CHARS = 3_800;
/** Button labels longer than this stop being buttons on small screens. */
export const APPROVAL_RENDER_LABEL_MAX_CHARS = 64;

const DECISIONS: readonly ExecApprovalDecision[] = ["allow-once", "allow-always", "deny"];

type ApprovalRenderRunner = Pick<HookRunner, "hasHooks" | "runApprovalRender">;

type ApprovalRenderTarget = {
  channel: string;
  accountId?: string | null;
  hookRunner?: ApprovalRenderRunner | null;
};

function optionalString(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function resolveRunner(target: ApprovalRenderTarget): ApprovalRenderRunner | null {
  const runner = target.hookRunner === undefined ? getGlobalHookRunner() : target.hookRunner;
  return runner?.hasHooks("approval_render") ? runner : null;
}

function sanitizeText(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  return value.length > APPROVAL_RENDER_TEXT_MAX_CHARS
    ? `${value.slice(0, APPROVAL_RENDER_TEXT_MAX_CHARS - 1)}…`
    : value;
}

function sanitizeLabels(value: unknown): Partial<Record<ExecApprovalDecision, string>> | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const labels: Partial<Record<ExecApprovalDecision, string>> = {};
  for (const decision of DECISIONS) {
    const raw = (value as Record<string, unknown>)[decision];
    // Labels are single-line button text; a blank label would hide the decision.
    const label = typeof raw === "string" ? raw.replace(/\s+/gu, " ").trim() : "";
    if (label) {
      labels[decision] = label.slice(0, APPROVAL_RENDER_LABEL_MAX_CHARS);
    }
  }
  return Object.keys(labels).length > 0 ? labels : undefined;
}

async function runHook(
  runner: ApprovalRenderRunner,
  event: PluginHookApprovalRenderEvent,
  ctx: PluginHookApprovalRenderContext,
): Promise<PluginHookApprovalRenderResult | undefined> {
  try {
    const result = await runner.runApprovalRender(event, ctx);
    if (!result) {
      return undefined;
    }
    const text = sanitizeText(result.text);
    const actionLabels = sanitizeLabels(result.actionLabels);
    return text || actionLabels ? { text, actionLabels } : undefined;
  } catch (error) {
    // Rendering is cosmetic: an approval must still reach its reviewer.
    log.warn(`approval_render failed for approval=${event.approvalId}: ${String(error)}`);
    return undefined;
  }
}

function buildEventFromView(
  view: ApprovalViewModel & { approvalKind: "exec" | "plugin" },
  target: ApprovalRenderTarget,
): PluginHookApprovalRenderEvent {
  const event: PluginHookApprovalRenderEvent = {
    approvalId: view.approvalId,
    approvalKind: view.approvalKind,
    phase: view.phase,
    surface: "card",
    channel: target.channel,
    accountId: optionalString(target.accountId),
    agentId: optionalString(view.agentId),
  };
  if (view.approvalKind === "exec") {
    event.commandText = view.commandText;
    event.commandPreview = optionalString(view.commandPreview);
    event.warningText = optionalString(view.warningText);
    event.host = optionalString(view.host);
    event.nodeId = optionalString(view.nodeId);
    event.cwd = optionalString(view.cwd);
  } else {
    event.title = view.title;
    event.description = optionalString(view.description);
    event.severity = view.severity;
    event.pluginId = optionalString(view.pluginId);
    event.toolName = optionalString(view.toolName);
  }
  if (view.phase === "pending") {
    event.expiresAtMs = view.expiresAtMs;
    event.actions = view.actions.map((action) => ({
      decision: action.decision,
      label: action.label,
    }));
  } else if (view.phase === "resolved") {
    event.decision = view.decision;
    event.resolvedBy = optionalString(view.resolvedBy);
  }
  return event;
}

/**
 * Let `approval_render` plugins replace the reviewer-facing text and button labels
 * of a native approval card. Returns the same view object when nothing changes, so
 * channels without plugins keep their current output byte-for-byte.
 */
export async function applyApprovalRenderHook<TView extends ApprovalViewModel>(
  view: TView,
  target: ApprovalRenderTarget & { sessionKey?: string | null },
): Promise<TView> {
  if (view.approvalKind !== "exec" && view.approvalKind !== "plugin") {
    // OpenClaw system changes keep core wording so plugins cannot reword them.
    return view;
  }
  const runner = resolveRunner(target);
  if (!runner) {
    return view;
  }
  const rendered = await runHook(
    runner,
    buildEventFromView(view as ApprovalViewModel & { approvalKind: "exec" | "plugin" }, target),
    {
      channelId: target.channel,
      accountId: optionalString(target.accountId),
      agentId: optionalString(view.agentId),
      sessionKey:
        optionalString(target.sessionKey) ??
        (view.approvalKind === "exec" ? optionalString(view.sessionKey) : undefined),
    },
  );
  if (!rendered) {
    return view;
  }
  const next = { ...view, ...(rendered.text ? { renderedText: rendered.text } : {}) };
  const labels = rendered.actionLabels;
  if (labels && next.phase === "pending") {
    // Only the label changes; decision, command and callback action stay core-owned.
    return {
      ...next,
      actions: next.actions.map((action) =>
        labels[action.decision] ? { ...action, label: labels[action.decision] } : action,
      ),
    } as TView;
  }
  return next as TView;
}

/**
 * Render the receipt shown to the reviewer who pressed an approval button.
 * Returns undefined to keep the channel's default receipt.
 */
export async function renderApprovalReceiptText(
  result: ApprovalResolveResult,
  target: ApprovalRenderTarget,
): Promise<string | undefined> {
  const approval = result.approval;
  const presentation = approval.presentation;
  if (!presentation || presentation.kind === "system-agent") {
    return undefined;
  }
  let phase: "resolved" | "expired";
  if (approval.status === "allowed" || approval.status === "denied") {
    phase = "resolved";
  } else if (approval.status === "expired") {
    phase = "expired";
  } else {
    return undefined;
  }
  const runner = resolveRunner(target);
  if (!runner) {
    return undefined;
  }
  const event: PluginHookApprovalRenderEvent = {
    approvalId: approval.id,
    approvalKind: presentation.kind,
    phase,
    surface: "receipt",
    channel: target.channel,
    accountId: optionalString(target.accountId),
    agentId: optionalString(presentation.agentId),
    applied: result.applied,
  };
  if (presentation.kind === "exec") {
    event.commandText = presentation.commandText;
    event.commandPreview = optionalString(presentation.commandPreview);
    event.warningText = optionalString(presentation.warningText);
    event.host = optionalString(presentation.host);
    event.nodeId = optionalString(presentation.nodeId);
  } else {
    event.title = presentation.title;
    event.description = optionalString(presentation.description);
    event.severity = presentation.severity;
    event.pluginId = optionalString(presentation.pluginId);
    event.toolName = optionalString(presentation.toolName);
  }
  if (phase === "resolved" && "decision" in approval && approval.decision) {
    event.decision = approval.decision as ExecApprovalDecision;
  }
  const rendered = await runHook(runner, event, {
    channelId: target.channel,
    accountId: optionalString(target.accountId),
    agentId: event.agentId,
  });
  return rendered?.text;
}
