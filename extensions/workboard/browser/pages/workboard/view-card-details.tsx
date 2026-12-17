/** @jsxImportSource @solidjs/web */
import { For, Show, createEffect, createMemo, merge } from "solid-js";
import {
  AgentAvatar,
  SessionSummary,
  Dialog,
  Markdown,
} from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { VoiceBoardControl } from "../../components/voice-board-control.tsx";
import { t } from "../../i18n/index.ts";
import { createElementRefs } from "../../lib/element-refs.ts";
import {
  workboardCardBoardId,
  WORKBOARD_ALL_BOARDS_FILTER,
} from "../../lib/workboard/board-filter.ts";
import { workboardBoardName } from "../../lib/workboard/board-presentation.ts";
import {
  addWorkboardCardComment,
  getWorkboardDependencyState,
  getWorkboardLifecycle,
  getWorkboardState,
  markWorkboardCardAcceptanceSeen,
  workboardCardAcceptanceUnseen,
  type WorkboardCard,
  type WorkboardUiState,
} from "../../lib/workboard/index.ts";
import {
  getWorkboardWaitingReason,
  isWorkboardDecisionCard,
} from "../../lib/workboard/waiting-reason.ts";
import { cardAgentId, cardAgentLabel } from "./agent-filter.ts";
import { automationDetailFields, BoardAutomation } from "./view-automation.tsx";
import { getCardActionState, CardAction, StartExecutionButton } from "./view-card-actions.tsx";
import { CardArtifacts } from "./view-card-artifacts.tsx";
import { CardDecision } from "./view-card-decision.tsx";
import {
  DependencyDetailList,
  DetailRow,
  TechnicalDetails,
  technicalDetailsData,
} from "./view-card-detail-records.tsx";
import { CardDiscardDialog } from "./view-card-modal.tsx";
import { cardReadingPosition } from "./view-card-reading.ts";
import { CardReviewRequests } from "./view-card-review-requests.tsx";
import { CardSessionHeading } from "./view-card-session-heading.tsx";
import { CardWaitingReason } from "./view-card-waiting.tsx";
import { EventAttributionRow } from "./view-event-attribution.tsx";
import {
  formatLifecycle,
  formatPriorityLabel,
  workboardSessionName,
  workboardMutationContext,
  workboardViewState,
  renderPriorityIcon,
  formatStatusLabel,
  formatUpdatedTime,
  type WorkboardProps,
} from "./view-helpers.tsx";
import {
  InlineAgent,
  InlinePriority,
  InlineStatus,
  InlineText,
  InlineWakeTarget,
  workboardWakeLabel,
  type WorkboardInlineText,
} from "./view-inline-properties.tsx";
import { liveInputValue } from "./view-input-value.ts";
import { closeWorkboardPopoverOnAction, workboardPopoverRef } from "./view-popover.ts";
import { workboardScrollFadeRef } from "./view-scroll-fade.ts";

export const workboardCardDetailDrawerId = "workboard-card-detail-drawer";
const workboardCardDetailTitleId = "workboard-card-detail-title";

const detailEditors = new WeakMap<WorkboardUiState, Set<WorkboardInlineText>>();
const inlineDiscardOpen = new WeakMap<WorkboardUiState, () => void>();

export function setCardDetails(state: WorkboardUiState, cardId: string | null) {
  inlineDiscardOpen.delete(state);
  state.detailCardId = cardId;
  state.detailTab = "overview";
  state.detailCommentBody = (cardId && state.detailCommentDrafts.get(cardId)) ?? "";
}

export function selectCardDetails(props: WorkboardProps, cardId: string | null) {
  const state = getWorkboardState(props.host);
  setCardDetails(state, cardId);
  props.onNavigate?.(state.boardFilter, cardId ?? "");
  props.onRequestUpdate?.();
}

export function getVisibleDetailCard(state: WorkboardUiState): WorkboardCard | null {
  if (!state.detailCardId || state.draftOpen) {
    return null;
  }
  const card = state.cards.find((entry) => entry.id === state.detailCardId) ?? null;
  if (card?.metadata?.archivedAt && !state.showArchived) {
    const editors = detailEditors.get(state);
    const hasDraft = [...(editors ?? [])].some(
      (editor) =>
        editor.draftCardId === card.id && (editor.hasUnsavedChanges || editor.pendingSave),
    );
    if (!hasDraft) {
      return null;
    }
  }
  return card;
}

type DetailProps = WorkboardProps & { cardRow: (id: string) => HTMLElement | undefined };

export function CardDetailsPanel(props: DetailProps) {
  const card = () => {
    void props.revision;
    return getVisibleDetailCard(getWorkboardState(props.host));
  };
  return (
    <Show when={card()}>
      {(visible) => (
        <Show
          when={JSON.stringify([
            props.scopeAgentId,
            getWorkboardState(props.host).boardFilter,
            workboardCardBoardId(visible()),
            visible().id,
          ])}
          keyed
        >
          {(scope) => {
            const reading = cardReadingPosition(
              props.getRecoveryStorage,
              scope,
              getWorkboardState(props.host),
            );
            return <CardDetailsContent {...props} card={visible()} reading={reading} />;
          }}
        </Show>
      )}
    </Show>
  );
}

function CardDetailsContent(
  props: DetailProps & { card: WorkboardCard; reading: ReturnType<typeof cardReadingPosition> },
) {
  const initialActiveElement = document.activeElement;
  const initialReturnFocusTarget =
    initialActiveElement instanceof HTMLElement && initialActiveElement !== document.body
      ? initialActiveElement
      : undefined;
  const state = workboardViewState(() => props);
  const noteValue = liveInputValue(() => state().detailCommentBody);
  const card = () => {
    void props.revision;
    return props.card;
  };
  const editors = new Set<WorkboardInlineText>();
  const inlineCard = () => state().inlinePreviews.get(card()) ?? card();
  let body: HTMLElement | undefined;
  const tabButtons = createElementRefs<HTMLButtonElement>();
  const registerEditor = (editor: WorkboardInlineText) => {
    editors.add(editor);
    return () => editors.delete(editor);
  };
  const drawerOwner = createMemo(() => getWorkboardState(props.host));
  createEffect(drawerOwner, (detailState) => {
    detailEditors.set(detailState, editors);
    return () => {
      if (detailEditors.get(detailState) === editors) {
        detailEditors.delete(detailState);
        inlineDiscardOpen.delete(detailState);
      }
    };
  });
  const requestTransition = (transition: () => void) => {
    if ([...editors].some((editor) => editor.pendingSave)) {
      return false;
    }
    if ([...editors].some((editor) => editor.hasUnsavedChanges)) {
      inlineDiscardOpen.set(state(), transition);
      props.onRequestUpdate?.();
      return false;
    }
    transition();
    return true;
  };
  const dismissDetails = () =>
    requestTransition(() => {
      props.reading.clear();
      selectCardDetails(props, null);
    });
  const navigateAutomation = (event: MouseEvent) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const link = event.currentTarget;
    if (!(link instanceof HTMLAnchorElement) || (link.target && link.target !== "_self")) {
      return;
    }
    let requesting = true;
    const proceed = requestTransition(() => {
      // Clean clicks retain native navigation. Replay a deferred click only after discard.
      if (!requesting && link.isConnected) {
        link.click();
      }
    });
    requesting = false;
    if (!proceed) {
      event.preventDefault();
    }
  };
  const actionProps = merge(props, {
    onOpenSession: (session: Parameters<WorkboardProps["onOpenSession"]>[0]) => {
      requestTransition(() => props.onOpenSession(session));
    },
  });
  const action = createMemo(() => getCardActionState(props, card()));
  const selectTab = (tab: WorkboardUiState["detailTab"], target: EventTarget | null) => {
    if (tab !== state().detailTab && target instanceof HTMLElement) {
      if (body) {
        body.scrollTop = 0;
      }
    }
    state().detailTab = tab;
    if (body) {
      props.reading.update(body, props.cardRow(card().id), tab, card().status);
    }
    props.onRequestUpdate?.();
  };
  const lifecycle = createMemo(() =>
    getWorkboardLifecycle(card(), props.sessions, props.sessionResolution),
  );
  const formatted = createMemo(() => formatLifecycle(lifecycle()));
  const comments = createMemo(() => [...(card().metadata?.comments ?? [])]);
  const automation = () => card().metadata?.automation;
  const boardId = () => workboardCardBoardId(card());
  const board = () => state().boards.find((entry) => entry.id === boardId());
  const events = createMemo(() => (card().events ?? []).toReversed());
  const dependencies = createMemo(() =>
    getWorkboardDependencyState(card(), state().cards, !state().nextCursor),
  );
  const waitingReason = createMemo(() =>
    getWorkboardWaitingReason(card(), state().cards, lifecycle().state),
  );
  // Opening an automatically completed card is the operator's "seen" signal.
  createEffect(
    () =>
      action().writable && props.connected && workboardCardAcceptanceUnseen(card())
        ? card()
        : undefined,
    (unseen) => {
      if (unseen) {
        void markWorkboardCardAcceptanceSeen({ ...workboardMutationContext(props), card: unseen });
      }
    },
  );
  const technical = createMemo(() => technicalDetailsData(card(), action().linkedSessionKey));
  // The session tab resolves the execution link first; a card without one falls back to
  // the conversation that last edited it. Read-only: never the Stop/abort target.
  const detailSessionTarget = createMemo(
    () => action().sessionTarget ?? action().interactionTarget,
  );
  const tabs = () =>
    [
      { id: "overview", label: t("workboard.detailTabOverview") },
      { id: "activity", label: t("workboard.detailTabActivity") },
      ...(detailSessionTarget()
        ? [{ id: "session", label: t("workboard.detailTabSession") } as const]
        : []),
      ...(technical().hasTechnicalDetails
        ? [{ id: "details", label: t("workboard.detailTabDetails") } as const]
        : []),
    ] as const;
  const activeTab = () =>
    tabs().some((tab) => tab.id === state().detailTab) ? state().detailTab : "overview";
  const sessionEmpty = () => lifecycle().state === "unlinked" && !action().linkedSessionKey;
  const visibleAutomationFields = createMemo(() => automationDetailFields(automation()));
  const detailsDialog = (
    <Dialog
      {...{
        returnFocusTarget: initialReturnFocusTarget,
        className: "drawer drawer--floating",
        label: card().title,
        description: workboardSessionName(lifecycle().session) ?? formatted().detail,
        style:
          "--openclaw-modal-width: 620px; --openclaw-modal-backdrop-filter: none; --openclaw-modal-backdrop-color: rgba(0, 0, 0, 0.24);",
        onCancel: dismissDetails,
      }}
    >
      <>
        <aside id={workboardCardDetailDrawerId} class="workboard-detail-drawer">
          <div class="workboard-detail">
            <header class="workboard-detail__header">
              <h2 id={workboardCardDetailTitleId}>
                <span class="sr-only">{t("workboard.detailTitle")}: </span>
                <InlineText
                  owner={props}
                  card={card()}
                  field={"title"}
                  register={registerEditor}
                  disabled={action().busy}
                  readOnly={!action().writable || action().archived}
                />
              </h2>
              <div class="workboard-detail__header-actions">
                {action().writable ? (
                  <>
                    <button
                      class="btn btn--icon workboard-detail__icon"
                      type="button"
                      popovertarget="workboard-detail-actions"
                      aria-label={t("workboard.cardActions")}
                      aria-haspopup="true"
                      aria-expanded="false"
                    >
                      {icons.moreHorizontal}
                    </button>
                    <div
                      id="workboard-detail-actions"
                      class="workboard-detail__menu"
                      popover="auto"
                      role="group"
                      aria-label={t("workboard.cardActions")}
                      ref={workboardPopoverRef("end")}
                      onClick={closeWorkboardPopoverOnAction}
                    >
                      {!action().archived ? (
                        <CardAction
                          kind="edit"
                          workboard={props}
                          card={card()}
                          requestAction={requestTransition}
                        />
                      ) : undefined}
                      <CardAction
                        kind="archive"
                        workboard={props}
                        card={card()}
                        busy={action().busy}
                        archived={action().archived}
                        requestAction={requestTransition}
                      />
                      <CardAction
                        kind="delete"
                        workboard={props}
                        card={card()}
                        busy={action().busy}
                        requestAction={requestTransition}
                      />
                    </div>
                  </>
                ) : undefined}
                <button
                  class="btn btn--icon workboard-detail__icon workboard-detail__close"
                  type="button"
                  aria-label={t("common.close")}
                  onClick={dismissDetails}
                >
                  {icons.x}
                </button>
              </div>
            </header>
            <div
              class="workboard-detail__tabs"
              role="tablist"
              aria-label={t("workboard.detailTitle")}
              onKeyDown={(event) => {
                const index = tabs().findIndex((tab) => tab.id === activeTab());
                let next: number;
                if (event.key === "ArrowRight") {
                  next = (index + 1) % tabs().length;
                } else if (event.key === "ArrowLeft") {
                  next = (index + tabs().length - 1) % tabs().length;
                } else if (event.key === "Home") {
                  next = 0;
                } else if (event.key === "End") {
                  next = tabs().length - 1;
                } else {
                  return;
                }
                const nextTab = tabs()[next];
                if (!nextTab) {
                  return;
                }
                event.preventDefault();
                selectTab(nextTab.id, event.currentTarget);
                tabButtons.get(nextTab.id)?.focus();
              }}
            >
              <For each={tabs()} keyed={(tab) => tab.id}>
                {(tab) => (
                  <button
                    type="button"
                    role="tab"
                    ref={tabButtons.ref(() => tab().id)}
                    id={`workboard-detail-tab-${tab().id}`}
                    aria-controls={`workboard-detail-panel-${tab().id}`}
                    aria-selected={activeTab() === tab().id ? "true" : "false"}
                    tabindex={activeTab() === tab().id ? "0" : "-1"}
                    autofocus={activeTab() === tab().id}
                    onClick={(event: MouseEvent) => selectTab(tab().id, event.currentTarget)}
                  >
                    {tab().label}
                  </button>
                )}
              </For>
            </div>
            <div
              class="workboard-detail__body"
              ref={[
                workboardScrollFadeRef((element) =>
                  props.reading.update(
                    element,
                    props.cardRow(card().id),
                    activeTab(),
                    card().status,
                  ),
                ),
                (element) => {
                  body = element;
                },
              ]}
            >
              <section
                class="workboard-detail__tabpanel"
                id="workboard-detail-panel-overview"
                role="tabpanel"
                aria-labelledby="workboard-detail-tab-overview"
                tabindex="0"
                hidden={activeTab() !== "overview"}
              >
                <div class="workboard-detail__layout">
                  <aside
                    class="workboard-detail__properties"
                    aria-label={t("workboard.detailProperties")}
                  >
                    <div class="workboard-detail__row">
                      <span>{t("workboard.fieldStatus")}</span>
                      {action().writable && !action().archived && state().statuses.length > 1 ? (
                        <InlineStatus workboard={props} card={card()} disabled={action().busy} />
                      ) : (
                        <strong>{formatStatusLabel(card().status)}</strong>
                      )}
                    </div>
                    <div class="workboard-detail__row">
                      <span>{t("workboard.fieldPriority")}</span>
                      {action().writable && !action().archived ? (
                        <InlinePriority
                          workboard={props}
                          card={inlineCard()}
                          disabled={action().busy}
                        />
                      ) : (
                        <strong
                          class={[
                            "workboard-detail__priority",
                            `workboard-detail__priority--${card().priority}`,
                          ]}
                        >
                          {renderPriorityIcon(card().priority)}
                          {formatPriorityLabel(card().priority)}
                        </strong>
                      )}
                    </div>
                    <div class="workboard-detail__row">
                      <span>{t("workboard.fieldAgent")}</span>
                      {action().writable && !action().archived ? (
                        <InlineAgent
                          workboard={props}
                          card={inlineCard()}
                          disabled={action().busy}
                        />
                      ) : (
                        <strong class="workboard-detail__agent">
                          <AgentAvatar
                            {...{
                              agentId: cardAgentId(card(), props.agentsList, props.defaultAgentId),
                              label: cardAgentLabel(card(), props.agentsList),
                            }}
                          />
                          <span>{cardAgentLabel(card(), props.agentsList)}</span>
                        </strong>
                      )}
                    </div>
                    <div class="workboard-detail__row">
                      <span>{t("workboard.fieldWake")}</span>
                      {action().writable && !action().archived ? (
                        <InlineWakeTarget
                          workboard={props}
                          card={card()}
                          disabled={action().busy}
                        />
                      ) : (
                        <strong class="workboard-detail__wake">
                          {workboardWakeLabel(automation()?.wakeSessionKey, props.sessions)}
                        </strong>
                      )}
                    </div>
                    <DetailRow
                      label={t("workboard.detailUpdated")}
                      value={formatUpdatedTime(card().updatedAt)}
                    />
                    {state().boardFilter === WORKBOARD_ALL_BOARDS_FILTER ? (
                      <DetailRow
                        label={t("workboard.detailBoard")}
                        value={workboardBoardName(board() ?? { id: boardId() })}
                      />
                    ) : undefined}
                    <div class="workboard-detail__label-group">
                      <span>{t("workboard.fieldLabels")}</span>
                      <InlineText
                        owner={props}
                        card={inlineCard()}
                        field={"labels"}
                        register={registerEditor}
                        disabled={action().busy}
                        readOnly={!action().writable || action().archived}
                      />
                    </div>
                    <Show when={!action().archived && props.controlUi}>
                      {(host) => (
                        <div class="workboard-detail__voice-row">
                          <span>{t("workboard.voice.cardRow")}</span>
                          <VoiceBoardControl
                            host={host()}
                            // The card's own board, not the filtered one: the all-boards view has none.
                            board={board() ?? { id: boardId(), kind: "cards" }}
                            card={card()}
                            cardAgentId={cardAgentId(
                              card(),
                              props.agentsList,
                              props.defaultAgentId,
                            )}
                            class="workboard-detail__voice"
                          />
                        </div>
                      )}
                    </Show>
                  </aside>
                  <div class="workboard-detail__content">
                    <CardWaitingReason
                      reason={waitingReason()}
                      card={card()}
                      agentsList={props.agentsList}
                    />
                    <InlineText
                      owner={props}
                      card={card()}
                      field={"notes"}
                      register={registerEditor}
                      disabled={action().busy}
                      readOnly={!action().writable || action().archived}
                    />
                    {isWorkboardDecisionCard(card()) && action().writable && !action().archived ? (
                      <CardDecision workboard={props} card={card()} busy={action().busy} />
                    ) : undefined}
                    <CardArtifacts
                      card={card()}
                      onNavigate={navigateAutomation}
                      workboard={props}
                    />
                    <CardReviewRequests card={card()} />
                    <section
                      class={[
                        "workboard-detail__execution",
                        { "workboard-detail__execution--empty": sessionEmpty() },
                      ]}
                      aria-label={t("workboard.fieldSession")}
                    >
                      <CardSessionHeading
                        workboard={actionProps}
                        card={card()}
                        lifecycle={lifecycle()}
                        action={action()}
                        tab="overview"
                      />
                      {action().showStartControls ? (
                        <details class="workboard-detail__disclosure workboard-detail__engine-options">
                          <summary>
                            <span class="workboard-detail__disclosure-chevron" aria-hidden="true">
                              {icons.chevronDown}
                            </span>
                            {t("workboard.detailExecutionOptions")}
                          </summary>
                          <div class="workboard-detail__engine-groups">
                            <For each={["autonomous", "manual"] as const} keyed={(mode) => mode}>
                              {(mode) => (
                                <Show
                                  when={mode() !== "autonomous" || props.canModelOverride !== false}
                                >
                                  <div class="workboard-detail__engine-group">
                                    <span>
                                      {t(
                                        mode() === "autonomous"
                                          ? "workboard.detailRunAutomatically"
                                          : "workboard.detailOpenManually",
                                      )}
                                    </span>
                                    <div class="workboard-detail__actions">
                                      <For
                                        each={["codex", "claude"] as const}
                                        keyed={(engine) => engine}
                                      >
                                        {(engine) => (
                                          <StartExecutionButton
                                            workboard={actionProps}
                                            card={card()}
                                            engine={engine()}
                                            mode={mode()}
                                          />
                                        )}
                                      </For>
                                    </div>
                                  </div>
                                </Show>
                              )}
                            </For>
                          </div>
                        </details>
                      ) : undefined}
                    </section>
                    <BoardAutomation
                      automation={props.detailBoardAutomation}
                      onNavigate={navigateAutomation}
                    />
                    {automation()?.summary || visibleAutomationFields().length ? (
                      <section class="workboard-detail__section workboard-detail__automation">
                        <h3>{t("workboard.detailCardAutomation")}</h3>
                        {automation()?.summary ? <p>{automation()?.summary}</p> : undefined}
                        <For each={visibleAutomationFields()} keyed={(field) => field[0]}>
                          {(field) => <DetailRow label={field()[0]} value={field()[1]} />}
                        </For>
                      </section>
                    ) : undefined}
                    <DependencyDetailList dependencies={dependencies()} />
                  </div>
                </div>
              </section>
              <section
                class="workboard-detail__tabpanel workboard-detail__activity-panel"
                id="workboard-detail-panel-activity"
                role="tabpanel"
                aria-labelledby="workboard-detail-tab-activity"
                tabindex="0"
                hidden={activeTab() !== "activity"}
              >
                <section class="workboard-detail__section workboard-detail__activity">
                  {events().length ? (
                    <>
                      <h3>{t("workboard.eventsLabel")}</h3>
                      <ol class="workboard-detail__list workboard-detail__events">
                        <For each={events()} keyed={(event) => event.id}>
                          {(event) => (
                            <EventAttributionRow event={event()} agentsList={props.agentsList} />
                          )}
                        </For>
                      </ol>
                    </>
                  ) : undefined}
                  {comments().length ? (
                    <>
                      <h3>{t("workboard.detailOperatorNotes")}</h3>
                      <ol class="workboard-detail__list workboard-detail__comments">
                        <For each={comments()} keyed={(comment) => comment.id}>
                          {(comment) => (
                            <li>
                              <Markdown markdown={comment().body} />
                              <time>{formatUpdatedTime(comment().createdAt)}</time>
                            </li>
                          )}
                        </For>
                      </ol>
                    </>
                  ) : !events().length ? (
                    <p class="workboard-detail__empty">{t("workboard.detailNoNotes")}</p>
                  ) : undefined}
                  {action().writable ? (
                    <div class="workboard-detail__comment-compose">
                      <textarea
                        class="settings-input workboard-detail__note"
                        aria-label={t("workboard.detailOperatorNotes")}
                        rows="2"
                        placeholder={t("workboard.detailNotePlaceholder")}
                        ref={noteValue}
                        disabled={action().busy}
                        onInput={(event) => {
                          state().detailCommentBody = event.currentTarget.value;
                          state().detailCommentDrafts.set(card().id, state().detailCommentBody);
                          props.onRequestUpdate?.();
                        }}
                      />
                      <button
                        class="btn"
                        type="button"
                        disabled={action().busy || !state().detailCommentBody.trim()}
                        onClick={() => {
                          void addWorkboardCardComment({
                            ...workboardMutationContext(props),
                            cardId: card().id,
                            body: state().detailCommentBody,
                          });
                        }}
                      >
                        {t("workboard.detailAddNote")}
                      </button>
                    </div>
                  ) : undefined}
                </section>
              </section>
              <TechnicalDetails data={technical()} active={state().detailTab === "details"} />
              <Show when={detailSessionTarget()}>
                {(target) => (
                  <section
                    class="workboard-detail__tabpanel workboard-detail__session-panel"
                    id="workboard-detail-panel-session"
                    role="tabpanel"
                    aria-labelledby="workboard-detail-tab-session"
                    tabindex="0"
                    hidden={activeTab() !== "session"}
                  >
                    <CardSessionHeading
                      workboard={actionProps}
                      card={card()}
                      lifecycle={lifecycle()}
                      action={action()}
                      tab="session"
                    />
                    {activeTab() === "session" ? (
                      <SessionSummary
                        {...{
                          session: target(),
                          presented: props.presented !== false,
                        }}
                      />
                    ) : undefined}
                  </section>
                )}
              </Show>
            </div>
          </div>
        </aside>
      </>
    </Dialog>
  );
  return (
    <>
      {detailsDialog}
      {inlineDiscardOpen.has(state()) ? (
        <CardDiscardDialog
          {...{
            title: t("workboard.discardChangesTitle"),
            onKeepEditing: () => {
              inlineDiscardOpen.delete(state());
              props.onRequestUpdate?.();
            },
            onDiscard: () => {
              const transition = inlineDiscardOpen.get(state());
              inlineDiscardOpen.delete(state());
              for (const editor of editors) {
                editor.discardDraft();
              }
              transition?.();
              props.onRequestUpdate?.();
            },
          }}
        />
      ) : undefined}
    </>
  );
}
