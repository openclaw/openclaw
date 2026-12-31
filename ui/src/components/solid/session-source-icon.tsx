import { createSignal, onSettled, Show } from "solid-js";
import { inferControlUiPublicAssetPath } from "../../app/public-assets.ts";

const sidebarArtwork = import.meta.glob<string>(
  [
    "../../assets/brand/sidebar-{openclaw,telegram}.svg",
    "../../../../extensions/beam/assets/activity.svg",
  ],
  {
    eager: true,
    import: "default",
    query: "?inline",
  },
);

function sourceMask(url: string) {
  return <span class="session-css-icon" style={{ "mask-image": `url("${url}")` }} />;
}

function ExternalSourceMask(props: { url: string; fallback: string }) {
  const [mask, setMask] = createSignal<string>();
  onSettled(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let objectUrl: string | undefined;
    async function load() {
      const response = await fetch(props.url, { signal, mode: "same-origin" });
      if (!response.ok) {
        return;
      }
      const blob = await response.blob();
      if (signal.aborted) {
        return;
      }
      objectUrl = URL.createObjectURL(blob);
      const image = new Image();
      image.src = objectUrl;
      await image.decode();
      if (!signal.aborted) {
        setMask(objectUrl);
      }
    }
    void load().catch(() => {});
    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  });
  return (
    <Show when={mask()} keyed fallback={<span>{props.fallback}</span>}>
      {sourceMask}
    </Show>
  );
}

export default function SessionSourceArtwork(props: {
  artwork?: string;
  channelMark?: string;
  fallback: string;
}) {
  const source = () => {
    if (props.artwork) {
      return props.artwork === "beam"
        ? sidebarArtwork["../../../../extensions/beam/assets/activity.svg"]
        : inferControlUiPublicAssetPath(`provider-icons/ProviderIcon-${props.artwork}.svg`);
    }
    if (props.channelMark === "telegram") {
      return sidebarArtwork["../../assets/brand/sidebar-telegram.svg"];
    }
    return props.channelMark ?? sidebarArtwork["../../assets/brand/sidebar-openclaw.svg"];
  };
  return (
    <Show when={source()} keyed>
      {(url) =>
        url.startsWith("data:") ? (
          sourceMask(url)
        ) : (
          <ExternalSourceMask url={url} fallback={props.fallback} />
        )
      }
    </Show>
  );
}
