import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import type { ArtifactsListResult } from "../../../../packages/gateway-protocol/src/schema/artifacts.js";
import { resolveArtifactDownloadSource } from "../../api/artifact-download.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";

registerEnglishCatalog(registerActivityEnglish);

const SHOWN_IMAGES = 3;
// Rows start reading this far below the visible area, so a strip lands before the reader sees it.
const PREFETCH_MARGIN = "0px 0px 240px 0px";

function scrollRoot(element: Element): Element | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === "auto" || overflow === "scroll") {
      return node;
    }
  }
  return null;
}

export function ActivitySessionImages(props: {
  context: ApplicationContext;
  sessionKey: string;
  agentId?: string;
}) {
  // Listed images reserve their tiles before the downloads finish, so rows never move.
  const [slots, setSlots] = createSignal<readonly string[]>([]);
  const [urls, setUrls] = createSignal<ReadonlyMap<string, string>>(new Map());
  const [failed, setFailed] = createSignal<ReadonlySet<string>>(new Set());
  const shown = () => slots().filter((id) => !failed().has(id));
  const [visible, setVisible] = createSignal(false);
  const abort = new AbortController();
  const objectUrls: string[] = [];
  const { context, sessionKey, agentId } = props;
  const gateway = projectGateway(context.gateway);
  const scope = { sessionKey, ...(agentId ? { agentId } : {}) };
  let element: HTMLSpanElement | undefined;
  let started = false;

  const load = async (client: GatewayBrowserClient) => {
    const listed = await client.request<ArtifactsListResult>(
      "artifacts.list",
      { ...scope, messageRole: "assistant", type: "image", limit: SHOWN_IMAGES },
      { signal: abort.signal },
    );
    const images = listed.artifacts
      .filter((artifact) => artifact.type === "image" && artifact.download.mode !== "unsupported")
      .slice(0, SHOWN_IMAGES);
    if (abort.signal.aborted) {
      return;
    }
    setSlots(images.map((artifact) => artifact.id));
    const host = { connected: true, client, resourceBasePath: context.resourceBasePath };
    await Promise.all(
      images.map(async (artifact) => {
        const source = await resolveArtifactDownloadSource(
          host,
          { ...scope, artifactId: artifact.id, variant: "thumbnail", previewWidth: 480 },
          abort.signal,
        ).catch(() => null);
        if (abort.signal.aborted) {
          return;
        }
        if (!source) {
          setFailed((current) => new Set(current).add(artifact.id));
          return;
        }
        const url = source.blob ? URL.createObjectURL(source.blob) : source.url;
        if (source.blob) {
          objectUrls.push(url);
        }
        setUrls((current) => new Map(current).set(artifact.id, url));
      }),
    );
  };

  // Visibility and Gateway readiness are separate: a row first seen offline reads on reconnect.
  const admittedClient = () => {
    if (!visible()) {
      return null;
    }
    gateway.revision();
    const snapshot = context.gateway.snapshot;
    return snapshot.client &&
      snapshot.phase === "connected" &&
      canCallGatewayMethod(snapshot, "artifacts.list", "operator.read")
      ? snapshot.client
      : null;
  };
  createEffect(admittedClient, (client) => {
    if (!client || started || abort.signal.aborted) {
      return;
    }
    started = true;
    void load(client).catch(() => {
      // A read the connection dropped may run again once the Gateway admits it.
      if (!abort.signal.aborted && context.gateway.snapshot.phase !== "connected") {
        started = false;
      }
    });
  });

  onSettled(() => {
    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver === "function" && element) {
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            observer?.disconnect();
            setVisible(true);
          }
        },
        { root: scrollRoot(element), rootMargin: PREFETCH_MARGIN },
      );
      observer.observe(element);
    } else {
      setVisible(true);
    }
    return () => {
      observer?.disconnect();
      abort.abort();
      for (const url of objectUrls) {
        URL.revokeObjectURL(url);
      }
    };
  });

  return (
    <span ref={(node) => (element = node)} class="activity-feed__images">
      <Show when={shown().length > 0}>
        <span
          class="activity-feed__thumbs"
          role="group"
          aria-label={t("activityFeed.deliveredImages")}
          aria-busy={shown().some((id) => !urls().has(id)) ? "true" : "false"}
        >
          <For each={shown()} keyed={(id) => id}>
            {(id) => (
              <span class="activity-feed__thumb">
                <Show when={urls().get(id())}>
                  {(url) => <img src={url()} alt="" decoding="async" />}
                </Show>
              </span>
            )}
          </For>
        </span>
      </Show>
    </span>
  );
}
