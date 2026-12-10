import { createMemo, createSignal, For, Show } from "solid-js";
import {
  formatGoalDetail,
  formatGoalElapsed,
  formatGoalStatusLabel,
  formatGoalUsage,
  goalElapsedMs,
} from "../../../../../src/shared/session-goal-display.js";
import type { SessionGoal } from "../../../api/types.ts";
import "../../../components/modal-dialog.tsx";
import { DialogHeader } from "../../../components/solid/dialog-header.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { useScrollState } from "../../../components/solid/scroll-state.ts";
import { registerChatGoalsOptionalEnglish } from "../../../i18n/locales/en-chat-goals-optional.ts";
import type { ChatGoalActionHandler, ChatGoalRecovery } from "../../../lib/chat/chat-types.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { readVisibleTime } from "../../../lib/reactive/visible-clock.ts";

registerEnglishCatalog(registerChatGoalsOptionalEnglish);

const goalStatusIcons = {
  paused: "pauseFilled",
  blocked: "alertTriangle",
  usage_limited: "alertTriangle",
  budget_limited: "alertTriangle",
  complete: "check",
} as const;

// Keep the shared clock local to its span; it must not invalidate the composer.
function GoalElapsed(props: { goal: SessionGoal; class?: string }) {
  const now = () => (props.goal.status === "active" ? readVisibleTime(1_000) : 0);
  return <span class={props.class}>{formatGoalElapsed(goalElapsedMs(props.goal, now()))}</span>;
}

type ChatGoalProps = {
  goal?: SessionGoal;
  sessionId?: string;
  expanded: boolean;
  canAct: boolean;
  resumeBusy?: boolean;
  resumeRecovery?: ChatGoalRecovery;
  connected?: boolean;
  onGoalAction?: ChatGoalActionHandler;
  onGoalEdit?: (goal: SessionGoal) => void;
  onExpandedChange: (expanded: boolean) => void;
};

const goalActions = ["edit", "pause", "resume", "clear"] as const;
const goalActionIcons = {
  edit: "pencil",
  pause: "pauseFilled",
  resume: "playRounded",
  clear: "trashSimple",
} as const;

type GoalPresentationProps = Pick<
  ChatGoalProps,
  | "sessionId"
  | "canAct"
  | "resumeBusy"
  | "resumeRecovery"
  | "connected"
  | "onGoalAction"
  | "onGoalEdit"
> & { goal: SessionGoal };

/** Shared eligibility and callbacks; the parent supplies native write availability. */
export function ChatGoalActions(props: GoalPresentationProps) {
  const visibleAction = (action: (typeof goalActions)[number]) =>
    !props.resumeRecovery &&
    props.canAct &&
    Boolean(props.onGoalAction) &&
    (action === "edit"
      ? Boolean(props.onGoalEdit) && props.goal.status !== "complete"
      : action === "pause"
        ? props.goal.status === "active"
        : action === "resume"
          ? props.goal.status !== "active" || props.resumeBusy === false
          : true);
  const blockedResumeScope = createMemo(() =>
    props.goal.status === "blocked" && visibleAction("resume") && !props.resumeBusy
      ? JSON.stringify([props.sessionId, props.goal.id, props.goal.blockedAt])
      : undefined,
  );
  const [confirmingResume, setConfirmingResume] = createSignal(() => {
    blockedResumeScope();
    return false;
  });
  const actionButtons = (
    <span class="agent-chat__goal-command-actions">
      <Show when={props.resumeRecovery && !props.resumeRecovery.pending}>
        <button
          class="agent-chat__goal-action agent-chat__goal-resume"
          type="button"
          disabled={!props.connected}
          onClick={() => void props.resumeRecovery?.onCheck()}
        >
          <Icon name="playRounded" />
          <span class="agent-chat__goal-action-label">{t("chat.goals.retryResume")}</span>
        </button>
      </Show>
      <For each={goalActions}>
        {(action) => (
          <>
            {visibleAction(action) ? (
              <openclaw-tooltip
                content={t(
                  action === "resume" && props.resumeBusy
                    ? "chat.goals.busy"
                    : `chat.goals.${action}`,
                )}
              >
                <button
                  class={["agent-chat__goal-action", `agent-chat__goal-${action}`]}
                  type="button"
                  aria-label={t(`chat.goals.${action}`)}
                  disabled={action === "resume" && props.resumeBusy}
                  style={{ opacity: action === "resume" && props.resumeBusy ? 0.5 : undefined }}
                  onClick={() => {
                    if (action === "edit") {
                      props.onGoalEdit?.(props.goal);
                    } else if (action === "resume" && props.goal.status === "blocked") {
                      setConfirmingResume(true);
                    } else {
                      props.onGoalAction?.(props.goal.id, action);
                    }
                  }}
                >
                  <Icon name={goalActionIcons[action]} />
                  <span class="agent-chat__goal-action-label">{t(`chat.goals.${action}Chip`)}</span>
                </button>
              </openclaw-tooltip>
            ) : null}
          </>
        )}
      </For>
    </span>
  );
  return (
    <>
      {actionButtons}
      <Show when={confirmingResume() && blockedResumeScope()} keyed>
        {(scope) => (
          <BlockedGoalResumeDialog
            lastNote={props.goal.lastStatusNote}
            onDismiss={() => setConfirmingResume(false)}
            onRetry={(note) => {
              if (scope === blockedResumeScope()) {
                setConfirmingResume(false);
                props.onGoalAction?.(props.goal.id, "resume", note);
              }
            }}
          />
        )}
      </Show>
    </>
  );
}

function BlockedGoalResumeDialog(props: {
  lastNote?: string;
  onDismiss: () => void;
  onRetry: (note: string | undefined) => void;
}) {
  let keepButton!: HTMLButtonElement;
  let noteInput!: HTMLTextAreaElement;
  const title = () => t("chat.goals.blockedResumeTitle");
  const lastNote = () => props.lastNote?.trim();
  const description = () =>
    t(lastNote() ? "chat.goals.blockedResumeDescription" : "chat.goals.blockedResumeWithoutNote");
  return (
    <openclaw-modal-dialog
      label={title()}
      description={description()}
      prop:initialFocus={() => keepButton}
      onModal-cancel={() => props.onDismiss()}
    >
      <section class="oc-dialog">
        <DialogHeader
          title={title()}
          description={description()}
          onClose={() => props.onDismiss()}
        />
        <div class="oc-dialog__body">
          <Show when={lastNote()}>
            {(note) => (
              <div class="field">
                <span>{t("chat.goals.lastGoalNote")}</span>
                <div class="agent-chat__goal-detail-note">{note()}</div>
              </div>
            )}
          </Show>
          <label class="field">
            <span>{t("chat.goals.resumeContext")}</span>
            <textarea ref={(element) => (noteInput = element)} rows={3} maxlength={2_000} />
          </label>
        </div>
        <openclaw-modal-actions class="oc-dialog__footer">
          <button
            ref={(element) => (keepButton = element)}
            class="btn"
            type="button"
            autofocus
            onClick={() => props.onDismiss()}
          >
            {t("chat.goals.keepBlocked")}
          </button>
          <button
            class="btn primary"
            type="button"
            onClick={() => props.onRetry(noteInput.value.trim() || undefined)}
          >
            {t("chat.goals.retryGoal")}
          </button>
        </openclaw-modal-actions>
      </section>
    </openclaw-modal-dialog>
  );
}

export function ChatGoalBody(props: {
  goal: SessionGoal;
  resumeRecovery?: ChatGoalRecovery;
  objectiveRef?: (element: HTMLDivElement) => void;
}) {
  return (
    <>
      <div
        class="agent-chat__goal-detail-objective"
        ref={props.objectiveRef}
        textContent={props.goal.objective}
      />
      {props.goal.lastStatusNote && !props.resumeRecovery ? (
        <div class="agent-chat__goal-detail-note">{props.goal.lastStatusNote}</div>
      ) : null}
    </>
  );
}

export function ChatGoalMetrics(props: { goal: SessionGoal; live?: boolean }) {
  return (
    <div class="agent-chat__goal-detail-meta">
      {formatGoalUsage(props.goal) ? (
        <>
          <span class="agent-chat__goal-detail-usage">{formatGoalUsage(props.goal)}</span>
          <span class="agent-chat__goal-detail-separator" aria-hidden="true">
            ·
          </span>
        </>
      ) : null}
      <span class="agent-chat__goal-detail-duration">
        <Show when={props.live} fallback={formatGoalElapsed(goalElapsedMs(props.goal, Date.now()))}>
          <GoalElapsed goal={props.goal} />
        </Show>
      </span>
    </div>
  );
}

function GoalCard(props: Omit<ChatGoalProps, "goal"> & { goal: SessionGoal }) {
  const canResume = () => props.goal.status !== "active";
  const pauseReason = () =>
    canResume() && !props.expanded && !props.resumeRecovery ? props.goal.lastStatusNote : undefined;
  const statusLabel = () =>
    props.resumeRecovery
      ? t(props.resumeRecovery.pending ? "chat.goals.resuming" : "chat.goals.resumeUnconfirmed")
      : formatGoalStatusLabel(props.goal.status);
  return (
    <div
      class={[
        "agent-chat__goal",
        `agent-chat__goal--${props.resumeRecovery ? "resuming" : props.goal.status}`,
      ]}
      data-expanded={String(props.expanded)}
      role="group"
      aria-label={
        props.resumeRecovery
          ? `${statusLabel()}: ${props.goal.objective}`
          : formatGoalDetail(props.goal)
      }
      aria-busy={props.resumeRecovery?.pending ? "true" : "false"}
    >
      <div class="agent-chat__goal-row">
        <span class="agent-chat__goal-icon" aria-hidden="true">
          {props.resumeRecovery?.pending ? (
            <span class="session-run-spinner" />
          ) : props.goal.status === "active" ? (
            <Icon name="target" />
          ) : (
            <Icon name={goalStatusIcons[props.goal.status]} />
          )}
        </span>
        <span class="agent-chat__goal-copy">
          <openclaw-tooltip prop:content={pauseReason() ?? ""} disabled={!pauseReason()}>
            <span
              class="agent-chat__goal-label"
              role="status"
              tabindex={pauseReason() ? "0" : undefined}
            >
              {statusLabel()}
            </span>
          </openclaw-tooltip>
          <span class="agent-chat__goal-objective">{props.goal.objective}</span>
        </span>
        <GoalElapsed goal={props.goal} class="agent-chat__goal-elapsed" />
        <span class="agent-chat__goal-actions">
          <ChatGoalActions
            goal={props.goal}
            sessionId={props.sessionId}
            canAct={props.canAct}
            resumeBusy={props.resumeBusy}
            resumeRecovery={props.resumeRecovery}
            connected={props.connected}
            onGoalAction={props.onGoalAction}
            onGoalEdit={props.onGoalEdit}
          />
          <button
            class="agent-chat__goal-action agent-chat__goal-expand"
            type="button"
            aria-expanded={props.expanded ? "true" : "false"}
            aria-label={t(props.expanded ? "chat.goals.hideDetails" : "chat.goals.showDetails")}
            onClick={() => props.onExpandedChange(!props.expanded)}
          >
            <Icon name={props.expanded ? "chevronDown" : "chevronRight"} />
          </button>
        </span>
      </div>
      <div
        class="agent-chat__goal-detail"
        data-expanded={String(props.expanded)}
        aria-hidden={props.expanded ? "false" : "true"}
        inert={!props.expanded}
      >
        <div class="agent-chat__goal-detail-content">
          <ChatGoalBody
            goal={props.goal}
            resumeRecovery={props.resumeRecovery}
            objectiveRef={useScrollState(false, true, { revision: () => props.goal.objective })}
          />
          <ChatGoalMetrics goal={props.goal} />
        </div>
      </div>
    </div>
  );
}

export function ChatGoal(props: ChatGoalProps) {
  return (
    <Show when={props.goal !== undefined}>
      <GoalCard
        goal={props.goal!}
        sessionId={props.sessionId}
        expanded={props.expanded}
        canAct={props.canAct}
        resumeBusy={props.resumeBusy}
        resumeRecovery={props.resumeRecovery}
        connected={props.connected}
        onGoalAction={props.onGoalAction}
        onGoalEdit={props.onGoalEdit}
        onExpandedChange={props.onExpandedChange}
      />
    </Show>
  );
}

export function ChatGoalRecoveryNotice(props: { recovery: ChatGoalRecovery; connected: boolean }) {
  return (
    <div class="chat-composer-neighbor-card chat-composer-neighbor-card--warn" role="status">
      <span class="chat-composer-neighbor-card__icon" aria-hidden="true">
        <Icon name="alertTriangle" />
      </span>
      <div class="chat-composer-neighbor-card__copy">
        <ChatGoalRecoveryMessage recovery={props.recovery} />
      </div>
      <ChatGoalRecoveryAction recovery={props.recovery} connected={props.connected} />
    </div>
  );
}

export function ChatGoalRecoveryMessage(props: { recovery: ChatGoalRecovery }) {
  return (
    <>
      <strong>
        {t(props.recovery.pending ? "chat.goals.checking" : "chat.goals.recoveryTitle")}
      </strong>
      <span>
        {t(
          props.recovery.retired === "expired"
            ? "chat.goals.recoveryExpired"
            : props.recovery.retired === "invalid"
              ? "chat.goals.recoveryInvalid"
              : "chat.goals.recoveryHint",
        )}
      </span>
    </>
  );
}

export function ChatGoalRecoveryAction(props: { recovery: ChatGoalRecovery; connected: boolean }) {
  return (
    <button
      class="btn btn--sm"
      type="button"
      disabled={!props.connected || props.recovery.pending}
      onClick={() => void props.recovery.onCheck()}
    >
      {t(props.recovery.retired ? "chat.goals.refreshCurrent" : "chat.goals.checkOutcome")}
    </button>
  );
}
