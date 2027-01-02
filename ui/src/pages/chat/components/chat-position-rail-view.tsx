import { Errored, For, Loading, Show, createMemo, lazy, onSettled } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import type { ChatPositionIndex } from "./chat-position-projection.ts";
import { POSITION_RAIL_MARKER_HEIGHT } from "./chat-transcript-geometry.ts";

registerEnglishCatalog(registerChatComposerEnglish);

registerEnglishCatalog(registerChatSessionEnglish);

const Preview = lazy(() => import("./chat-position-rail-preview.tsx"));

export function syncPositionRailVisibility(
  scroller: HTMLElement | undefined,
  overflowing: boolean,
): boolean {
  const rail = scroller?.closest<HTMLElement>(".chat-position-rail");
  if (!rail || rail.hasAttribute("data-overflow") === overflowing) {
    return false;
  }
  if (!overflowing && rail.contains(rail.ownerDocument.activeElement)) {
    rail.closest<HTMLElement>(".chat-thread")?.focus({ preventScroll: true });
  }
  rail.toggleAttribute("data-overflow", overflowing);
  return true;
}

export function syncPositionRailTabStop(
  markers: Iterable<HTMLElement>,
  tabStop: HTMLElement | undefined,
): void {
  const previousTabStop = [...markers].find((marker) => marker.tabIndex === 0);
  if (tabStop && tabStop !== previousTabStop) {
    if (previousTabStop) {
      previousTabStop.tabIndex = -1;
    }
    tabStop.tabIndex = 0;
  }
}

export type PositionRailAssistant = {
  id: string;
  name: string;
  avatar: string | null;
  textAvatar: string | null;
};

export type PositionRailViewParams = {
  hasEarlier?: boolean;
  onStart?: () => void;
  onStartFocus: (button?: HTMLButtonElement) => void;
  assistant?: PositionRailAssistant;
  markers: Readonly<ChatPositionIndex["markers"]>;
  resolveLiveMessage?: ChatPositionIndex["resolveLiveMessage"];
  renderedIndexes: readonly number[];
  activeId: string | undefined;
  visibleIds: ReadonlySet<string>;
  rovingId: string | undefined;
  previewMarker?: ChatPositionIndex["markers"][number];
  hoveredId: string | null;
  bindMarker: (id: string, element?: HTMLButtonElement) => void;
  bindScroller: (element?: Element) => void;
  bindPreview: (
    layout?: (marker: HTMLElement | undefined, center: number, height: number) => void,
  ) => void;
  dismissPreview: (event: KeyboardEvent) => void;
  onScroll: () => void;
  stopScrollInput: (event: Event) => void;
  onPointerLeave: () => void;
  onMarkerHover: (id: string) => void;
  onMarkerFocus: (id: string, event: FocusEvent) => void;
  onMarkerBlur: () => void;
  onMarkerKeyDown: (index: number, event: KeyboardEvent) => void;
  onMarkerSelect: (anchorId: string) => void;
};

export function ChatPositionRailView(props: PositionRailViewParams) {
  let scroller!: HTMLDivElement;
  let start: HTMLButtonElement | undefined;
  onSettled(() => {
    props.bindScroller(scroller);
    const stopInput = ["wheel", "touchstart", "touchmove"].map((type) =>
      listen(scroller, type, props.stopScrollInput, { passive: true }),
    );
    return () => stopInput.forEach((stop) => stop());
  });
  const assistantLabel = createMemo(
    () => props.assistant?.name.trim() || t("chat.thread.positionAssistantMessage"),
  );
  const markers = createMemo(() => props.markers);
  const renderedIndexes = createMemo(() => props.renderedIndexes);
  const count = () => markers().length;
  const hoveredId = createMemo(() => props.hoveredId);
  const rovingId = createMemo(() => props.rovingId);
  const activeId = createMemo(() => props.activeId);
  const visibleIds = createMemo(() => props.visibleIds);
  const markerLabel = (marker: ChatPositionIndex["markers"][number]) =>
    marker.role === "user" ? t("chat.thread.positionUserMessage") : assistantLabel();
  const entries = createMemo(() => {
    const indexes = renderedIndexes();
    const hovered = indexes.findIndex((index) => markers()[index]!.id === hoveredId());
    return indexes.map((index, renderedIndex) => {
      const distance = Math.abs(renderedIndex - hovered);
      return {
        index,
        marker: markers()[index]!,
        hoverDistance:
          hovered >= 0 &&
          distance > 0 &&
          distance <= 3 &&
          Math.abs(index - indexes[hovered]!) === distance
            ? distance
            : undefined,
      };
    });
  });
  const markerRef = (id: string) => {
    const bindMarker = props.bindMarker;
    return elementRef((element: HTMLButtonElement) => {
      bindMarker(id, element);
      return () => bindMarker(id);
    });
  };
  return (
    <aside
      class="chat-position-rail"
      style={{ "--chat-position-rail-count": count() }}
      aria-label={t("chat.thread.positionRail")}
      onPointerLeave={() => props.onPointerLeave()}
    >
      <div class="chat-position-rail__track">
        <Show when={props.onStart}>
          <button
            ref={(element) => (start = element)}
            class="chat-position-rail__start"
            type="button"
            tabindex={rovingId() === undefined ? 0 : -1}
            aria-label={t("chat.thread.positionStart")}
            title={t("chat.thread.positionStart")}
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              props.onStart?.();
            }}
            onFocus={(event) => props.onStartFocus(event.currentTarget)}
            onBlur={() => props.onStartFocus()}
            onKeyDown={(event) => {
              if (["Home", "ArrowUp", "ArrowLeft"].includes(event.key)) {
                event.preventDefault();
                event.stopPropagation();
              } else {
                props.onMarkerKeyDown(-1, event);
              }
            }}
          >
            <Icon name="arrowUp" />
          </button>
        </Show>
        <div
          ref={(element) => (scroller = element)}
          class="chat-position-rail__marks"
          role="list"
          tabindex={-1}
          aria-label={t("chat.thread.positionRail")}
          onScroll={() => props.onScroll()}
        >
          <div class="chat-position-rail__virtual-space">
            <For each={entries()} keyed={(entry) => entry.marker.id}>
              {(entry) => {
                return (
                  <div
                    class="chat-position-rail__item"
                    data-hovered={entry().marker.id === hoveredId() ? "" : undefined}
                    data-hover-distance={entry().hoverDistance}
                    role="listitem"
                    aria-posinset={entry().index + 1}
                    aria-setsize={count()}
                  >
                    <button
                      ref={[markerRef(entry().marker.id)]}
                      class="chat-position-rail__marker"
                      style={{ top: `${entry().index * POSITION_RAIL_MARKER_HEIGHT}px` }}
                      type="button"
                      data-position-marker-id={entry().marker.id}
                      tabindex={entry().marker.id === rovingId() ? 0 : -1}
                      aria-label={t("chat.thread.positionMarker", {
                        position: String(entry().index + 1),
                        count: String(count()),
                        label: markerLabel(entry().marker),
                      })}
                      aria-description={t("chat.thread.positionMarkerHint")}
                      aria-current={entry().marker.id === activeId() ? "true" : "false"}
                      data-visible={visibleIds().has(entry().marker.id) ? "" : undefined}
                      onPointerEnter={() => props.onMarkerHover(entry().marker.id)}
                      onFocus={(event) => props.onMarkerFocus(entry().marker.id, event)}
                      onBlur={() => props.onMarkerBlur()}
                      onKeyDown={(event) => {
                        const toStart =
                          (event.key === "Home" && props.hasEarlier) ||
                          (event.key === "ArrowUp" && entry().index === 0);
                        if (toStart && props.onStart && start) {
                          event.preventDefault();
                          event.stopPropagation();
                          start.focus({ preventScroll: true });
                        } else {
                          props.onMarkerKeyDown(entry().index, event);
                        }
                      }}
                      onClick={() => props.onMarkerSelect(entry().marker.anchorId)}
                    >
                      <span class="chat-position-rail__tick" aria-hidden="true" />
                    </button>
                  </div>
                );
              }}
            </For>
          </div>
        </div>
        <Show when={props.previewMarker}>
          {(marker) => (
            <Errored fallback={() => null}>
              <Loading>
                <Preview marker={marker()} markerLabel={markerLabel(marker())} rail={props} />
              </Loading>
            </Errored>
          )}
        </Show>
      </div>
    </aside>
  );
}
