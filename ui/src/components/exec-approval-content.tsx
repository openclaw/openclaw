import { Show, createMemo, createUniqueId, onSettled } from "solid-js";
import type { PluginApprovalPresentationScope } from "../../../packages/gateway-protocol/src/schema/approvals.ts";
import { formatApprovalDisplayPath } from "../../../src/infra/approval-display-paths.ts";
import {
  displayLoginDirectory as formatLoginDirectory,
  displayLoginWarning,
  hasCompleteLoginApprovalWarning,
  hasLoginApprovalWarning,
} from "../../../src/infra/exec-approvals-core.ts";
import { normalizeCommandSpans } from "../../../src/shared/exec-approval-command-spans.ts";
import type {
  ApprovalTurnActor,
  ExecApprovalRequest,
  ExecApprovalRequestPayload,
} from "../app/exec-approval.ts";
import { t } from "../lib/reactive/i18n.ts";
import { shortenOpaqueIdRuns } from "../lib/session-display.ts";
import type { JSX as SolidJSX } from "../types/solid-elements.d.ts";
import { PluginApprovalArguments } from "./plugin-approval-arguments.tsx";
import { Icon } from "./solid/icon.tsx";
import { Popover } from "./solid/popover.tsx";
import { useScrollState } from "./solid/scroll-state.ts";

export function summarizeApprovalScopeLabel(
  scope: PluginApprovalPresentationScope,
  offersAlways = true,
): string {
  switch (scope.kind) {
    case "standing-grant":
      return scope.expiresInDays !== undefined
        ? t(
            offersAlways
              ? "execApproval.scope.standingGrantDays"
              : "execApproval.scope.jobTermDays",
            {
              automation: scope.automation,
              count: String(scope.expiresInDays),
            },
          )
        : t(offersAlways ? "execApproval.scope.standingGrant" : "execApproval.scope.jobTerm", {
            automation: scope.automation,
          });
    case "message-send":
      return t("execApproval.scope.messageSend", {
        count: String(scope.recipientCount),
        target: scope.target,
      });
    case "payment":
      return t("execApproval.scope.payment", {
        amount: scope.amount,
        currency: scope.currency,
        target: scope.target,
      });
    case "external-post":
      return t("execApproval.scope.externalPost", { target: scope.target });
    case "participant-session-grant":
      return t("execApproval.scope.participantSessionGrant", {
        participant: scope.participant,
        tool: scope.tool,
      });
  }
  return scope satisfies never;
}

export function approvalHostLabel(host: string | null | undefined): string | undefined {
  switch (host) {
    case "gateway":
      return t("execApproval.labels.thisComputer");
    case "node":
      return t("execApproval.labels.node");
    case "sandbox":
      return t("execApproval.labels.sandbox");
    default:
      return host ?? undefined;
  }
}

export function renderApprovalWarning(text: string | null | undefined, offersAlways: boolean) {
  if (!text || !offersAlways || !hasCompleteLoginApprovalWarning(text)) {
    return text && displayLoginWarning(text, offersAlways);
  }
  const label = "Always allow";
  const start = text.indexOf(label);
  return (
    <>
      {text.slice(0, start)}
      <strong>{label}</strong>
      {text.slice(start + label.length)}
    </>
  );
}

export function ApprovalTurnLabel(props: { actor?: ApprovalTurnActor; sidebar?: boolean }) {
  return (
    <Show when={props.actor}>
      {(actor) => (
        <div
          class={props.sidebar ? "sidebar-approval-row__message" : "exec-approval-sub"}
          role="note"
        >
          {t("execApproval.requestedDuringTurn", { name: actor().label })}
        </div>
      )}
    </Show>
  );
}

function ExecApprovalHost(props: {
  request: ExecApprovalRequestPayload;
  nodeDisplayName?: string;
}) {
  return (
    <span
      class="exec-approval-host"
      title={props.request.host === "node" ? (props.request.nodeId ?? undefined) : undefined}
    >
      {props.request.host === "node"
        ? props.nodeDisplayName ||
          (props.request.nodeId
            ? shortenOpaqueIdRuns(props.request.nodeId)
            : approvalHostLabel(props.request.host))
        : approvalHostLabel(props.request.host)}
    </span>
  );
}

export function displayLoginDirectory(value?: string | null) {
  return value && formatLoginDirectory(value);
}

function displayRequestDirectory({ cwd, warningText }: ExecApprovalRequestPayload) {
  return (
    cwd &&
    (hasLoginApprovalWarning(warningText)
      ? displayLoginDirectory(cwd)
      : formatApprovalDisplayPath(cwd))
  );
}

export function renderMetaRow(label: string, value?: string | null, opts?: { path?: boolean }) {
  if (!value) {
    return undefined;
  }
  return (
    <div class="exec-approval-meta-row">
      <span>{label}</span>
      <span>{opts?.path ? formatApprovalDisplayPath(value) : value}</span>
    </div>
  );
}

function ExecApprovalHostDetails(props: {
  request: ExecApprovalRequestPayload;
  nodeDisplayName?: string;
}) {
  return (
    <>
      <Show when={props.request.host}>
        <div class="exec-approval-meta-row">
          <span>{t("execApproval.labels.host")}</span>
          <ExecApprovalHost request={props.request} nodeDisplayName={props.nodeDisplayName} />
        </div>
      </Show>
      {props.request.host === "node"
        ? renderMetaRow(t("execApproval.labels.node"), props.request.nodeId)
        : undefined}
    </>
  );
}

function hasRequestDetails(request: ExecApprovalRequestPayload) {
  return Boolean(
    request.host ||
    request.resolvedPath ||
    request.ask ||
    request.security ||
    request.envKeys?.length ||
    request.scope?.kind === "standing-grant",
  );
}

function ExecApprovalDetailRows(props: {
  request: ExecApprovalRequestPayload;
  lastError?: string;
}) {
  return (
    <>
      {renderMetaRow(t("execApproval.labels.resolved"), props.request.resolvedPath, { path: true })}
      {renderMetaRow(t("execApproval.labels.envOverrides"), props.request.envKeys?.join(", "))}
      {renderMetaRow(t("execApproval.labels.security"), props.request.security)}
      {renderMetaRow(t("execApproval.labels.ask"), props.request.ask)}
      {props.request.scope?.kind === "standing-grant" &&
      !hasLoginApprovalWarning(props.request.warningText)
        ? renderMetaRow(
            t("execApproval.labels.scope"),
            summarizeApprovalScopeLabel(props.request.scope),
          )
        : undefined}
      {renderMetaRow(t("execApproval.labels.lastError"), props.lastError)}
    </>
  );
}

function ExecApprovalCommand(props: {
  request: ExecApprovalRequestPayload;
  scrollState?: (element: HTMLDivElement) => void;
}) {
  const parts = createMemo(() => {
    const request = props.request;
    const spans =
      normalizeCommandSpans([...(request.commandSpans ?? [])], request.command.length) ?? [];
    const result = [];
    let cursor = 0;
    for (const span of spans) {
      if (span.startIndex > cursor) {
        result.push(request.command.slice(cursor, span.startIndex));
      }
      result.push(
        <mark class="exec-approval-command-span">
          {request.command.slice(span.startIndex, span.endIndex)}
        </mark>,
      );
      cursor = span.endIndex;
    }
    if (cursor < request.command.length) {
      result.push(request.command.slice(cursor));
    }
    return result;
  });
  return (
    <div class="exec-approval-command mono" ref={props.scrollState}>
      {parts()}
    </div>
  );
}

function renderDetails(content: SolidJSX.Element) {
  return (
    <details class="exec-approval-details">
      <summary>{t("execApproval.details")}</summary>
      <div class="exec-approval-meta">{content}</div>
    </details>
  );
}

export function ExecApprovalBody(props: {
  request: ExecApprovalRequestPayload;
  variant: "inline" | "modal";
  positionAnchor?: HTMLElement;
  nodeDisplayName?: string;
  lastError?: string;
}) {
  const detailsId = createUniqueId();
  const destination = () =>
    props.request.host === "node" && (props.nodeDisplayName || props.request.nodeId);
  return (
    <div class="exec-approval-terminal">
      <div class="exec-approval-shell mono">
        <Show when={destination() || props.request.cwd}>
          <div class="exec-approval-prompt">
            <Show when={destination()}>
              <span>
                <span class="sr-only">{t("execApproval.labels.host")}: </span>
                <ExecApprovalHost request={props.request} nodeDisplayName={props.nodeDisplayName} />
              </span>
            </Show>
            <Show when={props.request.cwd}>
              <span class="exec-approval-cwd muted">
                <span class="sr-only">{t("execApproval.labels.directory")}: </span>
                {displayRequestDirectory(props.request)}
              </span>
            </Show>
          </div>
        </Show>
        <div class="exec-approval-command-line">
          <span class="exec-approval-sigil" aria-hidden="true">
            $
          </span>
          <ExecApprovalCommand request={props.request} />
        </div>
      </div>
      <Show
        when={
          props.lastError ||
          hasRequestDetails(props.request) ||
          (props.variant === "modal" && props.request.sessionKey)
        }
      >
        <Popover
          id={detailsId}
          label={t("execApproval.requestDetails")}
          triggerTitle={t("execApproval.requestDetails")}
          trigger={<Icon name="info" />}
          triggerClass={[
            "oc-icon-button oc-icon-button--28 exec-approval-info",
            { "exec-approval-info--error": Boolean(props.lastError) },
          ]}
          class="exec-approval-details"
          placement="top-end"
          positionAnchor={props.positionAnchor}
        >
          <div class="exec-approval-meta">
            <ExecApprovalHostDetails
              request={props.request}
              nodeDisplayName={props.nodeDisplayName}
            />
            <ExecApprovalDetailRows request={props.request} lastError={props.lastError} />
            {props.variant === "modal"
              ? renderMetaRow(t("execApproval.labels.session"), props.request.sessionKey)
              : undefined}
          </div>
        </Popover>
      </Show>
    </div>
  );
}

export function MobileExecApprovalBody(props: {
  request: ExecApprovalRequestPayload;
  nodeDisplayName?: string;
  lastError?: string;
}) {
  const commandScrollState = useScrollState(true, false);
  let disclosure: HTMLDetailsElement;
  let metadata: HTMLDivElement;
  let animation: Animation | undefined;
  let opening: boolean | undefined;

  function toggle(event: MouseEvent) {
    event.preventDefault();
    const open = !(opening ?? disclosure.open);
    const start = disclosure.getBoundingClientRect().height;
    animation?.cancel();
    animation = undefined;
    opening = undefined;
    disclosure.open = open;
    metadata.inert = !open;
    if (
      event.detail === 0 ||
      disclosure.ownerDocument.defaultView?.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      return;
    }
    const end = disclosure.getBoundingClientRect().height;
    disclosure.open = true;
    opening = open;
    animation = disclosure.animate([{ height: `${start}px` }, { height: `${end}px` }], {
      duration: 300,
      easing: "cubic-bezier(0.4, 0, 0.2, 1)",
    });
    animation.onfinish = () => {
      disclosure.open = open;
      opening = undefined;
      animation = undefined;
    };
  }

  onSettled(() => () => animation?.cancel());

  return (
    <details class="exec-approval-mobile-disclosure" ref={(element) => (disclosure = element)}>
      <summary
        class={[
          "exec-approval-mobile-summary",
          { "exec-approval-mobile-summary--error": Boolean(props.lastError) },
        ]}
        onClick={toggle}
      >
        <Icon name="terminal" class="exec-approval-mobile-terminal" />
        <ExecApprovalCommand request={props.request} scrollState={commandScrollState} />
        <Icon name="chevronDown" class="exec-approval-mobile-chevron" />
      </summary>
      <div class="exec-approval-mobile-metadata" ref={(element) => (metadata = element)}>
        <Show when={props.lastError || props.request.cwd || hasRequestDetails(props.request)}>
          <div class="exec-approval-meta">
            <div class="exec-approval-mobile-host">
              <ExecApprovalHostDetails
                request={props.request}
                nodeDisplayName={props.nodeDisplayName}
              />
            </div>
            {renderMetaRow(
              t("execApproval.labels.directory"),
              displayRequestDirectory(props.request),
            )}
            <ExecApprovalDetailRows request={props.request} lastError={props.lastError} />
          </div>
        </Show>
      </div>
    </details>
  );
}

export function renderPluginBody(active: ExecApprovalRequest, variant: "inline" | "modal") {
  return (
    <>
      {" "}
      {active.pluginDescription ? (
        <pre class="exec-approval-command mono">{active.pluginDescription}</pre>
      ) : undefined}
      <PluginApprovalArguments approval={active} />
      {variant === "modal" && active.request.sessionKey
        ? renderDetails(renderMetaRow(t("execApproval.labels.session"), active.request.sessionKey))
        : undefined}
    </>
  );
}
