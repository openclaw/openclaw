import type { JSX } from "@solidjs/web";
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
import { listen } from "../../../lib/reactive/listener.ts";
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
  const row = (index: number, gridRow?: number): ComposerCommandRow => ({
    gridRow,
    command: props.commands[index]!,
    index: index + props.offset,
    count: props.count,
  });
  function WindowedCommands() {
    const viewport = useContext(ComposerMenuViewport);
    let list!: HTMLDivElement;
    const size = () => props.commands.length;
    const [middle, setMiddle] = createSignal(0);
    const measure = () => {
      const bounds = list.getBoundingClientRect();
      if (bounds.height) {
        const top = viewport().getBoundingClientRect().top - bounds.top;
        const start = Math.floor((top * size()) / bounds.height) - 3;
        setMiddle(start > 0 && start + WINDOW_SIZE < size() ? start : 0);
      }
    };
    createLayoutMeasurement(() => props.commands, measure, { targets: () => [list, viewport()] });
    onSettled(() => listen(viewport(), "scroll", measure));
    const visible = createMemo(() => {
      const indices = new Set<number>();
      const last = size() - WINDOW_SIZE;
      const start = Math.min(middle(), last);
      for (let i = 0; i < WINDOW_SIZE; i++) {
        indices.add(i);
        indices.add(start + i);
        indices.add(last + i);
      }
      return indices;
    });
    const pinned = createMemo(() => {
      const index = props.active - props.offset;
      return index >= 0 && index < size() && !visible().has(index) ? index : -1;
    });
    const rows = createMemo(() => {
      const indices = Array.from(visible());
      const extra = pinned();
      if (extra >= 0) {
        indices.push(extra);
      }
      return indices.toSorted((a, b) => a - b).map((index) => row(index, index + 1));
    });
    return (
      <div
        ref={(node) => (list = node)}
        style={{
          display: "grid",
          "grid-template-columns": "minmax(0, 1fr)",
          "grid-template-rows": `repeat(${size()}, 1fr)`,
          "overflow-anchor": "none",
        }}
      >
        {props.children(rows)}
      </div>
    );
  }
  return (
    <Show
      when={props.commands.length > WINDOW_THRESHOLD}
      fallback={props.children(createMemo(() => props.commands.map((_, i) => row(i))))}
    >
      <WindowedCommands />
    </Show>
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
