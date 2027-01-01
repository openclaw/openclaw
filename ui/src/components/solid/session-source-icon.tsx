import type { JSX } from "@solidjs/web";
import { createSignal, onSettled, Show } from "solid-js";
import { inferControlUiPublicAssetPath } from "../../app/public-assets.ts";

const channelArtwork = import.meta.glob<string>(
  "./{clickclack,discord,feishu,googlechat,imessage,irc,line,matrix,mattermost,msteams,nextcloud-talk,nostr,signal,slack,sms,synology-chat,tlon,twitch,whatsapp,zalo,zalouser}/assets/activity.svg",
  { base: "../../../../extensions", eager: true, import: "default", query: "?url&no-inline" },
);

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

type MaskState =
  | { kind: "pending"; controller: AbortController; objectUrl?: string }
  | { kind: "ready"; objectUrl: string }
  | { kind: "failed"; controller?: AbortController };

type MaskEntry = {
  state: MaskState;
  consumers: Set<(mask: string | undefined) => void>;
};

const masks = new Map<string, MaskEntry>();
const maskLimit = 16;

function retireMask(url: string, entry: MaskEntry) {
  if (entry.consumers.size || masks.get(url) !== entry) {
    return;
  }
  masks.delete(url);
  const { state } = entry;
  if (state.kind !== "ready") {
    state.controller?.abort();
  }
  if (state.kind !== "failed" && state.objectUrl) {
    URL.revokeObjectURL(state.objectUrl);
  }
}

let trimScheduled = false;

function scheduleTrim() {
  if (trimScheduled || masks.size <= maskLimit) {
    return;
  }
  trimScheduled = true;
  queueMicrotask(() => {
    trimScheduled = false;
    for (const [key, candidate] of masks) {
      if (masks.size <= maskLimit) {
        break;
      }
      retireMask(key, candidate);
    }
  });
}

export function retryFailedMasks() {
  for (const [url, entry] of masks) {
    if (entry.state.kind === "failed") {
      retireMask(url, entry);
    }
  }
}

async function loadMask(url: string, entry: MaskEntry) {
  const pending = entry.state;
  if (pending.kind !== "pending") {
    return;
  }
  const { signal } = pending.controller;
  try {
    const response = await fetch(url, { signal, mode: "same-origin" });
    if (!response.ok) {
      entry.state = { kind: "failed", controller: pending.controller };
      return;
    }
    const blob = await response.blob();
    if (signal.aborted) {
      return;
    }
    pending.objectUrl = URL.createObjectURL(blob);
    const image = new Image();
    image.src = pending.objectUrl;
    await image.decode();
  } catch {
    if (!signal.aborted && pending.objectUrl) {
      URL.revokeObjectURL(pending.objectUrl);
    }
    entry.state = { kind: "failed", controller: pending.controller };
    return;
  }
  if (!signal.aborted) {
    entry.state = { kind: "ready", objectUrl: pending.objectUrl };
    for (const publish of entry.consumers) {
      publish(pending.objectUrl);
    }
  }
}

function subscribeMask(url: string, publish: (mask: string | undefined) => void) {
  let entry = masks.get(url);
  if (!entry) {
    entry = { state: { kind: "pending", controller: new AbortController() }, consumers: new Set() };
    masks.set(url, entry);
    void loadMask(url, entry);
  }
  entry.consumers.add(publish);
  publish(entry.state.kind === "ready" ? entry.state.objectUrl : undefined);
  return () => {
    entry.consumers.delete(publish);
    if (entry.consumers.size || masks.get(url) !== entry) {
      return;
    }
    if (entry.state.kind === "pending") {
      queueMicrotask(() => retireMask(url, entry));
      return;
    }
    if (entry.state.kind === "failed") {
      entry.state.controller?.abort();
      entry.state = { kind: "failed" };
    }
    masks.delete(url);
    masks.set(url, entry);
    scheduleTrim();
  };
}

function ExternalSourceMask(props: { url: string; fallback: JSX.Element }) {
  const url = new URL(props.url, document.baseURI).href;
  const cached = masks.get(url)?.state;
  const [mask, setMask] = createSignal(cached?.kind === "ready" ? cached.objectUrl : undefined);
  onSettled(() => subscribeMask(url, setMask));
  return (
    <Show when={mask()} keyed fallback={props.fallback}>
      {sourceMask}
    </Show>
  );
}

export default function SessionSourceArtwork(props: {
  artwork?: string;
  channel?: string;
  channelMark?: string;
  fallback: JSX.Element;
}) {
  const source = () => {
    if (props.artwork) {
      return props.artwork === "beam"
        ? sidebarArtwork["../../../../extensions/beam/assets/activity.svg"]
        : inferControlUiPublicAssetPath(`provider-icons/ProviderIcon-${props.artwork}.svg`);
    }
    if (props.channel === "telegram" || props.channelMark === "telegram") {
      return sidebarArtwork["../../assets/brand/sidebar-telegram.svg"];
    }
    if (props.channel) {
      return channelArtwork[`./${props.channel}/assets/activity.svg`];
    }
    return props.channelMark ?? sidebarArtwork["../../assets/brand/sidebar-openclaw.svg"];
  };
  return (
    <Show when={source()} keyed fallback={props.fallback}>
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

export function renderSourceArtwork(
  artwork: string | undefined,
  channel: string | undefined,
  fallback: JSX.Element,
) {
  return <SessionSourceArtwork artwork={artwork} channel={channel} fallback={fallback} />;
}
