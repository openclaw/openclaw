import type { JSX } from "@solidjs/web";
import { For, Show, createMemo, createStore, createUniqueId, onSettled } from "solid-js";
import type { GatewaySessionRow } from "../../../api/types.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { PanelEmptyState } from "../../../components/solid/panel-empty-state.tsx";
import { PanelLoadingSkeleton } from "../../../components/solid/panel-loading-skeleton.tsx";
import { registerChatDetailsEnglish } from "../../../i18n/locales/en-chat-details.ts";
import { registerChatSessionOptionalEnglish } from "../../../i18n/locales/en-chat-session-optional.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { createPendingFocus } from "../../../lib/reactive/pending-focus.ts";
import { resolveSessionDisplayName } from "../../../lib/session-display.ts";
import { isSessionRunStateActive } from "../../../lib/session-run-state.ts";
import { endedWithoutFinishing, isUnfinishedSubagent } from "../chat-spawned-subagent.ts";
import type { ChildView } from "../subagents-panel-children.ts";
import type { SubagentsPanelData, SubagentsPanelRow } from "../subagents-panel-data.ts";
import "../../../styles/session-panel-rail.css";
import "./chat-subagents-working.css";
import "./chat-subagents-panel-desktop.css";
import { SubagentDesktopAvatar } from "./chat-subagent-avatar.tsx";
import { SubagentListName } from "./chat-subagent-list-name.tsx";
import { SubagentModel } from "./chat-subagent-model.tsx";
import { ChatSubagentsNative } from "./chat-subagents-native.tsx";
import type { createSubagentsPresentation } from "./chat-subagents-presentation.ts";

registerEnglishCatalog(registerChatSessionOptionalEnglish);
registerEnglishCatalog(registerChatDetailsEnglish);

type Group = "active" | "waiting" | "done" | "stopped" | "failed";
const groups: readonly Group[] = ["active", "waiting", "done", "stopped", "failed"];

function groupLabel(group: Group) {
  return t(
    group === "stopped"
      ? "chat.sessionDetails.stopped"
      : group === "failed"
        ? "common.failed"
        : `chat.subagentsPanel.desktopFilter.${group}`,
  );
}

export type ChatSubagentsPanelDesktopProps = {
  sessionKey: string;
  agentId: string;
  rows: readonly SubagentsPanelRow[];
  loading: boolean;
  emptyLoading?: boolean;
  error: string | null;
  hasResult: boolean;
  nextPageViews: readonly ChildView[];
  canShowEmpty: boolean;
  formatCount: (count: number) => string;
  pageNotice: (scrollPort: () => HTMLDivElement) => JSX.Element;
  moreLabel: (view: ChildView) => string;
  loadingMore: boolean;
  onLoadMore: (view: ChildView) => Promise<void>;
  nativeSnapshot?: SubagentsPanelData["nativeSnapshot"];
  nativeError?: SubagentsPanelData["nativeError"];
  active: boolean;
  /** Whether Show more has revealed all loaded Done families. */
  doneExpanded?: boolean;
  onDoneExpandedChange?: (expanded: boolean) => void;
  onRefresh: () => void;
  createStop: ReturnType<typeof createSubagentsPresentation>["createStop"];
  onOpen: (row: SubagentsPanelRow) => void;
  renderElapsed: (row: SubagentsPanelRow) => JSX.Element;
};

function groupFor(row: SubagentsPanelRow): Group {
  if (row.session.status === "queued") {
    return "waiting";
  }
  return isSessionRunStateActive(row.session)
    ? "active"
    : isUnfinishedSubagent(row.session)
      ? "waiting"
      : (endedWithoutFinishing(row.session) ?? "done");
}

/** What a paused subagent waits on; undefined when it is not paused or waits on children. */
export function pausedSubagentStatus(row: GatewaySessionRow): string | undefined {
  const background = Boolean(row.backgroundProcessCount);
  return row.subagentRunState === "paused" && (background || !row.hasActiveSubagentRun)
    ? t(`chat.handoffSessionStatus.${background ? "background" : "paused"}`)
    : undefined;
}

function DesktopRow(props: {
  row: SubagentsPanelRow;
  familyPosition?: "first" | "middle" | "last";
  branch?: { hasChildren: boolean; rails: readonly number[] };
  onOpen: (row: SubagentsPanelRow, source: HTMLButtonElement) => void;
  createStop: ReturnType<typeof createSubagentsPresentation>["createStop"];
  renderElapsed: ChatSubagentsPanelDesktopProps["renderElapsed"];
  registerOpen: (key: string, button: HTMLButtonElement) => () => void;
}) {
  const stop = props.createStop(() => props.row);
  const depth = () => props.row.depth ?? 0;
  const name = () => resolveSessionDisplayName(props.row.session.key, props.row.session);
  const group = () => groupFor(props.row);
  const ended = () => endedWithoutFinishing(props.row.session);
  const metadata = () =>
    [
      props.row.callCount &&
        t(
          !props.row.callCount.exact
            ? "chat.subagentsPanel.callsAtLeast"
            : props.row.callCount.count === 1
              ? "chat.subagentsPanel.callsOne"
              : "chat.subagentsPanel.callsMany",
          { count: String(props.row.callCount.count) },
        ),
      props.row.activity || props.row.toolDisplayName,
      ended() && t(ended() === "failed" ? "common.failed" : "chat.sessionDetails.stopped"),
    ]
      .filter(Boolean)
      .join(" · ");
  const stopLabel = () =>
    stop.stopping()
      ? t("chat.subagentsPanel.stopping")
      : t("chat.subagentsPanel.stop", { name: name() });
  return (
    <div
      class="subagents-desktop__row"
      data-session-key={props.row.session.key}
      data-depth={depth()}
      data-family={props.familyPosition}
      data-has-children={props.branch?.hasChildren ? "" : undefined}
      data-branch-continues={props.branch?.rails.includes(depth()) ? "" : undefined}
      style={{ "--subagent-depth": depth() }}
      data-group={group()}
      role="listitem"
    >
      <For each={props.branch?.rails}>
        {(level) => (
          <span
            class="subagents-desktop__branch-rail"
            aria-hidden="true"
            data-current-depth={level === depth() ? "" : undefined}
            style={{ "--subagent-rail-depth": level }}
          />
        )}
      </For>
      <button
        class="subagents-desktop__open"
        ref={[elementRef(props.registerOpen.bind(undefined, props.row.session.key))]}
        type="button"
        onClick={(event) => props.onOpen(props.row, event.currentTarget)}
      >
        <SubagentDesktopAvatar sessionKey={props.row.session.key} working={group() === "active"} />
        <span class="subagents-desktop__identity">
          <span class="subagents-desktop__name">
            <SubagentListName name={name()} />
          </span>
          <Show when={group() !== "done" || props.row.modelLabel}>
            <span class="subagents-desktop__status">
              <Show when={group() !== "done"}>
                <span>
                  <Show
                    when={group() === "active"}
                    fallback={
                      group() === "waiting"
                        ? props.row.session.status === "queued"
                          ? t("common.queued")
                          : (pausedSubagentStatus(props.row.session) ??
                            t("chat.subagentsPanel.desktopWaiting"))
                        : groupLabel(group())
                    }
                  >
                    <span class="subagents-desktop__working text-shimmer">
                      {t("chat.subagentsPanel.desktopWorking")}
                    </span>{" "}
                    <Show
                      when={
                        props.row.session.runtimeMs != null || props.row.session.startedAt != null
                      }
                    >
                      <span>
                        {t("chat.subagentsPanel.desktopFor")} {props.renderElapsed(props.row)}
                      </span>
                    </Show>
                  </Show>
                </span>
              </Show>
              {props.row.modelLabel && (
                <>
                  {group() !== "done" && <span aria-hidden="true">·</span>}
                  <SubagentModel
                    label={props.row.modelLabel}
                    compactLabel={props.row.modelCompactLabel}
                    provider={props.row.modelProvider}
                  />
                </>
              )}
            </span>
          </Show>
          <span class="sr-only">{metadata()}</span>
        </span>
        <Show when={group() !== "active"}>
          <span class="subagents-desktop__elapsed" title={t("chat.subagentsPanel.duration")}>
            {props.renderElapsed(props.row)}
          </span>
        </Show>
        <Icon class="subagents-desktop__chevron" name="chevronRight" />
      </button>
      <Show
        when={
          isSessionRunStateActive(props.row.session) && props.row.session.activeRunIds?.length === 1
        }
      >
        <button
          class="subagents-desktop__stop"
          type="button"
          aria-label={stopLabel()}
          title={props.row.stopAccess.allowed ? stopLabel() : props.row.stopAccess.reason}
          disabled={stop.stopping() || !props.row.canStop}
          onClick={() => void stop.stop()}
        >
          <Icon name="stop" />
          <span>
            {stop.stopping() ? t("chat.subagentsPanel.stopping") : t("chat.runControls.stop")}
          </span>
        </button>
      </Show>
    </div>
  );
}

/** Retained by the panel owner while a child is open; execution remains in SubagentsPanelData. */
export function ChatSubagentsPanelDesktop(props: ChatSubagentsPanelDesktopProps) {
  const id = createUniqueId();
  const scope = createMemo(() => JSON.stringify([props.sessionKey, props.agentId]));
  // Disclosure/reveal and return targets belong to this session's local interaction state.
  const [navigation, setNavigation] = createStore<{
    scope: string;
    doneOpen: boolean;
    showAllDone: boolean;
    returnTarget?: { button: HTMLButtonElement; scrollTop: number };
  }>(
    (draft) => {
      const currentScope = scope();
      if (draft.scope !== currentScope) {
        draft.scope = currentScope;
        draft.doneOpen = true;
        draft.showAllDone = false;
        delete draft.returnTarget;
      }
    },
    { scope: "", doneOpen: true, showAllDone: false, returnTarget: undefined },
  );
  let content!: HTMLDivElement;
  const openButtons = new Map<string, HTMLButtonElement>();
  const registerOpen = (key: string, button: HTMLButtonElement) => {
    openButtons.set(key, button);
    return () => {
      if (openButtons.get(key) === button) {
        openButtons.delete(key);
      }
    };
  };
  createPendingFocus(
    () => {
      const target = navigation.returnTarget;
      // The focus callback consumes plain facts, not nested store reads.
      return {
        active: props.active,
        target: target && { button: target.button, scrollTop: target.scrollTop },
      };
    },
    {
      requested: (next) => Boolean(next.target),
      ready: (next) => next.active,
      focus: ({ target }) => {
        if (target) {
          content.scrollTop = target.scrollTop;
          // A child may disappear while open; retain a focus destination in the list.
          (target.button.isConnected ? target.button : content).focus({ preventScroll: true });
          setNavigation((draft) => {
            delete draft.returnTarget;
          });
        }
      },
    },
  );
  const allDone = () => props.doneExpanded ?? navigation.showAllDone;
  const branchLayout = createMemo(() => {
    const layout = new Map<string, { hasChildren: boolean; rails: readonly number[] }>();
    const continuing = new Set<number>();
    let nextDepth = 0;
    // The rows are in depth-first order. A shallower row ends the deeper sibling rails.
    for (const row of props.rows.toReversed()) {
      const depth = row.depth ?? 0;
      for (const level of continuing) {
        if (level > depth) {
          continuing.delete(level);
        }
      }
      layout.set(row.session.key, { hasChildren: nextDepth > depth, rails: [...continuing] });
      if (depth > 0) {
        continuing.add(depth);
      }
      nextDepth = depth;
    }
    return layout;
  });
  const families = createMemo(() => {
    const result: Array<[SubagentsPanelRow, ...SubagentsPanelRow[]]> = [];
    for (const row of props.rows) {
      const family = result.at(-1);
      if (!row.depth || !family) {
        result.push([row]);
      } else {
        family.push(row);
      }
    }
    return result;
  });
  const visible = (group: Group) => families().filter(([root]) => groupFor(root) === group);
  const firstHiddenDone = () =>
    navigation.doneOpen && !allDone() && visible("done")[10]?.[0].session.key;
  const showMore = async (source: HTMLButtonElement, view: ChildView) => {
    const currentScope = scope();
    const hidden = view === "finished" && firstHiddenDone();
    const previouslyShown = new Set(openButtons.keys());
    if (view === "finished") {
      setNavigation((draft) => {
        draft.doneOpen = true;
        draft.showAllDone = true;
      });
      props.onDoneExpandedChange?.(true);
    }
    if (!hidden) {
      await props.onLoadMore(view);
    }
    onSettled(() => {
      if (scope() !== currentScope || !props.active) {
        return;
      }
      const focused = source.ownerDocument.activeElement;
      if (focused !== source && focused !== source.ownerDocument.body) {
        return;
      }
      const nextKey = hidden || [...openButtons.keys()].find((key) => !previouslyShown.has(key));
      (nextKey ? openButtons.get(nextKey) : source.isConnected ? source : content)?.focus({
        preventScroll: true,
      });
    });
  };
  const shownGroups = createMemo(() => groups.filter((group) => visible(group).length > 0));
  const open = (row: SubagentsPanelRow, source: HTMLButtonElement) => {
    setNavigation((draft) => {
      draft.returnTarget = { button: source, scrollTop: content.scrollTop };
    });
    props.onOpen(row);
  };
  return (
    <div
      class="subagents-desktop"
      hidden={!props.active}
      aria-busy={props.loading ? "true" : "false"}
    >
      <div
        ref={(element) => {
          content = element;
        }}
        class="subagents-desktop__content"
        style={{ padding: props.emptyLoading ? "0" : undefined }}
        tabindex="-1"
      >
        <Show when={props.error}>
          <div class="chat-subagents__error" role="alert">
            <span>{props.error}</span>
            <button class="btn btn--sm" type="button" onClick={() => props.onRefresh()}>
              {t("common.retry")}
            </button>
          </div>
        </Show>
        <ChatSubagentsNative snapshot={props.nativeSnapshot} error={props.nativeError ?? null} />
        <Show
          when={props.rows.length}
          fallback={
            !props.nativeSnapshot &&
            !props.nativeError &&
            ((props.loading && !props.hasResult) || props.canShowEmpty) && (
              <Show
                when={props.loading && !props.hasResult}
                fallback={
                  <PanelEmptyState
                    presentation="desktop"
                    icon={<Icon name="bot" />}
                    heading={t("chat.sidePanel.subagents")}
                    description={t("chat.subagentsPanel.empty")}
                  />
                }
              >
                <PanelLoadingSkeleton variant="file-list" label={t("common.loading")} />
              </Show>
            )
          }
        >
          <For each={shownGroups()} keyed={(group) => group}>
            {(group) => (
              <section class="subagents-desktop__group" aria-label={groupLabel(group())}>
                <Show
                  when={group() === "done"}
                  fallback={
                    <h3 class="subagents-desktop__heading">
                      <span>{groupLabel(group())}</span>
                      <span class="subagents-desktop__count">
                        {props.formatCount(visible(group()).length)}
                      </span>
                    </h3>
                  }
                >
                  <button
                    class="subagents-desktop__heading subagents-desktop__disclosure"
                    type="button"
                    aria-expanded={navigation.doneOpen ? "true" : "false"}
                    aria-controls={`${id}-done`}
                    onClick={() =>
                      setNavigation((draft) => {
                        draft.doneOpen = !draft.doneOpen;
                      })
                    }
                  >
                    <span>{t("chat.subagentsPanel.desktopFilter.done")}</span>
                    <span class="subagents-desktop__count">
                      {props.formatCount(visible("done").length)}
                    </span>
                    <Icon name={navigation.doneOpen ? "chevronDown" : "chevronRight"} />
                  </button>
                </Show>
                <Show when={group() !== "done" || navigation.doneOpen}>
                  <div id={group() === "done" ? `${id}-done` : undefined} role="list">
                    <For
                      each={
                        group() === "done" && !allDone()
                          ? visible("done").slice(0, 10)
                          : visible(group())
                      }
                      keyed={(family) => family[0].session.key}
                    >
                      {(family) => (
                        <For each={family()} keyed={(row) => row.session.key}>
                          {(row, index) => (
                            <DesktopRow
                              row={row()}
                              familyPosition={
                                family().length === 1
                                  ? undefined
                                  : index() === 0
                                    ? "first"
                                    : index() === family().length - 1
                                      ? "last"
                                      : "middle"
                              }
                              branch={branchLayout().get(row().session.key)}
                              onOpen={open}
                              createStop={props.createStop}
                              renderElapsed={props.renderElapsed}
                              registerOpen={registerOpen}
                            />
                          )}
                        </For>
                      )}
                    </For>
                  </div>
                </Show>
              </section>
            )}
          </For>
        </Show>
        {props.pageNotice(() => content)}
        <For each={["working", "finished"] as const}>
          {(view) => (
            <Show
              when={
                props.nextPageViews.includes(view) || (view === "finished" && firstHiddenDone())
              }
            >
              <button
                class="subagents-desktop__more"
                type="button"
                disabled={props.loadingMore}
                onClick={(event) => void showMore(event.currentTarget, view)}
              >
                {view === "finished" && firstHiddenDone()
                  ? t("chat.subagentsPanel.desktopShowMore")
                  : props.moreLabel(view)}
              </button>
            </Show>
          )}
        </For>
      </div>
    </div>
  );
}
