import type { JSX } from "@solidjs/web";
import {
  elementScroll,
  observeElementOffset,
  observeElementRect,
  Virtualizer,
} from "@tanstack/virtual-core";
import {
  createContext,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
  useContext,
} from "solid-js";
import { useScrollState } from "../../../components/solid/scroll-state.ts";
import type { SlashCommandDef } from "../../../lib/chat/commands.ts";
import { createLayoutMeasurement } from "../../../lib/reactive/layout-measurement.ts";
import { registerChatComposerInvocationMenu } from "./chat-picker-overlay.ts";

const ComposerMenuPointer = createContext<((event: PointerEvent) => boolean) | null>(null);

const ComposerMenuViewport = createContext<() => HTMLDivElement>();

export type ComposerCommandRow = {
  command: SlashCommandDef;
  index: number;
  count: number;
  gridRow?: number;
};

const WINDOW_SIZE = 16;
const WINDOW_THRESHOLD = WINDOW_SIZE * 3;

export function ComposerCommandWindow(props: {
  commands: readonly SlashCommandDef[];
  offset: number;
  count: number;
  active: number;
  children: (rows: () => ComposerCommandRow[]) => JSX.Element;
}) {
  const viewport = useContext(ComposerMenuViewport);
  let list!: HTMLDivElement;
  const size = () => props.commands.length;
  const windowed = () => size() > WINDOW_THRESHOLD;
  const [range, setRange] = createSignal<readonly number[]>([]);

  function ObserveWindow() {
    const publish = () => setRange(virtualizer.getVirtualIndexes());
    const virtualizer = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: 0,
      getScrollElement: viewport,
      initialOffset: () => viewport().scrollTop,
      estimateSize: () => 32,
      observeElementRect,
      observeElementOffset,
      scrollToFn: elementScroll,
      overscan: 4,
      onChange: publish,
    });
    onSettled(() => {
      const { _didMount: mount } = virtualizer;
      return mount();
    });
    createLayoutMeasurement(
      () => ({ count: size() }),
      (group) => {
        if (!group?.count || !list.clientHeight) {
          return;
        }
        const scroller = viewport();
        const height = list.clientHeight / group.count;
        const resized = virtualizer.options.estimateSize(0) !== height;
        virtualizer.setOptions({
          ...virtualizer.options,
          count: group.count,
          estimateSize: () => height,
          scrollMargin:
            list.getBoundingClientRect().top -
            scroller.getBoundingClientRect().top +
            scroller.scrollTop,
        });
        if (resized) {
          virtualizer.measure();
        }
        const { _willUpdate: update } = virtualizer;
        update();
        publish();
      },
      { targets: () => [list, viewport()], changeTiming: "sync" },
    );
    return null;
  }

  const visible = createMemo<Set<number> | null>((previous) => {
    if (!windowed()) {
      return null;
    }
    const count = size();
    const indices = new Set(range().filter((index) => index < count));
    if (previous === null) {
      for (let i = 0; i < WINDOW_THRESHOLD; i++) {
        indices.add(i);
      }
    }
    for (let i = 0; i < WINDOW_SIZE; i++) {
      indices.add(i);
      indices.add(count - 1 - i);
    }
    return indices;
  });
  const pinned = createMemo(() => {
    const indices = visible();
    const index = props.active - props.offset;
    return indices && index >= 0 && index < size() && !indices.has(index) ? index : -1;
  });
  const rows = createMemo(() => {
    const row = (command: SlashCommandDef, index: number): ComposerCommandRow => ({
      command,
      index: index + props.offset,
      count: props.count,
      gridRow: windowed() ? index + 1 : undefined,
    });
    const current = visible();
    if (!current) {
      return props.commands.map(row);
    }
    const indices = Array.from(current);
    if (pinned() >= 0) {
      indices.push(pinned());
    }
    return indices.toSorted((a, b) => a - b).map((index) => row(props.commands[index]!, index));
  });
  return (
    <div
      ref={(node) => (list = node)}
      style={
        windowed()
          ? {
              display: "grid",
              "grid-template-columns": "minmax(0, 1fr)",
              "grid-template-rows": `repeat(${size()}, 1fr)`,
              "overflow-anchor": "none",
            }
          : { display: "contents" }
      }
    >
      <Show when={windowed()}>
        <ObserveWindow />
      </Show>
      {props.children(rows)}
    </div>
  );
}

export function ComposerMenuLoadingRows(props: {
  rows: readonly {
    id: string;
    position?: ComposerCommandRow;
    name: JSX.Element;
    description?: string;
    trailing?: JSX.Element;
    current?: boolean;
    icon?: JSX.Element;
    select: () => void;
    hover: () => void;
  }[];
  activeId: string | null | undefined;
  preserveFocus?: boolean;
}) {
  const Option = renderComposerMenuOption;
  return (
    <div
      aria-busy="true"
      style={{ display: props.rows[0]?.position?.gridRow ? "contents" : undefined }}
    >
      <For each={props.rows} keyed={false}>
        {(row) => (
          <Option
            id={row().id}
            position={row().position}
            active={row().id === props.activeId}
            preserveFocus={props.preserveFocus}
            select={() => row().select()}
            hover={() => row().hover()}
            iconHidden={true}
            current={row().current}
            icon={
              row().icon ?? (
                <span
                  class="skeleton"
                  style={{ display: "block", width: "100%", height: "100%" }}
                />
              )
            }
            name={
              <span class="skeleton" style={{ display: "block" }}>
                <span style={{ opacity: 0 }}>{row().name}</span>
              </span>
            }
            description={
              <span class="skeleton" style={{ display: "block" }}>
                <span style={{ opacity: 0 }}>{row().description}</span>
              </span>
            }
            trailing={row().trailing}
          />
        )}
      </For>
    </div>
  );
}

export function ComposerMenu(options: {
  id: string;
  label: string;
  class?: string;
  trackScroll?: boolean;
  activeId?: string | null;
  getTextarea?: () => HTMLTextAreaElement | null;
  children: JSX.Element;
  revision: unknown;
}) {
  let viewport!: HTMLDivElement;
  let element!: HTMLDivElement;
  let pointerX: number | undefined;
  let pointerY: number | undefined;
  const pointerMoved = (event: PointerEvent) => {
    const moved = event.clientX !== pointerX || event.clientY !== pointerY;
    pointerX = event.clientX;
    pointerY = event.clientY;
    return moved;
  };
  onSettled(() =>
    options.getTextarea
      ? registerChatComposerInvocationMenu(element, options.getTextarea)
      : undefined,
  );
  const scrollRef = useScrollState(false, options.trackScroll !== false, {
    revision: () => options.revision,
    activeId: () => options.activeId,
  });
  return (
    <ComposerMenuPointer value={pointerMoved}>
      <div
        ref={(node) => (element = node)}
        id={options.id}
        class={["slash-menu", options.class]}
        role="listbox"
        aria-label={options.label}
      >
        <div
          class="slash-menu__scroll"
          ref={(node) => {
            viewport = node;
            scrollRef(node);
          }}
        >
          <ComposerMenuViewport value={() => viewport}>{options.children}</ComposerMenuViewport>
        </div>
      </div>
    </ComposerMenuPointer>
  );
}

export function renderComposerMenuOption(options: {
  id: string;
  active: boolean;
  position?: ComposerCommandRow;
  current?: boolean;
  select: () => void;
  hover: () => void;
  preserveFocus?: boolean;
  icon: JSX.Element;
  iconHidden?: boolean;
  name: JSX.Element;
  description?: JSX.Element;
  trailing?: JSX.Element;
}) {
  const pointerMoved = useContext(ComposerMenuPointer);
  const active = createMemo(() => options.active);
  return (
    <div
      id={options.id}
      class={[
        "slash-menu-item",
        { "slash-menu-item--active": active(), "slash-menu-item--current": options.current },
      ]}
      role="option"
      style={{ "grid-row": options.position?.gridRow?.toString() }}
      aria-posinset={options.position ? options.position.index + 1 : undefined}
      aria-setsize={options.position?.count}
      aria-selected={active() ? "true" : "false"}
      onMouseDown={(event: MouseEvent) => {
        if (options.preserveFocus !== false) {
          event.preventDefault();
        }
      }}
      onClick={() => options.select()}
      onPointerMove={(event: PointerEvent) => {
        if (event.pointerType === "touch") {
          return;
        }
        const moved = pointerMoved?.(event) ?? true;
        if (moved && !options.active) {
          options.hover();
        }
      }}
    >
      <span class="slash-menu-icon" aria-hidden={options.iconHidden ? "true" : undefined}>
        {options.icon}
      </span>
      <span class="slash-menu-copy">
        <span class="slash-menu-name">{options.name}</span>{" "}
        {options.description ? <span class="slash-menu-desc">{options.description}</span> : null}
      </span>
      {options.trailing}
    </div>
  );
}
