import type { JSX as SolidJSX } from "@solidjs/web";
import type { Accessor } from "solid-js";
import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import { elementRef } from "../lib/reactive/element-ref.ts";
import { createLayoutMeasurement } from "../lib/reactive/layout-measurement.ts";
import { createShadowStyles } from "../lib/reactive/shadow-styles.ts";
import { activeElementFor, createTabFocus, createTabList, type TabFocus } from "../lib/tabs.ts";
import type { PanelTabStripTab } from "./panel-tab-strip-types.ts";
import { Icon } from "./solid/icon.tsx";
import "../styles/tabs.css";
import "./panel-tab-strip.css";
import tabsStyles from "../styles/tabs.css?inline";
import panelStyles from "./panel-tab-strip.css?inline";

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-panel-tab-strip": HTMLAttributes<HTMLElement>;
    }
  }
}

export type SolidPanelTabStripTab = Omit<PanelTabStripTab, "icon"> & { icon?: SolidJSX.Element };
export type PanelTabStripProps<T extends SolidPanelTabStripTab> = {
  presentation?: "desktop" | "mobile";
  tabs: T[];
  renderIcon?: (tab: Accessor<T>) => SolidJSX.Element;
  activeId: string | null;
  ariaLabel: string;
  ariaControls: string | ((tab: T) => string);
  onSelect: (id: string, event: MouseEvent | KeyboardEvent) => void;
  focusOwner?: TabFocus;
  onClose: (id: string) => void | Promise<void>;
  onNew: () => void;
  newLabel: string;
  newDisabled?: boolean;
  newTabAction?: boolean;
  newControl?: SolidJSX.Element;
  closeIcon?: () => SolidJSX.Element;
  separateTabs?: boolean;
  onReorder?: (sourceId: string, targetId: string, placement: "before" | "after") => void;
  onActiveOutside?: (outside: boolean) => void;
};

const PANEL_TAB_DRAG_TYPE = "application/x-openclaw-panel-tab";
const keyboardCloseActivations = new WeakSet<Element>();

function tabBounds(tab: Element): { left: number; right: number } {
  const rect = tab.getBoundingClientRect();
  const close = tab.nextElementSibling;
  if (!close?.matches(".tabstrip-tab__close")) {
    return rect;
  }
  const closeRect = close.getBoundingClientRect();
  return {
    left: Math.min(rect.left, closeRect.left),
    right: Math.max(rect.right, closeRect.right),
  };
}

function dropPlacement(event: DragEvent, target: Element): "before" | "after" {
  const bounds = target.getBoundingClientRect();
  const pastMidpoint = event.clientX > bounds.left + bounds.width / 2;
  return pastMidpoint === (getComputedStyle(target).direction === "rtl") ? "before" : "after";
}

function NewControl<T extends SolidPanelTabStripTab>(props: {
  strip: PanelTabStripProps<T>;
  slotted: boolean;
}) {
  const id = () => (props.strip.tabs[0] ? `${props.strip.tabs[0].domId}-new` : undefined);
  return (
    <Show when={props.strip.newControl !== null}>
      <Show
        when={props.strip.newControl !== undefined}
        fallback={
          <button
            id={id()}
            slot={props.slotted ? "nav" : undefined}
            class="oc-icon-button oc-icon-button--28 rail-header__action tabstrip-new"
            type="button"
            data-new-tab-action={props.strip.newTabAction ? "" : undefined}
            disabled={props.strip.newDisabled}
            aria-label={props.strip.newLabel}
            onClick={() => props.strip.onNew()}
          >
            <Icon name="plus" />
          </button>
        }
      >
        <span id={id()} slot={props.slotted ? "nav" : undefined} class="tabstrip-new-control">
          {props.strip.newControl}
        </span>
      </Show>
    </Show>
  );
}

function TabGroupView<T extends SolidPanelTabStripTab>(
  props: PanelTabStripProps<T> & { focusOwner: TabFocus },
) {
  let group!: HTMLDivElement;
  const labels = new Map<string, HTMLElement>();
  const [dropPreview, setDropPreview] = createSignal<[id: string, placement: "before" | "after"]>();
  const finishDrag = () => {
    setDropPreview(undefined);
    group.removeAttribute("data-dragged-panel-tab");
  };
  const tabs = createTabList(
    () => ({
      active: props.activeId,
      onSelect: (value, _tab, event) => props.onSelect(value, event),
      onActivate: (value) => {
        const tab = props.tabs.find((entry) => entry.id === value);
        if (tab?.onActivate) {
          tab.onActivate();
          return false;
        }
        return true;
      },
    }),
    () => props.tabs.map((tab) => ({ value: tab.id })),
    () => group,
    {
      revealActive: (selected) => {
        const { left, right } = tabBounds(selected);
        const viewport = group.getBoundingClientRect();
        const { direction, scrollPaddingInlineStart } = getComputedStyle(group);
        const inset = Number.parseFloat(scrollPaddingInlineStart) || 0;
        const before = left - inset - viewport.left;
        const after = right + inset - viewport.right;
        if (before < 0 || after > 0) {
          const alignRight = inset ? before >= 0 : direction === "rtl";
          const offset = alignRight ? after : before;
          group.scrollBy({ left: offset, behavior: "instant" });
        }
      },
    },
  );
  let detachFocus = () => {};
  onSettled(() => () => detachFocus());
  const groupRef = (element: HTMLDivElement) => {
    group = element;
    detachFocus = props.focusOwner.attach({
      root: group,
      element: tabs.element,
      active: tabs.active,
    });
  };
  const controlsFor = (tab: T) =>
    typeof props.ariaControls === "string" ? props.ariaControls : props.ariaControls(tab);
  const layoutKey = createMemo(() =>
    JSON.stringify([props.activeId, props.tabs.map((tab) => tab.id)]),
  );
  const measurementKey = createMemo(() =>
    JSON.stringify([layoutKey(), props.tabs.map((tab) => tab.className)]),
  );

  createShadowStyles(
    () => group,
    () => [tabsStyles, panelStyles],
  );

  const scheduleMeasurement = createLayoutMeasurement(
    () => [measurementKey(), document.documentElement.dir],
    () => {
      const overflow = [...labels.values()].map((label) => ({
        label,
        overflowing: label.scrollWidth > label.clientWidth + 1,
      }));
      const rects = [...group.children].map((child) => child.getBoundingClientRect());
      const viewport = group.getBoundingClientRect();
      const left = rects.some((rect) => viewport.left - rect.left > 8);
      const right = rects.some((rect) => rect.right - viewport.right > 8);
      const { onActiveOutside } = props;
      const active = onActiveOutside && tabs.element(props.activeId);
      const bounds = active && tabBounds(active);
      const activeOutside =
        bounds !== undefined &&
        (bounds.left < viewport.left - 1 || bounds.right > viewport.right + 1);
      return () => {
        onActiveOutside?.(activeOutside);
        for (const { label, overflowing } of overflow) {
          label.classList.toggle("is-overflowing", overflowing);
          label.parentElement?.classList.toggle("has-label-overflow", overflowing);
          label.toggleAttribute("data-tooltip-overflow", overflowing);
        }
        group.classList.toggle("has-scroll-left", left);
        group.classList.toggle("has-scroll-right", right);
      };
    },
    {
      targets: () => [group, ...group.children, ...labels.values()],
      mutations: () => group,
    },
  );

  async function closeTab(event: MouseEvent, tab: T) {
    if (tab.closable === false || tab.closeDisabled) {
      return;
    }
    const button = event.currentTarget;
    const focusOwner = props.focusOwner;
    const restoreFocus =
      button instanceof Element &&
      (keyboardCloseActivations.delete(button) || activeElementFor(button) === button);
    await props.onClose(tab.id);
    if (!restoreFocus) {
      return;
    }
    onSettled(() => focusOwner.restoreAfterClose(tab.id));
  }

  return (
    <>
      <div
        ref={groupRef}
        class={["oc-tabs tabstrip", { "tabstrip--desktop": props.presentation === "desktop" }]}
        role="tablist"
        aria-label={props.ariaLabel}
        aria-orientation="horizontal"
        onScroll={() => scheduleMeasurement()}
      >
        <For each={props.tabs} keyed={(tab) => tab.id}>
          {(tab, index) => {
            const labelRef = (id: string) =>
              elementRef<HTMLElement>((element) => {
                labels.set(id, element);
                return () => {
                  if (labels.get(id) === element) {
                    labels.delete(id);
                  }
                };
              });
            const selected = () => tab().id === props.activeId;
            const reorderId = () => tab().reorderId ?? tab().id;
            const draggable = () => Boolean(props.onReorder) && tab().draggable !== false;
            const preview = () => dropPreview()?.[0] === reorderId() && dropPreview()?.[1];
            const handleDrag = (event: DragEvent) => {
              const target = event.currentTarget;
              if (!props.onReorder || !event.dataTransfer || !(target instanceof Element)) {
                return;
              }
              const dropping = event.type === "drop";
              const sourceId =
                group.dataset.draggedPanelTab ||
                (dropping ? event.dataTransfer.getData(PANEL_TAB_DRAG_TYPE) : "");
              if (!sourceId || sourceId === reorderId()) {
                return;
              }
              event.preventDefault();
              if (dropping) {
                const placement = dropPlacement(event, target);
                finishDrag();
                props.onReorder(sourceId, reorderId(), placement);
              } else {
                event.dataTransfer.dropEffect = "move";
                setDropPreview([reorderId(), dropPlacement(event, target)]);
              }
            };
            const content = () => (
              <>
                <Show when={props.renderIcon || tab().icon != null}>
                  <span class="tabstrip-tab__icon" aria-hidden="true">
                    {props.renderIcon ? props.renderIcon(tab) : tab().icon}
                  </span>
                </Show>
                <span class="tabstrip-tab__label" ref={[labelRef(tab().id)]}>
                  {tab().label}
                </span>
                <Show when={tab().badge}>
                  <span class="tabstrip-tab__badge">{tab().badge}</span>
                </Show>
                <Show when={tab().statusLabel}>
                  <span class="tabstrip-tab__status">{tab().statusLabel}</span>
                </Show>
              </>
            );
            return (
              <>
                <Show when={tab().audio}>
                  {(audio) => (
                    <button
                      id={`${tab().domId}-audio`}
                      type="button"
                      class={[
                        "tabstrip-tab__audio",
                        { "is-visible": audio().muted || audio().audible },
                      ]}
                      title={audio().label}
                      aria-label={`${audio().label}: ${tab().label}`}
                      onClick={() => void audio().toggle()}
                    >
                      <Icon
                        name={audio().muted ? "volumeX" : audio().audible ? "volume2" : "volume"}
                      />
                    </button>
                  )}
                </Show>
                <button
                  type="button"
                  role="tab"
                  ref={[tabs.ref(tab().id)]}
                  id={tab().domId}
                  class={[
                    "oc-tab tabstrip-tab",
                    tab().className,
                    {
                      "is-fixed": tab().closable === false,
                      "is-drop-before": preview() === "before",
                      "is-drop-after": preview() === "after",
                    },
                  ]}
                  data-tab-value={tab().id}
                  aria-controls={controlsFor(tab())}
                  aria-selected={selected() ? "true" : "false"}
                  {...{ active: selected() ? "" : undefined }}
                  title={tab().title || undefined}
                  draggable={draggable() ? "true" : undefined}
                  tabindex={tabs.tabIndex(tab().id)}
                  onClick={tabs.onClick}
                  onKeyDown={tabs.onKeyDown}
                  onAuxClick={(event: MouseEvent) => {
                    if (event.button === 1 && tab().closable !== false && !tab().closeDisabled) {
                      event.preventDefault();
                      void props.onClose(tab().id);
                    }
                  }}
                  onDragStart={(event: DragEvent) => {
                    if (!draggable() || !event.dataTransfer) {
                      return;
                    }
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData(PANEL_TAB_DRAG_TYPE, reorderId());
                    group.dataset.draggedPanelTab = reorderId();
                  }}
                  onDragOver={handleDrag}
                  onDragLeave={(event: DragEvent) => {
                    if (
                      event.currentTarget instanceof Element &&
                      !(
                        event.relatedTarget instanceof Node &&
                        event.currentTarget.contains(event.relatedTarget)
                      )
                    ) {
                      const id = reorderId();
                      setDropPreview((current) => (current?.[0] === id ? undefined : current));
                    }
                  }}
                  onDrop={handleDrag}
                  onDragEnd={finishDrag}
                >
                  <Show when={props.presentation} fallback={content()}>
                    <span class="tabstrip-tab__tooltip-trigger">{content()}</span>
                  </Show>
                </button>
                <Show when={tab().closable !== false}>
                  <button
                    id={`${tab().domId}-close`}
                    slot="nav"
                    class="rail-header__action tabstrip-tab__close"
                    type="button"
                    tabindex={selected() ? 0 : -1}
                    aria-label={tab().closeLabel}
                    disabled={tab().closeDisabled}
                    onKeyDown={(event: KeyboardEvent) => {
                      if (
                        (event.key === "Enter" || event.key === " ") &&
                        event.currentTarget instanceof Element
                      ) {
                        keyboardCloseActivations.add(event.currentTarget);
                      }
                    }}
                    onClick={(event: MouseEvent) => void closeTab(event, tab())}
                  >
                    <span class="tabstrip-tab__close-box">
                      {props.closeIcon ? props.closeIcon() : <Icon name="x" />}
                    </span>
                  </button>
                </Show>
                <Show
                  when={
                    props.separateTabs === true &&
                    index() < props.tabs.length - 1 &&
                    (tab().group === undefined || tab().group !== props.tabs[index() + 1]?.group)
                  }
                >
                  <span slot="nav" class="tabstrip-separator" aria-hidden="true" />
                </Show>
              </>
            );
          }}
        </For>
        <NewControl strip={props} slotted />
      </div>
      {}
      <span
        role="group"
        style={{ display: "contents" }}
        aria-owns={[
          ...props.tabs.filter((tab) => tab.audio).map((tab) => `${tab.domId}-audio`),
          ...props.tabs.filter((tab) => tab.closable !== false).map((tab) => `${tab.domId}-close`),
          ...(props.newControl === null ? [] : [`${props.tabs[0]?.domId}-new`]),
        ].join(" ")}
      />
    </>
  );
}

export function PanelTabStrip<T extends SolidPanelTabStripTab>(props: PanelTabStripProps<T>) {
  const focusOwner = createTabFocus();
  return (
    <Show when={props.tabs.length > 0} fallback={<NewControl strip={props} slotted={false} />}>
      <TabGroupView {...props} focusOwner={props.focusOwner ?? focusOwner} />
    </Show>
  );
}
