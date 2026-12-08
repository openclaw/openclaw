/** @jsxImportSource @solidjs/web */
import { createMemo, For, Show } from "solid-js";
import { t } from "../i18n/index.ts";
import {
  workboardCardBoardId,
  matchesBoardFilter,
  WORKBOARD_ALL_BOARDS_FILTER,
} from "../lib/workboard/board-filter.ts";
import {
  workboardBoardName,
  workboardColumnAutoCollapses,
  workboardColumnPresentation,
} from "../lib/workboard/board-presentation.ts";
import { groupWorkboardCardsByStatus } from "../lib/workboard/derived.ts";
import { WORKBOARD_STATUSES } from "../lib/workboard/types.ts";
import { agentDisplayName, workboardAgentsList } from "../pages/workboard/agent-filter.ts";
import { workboardPageTarget } from "../pages/workboard/page-target.ts";
import { WorkboardColumn, WorkboardOtherStatusesColumn } from "../pages/workboard/view-column.tsx";
import { workboardViewState, type WorkboardProps } from "../pages/workboard/view-helpers.tsx";
import type { WorkboardWidgetModel } from "./runtime.ts";

type WidgetProps = { model: WorkboardWidgetModel; revision: number };

function WidgetAvailability(props: WidgetProps) {
  return (
    <>
      {!props.model.connected ? (
        <p class="workboard-widget__state" role="status">
          {t("workboard.widget.disconnected")}
        </p>
      ) : !props.model.loaded && !props.model.error ? (
        <p class="workboard-widget__state">{t("workboard.widget.loading")}</p>
      ) : props.model.error ? (
        <div class="workboard-widget__state" role="alert">
          <span>{props.model.error}</span>
          <button class="btn btn--sm" type="button" onClick={() => props.model.retryLoad()}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}
    </>
  );
}

function WidgetPagination(props: WidgetProps) {
  const state = createMemo(() => {
    void props.revision;
    return {
      more: props.model.hasMore,
      count: props.model.loadedCardCount,
      loading: props.model.loading,
    };
  });
  return (
    <Show when={state().more}>
      <div class="workboard-widget__state workboard-widget__pagination" role="status">
        <span>{t("workboard.widget.partialCards", { count: String(state().count) })}</span>{" "}
        <button
          class="btn btn--sm"
          type="button"
          disabled={state().loading}
          onClick={() => void props.model.loadMore()}
        >
          {t("workboard.loadMoreCards")}
        </button>
      </div>
    </Show>
  );
}

function OpenBoardLink(props: { model: WorkboardWidgetModel; boardId: string | undefined }) {
  const target = () => workboardPageTarget(props.boardId);
  return (
    <a
      href={props.model.host.navigation.pageHref(target())}
      onClick={(event: MouseEvent) => {
        // Modified and middle clicks keep the native link so new tabs and windows still work.
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        ) {
          return;
        }
        event.preventDefault();
        props.model.host.navigation.openPage(target());
      }}
    >
      {t("workboard.widget.openBoard")}
    </a>
  );
}

function isAvailable(model: WorkboardWidgetModel) {
  return model.connected && model.loaded && !model.error;
}

function boardTitle(model: WorkboardWidgetModel, boardId: string | undefined) {
  if (!boardId) {
    return t("workboard.allBoards");
  }
  return workboardBoardName(model.boards.find((board) => board.id === boardId) ?? { id: boardId });
}

export function WorkboardMiniWidget(props: WidgetProps) {
  const boardId = () => props.model.readStringProp("boardId");
  const title = createMemo(() => {
    void props.revision;
    return boardTitle(props.model, boardId());
  });
  const cards = createMemo(() => {
    void props.revision;
    return boardId()
      ? props.model.cards.filter((card) => workboardCardBoardId(card) === boardId())
      : props.model.cards;
  });
  const topCards = createMemo(() =>
    cards()
      .filter((card) => card.status === "ready" || card.status === "running")
      .toSorted(
        (left, right) =>
          Number(right.status === "running") - Number(left.status === "running") ||
          left.position - right.position ||
          left.title.localeCompare(right.title),
      )
      .slice(0, Math.min(10, props.model.readPositiveIntegerProp("limit", 5))),
  );
  return (
    <Show when={isAvailable(props.model)} fallback={<WidgetAvailability {...props} />}>
      <section class="workboard-widget-mini" data-test-id="workboard-mini-widget">
        <header>
          <strong>{title()}</strong>
          <OpenBoardLink model={props.model} boardId={boardId()} />
        </header>
        <WidgetPagination {...props} />
        <div class="workboard-widget-mini__counts" aria-label={t("workboard.widget.statusCounts")}>
          <For each={WORKBOARD_STATUSES} keyed={(status) => status}>
            {(status) => (
              <span title={t(`workboard.status.${status()}`)}>
                <b>{cards().filter((card) => card.status === status()).length}</b>{" "}
                {t(`workboard.status.${status()}`)}
              </span>
            )}
          </For>
        </div>
        <div class="workboard-widget-mini__cards">
          <For
            each={topCards()}
            keyed={(card) => card.id}
            fallback={<p class="workboard-widget__state">{t("workboard.widget.noActiveCards")}</p>}
          >
            {(card) => (
              <div class="workboard-widget-mini__card">
                <span
                  class={["workboard-widget__status", `workboard-widget__status--${card().status}`]}
                >
                  {t(`workboard.status.${card().status}`)}
                </span>
                <strong>{card().title}</strong>
              </div>
            )}
          </For>
        </div>
      </section>
    </Show>
  );
}

export function WorkboardCardWidget(props: WidgetProps) {
  const cardId = () => props.model.readStringProp("cardId");
  const card = createMemo(() => {
    void props.revision;
    return props.model.cards.find((candidate) => candidate.id === cardId());
  });
  const statuses = () => {
    const status = card()?.status;
    return status && !props.model.statuses.includes(status)
      ? [status, ...props.model.statuses]
      : props.model.statuses;
  };
  const canMutate = () => {
    void props.revision;
    return props.model.canMutate;
  };
  const assignee = createMemo(() => {
    void props.revision;
    const id = card()?.agentId;
    if (!id || !props.model.isActive()) {
      return id ?? t("workboard.widget.unassigned");
    }
    const agents = props.model.host.agents.rows;
    const name = agentDisplayName(
      agents.find((agent) => agent.id === id),
      id,
    );
    return name !== id &&
      agents.some((agent) => agent.id !== id && agentDisplayName(agent, agent.id) === name)
      ? `${name} (${id})`
      : name;
  });
  return (
    <Show
      when={cardId()}
      fallback={
        <p class="workboard-widget__state" role="alert">
          {t("workboard.widget.cardIdRequired")}
        </p>
      }
    >
      <Show when={isAvailable(props.model)} fallback={<WidgetAvailability {...props} />}>
        <WidgetPagination {...props} />
        <Show
          when={card()}
          fallback={
            <p class="workboard-widget__state">
              {t(
                props.model.hasMore
                  ? "workboard.widget.cardNotLoaded"
                  : "workboard.widget.cardMissing",
              )}
            </p>
          }
        >
          {(current) => (
            <article class="workboard-widget-card" data-test-id="workboard-card-widget">
              <div class="workboard-widget-card__heading">
                <strong>{current().title}</strong>
                <span
                  class={[
                    "workboard-widget__status",
                    `workboard-widget__status--${current().status}`,
                  ]}
                >
                  {t(`workboard.status.${current().status}`)}
                </span>
              </div>
              <dl class="workboard-widget-card__meta">
                <div>
                  <dt>{t("workboard.fieldPriority")}</dt>
                  <dd>
                    {current().priority.charAt(0).toUpperCase() + current().priority.slice(1)}
                  </dd>
                </div>
                <div>
                  <dt>{t("workboard.fieldAgent")}</dt>
                  <dd title={current().agentId}>{assignee()}</dd>
                </div>
              </dl>
              <Show when={statuses().length > 1}>
                <label class="workboard-widget-card__move">
                  <span>{t("workboard.fieldStatus")}</span>
                  <select
                    aria-label={`${t("workboard.fieldStatus")}: ${current().title}`}
                    value={current().status}
                    disabled={!canMutate()}
                    onChange={(event: Event) => void props.model.handleStatusChange(event)}
                  >
                    <For each={statuses()} keyed={(status) => status}>
                      {(status) => (
                        <option value={status()} selected={status() === current().status}>
                          {t(`workboard.status.${status()}`)}
                        </option>
                      )}
                    </For>
                  </select>
                </label>
              </Show>
            </article>
          )}
        </Show>
      </Show>
    </Show>
  );
}

export function WorkboardBoardWidget(props: WidgetProps) {
  // Absent boardId includes every board, matching the summary widget.
  const boardId = () => props.model.readStringProp("boardId");
  const filter = () => boardId() ?? WORKBOARD_ALL_BOARDS_FILTER;
  const cards = createMemo(() => {
    void props.revision;
    return props.model.boardCards.filter((card) => matchesBoardFilter(card, filter()));
  });
  const byStatus = createMemo(() => groupWorkboardCardsByStatus(cards(), props.model.statuses));
  const title = createMemo(() => {
    void props.revision;
    return boardTitle(props.model, boardId());
  });
  const agentsList = createMemo(() => {
    void props.revision;
    return workboardAgentsList(props.model.host.agents);
  });
  const workboard: WorkboardProps = {
    get host() {
      return props.model.workboardStateHost;
    },
    get revision() {
      return props.revision;
    },
    get client() {
      return props.model.workboardClient;
    },
    get connected() {
      return props.model.connected;
    },
    get canWrite() {
      void props.revision;
      return props.model.canMutate;
    },
    get agentsList() {
      return agentsList();
    },
    sessions: new Map(),
    onOpenSession: (target) => props.model.host.sessions.open(target),
    onRequestUpdate: () => props.model.runtime.notify(),
  };
  const state = workboardViewState(() => workboard);
  const presentation = createMemo(() => workboardColumnPresentation(state(), filter()));
  const statuses = createMemo(() =>
    presentation().statuses.filter(
      (status) =>
        presentation().emptyColumnMode !== "hide" || (byStatus().get(status)?.length ?? 0) > 0,
    ),
  );
  const otherCards = createMemo(() =>
    presentation().otherStatuses.flatMap((status) => byStatus().get(status) ?? []),
  );
  const columnTracks = createMemo(() =>
    [
      ...statuses().map((status) =>
        workboardColumnAutoCollapses(presentation(), byStatus().get(status)?.length ?? 0)
          ? "var(--workboard-widget-rail-track)"
          : "var(--workboard-widget-column-track)",
      ),
      ...(otherCards().length ? ["var(--workboard-widget-column-track)"] : []),
    ].join(" "),
  );
  return (
    <Show when={isAvailable(props.model)} fallback={<WidgetAvailability {...props} />}>
      <section class="workboard-widget-board" data-test-id="workboard-board-widget">
        <header class="workboard-widget-board__header">
          <strong>{title()}</strong>
          <span>{t("workboard.widget.cardCount", { count: String(cards().length) })}</span>
          <OpenBoardLink model={props.model} boardId={boardId()} />
        </header>
        <WidgetPagination {...props} />
        <div
          class="workboard-board workboard-board--compact workboard-widget-board__columns"
          style={{ "grid-template-columns": columnTracks() }}
        >
          <For each={statuses()} keyed={(status) => status}>
            {(status) => (
              <WorkboardColumn
                workboard={workboard}
                status={status()}
                cards={byStatus().get(status()) ?? []}
                unfilteredCards={cards()}
                options={{ surface: "widget", boardFilter: filter() }}
              />
            )}
          </For>
          {otherCards().length ? (
            <WorkboardOtherStatusesColumn
              workboard={workboard}
              cards={otherCards()}
              surface="widget"
              boardFilter={filter()}
            />
          ) : null}
        </div>
      </section>
    </Show>
  );
}
