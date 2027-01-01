import "../styles/exec-approval-card.css";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  For,
  Show,
  createMemo,
  createSignal,
  createUniqueId,
  onSettled,
  useContext,
} from "solid-js";
import type { GatewaySessionRow } from "../api/types.ts";
import { CONTROL_UI_DOCUMENT_ROUTE_PATHS, normalizeBasePath } from "../app-route-paths.ts";
import { grantsForSession } from "../app/approval-presentation.ts";
import { missingLoginTarget } from "../app/approval-records.ts";
import {
  canDecideApproval,
  compactApprovalCommand,
  requiresLoginReview,
  type ExecApprovalDecision,
  type ExecApprovalRequest,
} from "../app/exec-approval.ts";
import { isDecisionUnknown } from "../app/overlays-readback.ts";
import { registerApprovalsEnglish } from "../i18n/locales/en-approvals.ts";
import { formatCountdown } from "../lib/format.ts";
import {
  formatKeyboardShortcutParts,
  isApplePlatform,
  KEYBOARD_SHORTCUT_COMBOS,
} from "../lib/keyboard-shortcut-contract.ts";
import { useOptionalApplication } from "../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { resolveSessionDisplayName } from "../lib/session-display.ts";
import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
import { defineSolidBridge } from "../lib/solid-bridge.ts";
import type { JSX as SolidJSX } from "../types/solid-elements.d.ts";
import { ApprovalAgentAvatar, createApprovalAgentLabel } from "./approval-agent.tsx";
import {
  ApprovalCountdown,
  approvalRemainingLabel,
  readApprovalTime,
} from "./approval-countdown.tsx";
import { createApprovalDecisionPresentation } from "./approval-decision-presentation.ts";
import {
  approvalHostLabel,
  summarizeApprovalScopeLabel,
  ApprovalTurnLabel,
  displayLoginDirectory,
  ExecApprovalBody,
  MobileExecApprovalBody,
  renderApprovalWarning,
  renderMetaRow,
  renderPluginBody,
} from "./exec-approval-content.tsx";
import { PluginApprovalArguments } from "./plugin-approval-arguments.tsx";
import { inboxDecisionLabel, inboxDecisionOrder } from "./sidebar-approval-decisions.ts";
import {
  SidebarAttentionFocusContext,
  sidebarAttentionFocusRef,
} from "./sidebar-attention-focus.ts";
import { Icon } from "./solid/icon.tsx";
import { KeyboardShortcut } from "./solid/kbd.tsx";

registerEnglishCatalog(registerApprovalsEnglish);

function approvalReviewPath(
  approval: Pick<ExecApprovalRequest, "id" | "urlPath">,
  basePath = "",
): string {
  return (
    approval.urlPath ??
    `${normalizeBasePath(basePath)}${CONTROL_UI_DOCUMENT_ROUTE_PATHS.approval}/${encodeURIComponent(approval.id)}`
  );
}

function formatApprovalDecisionShortcut(decision: ExecApprovalDecision) {
  if (!isApplePlatform()) {
    const combo =
      decision === "allow-once"
        ? KEYBOARD_SHORTCUT_COMBOS.modifiedEnter
        : decision === "allow-always"
          ? KEYBOARD_SHORTCUT_COMBOS.approveAlways
          : KEYBOARD_SHORTCUT_COMBOS.denyApproval;
    return formatKeyboardShortcutParts(combo, false).join("");
  }
  return decision === "allow-once"
    ? "Ctrl/Cmd+Enter"
    : decision === "allow-always"
      ? "Ctrl/Cmd+Shift+Enter"
      : "Ctrl/Cmd+D";
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-approval-countdown": HTMLAttributes<HTMLElement>;
      "openclaw-sidebar-approval-row": HTMLAttributes<HTMLElement>;
    }
  }
}

const DEFAULT_EXEC_APPROVAL_DECISIONS = [
  "allow-once",
  "allow-always",
  "deny",
] as const satisfies readonly ExecApprovalDecision[];
const MODAL_DECISION_ORDER = [
  "deny",
  "allow-always",
  "allow-once",
] as const satisfies readonly ExecApprovalDecision[];

export type ExecApprovalCardProps = {
  approval: ExecApprovalRequest;
  sourceSession?: GatewaySessionRow;
  currentSessionKey?: string;
  nodeDisplayName?: string;
  busy: boolean;
  connected: boolean;
  canGrant: boolean;
  error: string | null;
  variant: "inline" | "modal";
  presentation?: "mobile";
  queueCount?: number;
  pendingCount?: number;
  onOpenPending?: (opener: HTMLButtonElement) => void;
  onReviewHeading?: (element: HTMLDivElement) => void;
  renderPendingQueue?: (agentLabel: (id: string) => string) => SolidJSX.Element;
  onDecision: (approvalId: string, decision: ExecApprovalDecision) => void | Promise<void>;
  onDecisionReady?: (decide: ExecApprovalCardProps["onDecision"], deciding: () => boolean) => void;
};

type SidebarApprovalRowProps = {
  approval: ExecApprovalRequest;
  busy: boolean;
  connected: boolean;
  canGrant: boolean;
  error: string | null;
  openSessionHref?: string;
  sessionTitle?: string | null;
  onDecision: (event: Event, approvalId: string, decision: ExecApprovalDecision) => void;
  onOpenSession?: (event: MouseEvent) => void;
};

function renderChip(kind: "plugin" | "agent", id?: string | null, label = id) {
  return id ? (
    <span
      class={["exec-approval-chip", { mono: label === id }]}
      data-approval-chip={kind}
      title={label !== id ? id : undefined}
    >
      {label}
    </span>
  ) : undefined;
}

function approvalDecisionLabel(decision: ExecApprovalDecision, approval: ExecApprovalRequest) {
  if (approval.kind === "system-agent" && decision !== "deny") {
    return t("execApproval.reviewChange");
  }
  const proposal = approval.kind === "exec" ? approval.request.streamProposal : undefined;
  if (proposal && decision !== "allow-always") {
    return t(
      decision === "deny"
        ? "execApproval.cancelWatcher"
        : proposal.operation === "add"
          ? "execApproval.startWatcher"
          : "execApproval.saveWatcher",
    );
  }
  if (approval.kind === "plugin" && Array.isArray(approval.pluginActions)) {
    for (const action of approval.pluginActions) {
      if (isRecord(action) && action.kind === "decision" && action.decision === decision) {
        const label = normalizeOptionalString(action.label);
        if (label) {
          return label;
        }
      }
    }
  }
  const scope = approval.request.scope;
  if (decision === "allow-always" && grantsForSession(scope)) {
    return t("execApproval.allowForSession");
  }
  if (
    decision === "allow-always" &&
    approval.kind === "exec" &&
    scope?.kind === "standing-grant" &&
    scope.expiresInDays !== undefined
  ) {
    return t(
      scope.expiresInDays === 1
        ? "execApproval.alwaysAllowForDay"
        : "execApproval.alwaysAllowForDays",
      { days: String(scope.expiresInDays) },
    );
  }
  return t(
    decision === "allow-once"
      ? "execApproval.allowOnce"
      : decision === "allow-always"
        ? "execApproval.alwaysAllow"
        : "execApproval.deny",
  );
}

function decisionClass(decision: ExecApprovalDecision) {
  return decision === "allow-once" ? "btn primary" : decision === "deny" ? "btn danger" : "btn";
}

export function resolveApprovalDecisions(
  active: ExecApprovalRequest,
): readonly ExecApprovalDecision[] {
  if (missingLoginTarget(active.kind, active.request)) {
    return (active.request.allowedDecisions ?? ["deny"]).filter((decision) => decision === "deny");
  }
  if (active.request.allowedDecisions?.length) {
    return active.request.allowedDecisions;
  }
  return active.kind === "exec" && active.request.ask === "always"
    ? ["allow-once", "deny"]
    : DEFAULT_EXEC_APPROVAL_DECISIONS;
}

export function approvalTitle(active: ExecApprovalRequest): string {
  return active.kind === "exec"
    ? (active.request.streamProposal?.name ?? t("execApproval.execApprovalNeeded"))
    : (active.pluginTitle ?? t("execApproval.pluginApprovalNeeded"));
}

function LoginTarget(props: { approval: ExecApprovalRequest }) {
  const application = useOptionalApplication();
  const request = () => props.approval.request;
  return (
    <Show when={requiresLoginReview(props.approval.kind, request().warningText)}>
      <div class="exec-approval-scope" style={{ "overflow-wrap": "anywhere" }}>
        <Show
          when={!missingLoginTarget(props.approval.kind, request())}
          fallback={
            <a href={approvalReviewPath(props.approval, application?.basePath)}>
              {t("execApproval.details")}
            </a>
          }
        >
          {approvalHostLabel(request().host)}
          <Show when={request().host === "node"}>
            {" "}
            <bdi class="mono">{request().nodeId}</bdi>
          </Show>
          <Show when={request().agentId?.trim()}>
            {(agent) => (
              <>
                {" · "}
                {t("chat.messages.agentName")} <bdi class="mono">{agent()}</bdi>
              </>
            )}
          </Show>
        </Show>
      </div>
    </Show>
  );
}

function DecisionError(
  props: Pick<ExecApprovalCardProps, "approval" | "connected" | "error"> & { class: string },
) {
  const application = useOptionalApplication();
  const focus = useContext(SidebarAttentionFocusContext);
  const checking = () => props.error === t("execApproval.decisionChecking");
  const check = (event: Event) => {
    const work = !checking() && application?.overlays.checkDecision(props.approval.id);
    if (work && event.currentTarget instanceof HTMLElement) {
      void focus?.keepRow(event.currentTarget, work);
    }
  };
  return (
    <div class={props.class} role="alert">
      {props.error}{" "}
      <Show when={isDecisionUnknown(props.error)}>
        <button
          ref={focus?.ref()}
          type="button"
          class="btn btn--xs"
          aria-label={t("execApproval.decisionRequest", {
            decision: t("execApproval.checkAgain"),
            command: compactApprovalCommand(props.approval.request.command),
          })}
          disabled={!props.connected}
          aria-disabled={checking() ? "true" : undefined}
          onClick={check}
        >
          {t("execApproval.checkAgain")}
        </button>
      </Show>
    </div>
  );
}

export function SidebarApprovalRow(props: SidebarApprovalRowProps) {
  const busy = () => props.busy || isDecisionUnknown(props.error);
  const application = useOptionalApplication();
  const approval = createMemo(() => props.approval);
  const canGrant = () => canDecideApproval(approval(), props.canGrant);
  const decisions = createMemo(() => inboxDecisionOrder(resolveApprovalDecisions(approval())));
  const offersAlways = () => canGrant() && decisions().includes("allow-always");
  const showPluginTerms = () =>
    approval().kind === "plugin" &&
    approval().request.allowedDecisions?.includes("allow-always") &&
    Boolean(approval().pluginDescription);
  const nowMs = createMemo(() => readApprovalTime(approval().expiresAtMs));
  const expired = () => approval().expiresAtMs <= nowMs();
  const login = createMemo(() =>
    requiresLoginReview(approval().kind, approval().request.warningText),
  );
  const command = createMemo(() =>
    login() ? approval().request.command : compactApprovalCommand(approval().request.command),
  );
  const sessionTitle = createMemo(() => {
    const sessionKey = approval().request.sessionKey?.trim();
    return (
      props.sessionTitle ??
      (sessionKey ? resolveSessionDisplayName(sessionKey) : approvalTitle(approval()))
    );
  });
  const expiryUrgent = () => expired() || approval().expiresAtMs - nowMs() < 60_000;
  const expiryLabel = () => approvalRemainingLabel(approval().expiresAtMs, nowMs());
  const reviewOnlyMessage = () => t("execApproval.reviewOnly");
  const grantError = () => props.error === reviewOnlyMessage();
  return (
    <openclaw-sidebar-approval-row style={{ display: "contents" }}>
      <article
        class="sidebar-approval-row sidebar-issues-panel__details--warning"
        data-attention-kind="pendingApproval"
        data-approval-id={approval().id}
      >
        <span class="sidebar-issues-panel__icon sidebar-approval-row__icon" aria-hidden="true">
          <Icon name="shieldQuestion" />
        </span>
        <div class="sidebar-approval-row__content">
          <div
            ref={sidebarAttentionFocusRef("row-only")}
            class="sidebar-approval-row__header"
            data-issue-row-focus
            tabindex="-1"
          >
            {props.openSessionHref && props.onOpenSession ? (
              <a
                ref={sidebarAttentionFocusRef()}
                class="sidebar-issues-panel__entity sidebar-approval-row__open-session"
                href={props.openSessionHref}
                title={sessionTitle()}
                onClick={(event) => props.onOpenSession?.(event)}
              >
                {sessionTitle()}
              </a>
            ) : (
              <span class="sidebar-issues-panel__entity" title={sessionTitle()}>
                {sessionTitle()}
              </span>
            )}
            <openclaw-approval-countdown
              style={{ display: "contents" }}
              class={[
                "sidebar-approval-row__timer",
                { "sidebar-approval-row__timer--urgent": expiryUrgent() },
              ]}
              role="timer"
              aria-label={expiryLabel()}
              title={expiryLabel()}
            >
              {formatCountdown(approval().expiresAtMs, nowMs())}
            </openclaw-approval-countdown>
          </div>
          <div
            class="sidebar-approval-row__command mono"
            title={approval().request.command}
            style={
              login()
                ? {
                    "white-space": "pre-wrap",
                    "overflow-wrap": "anywhere",
                    "text-overflow": "clip",
                  }
                : undefined
            }
          >
            <span aria-hidden="true">$ </span>
            {command()}
          </div>
          <LoginTarget approval={approval()} />
          <Show when={login()}>
            {renderMetaRow(
              t("execApproval.labels.directory"),
              displayLoginDirectory(approval().request.cwd),
            )}
            {renderMetaRow(
              t("execApproval.labels.envOverrides"),
              approval().request.envKeys?.join(", "),
            )}
          </Show>
          <Show when={approval().request.scope}>
            {(scope) => (
              <div class="exec-approval-scope">
                {summarizeApprovalScopeLabel(
                  scope(),
                  !requiresLoginReview(approval().kind, approval().request.warningText) ||
                    offersAlways(),
                )}
              </div>
            )}
          </Show>
          <Show when={approval().request.warningText}>
            {(warning) => (
              <div class="sidebar-approval-row__message exec-approval-warning--request" role="note">
                {approval().kind === "exec"
                  ? renderApprovalWarning(warning(), offersAlways())
                  : warning()}
              </div>
            )}
          </Show>
          <ApprovalTurnLabel actor={approval().request.turnActor} sidebar />
          <Show when={approval().kind === "plugin"}>
            {showPluginTerms() ? (
              renderPluginBody(approval(), "inline")
            ) : (
              <PluginApprovalArguments approval={approval()} />
            )}
            <a href={approvalReviewPath(approval(), application?.basePath)}>
              {t("execApproval.details")}
            </a>
          </Show>
          <div
            class="sidebar-approval-row__actions"
            role="group"
            aria-label={t("approvalPage.actionsLabel")}
          >
            <For each={decisions()}>
              {(decision) => {
                const label = createMemo(() => {
                  const name = approvalDecisionLabel(decision, approval());
                  return showPluginTerms() ? name : inboxDecisionLabel(name);
                });
                return (
                  <Show
                    when={approval().kind === "system-agent" && decision !== "deny"}
                    fallback={
                      <button
                        ref={sidebarAttentionFocusRef()}
                        type="button"
                        class={[
                          "btn btn--xs sidebar-approval-row__action",
                          `sidebar-approval-row__action--${decision}`,
                          { primary: decision === "allow-once", "btn--ghost": decision === "deny" },
                        ]}
                        aria-label={t("execApproval.decisionRequest", {
                          decision: label(),
                          command: command(),
                        })}
                        disabled={!props.connected || busy() || !canGrant() || expired()}
                        onClick={(event: Event) => props.onDecision(event, approval().id, decision)}
                      >
                        {label()}
                      </button>
                    }
                  >
                    <a
                      ref={sidebarAttentionFocusRef()}
                      class="btn btn--xs primary sidebar-approval-row__action"
                      href={approvalReviewPath(approval(), application?.basePath)}
                      aria-disabled={!props.connected || busy() || expired() ? "true" : undefined}
                      onClick={(event) => {
                        if (!props.connected || busy() || expired()) {
                          event.preventDefault();
                        }
                      }}
                    >
                      {label()}
                    </a>
                  </Show>
                );
              }}
            </For>
          </div>
          {props.connected && !canGrant() ? (
            <div class="sidebar-approval-row__message" role={grantError() ? "alert" : "note"}>
              {reviewOnlyMessage()}
            </div>
          ) : undefined}
          {props.error && !grantError() ? (
            <DecisionError
              {...props}
              class="sidebar-approval-row__message sidebar-approval-row__message--error"
            />
          ) : undefined}
        </div>
      </article>
    </openclaw-sidebar-approval-row>
  );
}

function ExecApprovalCardContent(
  props: ExecApprovalCardProps & {
    deciding: () => boolean;
    pendingDecision: () => ExecApprovalDecision | undefined;
    decide: ExecApprovalCardProps["onDecision"];
  },
) {
  const application = useOptionalApplication();
  const active = createMemo(() => props.approval);
  const canGrant = () => canDecideApproval(active(), props.canGrant);
  const [card, setCard] = createSignal<HTMLDivElement>();
  const inlineLogin = createMemo(
    () =>
      props.variant === "inline" &&
      requiresLoginReview(active().kind, active().request.warningText),
  );
  const mobile = createMemo(
    () => props.presentation === "mobile" && props.variant === "inline" && active().kind === "exec",
  );
  const busy = () => props.deciding() || props.busy || isDecisionUnknown(props.error);
  const decisions = createMemo(() => {
    const eligible = resolveApprovalDecisions(active());
    const order =
      props.variant === "modal" || active().kind === "exec" ? MODAL_DECISION_ORDER : undefined;
    return order ? order.filter((item) => eligible.includes(item)) : eligible;
  });
  const offersAlways = () => canGrant() && decisions().includes("allow-always");
  const reviewOnlyMessage = () => t("execApproval.reviewOnly");
  const grantError = () => props.error === reviewOnlyMessage();
  const decisionError = () => (props.error && !grantError() ? props.error : undefined);
  const rawSeverity = () => active().pluginSeverity?.trim().toLowerCase();
  const severity = () =>
    active().kind === "exec" || rawSeverity() === "warning" || rawSeverity() === "warn"
      ? "warning"
      : rawSeverity() === "danger" || rawSeverity() === "critical" || rawSeverity() === "error"
        ? "danger"
        : "info";
  const pluginId = () => (active().kind === "plugin" ? active().pluginId?.trim() : null);
  const agentId = () => active().request.agentId?.trim();
  const commandAgent = () => active().kind === "exec" && agentId();
  const agentLabel = createApprovalAgentLabel();
  const activeAgentName = () => agentLabel(agentId() ?? "");
  const sessionSuffix = createMemo(() => {
    const key =
      props.variant === "modal"
        ? (active().sourceSessionKey ?? active().request.sessionKey)
        : active().kind === "exec" && active().sourceSessionKey;
    return key &&
      !(props.currentSessionKey && areUiSessionKeysEquivalent(key, props.currentSessionKey))
      ? " " +
          t("execApproval.inSession", {
            session: resolveSessionDisplayName(key, props.sourceSession),
          })
      : "";
  });
  const commandTitleKey = () =>
    active().request.streamProposal
      ? active().request.streamProposal?.operation === "add"
        ? "execApproval.agentStartWatcher"
        : "execApproval.agentChangeWatcher"
      : "execApproval.agentRunCommand";
  const title = () =>
    (commandAgent()
      ? t(commandTitleKey(), {
          agent: activeAgentName(),
          name: active().request.streamProposal?.name ?? "",
        })
      : approvalTitle(active())) + sessionSuffix();
  const shortcuts = () =>
    props.variant === "modal" && (active().kind !== "exec" || props.onDecisionReady !== undefined);
  const sourceSession = () => props.variant === "inline" && active().sourceSessionKey;
  const reviewTitleId = createUniqueId();
  const pendingQueue = createMemo(() => props.renderPendingQueue);
  const content = () => (
    <>
      <div class="exec-approval-header">
        <div
          class="exec-approval-heading"
          role={props.onReviewHeading ? "heading" : undefined}
          aria-level={props.onReviewHeading ? 2 : undefined}
          aria-labelledby={props.onReviewHeading ? reviewTitleId : undefined}
          tabindex={props.onReviewHeading ? -1 : undefined}
          ref={(element) => props.onReviewHeading?.(element)}
        >
          <div
            class="exec-approval-title"
            id={props.onReviewHeading ? reviewTitleId : undefined}
            title={title()}
          >
            <Show when={active().kind === "exec"} fallback={approvalTitle(active())}>
              <Show
                when={commandAgent()}
                fallback={
                  <span class={["exec-approval-request", "exec-approval-sentence"]}>
                    <span class="exec-approval-fallback-icon" aria-hidden="true">
                      <Icon name="terminal" />
                    </span>
                    <span
                      class={{
                        "exec-approval-automation-name": Boolean(active().request.streamProposal),
                      }}
                    >
                      {approvalTitle(active())}
                    </span>
                  </span>
                }
              >
                {(agent) => (
                  <span class="exec-approval-sentence">
                    <For each={t(commandTitleKey()).split("{agent}")}>
                      {(part, index) => (
                        <>
                          {index() > 0 ? (
                            <span class="exec-approval-identity">
                              <ApprovalAgentAvatar agentId={agent()} />
                              <span class="exec-approval-agent-name">{activeAgentName()}</span>
                            </span>
                          ) : undefined}
                          <span class="exec-approval-request">
                            <For each={part.split("{name}")}>
                              {(segment, nameIndex) => (
                                <>
                                  {nameIndex() > 0 ? (
                                    <span class="exec-approval-automation-name">
                                      {active().request.streamProposal?.name}
                                    </span>
                                  ) : undefined}
                                  {segment}
                                </>
                              )}
                            </For>
                          </span>
                        </>
                      )}
                    </For>
                  </span>
                )}
              </Show>
            </Show>
            <span>{sessionSuffix()}</span>
          </div>
          {active().kind !== "exec" && (pluginId() || (props.variant === "modal" && agentId())) ? (
            <div class="exec-approval-chips">
              {renderChip("plugin", pluginId())}
              {props.variant === "modal" && renderChip("agent", agentId(), activeAgentName())}
            </div>
          ) : undefined}
          <Show when={active().kind !== "exec"}>
            <ApprovalCountdown
              class="exec-approval-sub exec-approval-countdown"
              role="timer"
              expiresAtMs={active().expiresAtMs}
            />
          </Show>
        </div>
        <Show
          when={active().kind === "exec"}
          fallback={
            (props.queueCount ?? 0) > 1 ? (
              <div class="exec-approval-queue">
                {t("execApproval.pending", { count: String(props.queueCount) })}
              </div>
            ) : undefined
          }
        >
          <div class="exec-approval-header-status">
            <ApprovalCountdown
              class="exec-approval-sub exec-approval-countdown"
              role="timer"
              expiresAtMs={active().expiresAtMs}
              compact={true}
            />
          </div>
        </Show>
      </div>
      <Show when={active().kind !== "exec" && sourceSession()}>
        {(sessionKey) => (
          <div class="exec-approval-warning" role="note">
            {t("execApproval.requestedBySession", {
              session: resolveSessionDisplayName(sessionKey(), props.sourceSession),
            })}
          </div>
        )}
      </Show>
      <ApprovalTurnLabel actor={active().request.turnActor} />
      <Show
        when={active().kind === "exec" && active().id}
        keyed
        fallback={
          <>
            {renderPluginBody(active(), props.variant)}
            <Show when={active().kind === "plugin"}>
              <a href={approvalReviewPath(active(), application?.basePath)}>
                {t("execApproval.details")}
              </a>
            </Show>
          </>
        }
      >
        {(_requestId) => (
          <Show
            when={mobile() && !inlineLogin()}
            fallback={
              <ExecApprovalBody
                request={active().request}
                variant={props.variant}
                nodeDisplayName={props.nodeDisplayName}
                positionAnchor={card()}
                lastError={decisionError()}
              />
            }
          >
            <MobileExecApprovalBody
              request={active().request}
              nodeDisplayName={props.nodeDisplayName}
              lastError={decisionError()}
            />
          </Show>
        )}
      </Show>
      <div class="exec-approval-notes">
        <LoginTarget approval={active()} />
        {active().kind === "exec" && active().request.warningText ? (
          <div class="exec-approval-warning exec-approval-warning--request" role="note">
            {renderApprovalWarning(active().request.warningText, offersAlways())}
          </div>
        ) : null}
        {active().kind === "exec" &&
        active().request.scope &&
        (active().request.scope!.kind !== "standing-grant" ||
          requiresLoginReview(active().kind, active().request.warningText)) ? (
          <div class="exec-approval-scope">
            {summarizeApprovalScopeLabel(active().request.scope!, offersAlways())}
          </div>
        ) : undefined}
        {active().kind !== "exec" && props.connected && !canGrant() ? (
          <div
            class={grantError() ? "exec-approval-error" : "exec-approval-warning"}
            role={grantError() ? "alert" : "note"}
          >
            {reviewOnlyMessage()}
          </div>
        ) : undefined}
      </div>
      {active().kind !== "exec" && props.error && !grantError() ? (
        <DecisionError {...props} class="exec-approval-error" />
      ) : undefined}
      {active().kind !== "exec" ? pendingQueue()?.(agentLabel) : undefined}
    </>
  );
  const actions = () => (
    <For each={decisions()}>
      {(decision) => {
        const label = createMemo(() => approvalDecisionLabel(decision, active()));
        const pending = () =>
          active().kind === "exec" && props.deciding() && props.pendingDecision() === decision;
        return (
          <Show
            when={active().kind === "system-agent" && decision !== "deny"}
            fallback={
              <button
                class={[
                  active().kind === "exec" && decision === "deny"
                    ? "btn btn--ghost"
                    : decisionClass(decision),
                  {
                    "btn--sm": active().kind === "exec",
                    "exec-approval-action--pending": pending(),
                  },
                ]}
                type="button"
                aria-label={label()}
                aria-busy={pending() ? "true" : undefined}
                disabled={!props.connected || busy() || !canGrant()}
                title={
                  shortcuts() && props.connected && canGrant()
                    ? `${label()} (${formatApprovalDecisionShortcut(decision)})`
                    : label()
                }
                onClick={() => void props.decide(active().id, decision)}
              >
                <span>{label()}</span>
                <Show when={active().kind === "exec" && decision === "allow-once" && shortcuts()}>
                  <KeyboardShortcut
                    combo={KEYBOARD_SHORTCUT_COMBOS.modifiedEnter}
                    class="shortcut-hint__keys exec-approval-shortcut"
                    ariaHidden={true}
                  />
                </Show>
                <Show when={pending()}>
                  <span class="btn__spinner exec-approval-spinner" aria-hidden="true" />
                </Show>
              </button>
            }
          >
            <a
              class="btn primary"
              href={approvalReviewPath(active(), application?.basePath)}
              aria-disabled={!props.connected || busy() ? "true" : undefined}
              onClick={(event) => {
                if (!props.connected || busy()) {
                  event.preventDefault();
                }
              }}
            >
              {label()}
            </a>
          </Show>
        );
      }}
    </For>
  );
  const footer = () => (
    <Show
      when={props.variant === "modal"}
      fallback={<div class="exec-approval-actions">{actions()}</div>}
    >
      <openclaw-modal-actions class="exec-approval-actions">{actions()}</openclaw-modal-actions>
    </Show>
  );
  return (
    <div
      ref={setCard}
      class={[
        "exec-approval-card",
        `exec-approval-card--${props.variant}`,
        `exec-approval-card--severity-${severity()}`,
        {
          "exec-approval-card--mobile": mobile(),
          "exec-approval-card--login": inlineLogin(),
          "exec-approval-card--command": active().kind === "exec",
        },
      ]}
      data-approval-id={active().id}
      role={inlineLogin() ? "region" : undefined}
      aria-label={inlineLogin() ? approvalTitle(active()) : undefined}
      tabindex={inlineLogin() ? 0 : undefined}
    >
      <Show when={props.variant === "modal"} fallback={content()}>
        <div class="exec-approval-modal-content">{content()}</div>
      </Show>
      <Show when={active().kind === "exec"} fallback={footer()}>
        <Show when={decisionError()}>
          <DecisionError {...props} class="exec-approval-error" />
        </Show>
        <div class="exec-approval-footer">
          <Show
            when={
              props.variant === "inline" && (props.pendingCount ?? 0) > 0 && props.onOpenPending
            }
          >
            <button
              class="exec-approval-more"
              type="button"
              onClick={(event) => props.onOpenPending?.(event.currentTarget)}
            >
              {t("execApproval.morePending", { count: String(props.pendingCount) })}
            </button>
          </Show>
          <Show when={!props.connected}>
            <div class="exec-approval-status muted" role="status">
              {t("execApproval.offline")}
            </div>
          </Show>
          <Show
            when={!props.connected || canGrant()}
            fallback={
              <div class="exec-approval-status muted" role="status">
                <span class="exec-approval-status-label">
                  <Icon name="lock" />
                  {t("execApproval.viewOnly")}
                </span>
                <span>{reviewOnlyMessage()}</span>
              </div>
            }
          >
            {footer()}
          </Show>
        </div>
        {pendingQueue()?.(agentLabel)}
      </Show>
    </div>
  );
}

const decisionLifetimes = new WeakMap<
  HTMLElement,
  { retire: () => void; update: (props: ExecApprovalCardProps | undefined) => void }
>();

export const ExecApprovalCard = defineSolidBridge<{ props?: ExecApprovalCardProps }>(
  "openclaw-exec-approval-card",
  (props, host) => {
    const application = useOptionalApplication();
    host.style.display = "contents";
    const presentation = createApprovalDecisionPresentation();
    const [pendingDecision, setPendingDecision] = createSignal<ExecApprovalDecision>();
    let approvalId = props.props?.approval.id;
    decisionLifetimes.set(host, {
      retire: presentation.retire,
      update(next) {
        const pending =
          next?.busy && next.connected && canDecideApproval(next.approval, next.canGrant);
        if (next?.approval.id !== approvalId || !pending) {
          presentation.retire();
        }
        approvalId = next?.approval.id;
      },
    });
    const decide: ExecApprovalCardProps["onDecision"] = (id, decision) => {
      const approval = props.props?.approval;
      if (approval?.id === id && approval.kind === "system-agent" && decision !== "deny") {
        window.location.assign(approvalReviewPath(approval, application?.basePath));
        return undefined;
      }
      setPendingDecision(decision);
      return presentation.run(props.props?.onDecision(id, decision));
    };
    onSettled(() => {
      props.props?.onDecisionReady?.(decide, presentation.deciding);
      return () => {
        presentation.retire();
        decisionLifetimes.delete(host);
      };
    });
    return (
      <>
        {props.props && (
          <ExecApprovalCardContent
            {...props.props}
            deciding={presentation.deciding}
            pendingDecision={pendingDecision}
            decide={decide}
          />
        )}
      </>
    );
  },
  {
    properties: { props: { default: undefined, attribute: false } },
    propertyChanged: (host) => decisionLifetimes.get(host)?.update(host.props),
    disconnected: (host) => decisionLifetimes.get(host)?.retire(),
  },
);
