import { createMemo, createSignal, createUniqueId, For, onSettled, Show } from "solid-js";
import { registerBoardDocumentEnglish } from "../../i18n/locales/en-board-document.ts";
import type { BoardTab } from "../../lib/board/types.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { createResizeObserver } from "../../lib/reactive/observers.ts";
import { activeElementFor } from "../../lib/tabs.ts";
import { Menu } from "../solid/menu.tsx";
import { Tabs } from "../solid/tabs.tsx";

registerEnglishCatalog(registerBoardDocumentEnglish);

const MORE_WIDTH = 34;
const tabStyle = { "white-space": "nowrap" } as const;

export function orderedBoardTabs(tabs: readonly BoardTab[]): BoardTab[] {
  return tabs.toSorted(
    (left, right) => left.position - right.position || left.tabId.localeCompare(right.tabId),
  );
}

export function BoardTabs(props: {
  tabs: readonly BoardTab[];
  activeTabId: string;
  hoverTabId: string;
  onSelect: (tabId: string) => void;
}) {
  const overflowId = createUniqueId();
  const showTabs = createMemo(() => props.tabs.length > 1);
  const [row, setRow] = createSignal<HTMLElement>();
  const [sizing, setSizing] = createSignal<HTMLDivElement>();
  const [layout, setLayout] = createSignal<{
    width: number;
    tabs: ReadonlyMap<string, number>;
  }>();
  createResizeObserver(
    () => {
      const bar = row();
      const strip = sizing();
      return props.tabs.length > 1 && bar && strip ? [bar, ...strip.children] : [];
    },
    () => {
      const bar = row();
      const strip = sizing();
      if (!bar?.clientWidth || !strip) {
        return;
      }
      const { paddingLeft, paddingRight } = getComputedStyle(bar);
      const width =
        bar.getBoundingClientRect().width -
        Number.parseFloat(paddingLeft) -
        Number.parseFloat(paddingRight);
      const widths = new Map(
        Array.from(strip.children, (tab) => [
          tab.getAttribute("data-measure-tab")!,
          tab.getBoundingClientRect().width,
        ]),
      );
      setLayout({
        width,
        tabs: widths,
      });
    },
  );
  const visible = createMemo(() => {
    const tabs = props.tabs;
    const measured = layout();
    if (!measured || tabs.length === 0) {
      return tabs;
    }
    let total = 0;
    for (const tab of tabs) {
      const width = measured.tabs.get(tab.tabId);
      if (width === undefined) {
        return tabs;
      }
      total += width;
    }
    if (total <= measured.width) {
      return tabs;
    }
    const active = tabs.find((tab) => tab.tabId === props.activeTabId) ?? tabs[0];
    if (!active) {
      return tabs;
    }
    let remaining = measured.width - MORE_WIDTH - measured.tabs.get(active.tabId)!;
    const fitted = new Set([active]);
    for (const tab of tabs) {
      if (tab === active) {
        continue;
      }
      const width = measured.tabs.get(tab.tabId)!;
      if (width <= remaining) {
        remaining -= width;
        fitted.add(tab);
      }
    }
    return tabs.filter((tab) => fitted.has(tab));
  });
  const overflow = createMemo(() => {
    const visibleIds = new Set(visible().map((tab) => tab.tabId));
    return props.tabs.filter((tab) => !visibleIds.has(tab.tabId));
  });
  const [nodes, setNodes] = createSignal<{
    track: HTMLDivElement;
    tab: (value: string) => HTMLElement | undefined;
  }>();
  const layoutKey = createMemo(() =>
    JSON.stringify([props.activeTabId, visible().map((tab) => tab.tabId)]),
  );
  createResizeObserver(
    () => {
      layoutKey();
      if (!showTabs()) {
        return [];
      }
      const current = nodes();
      if (!current) {
        return [];
      }
      const selected = current.tab(props.activeTabId);
      return selected ? [current.track, selected] : [current.track];
    },
    () => {
      const current = nodes();
      const selected = current?.tab(props.activeTabId);
      if (!current || !selected) {
        return;
      }
      const scroller = current.track;
      const viewport = scroller.getBoundingClientRect();
      const tab = selected.getBoundingClientRect();
      if (tab.left < viewport.left) {
        scroller.scrollLeft += tab.left - viewport.left;
      } else if (tab.right > viewport.right) {
        scroller.scrollLeft += tab.right - viewport.right;
      }
    },
  );
  return (
    <Show when={showTabs()}>
      <nav ref={(element) => setRow(element)} class="board-tabs" aria-label={t("board.tabsLabel")}>
        <div
          ref={(element) => setSizing(element)}
          style={{
            display: "flex",
            position: "absolute",
            visibility: "hidden",
            overflow: "hidden",
            width: "0",
          }}
          aria-hidden="true"
          inert
        >
          <For each={props.tabs} keyed={(tab) => tab.tabId}>
            {(tab) => (
              <button
                type="button"
                class="oc-tab board-tabs__tab"
                style={tabStyle}
                data-measure-tab={tab().tabId}
              >
                {tab().title}
              </button>
            )}
          </For>
        </div>
        <Tabs
          ref={(element, tab) => {
            setNodes({ track: element, tab });
          }}
          class="board-tabs__track"
          active={props.activeTabId}
          activation="manual"
          ariaLabel={t("board.tabsLabel")}
          items={visible().map((tab) => ({
            value: tab.tabId,
            label: tab.title,
            className: {
              "board-tabs__tab": true,
              "board-tabs__tab--active": tab.tabId === props.activeTabId,
              "board-tabs__tab--drop": tab.tabId === props.hoverTabId,
            },
            attributes: { "data-board-tab-id": tab.tabId, style: tabStyle },
          }))}
          onSelect={(tabId) => props.onSelect(tabId)}
        />
        <Show when={overflow().length > 0}>
          {(_shown) => {
            let menu: HTMLDivElement | undefined;
            onSettled(() => () => {
              if (!menu?.contains(activeElementFor(menu)) || overflow().length) {
                return;
              }
              const selected = nodes()?.tab(props.activeTabId);
              queueMicrotask(() => {
                if (selected?.isConnected) {
                  selected.focus({ preventScroll: true });
                }
              });
            });
            return (
              <div ref={(element) => (menu = element)} class="board-tabs__overflow">
                <Menu
                  id={overflowId}
                  panelClass="board-tabs__overflow-panel"
                  triggerClass="board-tabs__overflow-trigger"
                  label={t("board.moreTabs")}
                  trigger="•••"
                  triggerAttributes={{
                    title: t("board.moreTabs"),
                    style: { width: `${MORE_WIDTH}px` },
                  }}
                  placement="bottom-end"
                  items={overflow().map((tab) => ({
                    id: tab.tabId,
                    label: tab.title,
                    class: "board-tabs__overflow-item",
                    attributes: { "data-board-tab-id": tab.tabId },
                  }))}
                  onSelect={(item) => props.onSelect(item.id)}
                />
              </div>
            );
          }}
        </Show>
      </nav>
    </Show>
  );
}
