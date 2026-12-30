import {
  For,
  Show,
  createDeferred,
  createMemo,
  createSignal,
  isPending,
  onSettled,
} from "solid-js";
import type { GatewaySessionRow } from "../api/types.ts";
import {
  canDecideApproval,
  type ExecApprovalDecision,
  type ExecApprovalRequest,
} from "../app/exec-approval.ts";
import { composerInputFocusElement } from "../lib/composer-input.ts";
import {
  KEYBOARD_SHORTCUT_COMBOS,
  matchesShortcutCombo,
} from "../lib/keyboard-shortcut-contract.ts";
import { focusProgrammatically } from "../lib/programmatic-focus.ts";
import { t } from "../lib/reactive/i18n.ts";
import { areUiSessionKeysEquivalent } from "../lib/sessions/session-key.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../lib/solid-bridge.ts";
import { ApprovalAgentAvatar } from "./approval-agent.tsx";
import {
  ApprovalCountdown,
  approvalRemainingLabel,
  readApprovalTime,
} from "./approval-countdown.tsx";
import {
  approvalTitle,
  ExecApprovalCard,
  type ExecApprovalCardProps,
  resolveApprovalDecisions,
} from "./exec-approval-card-solid.tsx";
import { activeElement } from "./focus-navigation.ts";
import "./modal-dialog.tsx";

export type ExecApprovalProps = {
  queue: readonly ExecApprovalRequest[];
  busy: boolean;
  connected: boolean;
  canGrant: boolean;
  errors: ReadonlyMap<string, string>;
  nodeNames?: ReadonlyMap<string, string>;
  sessions?: readonly GatewaySessionRow[];
  describeSourceSession?: (key: string) => Promise<GatewaySessionRow | null | undefined>;
  currentSessionKey?: string;
  onDecision: (
    approval: ExecApprovalRequest,
    decision: ExecApprovalDecision,
  ) => void | Promise<void>;
};

function ApprovalQueueList(props: {
  queue: readonly ExecApprovalRequest[];
  activeId: string | undefined;
  agentLabel: (id: string) => string;
  onSelect: (approvalId: string, row: HTMLButtonElement) => void;
}) {
  const others = createMemo(() => props.queue.filter((entry) => entry.id !== props.activeId));
  const label = () => t("execApproval.morePending", { count: String(others().length) });
  return (
    <Show when={others().length > 0}>
      <div class="exec-approval-list" aria-label={label()}>
        <div class="exec-approval-list__heading">{label()}</div>
        <For each={others()} keyed={(entry) => entry.id}>
          {(entry) => {
            const command = () => entry().request.command;
            const agentId = createMemo(() => entry().request.agentId?.trim());
            const agent = createMemo(() => {
              const id = agentId();
              return id ? props.agentLabel(id) : "—";
            });
            return (
              <button
                class="exec-approval-list__item"
                type="button"
                aria-label={t("execApproval.reviewRequest", {
                  agent: agent(),
                  command: command(),
                })}
                onClick={(event) => props.onSelect(entry().id, event.currentTarget)}
              >
                <Show
                  when={agentId()}
                  fallback={<span class="exec-approval-list__agent" aria-hidden="true" />}
                >
                  {(id) => <ApprovalAgentAvatar agentId={id()} class="exec-approval-list__agent" />}
                </Show>
                <span class="exec-approval-list__request">
                  <Show when={agentId()}>
                    {(id) => (
                      <span class="exec-approval-list__name" title={id()}>
                        {agent()}
                      </span>
                    )}
                  </Show>
                  <span class="exec-approval-list__command mono" title={command()}>
                    {command()}
                  </span>
                </span>
                <span class="exec-approval-list__expiry" aria-hidden="true">
                  <ApprovalCountdown expiresAtMs={entry().expiresAtMs} compact={true} />
                </span>
              </button>
            );
          }}
        </For>
      </div>
    </Show>
  );
}

function keyEventComesFromTextEntry(event: KeyboardEvent): boolean {
  return event
    .composedPath()
    .some(
      (target) =>
        target instanceof Element &&
        target.closest("input, textarea, [contenteditable]:not([contenteditable='false'])") !==
          null,
    );
}

function shortcutDecision(event: KeyboardEvent): ExecApprovalDecision | null {
  if (keyEventComesFromTextEntry(event)) {
    return null;
  }
  if (matchesShortcutCombo(KEYBOARD_SHORTCUT_COMBOS.approveAlways, event)) {
    return "allow-always";
  }
  if (matchesShortcutCombo(KEYBOARD_SHORTCUT_COMBOS.modifiedEnter, event)) {
    return "allow-once";
  }
  return matchesShortcutCombo(KEYBOARD_SHORTCUT_COMBOS.denyApproval, event) ? "deny" : null;
}

export type ExecApprovalFocusOrigin = {
  opener: HTMLElement | null;
  pane: HTMLElementTagNameMap["openclaw-chat-pane"] | null;
};
type Methods = { show(origin?: ExecApprovalFocusOrigin): void };
export type ExecApprovalElement = SolidBridgeElement<{ props?: ExecApprovalProps }, Methods> & {
  readonly dialogOpen: boolean;
};
const controls = new WeakMap<HTMLElement, Methods>();

export const ExecApproval = defineSolidBridge<{ props?: ExecApprovalProps }, Methods>(
  "openclaw-exec-approval",
  (bridgeProps, host) => {
    host.style.display = "contents";
    const queue = () => bridgeProps.props?.queue ?? [];
    const [selectedApprovalId, selectApproval] = createSignal<string | null>((previous) =>
      queue().some((entry) => entry.id === previous) ? previous! : (queue()[0]?.id ?? null),
    );
    const [focusOrigin, setFocusOrigin] = createSignal<ExecApprovalFocusOrigin | null>(
      (previous) => (queue().length > 0 ? (previous ?? null) : null),
    );
    const active = () => queue().find((entry) => entry.id === selectedApprovalId()) ?? queue()[0];
    let reviewHeading: HTMLDivElement | undefined;
    const reviewApproval = (id: string, row: HTMLButtonElement) => {
      const heading = activeElement(row) === row ? reviewHeading : undefined;
      selectApproval(id);
      if (!heading) {
        return;
      }
      queueMicrotask(() => {
        if (
          heading.isConnected &&
          !row.isConnected &&
          heading.closest(".exec-approval-card")?.getAttribute("data-approval-id") === id &&
          activeElement(heading) === heading.ownerDocument.body
        ) {
          focusProgrammatically(heading);
        }
      });
    };
    const renderPendingQueue = (agentLabel: (id: string) => string) => (
      <ApprovalQueueList
        agentLabel={agentLabel}
        queue={queue()}
        activeId={active()?.id}
        onSelect={reviewApproval}
      />
    );
    const sourceSession = createMemo(() => {
      const key = active()?.sourceSessionKey ?? active()?.request.sessionKey;
      return key
        ? bridgeProps.props?.sessions?.find((row) => areUiSessionKeysEquivalent(row.key, key))
        : undefined;
    });
    const describedSource = createDeferred(
      () => {
        const props = bridgeProps.props;
        const key = active()?.sourceSessionKey ?? active()?.request.sessionKey;
        if (
          !focusOrigin() ||
          !props?.connected ||
          !key ||
          sourceSession() ||
          (props.currentSessionKey && areUiSessionKeysEquivalent(key, props.currentSessionKey))
        ) {
          return null;
        }
        return props.describeSourceSession?.(key).catch(() => null) ?? null;
      },
      { loadingValue: null },
    );
    const decisionFor =
      (presented: ExecApprovalRequest): ExecApprovalCardProps["onDecision"] =>
      (id, decision) =>
        id === presented.id ? bridgeProps.props?.onDecision(presented, decision) : undefined;
    let decide: ExecApprovalCardProps["onDecision"] | undefined;
    let deciding = () => false;
    controls.set(host, {
      show(origin) {
        if (!queue().length || focusOrigin()) {
          return;
        }
        const opener = origin ? origin.opener : activeElement(host);
        setFocusOrigin(origin ?? { opener, pane: opener?.closest("openclaw-chat-pane") ?? null });
      },
    });
    Object.defineProperty(host, "dialogOpen", {
      configurable: true,
      get: () => focusOrigin() !== null && queue().length > 0,
    });
    onSettled(() => () => controls.delete(host));
    const handleKeydown = (event: KeyboardEvent) => {
      const props = bridgeProps.props;
      const request = active();
      if (
        !request ||
        event.defaultPrevented ||
        event.repeat ||
        props?.busy ||
        deciding() ||
        !props?.connected ||
        !canDecideApproval(request, props.canGrant)
      ) {
        return;
      }
      const decision = shortcutDecision(event);
      if (!decision || !resolveApprovalDecisions(request).includes(decision)) {
        return;
      }
      event.preventDefault();
      void decide?.(request.id, decision);
    };
    let dialogRef: HTMLElementTagNameMap["openclaw-modal-dialog"] | undefined;
    const handleCancel = (event: Event) => {
      const dialog = dialogRef;
      if (
        !dialog ||
        event.currentTarget !== dialog ||
        event.target !== dialog ||
        event.defaultPrevented
      ) {
        return;
      }
      if (deciding() || bridgeProps.props?.busy) {
        event.preventDefault();
        return;
      }
      const origin = focusOrigin();
      let target = origin?.opener;
      if (!target?.isConnected && origin?.pane?.isConnected) {
        const composer = origin.pane.composerElement;
        target = composer ? composerInputFocusElement(composer) : null;
      }
      if (target?.isConnected) {
        dialog.setReturnFocusTarget(target);
      }
      setFocusOrigin(null);
    };
    return (
      <>
        {focusOrigin() && active() && bridgeProps.props ? (
          <openclaw-modal-dialog
            ref={(element) => {
              dialogRef = element;
            }}
            label={approvalTitle(active()!)}
            description={approvalRemainingLabel(
              active()!.expiresAtMs,
              readApprovalTime(active()!.expiresAtMs),
            )}
            onKeyDown={handleKeydown}
            onModal-cancel={handleCancel}
          >
            <div class="exec-approval-modal-stack">
              <ExecApprovalCard
                props={{
                  approval: active()!,
                  sourceSession:
                    sourceSession() ??
                    (isPending(describedSource) ? undefined : (describedSource() ?? undefined)),
                  currentSessionKey: bridgeProps.props!.currentSessionKey,
                  nodeDisplayName: bridgeProps.props!.nodeNames?.get(
                    active()!.request.nodeId ?? "",
                  ),
                  busy: bridgeProps.props!.busy,
                  connected: bridgeProps.props!.connected,
                  canGrant: bridgeProps.props!.canGrant,
                  error: bridgeProps.props!.errors.get(active()!.id) ?? null,
                  variant: "modal",
                  queueCount: queue().length,
                  onReviewHeading: (element) => (reviewHeading = element),
                  renderPendingQueue,
                  onDecision: decisionFor(active()!),
                  onDecisionReady: (handler, busy) => {
                    decide = handler;
                    deciding = busy;
                  },
                }}
              />
            </div>
          </openclaw-modal-dialog>
        ) : undefined}
      </>
    );
  },
  {
    properties: { props: { default: undefined, attribute: false } },
    methods: { show: (host, origin) => controls.get(host)?.show(origin) },
  },
);
