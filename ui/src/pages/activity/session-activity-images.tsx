import { createSignal, For, onSettled, Show } from "solid-js";
import type { ArtifactsListResult } from "../../../../packages/gateway-protocol/src/schema/artifacts.js";
import { resolveArtifactDownloadSource } from "../../api/artifact-download.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";

registerEnglishCatalog(registerActivityEnglish);

const SHOWN_IMAGES = 3;

type Thumbnail = { id: string; url: string };

export function ActivitySessionImages(props: {
  context: ApplicationContext;
  sessionKey: string;
  agentId?: string;
}) {
  const [thumbnails, setThumbnails] = createSignal<Thumbnail[]>([]);
  let element: HTMLSpanElement | undefined;
  onSettled(() => {
    const abort = new AbortController();
    const objectUrls: string[] = [];
    const { context, sessionKey, agentId } = props;
    const load = async () => {
      const snapshot = context.gateway.snapshot;
      const client = snapshot.client;
      if (
        !client ||
        snapshot.phase !== "connected" ||
        !canCallGatewayMethod(snapshot, "artifacts.list", "operator.read")
      ) {
        return;
      }
      const scope = { sessionKey, ...(agentId ? { agentId } : {}) };
      const listed = await client.request<ArtifactsListResult>(
        "artifacts.list",
        { ...scope, messageRole: "assistant", type: "image", limit: SHOWN_IMAGES },
        { signal: abort.signal },
      );
      const images = listed.artifacts.filter(
        (artifact) => artifact.type === "image" && artifact.download.mode !== "unsupported",
      );
      const host = { connected: true, client, resourceBasePath: context.resourceBasePath };
      const loaded = await Promise.all(
        images.slice(0, SHOWN_IMAGES).map(async (artifact) => {
          const source = await resolveArtifactDownloadSource(
            host,
            { ...scope, artifactId: artifact.id, variant: "thumbnail", previewWidth: 480 },
            abort.signal,
          ).catch(() => null);
          if (!source) {
            return null;
          }
          const url = source.blob ? URL.createObjectURL(source.blob) : source.url;
          if (source.blob) {
            objectUrls.push(url);
          }
          return { id: artifact.id, url };
        }),
      );
      if (!abort.signal.aborted) {
        setThumbnails(loaded.filter((image): image is Thumbnail => image !== null));
      }
    };
    const start = () => void load().catch(() => undefined);
    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver === "function") {
      observer = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer?.disconnect();
          start();
        }
      });
      if (element) {
        observer.observe(element);
      } else {
        start();
      }
    } else {
      start();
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
      <Show when={thumbnails().length > 0}>
        <span
          class="activity-feed__thumbs"
          role="group"
          aria-label={t("activityFeed.deliveredImages")}
        >
          <For each={thumbnails()} keyed={(image) => image.id}>
            {(image) => (
              <span class="activity-feed__thumb">
                <img src={image().url} alt="" loading="lazy" decoding="async" />
              </span>
            )}
          </For>
        </span>
      </Show>
    </span>
  );
}
