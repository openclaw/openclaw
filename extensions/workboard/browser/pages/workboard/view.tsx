/** @jsxImportSource @solidjs/web */
import { createMemo, createSignal, For, Show } from "solid-js";
import { SelectPicker } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { listSelectableAgents } from "../../lib/agents/display.ts";
import { createElementRefs } from "../../lib/element-refs.ts";
import {
  cardsWithPendingDrops,
  matchesWorkboardArchiveFilter,
} from "../../lib/workboard/card-state.ts";
import {
  groupWorkboardCardsByStatus,
  workboardCardMatchesHealthKey,
} from "../../lib/workboard/derived.ts";
import {
  buildWorkboardLabelOptions,
  sortWorkboardCards,
} from "../../lib/workboard/index.ts";
import { loadWorkboard } from "../../lib/workboard/loading.ts";
import { dispatchWorkboard } from "../../lib/workboard/mutations.ts";
import { workboardHasActiveWrites } from "../../lib/workboard/runtime.ts";
import {
  WORKBOARD_PRIORITIES,
  type WorkboardCard,
  type WorkboardStatus,
} from "../../lib/workboard/types.ts";
import {
  needsOperatorAttention,
  workboardInboxEntries,
} from "../../lib/workboard/operator-attention.ts";
import { agentDisplayName, buildAgentFilterOptions } from "./agent-filter.ts";
import { buildBoardFilterOptions, WORKBOARD_ALL_BOARDS_FILTER } from "./board-filter.ts";
import { CardDetailsPanel, getVisibleDetailCard } from "./view-card-details.tsx";
import { WorkboardCardMenus } from "./view-card-menu.tsx";
import { openCreateModal, CardModal, workboardCardModalId } from "./view-card-modal.tsx";
import { WorkboardColumn } from "./view-column.tsx";
import {
  multiFilterLabel,
  ActiveFilters,
  StatusTabs,
  MobileStatusPicker,
  FilterSelect,
  DisplayChoices,
  MultiFilter,
  type ActiveFilter,
} from "./view-filter-controls.tsx";
import {
  canMutate,
  formatPriorityLabel,
  workboardMutationContext,
  workboardViewState,
  PriorityIcon,
  refreshStatusLabel,
  matchesCardQuery,
  type WorkboardProps,
} from "./view-helpers.tsx";
import { InboxToggle, WorkboardInbox, workboardInboxHeadlineCount } from "./view-inbox.tsx";
import { workboardPopoverRef } from "./view-popover.ts";
import { boardScrollEdgesRef } from "./view-scroll-fade.ts";
import { WorkboardSearch } from "./view-search.tsx";
import { matchesWorkboardCardScope, SelectionActions, SelectionDialog } from "./view-selection.tsx";
import type { WorkboardSelectOption } from "./workboard-select.ts";

const WORKBOARD_RECENT_DONE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const workboardFilterPopoverId = "workboard-filter-popover";

function AgentControl(props: { workboard: WorkboardProps; options: WorkboardSelectOption[] }) {
  const state = workboardViewState(() => props.workboard);
  return (
    <>
      {props.workboard.scopeControl ? (
        props.workboard.scopeControl()
      ) : (
        <SelectPicker
          value={state().agentFilter}
          options={props.options}
          accessibleLabel={t("workboard.fieldAgent")}
          onSelect={(value) => {
            if (!props.options.some((option) => option.value === value)) {
              return;
            }
            state().agentFilter = value;
            props.workboard.onRequestUpdate?.();
          }}
        />
      )}
    </>
  );
}

function WorkboardColumns(props: {
  workboard: WorkboardProps;
  statuses: WorkboardStatus[];
  unfilteredCards: WorkboardCard[];
  byStatus: Map<WorkboardStatus, WorkboardCard[]>;
  cardRefs: ReturnType<typeof createElementRefs<HTMLElement>>;
  menuCardId?: string;
}) {
  const state = workboardViewState(() => props.workboard);
  const boardEdges = boardScrollEdgesRef();
  return (
    <div
      class={[
        "workboard-board-viewport",
        { "workboard-board-viewport--list": state().viewMode === "list" },
      ]}
    >
      <div
        ref={boardEdges}
        class={[
          "workboard-board workboard-board--page",
          `workboard-board--${state().layout}`,
          {
            "workboard-board--list": state().viewMode === "list",
            "workboard-board--single-column": props.statuses.length === 1,
          },
        ]}
      >
        {state().viewMode === "list" ? (
          <div class="workboard-list-header" aria-hidden="true">
            <span>{t("workboard.fieldPriority")}</span>
            <span>{t("workboard.fieldTitle")}</span>
            <span>{t("workboard.fieldSession")}</span>
            <span>{t("workboard.detailUpdated")}</span>
            <span />
          </div>
        ) : null}
        <For each={props.statuses} keyed={(status) => status}>
          {(status) => (
            <WorkboardColumn
              workboard={props.workboard}
              status={status()}
              cards={props.byStatus.get(status()) ?? []}
              unfilteredCards={props.unfilteredCards}
              cardRefs={props.cardRefs}
              menuCardId={props.menuCardId}
              options={{ surface: state().viewMode === "list" ? "list" : "page" }}
            />
          )}
        </For>
      </div>
    </div>
  );
}

export function WorkboardView(
  props: WorkboardProps & { onRefresh: () => void; onFocusTarget?: (element: HTMLElement) => void },
) {
  let filterTrigger: HTMLButtonElement | undefined;
  let filterClose: HTMLButtonElement | undefined;
  const [filtersOpen, setFiltersOpen] = createSignal(false);
  const cardRefs = createElementRefs<HTMLElement>();
  const state = workboardViewState(() => props);
  const view = createMemo(() => {
    const current = state();
    const cardsKnown = current.loaded || current.cards.length > 0;
    const agentOptions = buildAgentFilterOptions(props.agentsList, current.cards);
    const boardOptions = buildBoardFilterOptions(
      current.boards,
      current.cards,
      !current.nextCursor,
    );
    // A deleted board keeps its route filter instead of exposing every board.
    const activeBoardFilter = current.boardFilter;
    const unfilteredCards = cardsWithPendingDrops(current);
    const scopedCards = unfilteredCards
      .filter((card) => matchesWorkboardArchiveFilter(current, card))
      .filter((card) => matchesWorkboardCardScope(props, card))
      .filter((card) => matchesCardQuery(card, current.query));
    const now = Date.now();
    const cardsForFilters = (ignore?: "status" | "priority" | "attention" | "label") => {
      const sessions = props.sessions;
      const { statusFilter, priorityFilter, attentionFilter, donePeriod } = current;
      return scopedCards.filter((card) => {
        if (ignore !== "status" && statusFilter.size && !statusFilter.has(card.status)) {
          return false;
        }
        if (ignore !== "priority" && priorityFilter.size && !priorityFilter.has(card.priority)) {
          return false;
        }
        if (
          ignore !== "attention" &&
          attentionFilter.size &&
          ![...attentionFilter].some((key) => workboardCardMatchesHealthKey(card, key, sessions))
        ) {
          return false;
        }
        // The completion window trims history without hiding unfinished work.
        return (
          donePeriod === "all" ||
          card.status !== "done" ||
          (card.completedAt ?? card.updatedAt) >= now - WORKBOARD_RECENT_DONE_WINDOW_MS
        );
      });
    };
    const filtered = cardsForFilters();
    // The lens intersects every other filter, so its count is what the inbox would show now.
    const inbox = workboardInboxEntries(filtered);
    const selectedCards = current.cards.filter((card) => current.selectedCardIds.has(card.id));
    // Sorting is display-only; the store order still drives dispatch.
    const byStatus = groupWorkboardCardsByStatus(
      sortWorkboardCards(filtered, current.sort),
      current.statuses,
    );
    const visibleStatuses = current.statuses.filter(
      (status) =>
        (!current.statusFilter.size || current.statusFilter.has(status)) &&
        (current.emptyColumnMode !== "hide" || (byStatus.get(status)?.length ?? 0) > 0),
    );
    // Counts ignore their own group so selecting one does not erase alternatives.
    const priorityOptions = (showCounts: boolean) => {
      const priorityCards = showCounts && cardsKnown ? cardsForFilters("priority") : null;
      return WORKBOARD_PRIORITIES.map((priority) => ({
        value: priority,
        label: formatPriorityLabel(priority),
        icon: () => <PriorityIcon priority={priority} />,
        count: priorityCards?.filter((card) => card.priority === priority).length,
      }));
    };
    const attentionOptions = (showCounts: boolean) => {
      const attentionCards = showCounts && cardsKnown ? cardsForFilters("attention") : null;
      return (["stale", "missingProof"] as const).map((key) => ({
        value: key,
        label: t(key === "stale" ? "workboard.filterStale" : "workboard.filterMissingProof"),
        title: t(
          key === "stale" ? "workboard.filterStaleHint" : "workboard.filterMissingProofHint",
        ),
        count: attentionCards?.filter((card) =>
          workboardCardMatchesHealthKey(card, key, props.sessions),
        ).length,
      }));
    };
    const labelOptions = buildWorkboardLabelOptions(cardsForFilters("label"), current.labelFilter);
    const agentFilterOptions: WorkboardSelectOption[] = agentOptions.map((option) => ({
      value: option.id,
      label: option.label,
      description: option.description,
      icon: option.id === "all" ? "users" : option.id === "default" ? "bot" : undefined,
    }));
    const activeFilters: ActiveFilter[] = [];
    if (current.attentionInbox) {
      activeFilters.push({
        id: "inbox",
        label: t("workboard.needsYou"),
        clear: () => {
          state().attentionInbox = false;
        },
      });
    }
    if (current.query.trim()) {
      activeFilters.push({
        id: "query",
        label: t("workboard.filterChipSearch", { query: current.query.trim() }),
        clear: () => {
          state().query = "";
        },
      });
    }
    if (current.priorityFilter.size) {
      activeFilters.push({
        id: "priority",
        label: multiFilterLabel(
          t("workboard.fieldPriority"),
          current.priorityFilter,
          priorityOptions(false),
          true,
        ),
        clear: () => state().priorityFilter.clear(),
      });
    }
    if (current.attentionFilter.size) {
      activeFilters.push({
        id: "attention",
        label: multiFilterLabel(
          t("workboard.filterAttention"),
          current.attentionFilter,
          attentionOptions(false),
        ),
        clear: () => state().attentionFilter.clear(),
      });
    }
    if (current.labelFilter.size) {
      activeFilters.push({
        id: "label",
        label: multiFilterLabel(t("workboard.filterLabels"), current.labelFilter, labelOptions),
        clear: () => state().labelFilter.clear(),
      });
    }
    if (current.donePeriod !== "all") {
      activeFilters.push({
        id: "done-period",
        label: t("workboard.filterChipValue", {
          field: t("workboard.filterDonePeriod"),
          value: t("workboard.filterLastWeek"),
        }),
        clear: () => {
          state().donePeriod = "all";
        },
      });
    }
    if (current.showArchived) {
      activeFilters.push({
        id: "archived",
        label: t("workboard.filterChipArchived"),
        clear: () => {
          state().showArchived = false;
        },
      });
    }
    // Sorting hides nothing, so it does not turn an empty board into a filtered one.
    const narrowsCards = activeFilters.length > 0 || current.statusFilter.size > 0;
    // The inbox has its own fixed order, so a column sort chip would misdescribe it.
    if (current.sort !== "position" && !current.attentionInbox) {
      activeFilters.push({
        id: "sort",
        label: t("workboard.filterChipValue", {
          field: t("workboard.filterSort"),
          value: t(
            current.sort === "created" ? "workboard.sortCreatedHint" : "workboard.sortUpdatedHint",
          ),
        }),
        clear: () => {
          state().sort = "position";
        },
      });
    }
    const activeFilterCount = activeFilters.length;
    const hasActiveFilters = activeFilterCount > 0 || current.statusFilter.size > 0;
    const activeFiltering =
      narrowsCards ||
      Boolean(props.scopeAgentId) ||
      (props.showAgentFilter !== false && current.agentFilter !== "all") ||
      activeBoardFilter !== WORKBOARD_ALL_BOARDS_FILTER;
    const hasAgentControl =
      Boolean(props.scopeControl) ||
      (props.showAgentFilter !== false &&
        listSelectableAgents(props.agentsList?.agents ?? []).length > 1);
    const activeAgent =
      props.scopeAgentId || (props.showAgentFilter === false ? "all" : current.agentFilter);
    const agentSummary =
      activeAgent === "all"
        ? t("workboard.allAgents")
        : activeAgent === "default"
          ? (agentOptions.find((option) => option.id === "default")?.label ??
            t("workboard.defaultAgent"))
          : agentDisplayName(
              props.agentsList?.agents.find((agent) => agent.id === activeAgent),
              activeAgent,
            );
    const clearAgentFilter = props.scopeAgentId
      ? props.onClearAgentScope
      : props.showAgentFilter !== false
        ? () => {
            state().agentFilter = "all";
          }
        : undefined;
    if (activeAgent !== "all" && clearAgentFilter) {
      activeFilters.push({
        id: "agent",
        label: t("workboard.filterChipValue", {
          field: t("workboard.fieldAgent"),
          value: agentSummary,
        }),
        clear: clearAgentFilter,
        mobileOnly: true,
      });
    }
    return {
      attentionInbox: current.attentionInbox,
      inbox,
      // Only an empty inbox needs this: does any card in scope wait on the operator at all?
      inboxHiddenByFilters:
        current.attentionInbox &&
        inbox.length === 0 &&
        current.cards.some(
          (card) => matchesWorkboardCardScope(props, card) && needsOperatorAttention(card),
        ),
      boardOptions,
      unfilteredCards,
      activeBoardFilter,
      filtered,
      cardsKnown,
      statusCards: () => (cardsKnown ? cardsForFilters("status") : null),
      selectedCards,
      byStatus,
      visibleStatuses,
      priorityOptions,
      attentionOptions,
      labelOptions,
      agentFilterOptions,
      activeFilters,
      activeFilterCount,
      hasActiveFilters,
      activeFiltering,
      hasAgentControl,
      writable: canMutate(props),
      refreshStatus: current.loading ? t("common.refreshing") : refreshStatusLabel(current),
      dialogOpen:
        props.overlayOpen ||
        current.draftOpen ||
        Boolean(current.bulkDialog) ||
        Boolean(getVisibleDetailCard(current)),
    };
  });
  const clearOtherFilters = () => {
    const current = state();
    current.query = "";
    current.searchOpen = false;
    current.statusFilter.clear();
    current.priorityFilter.clear();
    current.attentionFilter.clear();
    current.labelFilter.clear();
    current.sort = "position";
    current.donePeriod = "all";
    current.showArchived = false;
    props.onRequestUpdate?.();
  };
  const clearFilters = (button: HTMLButtonElement, focusTarget?: HTMLButtonElement) => {
    if (button.ownerDocument.activeElement === button) {
      focusTarget?.focus();
    }
    state().attentionInbox = false;
    clearOtherFilters();
  };
  const filterPopover = workboardPopoverRef("end");
  return (
    <WorkboardCardMenus
      workboard={props}
      cards={view().filtered}
      archiveFocusTarget={(card) => {
        const peers = view().byStatus.get(card.status) ?? [];
        const index = peers.findIndex((peer) => peer.id === card.id);
        const neighbor = peers[index + 1] ?? peers[index - 1];
        return (neighbor && cardRefs.get(neighbor.id)) ?? filterTrigger;
      }}
    >
      {(menu, selectedMenuCardId) => (
        <section class="workboard">
          <div
            class="workboard-main"
            inert={view().dialogOpen || state().bulkSaving}
            aria-hidden={view().dialogOpen ? "true" : undefined}
          >
            <header class="workboard-heading">
              {props.heading}
              <div class="workboard-heading__actions settings-section__actions">
                {view().writable && props.onNewBoard ? (
                  <button
                    class="btn workboard-new-board"
                    type="button"
                    onClick={() => props.onNewBoard?.()}
                  >
                    {icons.plus}
                    {t("workboard.newBoard")}
                  </button>
                ) : null}
                <span class="workboard-refresh-control" title={view().refreshStatus || undefined}>
                  <button
                    class={[
                      "btn btn--icon btn--ghost workboard-refresh",
                      { "workboard-refresh--error": Boolean(state().lastRefreshError) },
                    ]}
                    type="button"
                    aria-label={state().loading ? t("common.refreshing") : t("common.refresh")}
                    aria-busy={state().loading ? "true" : "false"}
                    disabled={
                      state().loading || state().dispatching || workboardHasActiveWrites(state())
                    }
                    onClick={() => props.onRefresh()}
                  >
                    {icons.refresh}
                  </button>
                </span>
                {view().writable ? (
                  <button
                    class="btn workboard-dispatch"
                    type="button"
                    aria-label={t("workboard.dispatch")}
                    title={t(
                      view().activeBoardFilter === WORKBOARD_ALL_BOARDS_FILTER
                        ? "workboard.dispatchHelpAll"
                        : "workboard.dispatchHelp",
                    )}
                    disabled={state().dispatching || workboardHasActiveWrites(state())}
                    onClick={() => void dispatchWorkboard(workboardMutationContext(props))}
                  >
                    {icons.play}
                    <span class="workboard-action-label">{t("workboard.dispatch")}</span>
                  </button>
                ) : null}
                {view().writable ? (
                  <button
                    class="btn primary workboard-create"
                    type="button"
                    aria-label={t("workboard.newCard")}
                    aria-haspopup="dialog"
                    aria-expanded={state().draftOpen ? "true" : "false"}
                    aria-controls={workboardCardModalId}
                    onClick={() => {
                      openCreateModal(state(), props);
                      props.onRequestUpdate?.();
                    }}
                  >
                    {icons.plus}
                    <span class="workboard-action-label">{t("workboard.newCard")}</span>
                    <span class="workboard-create__short-label">{t("workboard.newCardShort")}</span>
                  </button>
                ) : null}
              </div>
            </header>
            <div
              class={[
                "workboard-toolbar",
                { "workboard-toolbar--selection": view().selectedCards.length > 0 },
              ]}
            >
              {view().selectedCards.length ? (
                <SelectionActions
                  workboard={props}
                  focusSelectedCard={() => {
                    for (const status of view().visibleStatuses) {
                      for (const card of view().byStatus.get(status) ?? []) {
                        const element = cardRefs.get(card.id);
                        if (element && state().selectedCardIds.has(card.id)) {
                          element.focus({ preventScroll: true });
                          return;
                        }
                      }
                    }
                  }}
                />
              ) : (
                <div class="workboard-toolbar__filters">
                  <div class="workboard-toolbar__navigation">
                    <StatusTabs
                      state={state()}
                      onChange={props.onRequestUpdate}
                      revision={props.revision}
                    />
                    <MobileStatusPicker
                      state={state()}
                      readCards={() => view().statusCards()}
                      onChange={props.onRequestUpdate}
                      revision={props.revision}
                    />
                    <InboxToggle workboard={props} count={workboardInboxHeadlineCount(view().inbox)} />
                  </div>
                </div>
              )}
              <div class="workboard-toolbar__tools">
                <WorkboardSearch workboard={props} onFocusTarget={props.onFocusTarget} />
                {view().hasAgentControl ? (
                  <div class="workboard-agent-filter">
                    <AgentControl workboard={props} options={view().agentFilterOptions} />
                  </div>
                ) : null}
                <button
                  popovertarget={workboardFilterPopoverId}
                  class={["btn workboard-filter-trigger", { active: view().activeFilterCount > 0 }]}
                  ref={(element) => {
                    filterTrigger = element;
                  }}
                  type="button"
                  aria-label={
                    view().activeFilterCount > 0
                      ? t("workboard.filtersActive", { count: String(view().activeFilterCount) })
                      : t("workboard.filters")
                  }
                  aria-haspopup="dialog"
                  aria-expanded="false"
                >
                  {icons.listFilter}
                  <span>{t("workboard.filters")}</span>
                  {view().activeFilterCount > 0 ? (
                    <span class="workboard-filter-trigger__count">{view().activeFilterCount}</span>
                  ) : null}
                </button>
                <div
                  class="workboard-filter-popover"
                  ref={filterPopover}
                  onBeforeToggle={(event) => setFiltersOpen(event.newState === "open")}
                  id={workboardFilterPopoverId}
                  popover="auto"
                  role="dialog"
                  aria-label={t("workboard.filters")}
                >
                  <div class="workboard-filter-popover__panel">
                    <div class="workboard-filter-heading">
                      <strong>{t("workboard.filters")}</strong>
                      {view().hasActiveFilters ? (
                        <button
                          class="workboard-filter-clear"
                          type="button"
                          onClick={(event) => clearFilters(event.currentTarget, filterClose)}
                        >
                          {t("workboard.clearFilters")}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        class="btn btn--icon"
                        ref={(element) => {
                          filterClose = element;
                        }}
                        aria-label={t("common.close")}
                        onClick={(event) =>
                          event.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover()
                        }
                      >
                        {icons.x}
                      </button>
                    </div>
                    {view().hasAgentControl ? (
                      <div class="workboard-filter-agent workboard-filter-choice">
                        <span class="workboard-filter-section__label">
                          {t("workboard.fieldAgent")}
                        </span>
                        <AgentControl workboard={props} options={view().agentFilterOptions} />
                      </div>
                    ) : null}
                    <div class="workboard-filter-display">
                      <DisplayChoices
                        state={state()}
                        revision={props.revision}
                        onChange={props.onRequestUpdate}
                      />
                    </div>
                    <MultiFilter
                      label={t("workboard.fieldPriority")}
                      values={state().priorityFilter}
                      options={view().priorityOptions(filtersOpen())}
                      onChange={() => props.onRequestUpdate?.()}
                    />
                    <MultiFilter
                      label={t("workboard.filterAttention")}
                      values={state().attentionFilter}
                      options={view().attentionOptions(filtersOpen())}
                      wide
                      onChange={() => props.onRequestUpdate?.()}
                    />
                    {view().labelOptions.length ? (
                      <MultiFilter
                        label={t("workboard.filterLabels")}
                        values={state().labelFilter}
                        options={view().labelOptions}
                        wide
                        onChange={() => props.onRequestUpdate?.()}
                      />
                    ) : null}
                    <div class="workboard-filter-fields">
                      <FilterSelect
                        value={state().donePeriod}
                        options={[
                          { value: "all", label: t("workboard.filterAllTime") },
                          { value: "week", label: t("workboard.filterLastWeek") },
                        ]}
                        label={t("workboard.filterDonePeriod")}
                        onChange={(value) => {
                          state().donePeriod = value;
                          props.onRequestUpdate?.();
                        }}
                      />
                      {view().boardOptions.length >= 3 ? (
                        <FilterSelect
                          value={view().activeBoardFilter}
                          options={view().boardOptions}
                          label={t("workboard.boardFilter")}
                          onChange={(value) => {
                            state().boardFilter = value;
                            props.onNavigate?.(value);
                            props.onRequestUpdate?.();
                          }}
                        />
                      ) : null}
                      <label class="workboard-filter-row workboard-filter-archived">
                        <span>{t("workboard.showArchived")}</span>
                        <input
                          type="checkbox"
                          role="switch"
                          checked={state().showArchived}
                          onChange={(event) => {
                            state().showArchived = event.currentTarget.checked;
                            props.onRequestUpdate?.();
                          }}
                        />
                      </label>
                    </div>
                  </div>
                </div>
              </div>
              {!view().selectedCards.length ? (
                <ActiveFilters
                  filters={view().activeFilters}
                  onChange={props.onRequestUpdate}
                  filterTrigger={() => filterTrigger}
                />
              ) : null}
            </div>
            {state().nextCursor ? (
              <div class="workboard-pagination" role="status">
                <span>{t("workboard.partialCards", { count: String(state().cards.length) })}</span>
                <button
                  class="btn"
                  type="button"
                  disabled={state().loading}
                  onClick={() => {
                    void loadWorkboard({ ...workboardMutationContext(props), more: true });
                  }}
                >
                  {t(state().loading ? "common.refreshing" : "workboard.loadMoreCards")}
                </button>
              </div>
            ) : null}
            <Show when={props.initialError}>
              {(message) => (
                <div class="workboard-empty-state">
                  <span role="alert">{message()}</span>
                  <button class="btn" type="button" onClick={() => props.onRefresh()}>
                    {t("common.retry")}
                  </button>
                </div>
              )}
            </Show>
            {view().attentionInbox ? (
              view().inbox.length ? (
                <WorkboardInbox workboard={props} entries={view().inbox} />
              ) : view().inboxHiddenByFilters ? (
                <div class="workboard-empty-state" role="status">
                  <strong>{t("workboard.inboxNoMatchTitle")}</strong>
                  <span>{t("workboard.inboxNoMatchHint")}</span>
                  <button class="btn" type="button" onClick={clearOtherFilters}>
                    {t("workboard.inboxClearOtherFilters")}
                  </button>
                </div>
              ) : (
                <div class="workboard-empty-state" role="status">
                  <strong>{t("workboard.inboxEmptyTitle")}</strong>
                  <span>{t("workboard.inboxEmptyHint")}</span>
                  <button
                    class="btn"
                    type="button"
                    onClick={() => {
                      state().attentionInbox = false;
                      props.onRequestUpdate?.();
                    }}
                  >
                    {t("workboard.inboxShowAll")}
                  </button>
                </div>
              )
            ) : (
              <Show when={view().cardsKnown}>
                {state().boards.length === 0 && state().cards.length === 0 ? (
                  <div class="workboard-empty-state" role="status">
                    <strong>{t("workboard.emptyBoardsTitle")}</strong>
                  </div>
                ) : (view().filtered.length === 0 && view().activeFiltering) ||
                  view().visibleStatuses.length === 0 ? (
                  <div class="workboard-empty-state" role="status">
                    <strong>{t("workboard.emptyFilteredTitle")}</strong>
                    <span>{t("workboard.emptyFilteredHint")}</span>
                    {view().hasActiveFilters ? (
                      <button
                        class="btn"
                        type="button"
                        onClick={(event) => clearFilters(event.currentTarget, filterTrigger)}
                      >
                        {t("workboard.clearFilters")}
                      </button>
                    ) : null}
                  </div>
                ) : (
                  <WorkboardColumns
                    workboard={props}
                    statuses={view().visibleStatuses}
                    unfilteredCards={view().unfilteredCards}
                    byStatus={view().byStatus}
                    cardRefs={cardRefs}
                    menuCardId={selectedMenuCardId()}
                  />
                )}
              </Show>
            )}
            {menu}
          </div>
          <CardModal {...props} />
          <CardDetailsPanel {...props} cardRow={cardRefs.get} />
          <SelectionDialog workboard={props} />
        </section>
      )}
    </WorkboardCardMenus>
  );
}
