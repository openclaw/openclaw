import { createMemo, createSignal, onCleanup, Show } from "solid-js";
import { fetchControlUiResource } from "../../../app/browser-http.ts";
import { StlCanvas } from "../../../components/stl-canvas.tsx";
import { t } from "../../../lib/reactive/i18n.ts";
import { parseStl, STL_MAX_BYTES } from "../../../lib/stl-mesh.ts";
import { readResponseBytesWithinLimit } from "./chat-response-bytes.ts";
import type { StlSource } from "./chat-stl-preview.tsx";

async function loadMesh(source: StlSource, signal: AbortSignal) {
  if ("text" in source) {
    return source.text.length <= STL_MAX_BYTES
      ? parseStl(new TextEncoder().encode(source.text).buffer)
      : null;
  }
  if (
    (!source.file && !source.src) ||
    (source.sizeBytes !== undefined && source.sizeBytes > STL_MAX_BYTES)
  ) {
    return null;
  }
  const file = await source.file?.download(signal);
  signal.throwIfAborted();
  if (source.file && !file) {
    return null;
  }
  const response =
    file && "blob" in file
      ? new Response(file.blob)
      : await fetchControlUiResource(file?.url ?? source.src, {
          credentials: "same-origin",
          redirect: "error",
          signal,
        });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const bytes = await readResponseBytesWithinLimit(response, STL_MAX_BYTES);
  signal.throwIfAborted();
  return bytes && parseStl(bytes);
}

export default function StlViewer(props: { source: StlSource; title: string }) {
  const [failed, setFailed] = createSignal(false);
  const mesh = createMemo(async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    onCleanup(() => {
      controller.abort();
      clearTimeout(timer);
    });
    try {
      return await loadMesh(props.source, controller.signal);
    } finally {
      clearTimeout(timer);
    }
  });
  return (
    <Show
      when={!failed() && mesh()}
      keyed
      fallback={
        <div class="sidebar-attachment-preview__unavailable" role="alert">
          {t("chat.attachments.previewUnavailable")}
        </div>
      }
    >
      {(vertices) => (
        <StlCanvas
          zoomIn={t("chat.imageLightbox.zoomIn")}
          zoomOut={t("chat.imageLightbox.zoomOut")}
          reset={t("common.reset")}
          vertices={vertices}
          title={props.title}
          onFailure={() => setFailed(true)}
        />
      )}
    </Show>
  );
}
