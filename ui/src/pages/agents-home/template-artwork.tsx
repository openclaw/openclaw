import { createSignal, onSettled, Show } from "solid-js";
import { fnv1aUtf16 } from "../../../../src/shared/fnv1a.js";
import { Icon } from "../../components/solid/icon.tsx";
import { resolveUiTimeoutMs } from "../../lib/ui-timeouts.ts";

const ARTWORK_REVEAL_BUDGET_MS = 500;
const CATALOG_AVATAR_INKS = ["#b0635b", "#896da4", "#458378", "#9c6f3e", "#63805c", "#6078aa"];

export async function preloadTemplateArtwork(urls: readonly string[]): Promise<void> {
  if (urls.length === 0) {
    return;
  }
  let budget: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(
      urls.map((src) => {
        const image = new Image();
        image.crossOrigin = "anonymous";
        image.referrerPolicy = "no-referrer";
        image.src = src;
        return image.decode().catch(() => undefined);
      }),
    ),
    new Promise((resolve) => {
      budget = setTimeout(
        resolve,
        resolveUiTimeoutMs("ui.templates.artwork-reveal", ARTWORK_REVEAL_BUDGET_MS),
      );
    }),
  ]);
  clearTimeout(budget);
}

const AVATAR_PIXELS = 128;
const mountedArtwork = new Map<string, Set<HTMLImageElement>>();

function retainMountedArtwork(src: string, image: HTMLImageElement): () => void {
  const images = mountedArtwork.get(src) ?? new Set();
  mountedArtwork.set(src, images.add(image));
  return () => {
    images.delete(image);
    if (images.size === 0 && mountedArtwork.get(src) === images) {
      mountedArtwork.delete(src);
    }
  };
}

export function templateArtworkAvatar(src: string | undefined): string | undefined {
  const image = [...((src && mountedArtwork.get(src)) || [])].find(
    (candidate) => candidate.complete && candidate.naturalWidth > 0,
  );
  const side = image ? Math.min(image.naturalWidth, image.naturalHeight) : 0;
  if (!image || side === 0) {
    return undefined;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = AVATAR_PIXELS;
    canvas.height = AVATAR_PIXELS;
    const context = canvas.getContext("2d");
    if (!context) {
      return undefined;
    }
    context.drawImage(
      image,
      (image.naturalWidth - side) / 2,
      (image.naturalHeight - side) / 2,
      side,
      side,
      0,
      0,
      AVATAR_PIXELS,
      AVATAR_PIXELS,
    );
    return canvas.toDataURL("image/png");
  } catch {
    return undefined;
  }
}

function TemplateArtworkFallback(props: { packageName?: string }) {
  return (
    <Icon
      name="blobster"
      style={
        props.packageName
          ? {
              color:
                CATALOG_AVATAR_INKS[fnv1aUtf16(props.packageName) % CATALOG_AVATAR_INKS.length],
              "stroke-width": "1.55px",
            }
          : undefined
      }
    />
  );
}

export function TemplateArtwork(props: { src?: string; packageName?: string }) {
  return (
    <Show
      when={props.src}
      keyed
      fallback={<TemplateArtworkFallback packageName={props.packageName} />}
    >
      {(src) => {
        const [failed, setFailed] = createSignal(false);
        let image: HTMLImageElement | undefined;
        onSettled(() => (image ? retainMountedArtwork(src, image) : undefined));
        return (
          <Show
            when={!failed()}
            fallback={<TemplateArtworkFallback packageName={props.packageName} />}
          >
            <img
              src={src}
              crossorigin="anonymous"
              alt=""
              loading="lazy"
              decoding="async"
              referrerpolicy="no-referrer"
              ref={(element) => {
                image = element;
              }}
              onError={() => setFailed(true)}
            />
          </Show>
        );
      }}
    </Show>
  );
}
