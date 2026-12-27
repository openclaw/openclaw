import { For, Loading, Show, createMemo, createSignal, onCleanup } from "solid-js";
import { t } from "../lib/reactive/i18n.ts";
import { createIntersectionObserver } from "../lib/reactive/observers.ts";
import { createScrollPosition } from "../lib/reactive/scroll-state.ts";
import type { ImageLightboxGallery } from "./image-lightbox.types.ts";

type Thumbnail = NonNullable<ImageLightboxGallery["thumbnails"]>[number];

export function LightboxThumbnails(props: {
  items: readonly Thumbnail[];
  index: number;
  busy: boolean;
  failed: boolean;
  focusableRef: () => (element: HTMLElement) => void;
  onSelect: (index: number) => void;
}) {
  let region!: HTMLDivElement;
  const buttons: HTMLButtonElement[] = [];
  createScrollPosition(
    () => ({
      reveal: { identity: [props.items, props.index], target: () => buttons[props.index] },
    }),
    { region: () => region, revealAxis: "inline", revealTiming: "animation-frame" },
  );
  return (
    <div class="gallery-dock">
      <Show when={props.failed}>
        <p class="gallery-error" role="alert">
          {t("chat.imageLightbox.loadFailed")}
        </p>
      </Show>
      <div
        class="gallery-thumbnails"
        ref={(element) => {
          region = element;
        }}
        role="group"
        aria-label={t("chat.imageLightbox.thumbnails")}
      >
        <For each={props.items}>
          {(item, index) => (
            <button
              ref={[
                (element) => {
                  buttons[index()] = element;
                },
                props.focusableRef(),
              ]}
              type="button"
              class="gallery-thumbnail"
              aria-label={t("chat.imageLightbox.thumbnail", {
                current: String(index() + 1),
                title: item.title,
              })}
              aria-current={index() === props.index ? "true" : undefined}
              aria-disabled={props.busy ? "true" : "false"}
              onClick={() => {
                if (!props.busy && index() !== props.index) {
                  props.onSelect(index());
                }
              }}
            >
              <ThumbnailImage item={item} position={index() + 1} />
            </button>
          )}
        </For>
      </div>
    </div>
  );
}

function ThumbnailImage(props: { item: Thumbnail; position: number }) {
  let frame!: HTMLSpanElement;
  const [visible, setVisible] = createSignal(false);
  createIntersectionObserver(
    () => [frame],
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
      }
    },
  );
  const preview = createMemo(async () => {
    if (!visible()) {
      return null;
    }
    const load = props.item.load;
    let retired = false;
    const pending = load().catch(() => null);
    onCleanup(() => {
      retired = true;
      void pending.then((item) => item?.release?.());
    });
    const item = await pending;
    if (retired) {
      return null;
    }
    return item;
  });
  return (
    <span
      class="gallery-thumbnail-image"
      aria-hidden="true"
      ref={(element) => {
        frame = element;
      }}
    >
      <Loading fallback={props.position}>
        <Show when={preview()} keyed fallback={props.position}>
          {(item) => {
            const [loaded, setLoaded] = createSignal(false);
            return (
              <>
                {loaded() ? null : props.position}
                <img
                  src={item.src}
                  alt=""
                  decoding="async"
                  referrerpolicy="no-referrer"
                  hidden={!loaded()}
                  onLoad={() => setLoaded(true)}
                  onError={() => setLoaded(false)}
                />
              </>
            );
          }}
        </Show>
      </Loading>
    </span>
  );
}
